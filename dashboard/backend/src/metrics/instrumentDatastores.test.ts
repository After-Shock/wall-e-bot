import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { Redis } from 'ioredis';
import type { MeasurementAggregate } from '@wall-e/shared';
import { instrumentRedis } from './instrumentRedis.js';
import { instrumentPgPool } from './instrumentPg.js';
import { startApiMetrics, stopApiMetrics } from './runtime.js';

interface Recorder {
  redis: Redis;
  calls: string[];
}

function createRedisRecorder(): Recorder {
  const calls: string[] = [];
  const redis = {
    eval: async (...args: unknown[]): Promise<string> => {
      calls.push(String(args[4]));
      return 'OK';
    },
  } as unknown as Redis;
  return { redis, calls };
}

async function startAndFlush(redis: Redis): Promise<void> {
  startApiMetrics(redis);
  await stopApiMetrics();
}

function latestBatch(calls: string[]): MeasurementAggregate[] {
  if (calls.length === 0) {
    return [];
  }
  return JSON.parse(calls[calls.length - 1]) as MeasurementAggregate[];
}

function findAggregate(
  batch: MeasurementAggregate[],
  key: string,
): MeasurementAggregate | undefined {
  return batch.find((aggregate) => aggregate.key === key);
}

async function withEnv<T>(enabled: boolean, body: () => T | Promise<T>): Promise<T> {
  const previous = process.env.PERF_METRICS_ENABLED;
  process.env.PERF_METRICS_ENABLED = enabled ? 'true' : 'false';
  try {
    return await body();
  } finally {
    if (previous === undefined) {
      delete process.env.PERF_METRICS_ENABLED;
    } else {
      process.env.PERF_METRICS_ENABLED = previous;
    }
  }
}

interface RedisCommand {
  name: string;
  args?: unknown[];
}

interface FakeClientOptions {
  result?: unknown;
  error?: Error;
  throwSync?: Error;
}

// ioredis's `Redis.sendCommand` demands its internal `Command` class, while
// the fake only needs the plain command surface. Typing the fake client as an
// intersection that adds the plain-object signature keeps direct test calls
// strongly typed; at runtime it is the same object either way.
type FakeRedisClient = Redis & {
  sendCommand(command: RedisCommand): Promise<unknown>;
};

function createFakeRedisClient(options: FakeClientOptions = {}): {
  client: FakeRedisClient;
  sent: RedisCommand[];
} {
  const sent: RedisCommand[] = [];
  const client = {
    sendCommand(command: RedisCommand): Promise<unknown> {
      sent.push(command);
      if (options.throwSync !== undefined) {
        throw options.throwSync;
      }
      if (options.error !== undefined) {
        return Promise.reject(options.error);
      }
      return Promise.resolve(options.result ?? 'OK');
    },
  };
  return { client: client as unknown as FakeRedisClient, sent };
}

test('instrumentRedis wraps sendCommand exactly once', async () => {
  await withEnv(true, async () => {
    const { client } = createFakeRedisClient();
    const original = client.sendCommand;
    instrumentRedis(client);
    const wrapped = client.sendCommand;
    assert.notEqual(wrapped, original, 'sendCommand must be replaced');
    instrumentRedis(client);
    assert.equal(client.sendCommand, wrapped, 'a second instrument must be a no-op');
  });
});

test('the Redis wrapper preserves success values, rejections, and sync throws', async () => {
  await withEnv(true, async () => {
    const successValue = { nested: 'value' };
    const success = createFakeRedisClient({ result: successValue });
    instrumentRedis(success.client);
    assert.equal(
      await success.client.sendCommand({ name: 'get', args: ['k'] }),
      successValue,
      'the resolved value must keep its identity',
    );

    const redisError = new Error('redis unavailable');
    const failing = createFakeRedisClient({ error: redisError });
    instrumentRedis(failing.client);
    await assert.rejects(
      () => failing.client.sendCommand({ name: 'get', args: ['k'] }),
      (error: unknown) => error === redisError,
    );

    const syncError = new Error('sync boom');
    const throwing = createFakeRedisClient({ throwSync: syncError });
    instrumentRedis(throwing.client);
    assert.throws(
      () => throwing.client.sendCommand({ name: 'get', args: ['k'] }),
      (error: unknown) => error === syncError,
    );
  });
});

test('Redis operations sample first/every-100 and record latency for every call', async () => {
  await withEnv(true, async () => {
    const { redis: recorder, calls } = createRedisRecorder();
    const { client, sent } = createFakeRedisClient({ result: 'VALUE' });
    instrumentRedis(client);
    // The collector is process-global by design; drain anything earlier tests
    // in this file left behind so the absolute counts below hold regardless
    // of test order.
    await startAndFlush(recorder);
    for (let i = 0; i < 103; i += 1) {
      await client.sendCommand({ name: 'get', args: [`key-${i}`] });
    }
    assert.equal(sent.length, 103, 'every real command must still run');
    await startAndFlush(recorder);
    const batch = latestBatch(calls);
    const op = findAggregate(batch, 'datastore.op|lane=redis&operation=get');
    assert.ok(op);
    assert.equal(op.count, 103, 'every operation is counted');
    assert.equal(op.samples, 2, 'sequences 0 and 100 are sampled');
    assert.ok(op.sampledBytes > 0);
    const latency = findAggregate(batch, 'datastore.latency|lane=redis&operation=get');
    assert.ok(latency);
    assert.equal(latency.count, 103, 'every operation is timed');
  });
});

test('Redis argument values never reach the batch', async () => {
  await withEnv(true, async () => {
    const { redis: recorder, calls } = createRedisRecorder();
    const { client } = createFakeRedisClient({ result: null });
    instrumentRedis(client);
    // Drain leaked collector state so this batch contains only this test's work.
    await startAndFlush(recorder);
    await client.sendCommand({
      name: 'set',
      args: ['session:user:123456789012345678', 'super-secret-token-value'],
    });
    await startAndFlush(recorder);
    const batch = latestBatch(calls);
    assert.ok(findAggregate(batch, 'datastore.op|lane=redis&operation=set'));
    const json = JSON.stringify(batch);
    assert.ok(!json.includes('123456789012345678'));
    assert.ok(!json.includes('super-secret-token-value'));
    assert.ok(!json.includes('session:user'));
    assert.ok(!/\d{17,}/.test(json));
  });
});
type PgQuery = (...args: unknown[]) => unknown;

function createFakePgClient(options: FakeClientOptions = {}): {
  client: { query: PgQuery };
  queries: Array<{ sql: string; params: unknown[] | undefined }>;
} {
  const queries: Array<{ sql: string; params: unknown[] | undefined }> = [];
  const client = {
    query(...args: unknown[]): unknown {
      const first = args[0] as string | { text?: string } | undefined;
      const sql =
        typeof first === 'string'
          ? first
          : typeof first === 'object' && first !== null && typeof first.text === 'string'
            ? first.text
            : '';
      queries.push({
        sql,
        params: Array.isArray(args[1]) ? (args[1] as unknown[]) : undefined,
      });
      const lastArg = args[args.length - 1];
      const hasCallback = typeof lastArg === 'function';
      const result = options.result ?? { rows: [] };
      if (options.throwSync !== undefined) {
        throw options.throwSync;
      }
      if (hasCallback) {
        const callback = lastArg as (err: unknown, res?: unknown) => void;
        if (options.error !== undefined) {
          queueMicrotask(() => callback(options.error as Error, undefined));
        } else {
          queueMicrotask(() => callback(null, result));
        }
        return undefined;
      }
      if (options.error !== undefined) {
        return Promise.reject(options.error);
      }
      return Promise.resolve(result);
    },
  };
  return { client, queries };
}

function connectInstrumentedClient(
  options: FakeClientOptions = {},
): { client: { query: PgQuery }; queries: Array<{ sql: string; params: unknown[] | undefined }> } {
  const pool = new EventEmitter();
  const fake = createFakePgClient(options);
  instrumentPgPool(pool as never);
  pool.emit('connect', fake.client);
  return fake;
}

test('instrumentPgPool wraps each connected client query exactly once', async () => {
  await withEnv(true, async () => {
    const { redis: recorder, calls } = createRedisRecorder();
    // Drain leaked collector state so the count assertion is order-independent.
    await startAndFlush(recorder);
    const pool = new EventEmitter();
    const { client } = createFakePgClient({ result: { rows: [{ id: 1 }] } });
    instrumentPgPool(pool as never);
    instrumentPgPool(pool as never);
    pool.emit('connect', client);
    pool.emit('connect', client);
    await client.query('SELECT id FROM users');
    await startAndFlush(recorder);
    const batch = latestBatch(calls);
    const op = findAggregate(batch, 'datastore.op|lane=postgres&operation=select');
    assert.ok(op);
    assert.equal(op.count, 1, 'double instrumentation must not double-record');
  });
});

test('the pg wrapper preserves promise results, rejections, and sync throws', async () => {
  await withEnv(true, async () => {
    const result = { rows: [{ id: 1 }] };
    const success = connectInstrumentedClient({ result });
    assert.equal(await success.client.query('SELECT id FROM users'), result);

    const pgError = new Error('pg unavailable');
    const failing = connectInstrumentedClient({ error: pgError });
    // The async block keeps the rejection observable to assert.rejects while
    // `await` rethrows the identical error object, so the predicate below
    // still proves error identity.
    await assert.rejects(
      async () => {
        await failing.client.query('SELECT 1');
      },
      (error: unknown) => error === pgError,
    );

    const syncError = new Error('sync pg boom');
    const throwing = connectInstrumentedClient({ throwSync: syncError });
    assert.throws(
      () => throwing.client.query('SELECT 1'),
      (error: unknown) => error === syncError,
    );
  });
});

test('the pg wrapper preserves callback overloads and error identity', async () => {
  await withEnv(true, async () => {
    const result = { rows: [{ id: 2 }] };
    const { client } = connectInstrumentedClient({ result });
    await new Promise<void>((resolve, reject) => {
      client.query('SELECT id FROM users', (err: unknown, res: unknown) => {
        try {
          assert.equal(err, null);
          assert.equal(res, result, 'the callback result must keep its identity');
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });

    const callbackError = new Error('callback boom');
    const failing = connectInstrumentedClient({ error: callbackError });
    await new Promise<void>((resolve, reject) => {
      failing.client.query('SELECT 1', (err: unknown) => {
        try {
          assert.equal(err, callbackError, 'the original error must reach the callback');
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    });
  });
});

test('the pg wrapper accepts the { text } config form', async () => {
  await withEnv(true, async () => {
    const { redis: recorder, calls } = createRedisRecorder();
    const { client } = connectInstrumentedClient({ result: { rows: [] } });
    await client.query({ text: 'INSERT INTO audit (x) VALUES ($1)', values: [1] });
    await startAndFlush(recorder);
    const batch = latestBatch(calls);
    assert.ok(findAggregate(batch, 'datastore.op|lane=postgres&operation=insert'));
  });
});

test('SQL statements classify into the six fixed operation classes', async () => {
  await withEnv(true, async () => {
    const { redis: recorder, calls } = createRedisRecorder();
    // Drain leaked collector state so the transaction/other counts hold.
    await startAndFlush(recorder);
    const { client } = connectInstrumentedClient({ result: { rows: [] } });
    const statements = [
      'SELECT * FROM t',
      'INSERT INTO t (a) VALUES (1)',
      'UPDATE t SET a = 1',
      'DELETE FROM t',
      'BEGIN',
      'COMMIT',
      'ROLLBACK',
      'CREATE INDEX i ON t (a)',
      'SET statement_timeout = 100',
    ];
    for (const sql of statements) {
      await client.query(sql);
    }
    await startAndFlush(recorder);
    const batch = latestBatch(calls);
    assert.ok(findAggregate(batch, 'datastore.op|lane=postgres&operation=select'));
    assert.ok(findAggregate(batch, 'datastore.op|lane=postgres&operation=insert'));
    assert.ok(findAggregate(batch, 'datastore.op|lane=postgres&operation=update'));
    assert.ok(findAggregate(batch, 'datastore.op|lane=postgres&operation=delete'));
    const transaction = findAggregate(batch, 'datastore.op|lane=postgres&operation=transaction');
    assert.ok(transaction);
    assert.equal(transaction.count, 3, 'BEGIN, COMMIT, and ROLLBACK share the transaction class');
    const other = findAggregate(batch, 'datastore.op|lane=postgres&operation=other');
    assert.ok(other);
    assert.equal(other.count, 2, 'CREATE and SET fall back to other');
  });
});

test('pg queries sample first/every-100 per operation and never emit SQL or parameters', async () => {
  await withEnv(true, async () => {
    const { redis: recorder, calls } = createRedisRecorder();
    // Drain leaked collector state so the absolute counts and sample counts
    // reflect only the 104 selects and 1 insert below.
    await startAndFlush(recorder);
    const { client } = connectInstrumentedClient({ result: { rows: [] } });
    for (let i = 0; i < 104; i += 1) {
      await client.query('SELECT * FROM guild_configs WHERE guild_id = $1', [
        '123456789012345678',
      ]);
    }
    await client.query('INSERT INTO audit (x) VALUES ($1)', [42]);
    await startAndFlush(recorder);
    const batch = latestBatch(calls);
    const select = findAggregate(batch, 'datastore.op|lane=postgres&operation=select');
    assert.ok(select);
    assert.equal(select.count, 104);
    assert.equal(select.samples, 2, 'sequences 0 and 100 are sampled');
    assert.ok(select.sampledBytes > 0);
    const latency = findAggregate(batch, 'datastore.latency|lane=postgres&operation=select');
    assert.ok(latency);
    assert.equal(latency.count, 104);
    const insert = findAggregate(batch, 'datastore.op|lane=postgres&operation=insert');
    assert.ok(insert);
    assert.equal(insert.count, 1);
    assert.equal(insert.samples, 1, 'each operation keeps its own sampling sequence');
    const json = JSON.stringify(batch);
    assert.ok(!json.includes('guild_configs'), 'no table names');
    assert.ok(!json.includes('SELECT'), 'no SQL text');
    assert.ok(!json.includes('INSERT'), 'no SQL text');
    assert.ok(!json.includes('audit'));
    assert.ok(!json.includes('123456789012345678'), 'no parameter values');
    assert.ok(!/\d{17,}/.test(json));
  });
});
