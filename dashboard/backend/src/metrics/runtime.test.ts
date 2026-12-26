import test from 'node:test';
import assert from 'node:assert/strict';
import type { Redis } from 'ioredis';
import { METRIC_WINDOW_TTL_SECONDS, type MeasurementAggregate } from '@wall-e/shared';
import {
  FLUSH_INTERVAL_MS,
  apiMetricsMiddleware,
  isApiMetricsEnabled,
  observeDatastoreOperation,
  recordApiRequest,
  recordApiOperation,
  sanitizeMethod,
  sanitizeOperation,
  sanitizeRouteTemplate,
  sanitizeStatus,
  startApiMetrics,
  stopApiMetrics,
} from './runtime.js';

interface FlushCall {
  script: string;
  numKeys: number;
  key: string;
  ttl: string;
  json: string;
}

interface FakeRedisOptions {
  failEval?: boolean;
  /** Called before every EVAL; returning a promise gates that EVAL. */
  gate?: () => Promise<void> | undefined;
}

function createFakeRedis(options: FakeRedisOptions = {}): { redis: Redis; calls: FlushCall[] } {
  const calls: FlushCall[] = [];
  const redis = {
    eval: async (...args: unknown[]): Promise<string> => {
      calls.push({
        script: String(args[0]),
        numKeys: Number(args[1]),
        key: String(args[2]),
        ttl: String(args[3]),
        json: String(args[4]),
      });
      const gate = options.gate?.();
      if (gate !== undefined) {
        await gate;
      }
      if (options.failEval === true) {
        throw new Error('flush EVAL failed');
      }
      return 'OK';
    },
  };
  return { redis: redis as unknown as Redis, calls };
}

function parseBatch(call: FlushCall): MeasurementAggregate[] {
  return JSON.parse(call.json) as MeasurementAggregate[];
}

function findAggregate(
  batch: MeasurementAggregate[],
  key: string,
): MeasurementAggregate | undefined {
  return batch.find((aggregate) => aggregate.key === key);
}

interface FakeTimer {
  fn: () => void;
  delay: number | undefined;
  unrefCalled: boolean;
  cleared: boolean;
  unref: () => void;
}

function captureIntervals(): { timers: FakeTimer[]; restore: () => void } {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  const timers: FakeTimer[] = [];
  globalThis.setInterval = ((fn: () => void, delay?: number) => {
    const timer: FakeTimer = {
      fn,
      delay,
      unrefCalled: false,
      cleared: false,
      unref: () => {
        timer.unrefCalled = true;
      },
    };
    timers.push(timer);
    return timer as unknown as NodeJS.Timeout;
  }) as unknown as typeof globalThis.setInterval;
  globalThis.clearInterval = ((id: NodeJS.Timeout | string | number | undefined) => {
    if (id !== null && typeof id === 'object' && 'cleared' in (id as object)) {
      (id as unknown as FakeTimer).cleared = true;
    }
  }) as unknown as typeof globalThis.clearInterval;
  return {
    timers,
    restore: () => {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    },
  };
}

async function withEnv<T>(
  enabled: boolean,
  body: () => T | Promise<T>,
): Promise<T> {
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

const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

test('runtime exports the plan-mandated surface', () => {
  assert.equal(typeof startApiMetrics, 'function');
  assert.equal(typeof stopApiMetrics, 'function');
  assert.equal(typeof apiMetricsMiddleware, 'function');
  assert.equal(typeof recordApiOperation, 'function');
  assert.equal(typeof observeDatastoreOperation, 'function');
  assert.equal(typeof recordApiRequest, 'function');
  assert.equal(typeof isApiMetricsEnabled, 'function');
  assert.equal(FLUSH_INTERVAL_MS, 60_000);
});

test('start schedules a 60s unref timer and replaces it on restart', async () => {
  await withEnv(true, async () => {
    const { redis } = createFakeRedis();
    const intervals = captureIntervals();
    try {
      startApiMetrics(redis);
      assert.equal(intervals.timers.length, 1);
      assert.equal(intervals.timers[0].delay, 60_000);
      assert.equal(intervals.timers[0].unrefCalled, true);
      const first = intervals.timers[0];
      startApiMetrics(redis);
      assert.equal(first.cleared, true, 'restart must clear the previous timer');
      assert.equal(intervals.timers.length, 2);
    } finally {
      intervals.restore();
    }
  });
});

test('stop clears the timer and flushes exactly once', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createFakeRedis();
    const intervals = captureIntervals();
    try {
      startApiMetrics(redis);
      const timer = intervals.timers[0];
      recordApiOperation('redis', 'get');
      await stopApiMetrics();
      assert.equal(timer.cleared, true);
      assert.equal(calls.length, 1);
      await stopApiMetrics();
      assert.equal(calls.length, 1, 'second stop must not re-flush a drained collector');
    } finally {
      intervals.restore();
    }
  });
});

test('flush sends one EVAL with the api hourly key, TTL, and Lua script', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createFakeRedis();
    startApiMetrics(redis);
    recordApiOperation('redis', 'get');
    observeDatastoreOperation('postgres', 'select', 4);
    await stopApiMetrics();
    assert.equal(calls.length, 1, 'one flush must produce exactly one EVAL');
    const call = calls[0];
    assert.match(call.key, /^perf:v1:api:\d{10}$/);
    assert.equal(call.numKeys, 1);
    assert.equal(call.ttl, String(METRIC_WINDOW_TTL_SECONDS));
    assert.ok(call.script.includes('HINCRBYFLOAT'));
    const batch = parseBatch(call);
    const op = findAggregate(batch, 'datastore.op|lane=redis&operation=get');
    assert.ok(op);
    assert.equal(op.count, 1);
    const latency = findAggregate(
      batch,
      'datastore.latency|lane=postgres&operation=select',
    );
    assert.ok(latency);
    assert.equal(latency.count, 1);
    assert.equal(latency.totalMs, 4);
    assert.equal(latency.buckets[2], 1, '4ms falls in the <=5ms bucket');
  });
});

test('a failed flush drops the batch instead of buffering it', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createFakeRedis({ failEval: true });
    startApiMetrics(redis);
    recordApiOperation('redis', 'get');
    await stopApiMetrics();
    assert.equal(calls.length, 1);
    await stopApiMetrics();
    assert.equal(calls.length, 1, 'the dropped batch must never be retried');
  });
});

test('PERF_METRICS_ENABLED=false is a full no-op', async () => {
  await withEnv(false, async () => {
    const { redis, calls } = createFakeRedis();
    const intervals = captureIntervals();
    try {
      startApiMetrics(redis);
      assert.equal(intervals.timers.length, 0, 'disabled mode must not schedule a timer');
      assert.equal(isApiMetricsEnabled(), false);
      recordApiOperation('redis', 'get');
      observeDatastoreOperation('redis', 'get', 1);
      recordApiRequest({
        method: 'GET',
        route: '/x',
        statusCode: 200,
        requestBytes: 1,
        responseBytes: 2,
        milliseconds: 3,
      });
      await stopApiMetrics();
      assert.equal(calls.length, 0, 'disabled mode must never flush');
      process.env.PERF_METRICS_ENABLED = 'true';
      await stopApiMetrics();
      assert.equal(calls.length, 0, 'nothing recorded while disabled may surface later');
      assert.equal(intervals.timers.length, 0);
    } finally {
      intervals.restore();
    }
  });
});

test('recordApiOperation sanitizes labels, passes sampled bytes, and never emits raw values', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createFakeRedis();
    startApiMetrics(redis);
    recordApiOperation('redis', 'GET');
    recordApiOperation('postgres', 'SELECT * FROM guild_configs');
    recordApiOperation('redis', 'set key 1234567890123456789012345678');
    recordApiOperation('redis', '');
    recordApiOperation('redis', 'hgetall', { bytes: 500, sampled: true });
    recordApiOperation('redis', 'scan', { bytes: 50, sampled: false });
    await stopApiMetrics();
    assert.equal(calls.length, 1);
    const batch = parseBatch(calls[0]);
    assert.ok(findAggregate(batch, 'datastore.op|lane=redis&operation=get'));
    assert.ok(
      findAggregate(batch, 'datastore.op|lane=postgres&operation=select_from_guild_configs'),
    );
    const other = findAggregate(batch, 'datastore.op|lane=redis&operation=other');
    assert.ok(other);
    assert.equal(other.count, 2, 'the ID-bearing and empty operations both collapse to other');
    const hgetall = findAggregate(batch, 'datastore.op|lane=redis&operation=hgetall');
    assert.ok(hgetall);
    assert.equal(hgetall.count, 1);
    assert.equal(hgetall.bytes, 500);
    assert.equal(hgetall.sampledBytes, 500);
    assert.equal(hgetall.samples, 1);
    const scan = findAggregate(batch, 'datastore.op|lane=redis&operation=scan');
    assert.ok(scan);
    assert.equal(scan.bytes, 50);
    assert.equal(scan.sampledBytes, 0, 'unsampled bytes must not inflate sampled counters');
    assert.equal(scan.samples, 0);
    const json = JSON.stringify(batch);
    assert.ok(!/\d{17,}/.test(json), 'no long digit runs may reach the batch');
    assert.ok(!json.includes('1234567890123456789012345678'));
  });
});

test('observeDatastoreOperation records count, totalMs, and the right bucket', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createFakeRedis();
    startApiMetrics(redis);
    observeDatastoreOperation('postgres', 'select', 4);
    observeDatastoreOperation('postgres', 'select', 4);
    observeDatastoreOperation('redis', 'get', 600);
    await stopApiMetrics();
    assert.equal(calls.length, 1);
    const batch = parseBatch(calls[0]);
    const select = findAggregate(
      batch,
      'datastore.latency|lane=postgres&operation=select',
    );
    assert.ok(select);
    assert.equal(select.count, 2);
    assert.equal(select.totalMs, 8);
    assert.equal(select.buckets[2], 2);
    const get = findAggregate(batch, 'datastore.latency|lane=redis&operation=get');
    assert.ok(get);
    assert.equal(get.count, 1);
    assert.equal(get.totalMs, 600);
    assert.equal(get.buckets[9], 1, '600ms falls in the <=1000ms bucket');
  });
});

test('recordApiRequest sums bytes and observes latency with sanitized labels', async () => {
  await withEnv(true, async () => {
    const { redis, calls } = createFakeRedis();
    startApiMetrics(redis);
    recordApiRequest({
      method: 'GET',
      route: '/api/guilds/:guildId/config',
      statusCode: 200,
      requestBytes: 12,
      responseBytes: 34,
      milliseconds: 7,
    });
    recordApiRequest({
      method: 'get',
      route: '/api/guilds/123456789012345678/config',
      statusCode: 404,
      requestBytes: 0,
      responseBytes: 0,
      milliseconds: 1,
    });
    await stopApiMetrics();
    assert.equal(calls.length, 1);
    const batch = parseBatch(calls[0]);
    const request = findAggregate(
      batch,
      'api.request|method=get&route=/api/guilds/:guildId/config&status=2xx',
    );
    assert.ok(request);
    assert.equal(request.count, 1);
    assert.equal(request.bytes, 46, 'request content-length plus response payload');
    const latency = findAggregate(
      batch,
      'api.latency|method=get&route=/api/guilds/:guildId/config&status=2xx',
    );
    assert.ok(latency);
    assert.equal(latency.totalMs, 7);
    assert.equal(latency.buckets[3], 1, '7ms falls in the <=10ms bucket');
    const rawId = findAggregate(
      batch,
      'api.request|method=get&route=/api/guilds/id/config&status=4xx',
    );
    assert.ok(rawId, 'a digit-run route segment must degrade to id, never the raw ID');
    assert.equal(rawId.count, 1);
    const json = JSON.stringify(batch);
    assert.ok(!json.includes('123456789012345678'));
  });
});

test('sanitizers collapse unsafe input to fixed safe labels', () => {
  assert.equal(sanitizeOperation('GET'), 'get');
  assert.equal(sanitizeOperation('SELECT * FROM users'), 'select_from_users');
  assert.equal(sanitizeOperation('get 123456789012345678'), 'other');
  assert.equal(sanitizeOperation(''), 'other');
  assert.equal(sanitizeOperation('a'.repeat(40)), 'a'.repeat(32));
  assert.equal(sanitizeMethod('GET'), 'get');
  assert.equal(sanitizeMethod('POST'), 'post');
  assert.equal(sanitizeMethod('WEIRD-METHOD'), 'unknown');
  assert.equal(sanitizeMethod(''), 'unknown');
  assert.equal(sanitizeStatus(200), '2xx');
  assert.equal(sanitizeStatus(204), '2xx');
  assert.equal(sanitizeStatus(302), '3xx');
  assert.equal(sanitizeStatus(404), '4xx');
  assert.equal(sanitizeStatus(500), '5xx');
  assert.equal(sanitizeStatus(199), 'other');
  assert.equal(sanitizeStatus(600), 'other');
  assert.equal(sanitizeStatus(Number.NaN), 'other');
  assert.equal(sanitizeRouteTemplate('/api/guilds/:guildId/config'), '/api/guilds/:guildId/config');
  assert.equal(sanitizeRouteTemplate('/api/guilds/123456789012345678/config'), '/api/guilds/id/config');
  assert.equal(sanitizeRouteTemplate('__unmatched__'), '__unmatched__');
  assert.equal(sanitizeRouteTemplate('/x?y=1'), '/x_y_1');
  assert.equal(sanitizeRouteTemplate('http://evil.example/x'), 'unknown');
  assert.equal(sanitizeRouteTemplate(''), 'unknown');
});

test('operations recorded while the flush EVAL is pending are preserved and flush on the next stop', async () => {
  await withEnv(true, async () => {
    let release: (() => void) | null = null;
    let gated = false;
    const { redis, calls } = createFakeRedis({
      gate: () => {
        if (gated) {
          return undefined;
        }
        gated = true;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    });
    const intervals = captureIntervals();
    try {
      startApiMetrics(redis);
      const timer = intervals.timers[0];
      recordApiOperation('redis', 'ping');
      timer.fn();
      assert.equal(calls.length, 1, 'the first flush EVAL must be pending');
      // A pending or offline-queued EVAL must never disable datastore
      // telemetry: records made while the EVAL is in flight are preserved,
      // exactly mirroring the bot flush semantics.
      recordApiOperation('redis', 'set');
      recordApiOperation('postgres', 'select');
      observeDatastoreOperation('postgres', 'select', 4);
      // `release` is assigned inside the gate closure, so control-flow typing
      // still sees the initializer's `null`; re-read it through a widened
      // local (the cast defeats that narrowing) before asserting and calling.
      const unblock = release as (() => void) | null;
      assert.ok(unblock, 'the gated flush EVAL must have opened its release hook');
      unblock?.();
      await settle();
      await stopApiMetrics();
      assert.equal(calls.length, 2, 'the next stop must flush exactly one more EVAL');
      const batch1 = parseBatch(calls[0]);
      assert.ok(findAggregate(batch1, 'datastore.op|lane=redis&operation=ping'));
      assert.equal(
        findAggregate(batch1, 'datastore.op|lane=redis&operation=set'),
        undefined,
        'the first EVAL carried only the batch drained before it started',
      );
      const batch2 = parseBatch(calls[1]);
      const set = findAggregate(batch2, 'datastore.op|lane=redis&operation=set');
      assert.ok(set, 'redis ops recorded during the pending EVAL must survive');
      assert.equal(set.count, 1);
      const select = findAggregate(batch2, 'datastore.op|lane=postgres&operation=select');
      assert.ok(select, 'postgres ops recorded during the pending EVAL must survive');
      assert.equal(select.count, 1);
      const latency = findAggregate(
        batch2,
        'datastore.latency|lane=postgres&operation=select',
      );
      assert.ok(latency, 'latency observed during the pending EVAL must survive');
      assert.equal(latency.count, 1);
      assert.equal(latency.totalMs, 4);
      assert.equal(latency.buckets[2], 1, '4ms falls in the <=5ms bucket');
    } finally {
      intervals.restore();
    }
  });
});