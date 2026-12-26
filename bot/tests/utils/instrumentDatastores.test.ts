/**
 * Datastore instrumentation tests (measurement ledger Task 2, Step 1).
 *
 * Exercises the real FixedMeasurementCollector through instrumentRedis() and
 * instrumentPgPool(). Fakes stand in only for ioredis and pg at the boundary;
 * batches are inspected by parsing the single EVAL flush payload emitted by
 * stopBotMetrics(). Nothing may retain command arguments, SQL text, params,
 * or response values.
 */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { REST } from '@discordjs/rest';
import type { WebSocketManager } from 'discord.js';
import type { MeasurementAggregate } from '@wall-e/shared';
import {
  startBotMetrics,
  stopBotMetrics,
} from '../../src/utils/perfMetrics.js';
import { instrumentRedis } from '../../src/utils/instrumentRedis.js';
import { instrumentPgPool } from '../../src/utils/instrumentPg.js';

interface FakeRest {
  on: jest.Mock;
  options: { makeRequest: jest.Mock };
}

interface FakeWs {
  shards: Map<string, unknown>;
}

interface FakeRedis {
  sendCommand: jest.Mock<any>;
  eval: jest.Mock<any>;
}

interface RedisState {
  result?: unknown;
  error?: unknown;
  syncThrow?: unknown;
}

function makeFakeRedis(state: RedisState = {}): FakeRedis {
  const sendCommand = jest.fn<any>().mockImplementation((command: { name?: string; args?: unknown[] }) => {
    void command;
    if (state.syncThrow !== undefined) {
      const error = state.syncThrow;
      state.syncThrow = undefined;
      throw error;
    }
    if (state.error !== undefined) {
      const error = state.error;
      state.error = undefined;
      return Promise.reject(error);
    }
    return Promise.resolve(state.result !== undefined ? state.result : 'PONG');
  });
  return { sendCommand, eval: jest.fn() };
}

function makeFakeRest(): FakeRest {
  return { on: jest.fn(), options: { makeRequest: jest.fn() } };
}

function makeFakeWs(): FakeWs {
  return { shards: new Map() };
}

function startMetrics(redis: FakeRedis): void {
  startBotMetrics(
    redis as unknown as Redis,
    makeFakeRest() as unknown as REST,
    makeFakeWs() as unknown as WebSocketManager,
  );
}

function parseFlushedBatch(redis: { eval: jest.Mock<any> }): MeasurementAggregate[] {
  const calls = redis.eval.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  const last = calls[calls.length - 1] as unknown as [string, number, string, string, string];
  expect(last[1]).toBe(1);
  expect(last[2]).toMatch(/^perf:v1:bot:/);
  return JSON.parse(last[4]) as MeasurementAggregate[];
}

function findSeries(
  batch: MeasurementAggregate[],
  key: string,
): MeasurementAggregate | undefined {
  return batch.find((series) => series.key === key);
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('instrumentRedis', () => {
  it('records operations, sampled transient lengths, and latency while preserving success and errors', async () => {
    const state: RedisState = {};
    const redis = makeFakeRedis(state);
    startMetrics(redis);
    instrumentRedis(redis as unknown as Redis);

    // Wrapping twice must not double-wrap.
    const wrapped = redis.sendCommand;
    instrumentRedis(redis as unknown as Redis);
    expect(redis.sendCommand).toBe(wrapped);

    // First call samples (sequence 0): request = name + args, response = resolved value.
    expect(await wrapped({ name: 'get', args: ['channel:123456789012345678'] })).toBe('PONG');

    // 100 more calls; sequence 100 samples again.
    for (let i = 0; i < 100; i += 1) {
      expect(await wrapped({ name: 'get', args: ['k'] })).toBe('PONG');
    }

    // A different operation gets its own sequence and samples on its first call.
    expect(await wrapped({ name: 'hgetall', args: ['presence'] })).toBe('PONG');

    // Resolved values keep their identity.
    const objectResult = { ok: true };
    state.result = objectResult;
    expect(await wrapped({ name: 'set', args: ['k', 'v'] })).toBe(objectResult);
    state.result = undefined;

    // Rejections and synchronous throws keep their exact error identity.
    const networkError = new Error('connection reset');
    state.error = networkError;
    await expect(wrapped({ name: 'get', args: ['k'] })).rejects.toBe(networkError);

    const syncError = new Error('sync boom');
    state.syncThrow = syncError;
    let caught: unknown;
    try {
      wrapped({ name: 'get', args: ['k'] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(syncError);

    await stopBotMetrics();
    const batch = parseFlushedBatch(redis);

    const expectedGetSampledBytes =
      Buffer.byteLength('get') +
        Buffer.byteLength('channel:123456789012345678') +
        Buffer.byteLength('PONG') +
      Buffer.byteLength('get') +
        Buffer.byteLength('k') +
        Buffer.byteLength('PONG');

    const get = findSeries(batch, 'datastore.op|lane=redis&operation=get');
    expect(get?.count).toBe(103);
    expect(get?.samples).toBe(2);
    expect(get?.sampledBytes).toBe(expectedGetSampledBytes);
    expect(get?.bytes).toBe(expectedGetSampledBytes);

    const getLatency = findSeries(batch, 'datastore.latency|lane=redis&operation=get');
    expect(getLatency?.count).toBe(103);

    const hgetall = findSeries(batch, 'datastore.op|lane=redis&operation=hgetall');
    expect(hgetall?.count).toBe(1);
    expect(hgetall?.samples).toBe(1);
    expect(hgetall?.sampledBytes).toBe(
      Buffer.byteLength('hgetall') + Buffer.byteLength('presence') + Buffer.byteLength('PONG'),
    );

    const set = findSeries(batch, 'datastore.op|lane=redis&operation=set');
    expect(set?.count).toBe(1);
    expect(set?.samples).toBe(1);
    expect(set?.sampledBytes).toBe(Buffer.byteLength('set') + Buffer.byteLength('k') + Buffer.byteLength('v'));

    const serialized = JSON.stringify(batch);
    expect(serialized).not.toMatch(/\d{17,20}/);
    expect(serialized).not.toContain('channel:123456789012345678');
    expect(serialized).not.toContain('PONG');
    expect(serialized).not.toContain('presence');
  });
});

interface PgState {
  result?: unknown;
  error?: unknown;
  syncThrow?: unknown;
}

interface FakePgClient {
  query: jest.Mock;
}

function makeFakePgClient(state: PgState): FakePgClient {
  // Mimics pg: promise form returns a promise; callback form invokes the
  // callback (asynchronously, like the real driver) and returns undefined.
  const query = jest.fn().mockImplementation((...args: unknown[]) => {
    if (state.syncThrow !== undefined) {
      const error = state.syncThrow;
      state.syncThrow = undefined;
      throw error;
    }
    const callback =
      typeof args[args.length - 1] === 'function'
        ? (args[args.length - 1] as (...callbackArgs: unknown[]) => void)
        : undefined;
    if (callback !== undefined) {
      queueMicrotask(() => {
        if (state.error !== undefined) {
          callback(state.error);
        } else {
          callback(null, state.result !== undefined ? state.result : { rows: [] });
        }
      });
      return undefined;
    }
    if (state.error !== undefined) {
      const error = state.error;
      state.error = undefined;
      return Promise.reject(error);
    }
    return Promise.resolve(state.result !== undefined ? state.result : { rows: [] });
  });
  return { query };
}

interface FakePool {
  on: jest.Mock<any>;
  emitConnect: (client: unknown) => void;
}

function makeFakePool(): FakePool {
  const listeners: Array<(client: unknown) => void> = [];
  const on = jest.fn<any>().mockImplementation((...args: unknown[]) => {
    const [event, listener] = args as [string, (client: unknown) => void];
    if (event === 'connect') {
      listeners.push(listener);
    }
  });
  return {
    on,
    emitConnect: (client: unknown): void => {
      for (const listener of listeners) {
        listener(client);
      }
    },
  };
}

describe('instrumentPgPool', () => {
  it('classifies SQL, samples transient lengths, times queries, and preserves callback and promise behavior', async () => {
    const state: PgState = {};
    const pool = makeFakePool();
    const redis = makeFakeRedis();
    startMetrics(redis);
    instrumentPgPool(pool as unknown as Pool);

    // Attaching twice must not register a second connect listener.
    instrumentPgPool(pool as unknown as Pool);
    expect(pool.on).toHaveBeenCalledTimes(1);

    const client = makeFakePgClient(state);
    pool.emitConnect(client);

    // The wrapped query resolves with the exact result identity.
    const selectResult = { rows: [{ xp: 5 }] };
    state.result = selectResult;
    const selectSql = 'SELECT * FROM guild_members WHERE user_id = $1';
    expect(
      await client.query(selectSql, ['123456789012345678']),
    ).toBe(selectResult);
    state.result = undefined;

    // 100 looped selects; sequence 100 samples again.
    for (let i = 0; i < 100; i += 1) {
      expect(await client.query('SELECT 1')).toEqual({ rows: [] });
    }

    // Promise rejection keeps the exact error identity.
    const pgError = new Error('deadlock detected');
    state.error = pgError;
    await expect(client.query('SELECT 1')).rejects.toBe(pgError);

    // Synchronous throws are recorded and rethrown with the same identity.
    const syncError = new Error('sync boom');
    state.syncThrow = syncError;
    let caught: unknown;
    try {
      client.query('SELECT 2');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBe(syncError);

    // A final select completes the 104-call sequence.
    expect(await client.query('SELECT NOW()')).toEqual({ rows: [] });

    // Callback form: the callback receives (null, result) and the call returns
    // undefined exactly like the pg driver.
    const insertResult = { rowCount: 1 };
    state.result = insertResult;
    const insertArgs: unknown[] = [];
    const insertReturn = client.query(
      'INSERT INTO audit_log (event) VALUES ($1)',
      ['login'],
      (...callbackArgs: unknown[]) => {
        insertArgs.push(...callbackArgs);
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(insertArgs).toEqual([null, insertResult]);
    expect(insertReturn).toBeUndefined();

    // Transactions classify as a single operation.
    await client.query('BEGIN');
    await client.query('COMMIT');

    // Remaining verbs classify individually; unknown verbs fall back to "other".
    await client.query('UPDATE guild_members SET xp = xp + 1 WHERE user_id = $1', [1]);
    await client.query('DELETE FROM audit_log WHERE event = $1', ['stale']);
    await client.query('SET search_path = public');

    // A callback-form failure still records and delivers the exact error.
    const callbackError = new Error('callback boom');
    state.error = callbackError;
    const callbackArgs: unknown[] = [];
    client.query('INSERT INTO audit_log (event) VALUES ($1)', ['bad'], (...args: unknown[]) => {
      callbackArgs.push(...args);
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(callbackArgs).toEqual([callbackError]);

    // Firing connect again must not re-wrap the same client's query.
    const wrappedQuery = client.query;
    pool.emitConnect(client);
    expect(client.query).toBe(wrappedQuery);

    await stopBotMetrics();
    const batch = parseFlushedBatch(redis);

    const expectedSelectSampledBytes =
      Buffer.byteLength(selectSql) +
        Buffer.byteLength('123456789012345678') +
      Buffer.byteLength('SELECT 1');

    const select = findSeries(batch, 'datastore.op|lane=postgres&operation=select');
    expect(select?.count).toBe(104);
    expect(select?.samples).toBe(2);
    expect(select?.sampledBytes).toBe(expectedSelectSampledBytes);
    expect(select?.bytes).toBe(expectedSelectSampledBytes);
    expect(findSeries(batch, 'datastore.latency|lane=postgres&operation=select')?.count).toBe(104);

    const insert = findSeries(batch, 'datastore.op|lane=postgres&operation=insert');
    expect(insert?.count).toBe(2);
    expect(insert?.samples).toBe(1);
    expect(insert?.sampledBytes).toBe(
      Buffer.byteLength('INSERT INTO audit_log (event) VALUES ($1)') + Buffer.byteLength('login'),
    );
    expect(findSeries(batch, 'datastore.latency|lane=postgres&operation=insert')?.count).toBe(2);

    const transaction = findSeries(batch, 'datastore.op|lane=postgres&operation=transaction');
    expect(transaction?.count).toBe(2);
    // Sampling is per operation: BEGIN (sequence 0) samples, COMMIT (sequence 1) does not.
    expect(transaction?.samples).toBe(1);

    const update = findSeries(batch, 'datastore.op|lane=postgres&operation=update');
    expect(update?.count).toBe(1);
    expect(findSeries(batch, 'datastore.latency|lane=postgres&operation=update')?.count).toBe(1);

    const del = findSeries(batch, 'datastore.op|lane=postgres&operation=delete');
    expect(del?.count).toBe(1);

    const other = findSeries(batch, 'datastore.op|lane=postgres&operation=other');
    expect(other?.count).toBe(1);

    const serialized = JSON.stringify(batch);
    expect(serialized).not.toMatch(/\d{17,20}/);
    expect(serialized).not.toContain('123456789012345678');
    expect(serialized).not.toContain('guild_members');
    expect(serialized).not.toContain('audit_log');
    expect(serialized).not.toContain('search_path');
  });
});