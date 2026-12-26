/**
 * perfMetrics runtime tests (measurement ledger Task 2, Step 1).
 *
 * Exercises the real FixedMeasurementCollector through the bot runtime's
 * public API. Fakes exist only at external boundaries (Redis, REST manager,
 * WebSocketManager); batches are inspected by parsing the single EVAL flush
 * payload emitted by stopBotMetrics().
 */

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { Redis } from 'ioredis';
import type { REST } from '@discordjs/rest';
import type { WebSocketManager } from 'discord.js';
import type { MeasurementAggregate } from '@wall-e/shared';
import { logger } from '../../src/utils/logger.js';
import {
  gatewayCompressionState,
  measureBotStage,
  observeBotStage,
  observeDatastoreOperation,
  recordBotOperation,
  startBotMetrics,
  stopBotMetrics,
} from '../../src/utils/perfMetrics.js';

interface FakeRest {
  on: jest.Mock<any>;
  options: { makeRequest: jest.Mock<any> };
}

type MakeRequest = (url: string, init?: { method?: string }) => Promise<unknown>;

function makeFakeRedis(): { eval: jest.Mock<any> } {
  return { eval: jest.fn<any>() };
}

function makeFakeRest(): FakeRest {
  return { on: jest.fn<any>(), options: { makeRequest: jest.fn<any>() } };
}

function makeFakeWs(): { shards: Map<string, unknown> } {
  return { shards: new Map() };
}

function startWith(redis: { eval: jest.Mock<any> }, rest: FakeRest, ws: { shards: Map<string, unknown> }): void {
  startBotMetrics(
    redis as unknown as Redis,
    rest as unknown as REST,
    ws as unknown as WebSocketManager,
  );
}

/** Let pending microtasks/setImmediate callbacks run so swallowed rejections settle. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function parseFlushedBatch(redis: { eval: jest.Mock<any> }): MeasurementAggregate[] {
  const calls = redis.eval.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  const last = calls[calls.length - 1] as unknown as [string, number, string, string, string];
  expect(last[1]).toBe(1);
  expect(last[2]).toMatch(/^perf:v1:bot:/);
  expect(last[3]).toBeTruthy();
  return JSON.parse(last[4]) as MeasurementAggregate[];
}

function findSeries(
  batch: MeasurementAggregate[],
  key: string,
): MeasurementAggregate | undefined {
  return batch.find((series) => series.key === key);
}

interface IntervalCapture {
  timers: Array<{ unref: jest.Mock }>;
  handlers: Array<() => void>;
  delays: Array<number | undefined>;
  clearIntervalSpy: jest.Mock;
}

function captureIntervals(): IntervalCapture {
  const capture: IntervalCapture = { timers: [], handlers: [], delays: [], clearIntervalSpy: jest.fn() };
  jest.spyOn(globalThis, 'setInterval').mockImplementation((
    ((handler: () => void, ms?: number) => {
      capture.handlers.push(handler);
      capture.delays.push(ms);
      const timer = { unref: jest.fn() };
      capture.timers.push(timer);
      return timer as unknown as NodeJS.Timeout;
    }) as unknown as typeof globalThis.setInterval
  ));
  jest
    .spyOn(globalThis, 'clearInterval')
    .mockImplementation(capture.clearIntervalSpy as unknown as typeof globalThis.clearInterval);
  return capture;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('measureBotStage', () => {
  it('records the stage and preserves the exact resolved value or rejection', async () => {
    const redis = makeFakeRedis();
    startWith(redis, makeFakeRest(), makeFakeWs());

    const value = { untouched: true };
    expect(await measureBotStage('automod.words', async () => value)).toBe(value);

    const error = new Error('stage boom');
    await expect(
      measureBotStage('message.total', async () => {
        throw error;
      }),
    ).rejects.toBe(error);

    // An early return inside the wrapped function is still recorded (try/finally).
    expect(await measureBotStage('message.whitelist', async () => undefined)).toBeUndefined();

    // Edit-path outcomes land on a separate series with the same stage.
    expect(await measureBotStage('automod.links', async () => true, 'edit')).toBe(true);
    observeBotStage('automod.words', 3, 'edit');

    // Direct recording API coverage.
    observeBotStage('message.commands', 12);
    recordBotOperation('redis', 'get', { bytes: 42, sampled: true });
    recordBotOperation('redis', 'hset', { bytes: 10, sampled: false });
    recordBotOperation('postgres', 'select');
    recordBotOperation('discord-rest', 'route');
    observeDatastoreOperation('redis', 'get', 7);

    await stopBotMetrics();
    const batch = parseFlushedBatch(redis);

    const words = findSeries(batch, 'bot.stage|stage=automod.words');
    expect(words).toBeDefined();
    expect(words?.count).toBe(1);
    expect(words?.totalMs).toBeGreaterThanOrEqual(0);
    expect(words?.buckets.reduce((total, bucket) => total + bucket, 0)).toBe(1);

    const total = findSeries(batch, 'bot.stage|stage=message.total');
    expect(total?.count).toBe(1);

    const whitelist = findSeries(batch, 'bot.stage|stage=message.whitelist');
    expect(whitelist?.count).toBe(1);

    const editedLinks = findSeries(batch, 'bot.stage|outcome=edit&stage=automod.links');
    expect(editedLinks?.count).toBe(1);

    const editedWords = findSeries(batch, 'bot.stage|outcome=edit&stage=automod.words');
    expect(editedWords?.count).toBe(1);
    expect(editedWords?.totalMs).toBe(3);

    const commands = findSeries(batch, 'bot.stage|stage=message.commands');
    expect(commands?.count).toBe(1);
    expect(commands?.totalMs).toBe(12);

    const redisGet = findSeries(batch, 'datastore.op|lane=redis&operation=get');
    expect(redisGet?.count).toBe(1);
    expect(redisGet?.bytes).toBe(42);
    expect(redisGet?.sampledBytes).toBe(42);
    expect(redisGet?.samples).toBe(1);

    const redisHset = findSeries(batch, 'datastore.op|lane=redis&operation=hset');
    expect(redisHset?.count).toBe(1);
    expect(redisHset?.bytes).toBe(10);
    expect(redisHset?.sampledBytes).toBe(0);
    expect(redisHset?.samples).toBe(0);

    const pgSelect = findSeries(batch, 'datastore.op|lane=postgres&operation=select');
    expect(pgSelect?.count).toBe(1);

    const restRoute = findSeries(batch, 'discord.rest|operation=route');
    expect(restRoute?.count).toBe(1);

    const redisLatency = findSeries(batch, 'datastore.latency|lane=redis&operation=get');
    expect(redisLatency?.count).toBe(1);
    expect(redisLatency?.totalMs).toBe(7);
  });

  it('never lets an unsupported lane or malformed input escape', () => {
    expect(() => recordBotOperation('mysql' as never, 'select')).not.toThrow();
    expect(() => observeDatastoreOperation('mysql' as never, 'select', 5)).not.toThrow();
    expect(() => observeBotStage('' as never, Number.NaN)).not.toThrow();
    expect(() => observeBotStage('message.total', -1)).not.toThrow();
  });
});

describe('flush lifecycle', () => {
  it('swallows Redis flush failures, unrefs the interval, and cleans up on stop', async () => {
    const capture = captureIntervals();
    const redis = { eval: jest.fn<any>().mockRejectedValue(new Error('redis unavailable')) };
    startWith(redis, makeFakeRest(), makeFakeWs());

    expect(capture.timers.length).toBe(1);
    expect(capture.delays[0]).toBe(60_000);
    expect(capture.timers[0]?.unref).toHaveBeenCalled();

    observeBotStage('message.total', 5);
    capture.handlers[0]?.();
    await settle();
    expect(redis.eval).toHaveBeenCalledTimes(1);

    // Stop flushes once more (empty batch -> no second EVAL) and clears the timer.
    await expect(stopBotMetrics()).resolves.toBeUndefined();
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(capture.clearIntervalSpy).toHaveBeenCalledWith(capture.timers[0]);
  });

  it('skips the EVAL entirely when the drained batch is empty', async () => {
    const redis = makeFakeRedis();
    startWith(redis, makeFakeRest(), makeFakeWs());
    await stopBotMetrics();
    expect(redis.eval).not.toHaveBeenCalled();
  });
});

describe('Discord REST measurement', () => {
  it('records only method, bucket route template, status class, and content-length', async () => {
    const redis = makeFakeRedis();
    const rest = makeFakeRest();
    startWith(redis, rest, makeFakeWs());

    expect(rest.on).toHaveBeenCalledWith('response', expect.any(Function));
    const listener = rest.on.mock.calls[0]?.[1] as
      | ((payload: unknown, response: unknown) => void)
      | undefined;
    expect(listener).toBeInstanceOf(Function);

    const poison = (name: string): never => {
      throw new Error(`${name} must never be read`);
    };
    const payloadWithPoisonedFields = {
      method: 'post',
      route: '/channels/:id/messages/:id',
      retries: 0,
      get path(): string {
        return poison('raw path');
      },
      get data(): unknown {
        return poison('request body');
      },
      get options(): unknown {
        return poison('request options');
      },
    };

    listener?.(
      payloadWithPoisonedFields,
      { status: 204, headers: { get: (name: string) => (name === 'content-length' ? '42' : null) } },
    );
    listener?.(
      {
        method: 'get',
        path: '/channels/123456789012345678/messages/987654321098765432',
        route: '/guilds/:id/members/:id',
        options: { headers: { authorization: 'Bot SUPER-SECRET-TOKEN' } },
        data: { content: 'private message payload' },
        retries: 0,
      },
      { status: 404, headers: { get: () => null } },
    );

    await stopBotMetrics();
    const batch = parseFlushedBatch(redis);

    const created = findSeries(batch, 'discord.rest|method=post&route=/channels/:id/messages/:id&status=2xx');
    expect(created?.count).toBe(1);
    expect(created?.bytes).toBe(42);

    const notFound = findSeries(batch, 'discord.rest|method=get&route=/guilds/:id/members/:id&status=4xx');
    expect(notFound?.count).toBe(1);
    expect(notFound?.bytes).toBe(0);

    const serialized = JSON.stringify(batch);
    expect(serialized).not.toMatch(/\d{17,20}/);
    expect(serialized).not.toContain('123456789012345678');
    expect(serialized).not.toContain('987654321098765432');
    expect(serialized).not.toContain('SUPER-SECRET-TOKEN');
    expect(serialized).not.toContain('private message payload');
  });

  it('times makeRequest while preserving the exact value, rejection, receiver, and single attachment', async () => {
    const redis = makeFakeRedis();
    const rest = makeFakeRest();
    const original = rest.options.makeRequest;
    startWith(redis, rest, makeFakeWs());

    const wrapped = rest.options.makeRequest;
    expect(wrapped).not.toBe(original);
    expect(rest.on).toHaveBeenCalledTimes(1);
    const call = wrapped as unknown as MakeRequest;

    const value = { ok: true };
    original.mockResolvedValue(value);
    expect(
      await call('https://discord.com/api/v10/channels/1/messages', { method: 'post' }),
    ).toBe(value);

    const networkError = new Error('network down');
    original.mockRejectedValueOnce(networkError);
    await expect(call('https://discord.com/api/v10/gateway/bot', {})).rejects.toBe(networkError);

    const syncError = new Error('sync boom');
    original.mockImplementationOnce(() => {
      throw syncError;
    });
    expect(() => call('https://discord.com/api/v10/users/@me', undefined)).toThrow(syncError);

    // The receiver (this) is preserved through the wrapper.
    const sentinel = { receiver: true };
    original.mockResolvedValueOnce('fourth');
    await (call as unknown as (...args: unknown[]) => Promise<unknown>).call(
      sentinel,
      'https://discord.com/api/v10/gateway/bot',
      { method: 'get' },
    );
    const contexts = original.mock.contexts;
    expect(contexts[contexts.length - 1]).toBe(sentinel);

    // A second start must not re-wrap makeRequest or re-attach the listener.
    startWith(redis, rest, makeFakeWs());
    expect(rest.options.makeRequest).toBe(wrapped);
    expect(rest.on).toHaveBeenCalledTimes(1);

    await stopBotMetrics();
    const batch = parseFlushedBatch(redis);
    expect(findSeries(batch, 'discord.rest.latency|method=post')?.count).toBe(1);
    expect(findSeries(batch, 'discord.rest.latency|method=get')?.count).toBe(1);
    expect(findSeries(batch, 'discord.rest.latency|method=unknown')?.count).toBe(2);
  });
});

describe('gatewayCompressionState', () => {
  it('reports the tri-state from fake shard fields without logging identifiers', () => {
    // The setup-file factory mock does not apply under jest's ESM runtime, so
    // spy on the logger directly (repo convention); afterEach restores spies.
    const infoSpy = jest.spyOn(logger, 'info');
    const warnSpy = jest.spyOn(logger, 'warn');
    const errorSpy = jest.spyOn(logger, 'error');
    const debugSpy = jest.spyOn(logger, 'debug');

    expect(gatewayCompressionState({ shards: new Map([['0', { inflate: {} }]]) })).toBe('zlib-stream');
    expect(
      gatewayCompressionState({ shards: new Map([['0', { inflate: null, useIdentifyCompress: true }]]) }),
    ).toBe('identify-fallback');
    expect(
      gatewayCompressionState({ shards: new Map([['0', { inflate: null, useIdentifyCompress: false }]]) }),
    ).toBe('none');
    expect(
      gatewayCompressionState({
        shards: new Map([
          ['0', { inflate: null, useIdentifyCompress: true }],
          ['1', { inflate: { stream: true } }],
        ]),
      }),
    ).toBe('zlib-stream');
    expect(gatewayCompressionState({ shards: [{ inflate: null, useIdentifyCompress: true }] })).toBe(
      'identify-fallback',
    );
    expect(gatewayCompressionState({ shards: new Map() })).toBe('none');
    expect(gatewayCompressionState({})).toBe('none');
    expect(gatewayCompressionState(null)).toBe('none');
    expect(gatewayCompressionState(undefined)).toBe('none');

    gatewayCompressionState({
      shards: new Map([
        [
          '123456789012345678',
          { id: '123456789012345678', guild_id: '987654321098765432', inflate: null, useIdentifyCompress: true },
        ],
      ]),
    });
    expect(infoSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(debugSpy).not.toHaveBeenCalled();
  });
});

describe('PERF_METRICS_ENABLED=false', () => {
  it('records nothing, attaches nothing, and keeps behavior intact', async () => {
    const previous = process.env.PERF_METRICS_ENABLED;
    process.env.PERF_METRICS_ENABLED = 'false';
    try {
      const capture = captureIntervals();
      const redis = makeFakeRedis();
      const rest = makeFakeRest();
      const originalMakeRequest = rest.options.makeRequest;
      startWith(redis, rest, makeFakeWs());

      expect(capture.timers.length).toBe(0);
      expect(rest.on).not.toHaveBeenCalled();
      expect(rest.options.makeRequest).toBe(originalMakeRequest);

      const value = 'untimed';
      expect(await measureBotStage('message.total', async () => value)).toBe(value);
      const error = new Error('still rejects');
      await expect(
        measureBotStage('message.leveling', async () => {
          throw error;
        }),
      ).rejects.toBe(error);
      observeBotStage('message.commands', 3);
      recordBotOperation('redis', 'get', { bytes: 5, sampled: true });
      observeDatastoreOperation('redis', 'get', 3);

      // The pure gateway probe still answers truthfully while disabled.
      expect(gatewayCompressionState({ shards: new Map([['0', { inflate: {} }]]) })).toBe('zlib-stream');

      // Re-enable, then stop: any recording that leaked while disabled would
      // now flush to Redis and fail the assertion below.
      delete process.env.PERF_METRICS_ENABLED;
      await stopBotMetrics();
      expect(redis.eval).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) {
        delete process.env.PERF_METRICS_ENABLED;
      } else {
        process.env.PERF_METRICS_ENABLED = previous;
      }
    }
  });
});

describe('label privacy', () => {
  it('never lets a 17-20 digit ID or payload fragment reach a label', async () => {
    const redis = makeFakeRedis();
    const rest = makeFakeRest();
    const original = rest.options.makeRequest;
    startWith(redis, rest, makeFakeWs());

    // Poisoned stage (runtime cast past the closed union) and poisoned operation strings.
    expect(await measureBotStage('stage 123456789012345678' as never, async () => 'v')).toBe('v');
    recordBotOperation('redis', 'get 123456789012345678', { bytes: 7, sampled: true });
    recordBotOperation('postgres', 'select guild_members 987654321098765432');
    observeDatastoreOperation('redis', 'set 123456789012345678', 4);

    // REST response event with a poisoned raw path and body.
    const listener = rest.on.mock.calls[0]?.[1] as ((payload: unknown, response: unknown) => void) | undefined;
    listener?.(
      {
        method: 'post',
        path: '/channels/123456789012345678/messages/987654321098765432',
        route: '/channels/:id/messages/:id',
        data: { content: 'top-secret payload', token: 'ANOTHER-SECRET' },
        options: {},
        retries: 0,
      },
      { status: 200, headers: { get: () => null } },
    );

    // makeRequest with a poisoned URL: only the sanitized method may be labeled.
    original.mockResolvedValue('done');
    await (rest.options.makeRequest as unknown as MakeRequest)(
      'https://discord.com/api/v10/channels/123456789012345678/messages/987654321098765432',
      { method: 'post' },
    );

    await stopBotMetrics();
    const batch = parseFlushedBatch(redis);
    expect(batch.length).toBeGreaterThan(0);

    // The poisoned redis operation collapses to the fixed "other" grammar.
    expect(findSeries(batch, 'datastore.op|lane=redis&operation=other')?.count).toBe(1);

    const serialized = JSON.stringify(batch);
    expect(serialized).not.toMatch(/\d{17,20}/);
    expect(serialized).not.toContain('123456789012345678');
    expect(serialized).not.toContain('987654321098765432');
    expect(serialized).not.toContain('top-secret payload');
    expect(serialized).not.toContain('ANOTHER-SECRET');
    expect(serialized).not.toContain('guild_members');
  });
});