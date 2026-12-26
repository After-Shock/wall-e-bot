/**
 * Bot measurement runtime (measurement ledger, Task 2).
 *
 * Measurement only — no runtime optimization and no control-flow changes:
 * series aggregate in memory at fixed cardinality and flush as one
 * best-effort Redis EVAL per minute. Labels are restricted to approved,
 * sanitized tokens; IDs, message content, payloads, tokens, SQL text, and
 * Redis values never reach a label or the flush payload. Every telemetry
 * path is contained so failures never escape into the application.
 */

import type { Redis } from 'ioredis';
import type { REST } from '@discordjs/rest';
// Sourced from discord.js: Client.ws is discord.js's own WebSocketManager
// declaration, which is not the @discordjs/ws class type.
import type { WebSocketManager } from 'discord.js';
import {
  buildRedisFlush,
  FixedMeasurementCollector,
  type SampledBytes,
} from '@wall-e/shared';

/** Stages measured on the message pipeline and their sub-services. */
export type BotStage =
  | 'message.total'
  | 'message.whitelist'
  | 'message.automod'
  | 'message.leveling'
  | 'message.commands'
  | 'message.ticket'
  | 'automod.config'
  | 'automod.spam'
  | 'automod.words'
  | 'automod.links'
  | 'leveling.config'
  | 'leveling.cooldown'
  | 'leveling.xp'
  | 'leveling.levelup';

/**
 * Optional outcome marker. The edit pipeline reuses the create-path stages
 * with `outcome: 'edit'`, which lands on a separate series without widening
 * the stage grammar. The parameter is optional so the required two-argument
 * signatures stay callable.
 */
export type BotStageOutcome = 'edit';

export type OperationLane = 'redis' | 'postgres' | 'discord-rest';

export type DatastoreLane = 'redis' | 'postgres';

export type GatewayCompressionState = 'zlib-stream' | 'identify-fallback' | 'none';

const FLUSH_INTERVAL_MS = 60_000;
const OPERATION_MAX_LENGTH = 32;
const ROUTE_MAX_LENGTH = 160;
const LONG_DIGIT_RUN = /\d{17,}/;
const OPERATION_FALLBACK = 'other';

let collector: FixedMeasurementCollector | null = null;
let flushRedis: Redis | null = null;
let flushTimer: NodeJS.Timeout | null = null;
const instrumentedRests = new WeakSet<object>();

function isMetricsEnabled(): boolean {
  return process.env.PERF_METRICS_ENABLED !== 'false';
}

function getCollector(): FixedMeasurementCollector {
  if (collector === null) {
    // Default maxSeries (256): the ledger must stay bounded.
    collector = new FixedMeasurementCollector('bot');
  }
  return collector;
}

/** Gate + contain: telemetry never escapes into the application. */
function withCollector(write: (target: FixedMeasurementCollector) => void): void {
  if (!isMetricsEnabled()) {
    return;
  }
  try {
    write(getCollector());
  } catch {
    // A rejected label or an overflowed series must not break the hot path.
  }
}

function msFrom(started: bigint): number {
  return Number((process.hrtime.bigint() - started) / 1000_000n);
}

/**
 * Normalize an operation name into the fixed, privacy-safe operation grammar.
 * Values, SQL fragments, and long digit runs collapse to "other".
 */
export function sanitizeOperation(operation: string): string {
  if (typeof operation !== 'string' || operation.length === 0) {
    return OPERATION_FALLBACK;
  }
  const collapsed = operation
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (collapsed.length === 0 || LONG_DIGIT_RUN.test(collapsed)) {
    return OPERATION_FALLBACK;
  }
  return collapsed.length > OPERATION_MAX_LENGTH
    ? collapsed.slice(0, OPERATION_MAX_LENGTH)
    : collapsed;
}

export function sanitizeMethod(method: unknown): string {
  if (typeof method !== 'string') {
    return 'unknown';
  }
  // @discordjs/rest emits lowercase method strings; keep that exact grammar.
  const lower = method.toLowerCase();
  return /^[a-z]{1,10}$/.test(lower) ? lower : 'unknown';
}

/**
 * Normalize a Discord route template. Only bucket-route templates are passed
 * here (never the raw request path): segments keep Discord template braces,
 * long digit runs become "id", and query/protocol shapes cannot survive.
 */
export function sanitizeRoute(route: unknown): string {
  if (typeof route !== 'string' || route.length === 0) {
    return 'unknown';
  }
  const segments: string[] = [];
  for (const rawSegment of route.split('/')) {
    if (rawSegment.length === 0) {
      continue;
    }
    if (LONG_DIGIT_RUN.test(rawSegment)) {
      segments.push('id');
      continue;
    }
    segments.push(rawSegment.replace(/[^A-Za-z0-9:._{}$-]/g, '_'));
  }
  if (segments.length === 0) {
    return 'unknown';
  }
  const joined = `/${segments.join('/')}`;
  return joined.length > ROUTE_MAX_LENGTH ? joined.slice(0, ROUTE_MAX_LENGTH) : joined;
}

export function sanitizeStatus(status: unknown): string {
  if (typeof status === 'number' && Number.isFinite(status)) {
    if (status >= 200 && status < 300) {
      return '2xx';
    }
    if (status >= 300 && status < 400) {
      return '3xx';
    }
    if (status >= 400 && status < 500) {
      return '4xx';
    }
    if (status >= 500 && status < 600) {
      return '5xx';
    }
  }
  return 'other';
}

/**
 * Start the flush timer and REST measurement. Idempotent: a second start
 * replaces the timer and skips REST attachment. When metrics are disabled the
 * Redis handle is still remembered (so stop stays symmetric) but nothing is
 * attached, scheduled, or recorded.
 */
export function startBotMetrics(redis: Redis, rest: REST, ws: WebSocketManager): void {
  // The WebSocketManager is accepted for signature stability; the gateway
  // compression probe is pull-based through gatewayCompressionState(ws).
  void ws;
  flushRedis = redis;
  if (!isMetricsEnabled()) {
    return;
  }
  try {
    attachRestMeasurement(rest);
    if (flushTimer !== null) {
      clearInterval(flushTimer);
    }
    flushTimer = setInterval(() => {
      void flushBotMetrics();
    }, FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
  } catch {
    // Telemetry startup must never break bot boot.
  }
}

/** Clear the flush timer and perform one final best-effort flush. */
export async function stopBotMetrics(): Promise<void> {
  try {
    if (flushTimer !== null) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
  } catch {
    // Ignore: the final flush below is best-effort regardless.
  }
  await flushBotMetrics();
}

/**
 * Time one stage without changing control flow: the wrapped function's
 * resolved value and rejections pass through untouched, and early returns are
 * still recorded (try/finally).
 */
export async function measureBotStage<T>(
  stage: BotStage,
  fn: () => Promise<T>,
  outcome?: BotStageOutcome,
): Promise<T> {
  if (!isMetricsEnabled()) {
    return fn();
  }
  const started = process.hrtime.bigint();
  try {
    return await fn();
  } finally {
    observeBotStage(stage, msFrom(started), outcome);
  }
}

export function observeBotStage(
  stage: BotStage,
  milliseconds: number,
  outcome?: BotStageOutcome,
): void {
  const labels: Record<string, string> = { stage };
  if (outcome !== undefined) {
    labels.outcome = outcome;
  }
  withCollector((target) => {
    target.observe('bot.stage', labels, milliseconds);
  });
}

/** Count one datastore or REST operation with an optional sampled byte estimate. */
export function recordBotOperation(
  lane: OperationLane,
  operation: string,
  bytes?: SampledBytes,
): void {
  if (lane === 'redis' || lane === 'postgres') {
    const labels: Record<string, string> = { lane, operation: sanitizeOperation(operation) };
    withCollector((target) => {
      target.increment('datastore.op', labels);
      if (bytes !== undefined && Number.isFinite(bytes.bytes) && bytes.bytes >= 0) {
        target.addBytes('datastore.op', labels, bytes.bytes, bytes.sampled === true);
      }
    });
    return;
  }
  if (lane === 'discord-rest') {
    const labels: Record<string, string> = { operation: sanitizeOperation(operation) };
    withCollector((target) => {
      target.increment('discord.rest', labels);
    });
  }
  // Unknown lanes are ignored rather than guessed at.
}

export function observeDatastoreOperation(
  lane: DatastoreLane,
  operation: string,
  milliseconds: number,
): void {
  if (lane !== 'redis' && lane !== 'postgres') {
    return;
  }
  const labels: Record<string, string> = { lane, operation: sanitizeOperation(operation) };
  withCollector((target) => {
    target.observe('datastore.latency', labels, milliseconds);
  });
}

/**
 * Read the gateway compression state from shard runtime fields. Pure probe:
 * records nothing, logs nothing, and never reads identifiers — an unsupported
 * or malformed shape conservatively reports "none".
 */
export function gatewayCompressionState(ws: unknown): GatewayCompressionState {
  try {
    const shards = (ws as { shards?: unknown } | null | undefined)?.shards;
    let sawIdentifyFallback = false;
    for (const shard of shardValues(shards)) {
      if (shard === null || typeof shard !== 'object') {
        continue;
      }
      const fields = shard as { inflate?: unknown; useIdentifyCompress?: unknown };
      if (fields.inflate) {
        return 'zlib-stream';
      }
      if (fields.useIdentifyCompress === true) {
        sawIdentifyFallback = true;
      }
    }
    return sawIdentifyFallback ? 'identify-fallback' : 'none';
  } catch {
    return 'none';
  }
}

function* shardValues(shards: unknown): Generator<unknown, void, unknown> {
  if (shards === null || shards === undefined) {
    return;
  }
  if (shards instanceof Map) {
    yield* shards.values();
    return;
  }
  if (Array.isArray(shards)) {
    yield* shards;
    return;
  }
  const valuesCandidate = (shards as { values?: unknown }).values;
  if (typeof valuesCandidate === 'function') {
    yield* (valuesCandidate as () => Generator<unknown>).call(shards);
  }
}

async function flushBotMetrics(): Promise<void> {
  if (!isMetricsEnabled()) {
    return;
  }
  const redis = flushRedis;
  if (redis === null) {
    return;
  }
  let batch;
  try {
    batch = getCollector().drain();
  } catch {
    return;
  }
  if (batch.length === 0) {
    return;
  }
  try {
    const flush = buildRedisFlush('bot', new Date(), batch);
    await redis.eval(flush.script, 1, flush.key, flush.args[0], flush.args[1]);
  } catch {
    // Drop a failed batch rather than buffering without bound.
  }
}

interface RestResponsePayload {
  method?: unknown;
  route?: unknown;
}

interface RestResponseInfo {
  status?: unknown;
  headers?: { get?: unknown };
}

function attachRestMeasurement(rest: REST): void {
  if (instrumentedRests.has(rest as unknown as object)) {
    return;
  }
  instrumentedRests.add(rest as unknown as object);
  try {
    const target = rest as unknown as {
      on?: unknown;
      options?: { makeRequest?: unknown };
    };
    if (typeof target.on === 'function') {
      (
        target.on as (event: string, listener: (payload: unknown, response: unknown) => void) => void
      ).call(rest, 'response', onRestResponse);
    }
    const options = target.options;
    const original = options?.makeRequest;
    if (options !== undefined && typeof original === 'function') {
      options.makeRequest = wrapMakeRequest(original as (url: unknown, init?: unknown) => unknown);
    }
  } catch {
    // A missing or locked REST surface must not break boot.
  }
}

/**
 * Record one REST response. Reads only the method, the bucket-route template,
 * the status class, and the content-length header — never the raw path, the
 * request body, headers beyond content-length, or the response body.
 */
function onRestResponse(payload: unknown, response: unknown): void {
  try {
    const requestPayload = payload as RestResponsePayload | null | undefined;
    const responseInfo = response as RestResponseInfo | null | undefined;
    const labels: Record<string, string> = {
      method: sanitizeMethod(requestPayload?.method),
      route: sanitizeRoute(requestPayload?.route),
      status: sanitizeStatus(responseInfo?.status),
    };
    withCollector((target) => {
      target.increment('discord.rest', labels);
      const headers = responseInfo?.headers;
      if (headers !== undefined && typeof headers.get === 'function') {
        const contentLength = (headers.get as (name: string) => unknown).call(
          headers,
          'content-length',
        );
        if (typeof contentLength === 'string' && /^\d+$/.test(contentLength)) {
          const bytes = Number(contentLength);
          if (Number.isSafeInteger(bytes) && bytes >= 0) {
            target.addBytes('discord.rest', labels, bytes, false);
          }
        }
      }
    });
  } catch {
    // Response measurement is strictly best-effort.
  }
}

/**
 * Wrap the documented nested `rest.options.makeRequest` with hrtime timing.
 * The exact resolved value, rejection, receiver, and synchronous throws are
 * preserved; only the method label is derived from the request init.
 */
function wrapMakeRequest(
  original: (url: unknown, init?: unknown) => unknown,
): (url: unknown, init?: unknown) => unknown {
  return function wrappedMakeRequest(this: unknown, url: unknown, init?: unknown): unknown {
    const started = process.hrtime.bigint();
    const initRecord = init as { method?: unknown } | null | undefined;
    const method = sanitizeMethod(initRecord?.method);
    try {
      const result = original.call(this, url, init);
      return observeSettled(result, started, method);
    } catch (error) {
      observeRestLatency(started, method);
      throw error;
    }
  };
}

function observeSettled(result: unknown, started: bigint, method: string): unknown {
  if (result !== null && typeof result === 'object') {
    const thenable = result as PromiseLike<unknown>;
    if (typeof thenable.then === 'function') {
      return thenable.then(
        (value) => {
          observeRestLatency(started, method);
          return value;
        },
        (error: unknown) => {
          observeRestLatency(started, method);
          throw error;
        },
      );
    }
  }
  observeRestLatency(started, method);
  return result;
}

function observeRestLatency(started: bigint, method: string): void {
  withCollector((target) => {
    target.observe('discord.rest.latency', { method }, msFrom(started));
  });
}