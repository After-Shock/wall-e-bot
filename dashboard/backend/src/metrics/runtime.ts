/**
 * API measurement runtime (measurement ledger, Task 3).
 *
 * Measurement only — no runtime optimization and no control-flow changes:
 * one bounded collector ('api') aggregates in memory at fixed cardinality
 * and flushes as one best-effort Redis EVAL per minute. Labels are
 * restricted to approved, sanitized tokens: route labels derive only from
 * Express mount/route templates (never originalUrl, path, query, params,
 * IDs, or headers), status labels carry only the status class, and request
 * bytes come only from a valid content-length header. No IDs, message
 * content, payloads, tokens, SQL text, Redis arguments, or values ever
 * reach a label or the flush payload. Every telemetry path is contained so
 * failures never escape into the application or change HTTP behavior.
 */

import type { Redis } from 'ioredis';
import {
  buildRedisFlush,
  FixedMeasurementCollector,
  type MeasurementAggregate,
  type SampledBytes,
} from '@wall-e/shared';

export const FLUSH_INTERVAL_MS = 60_000;
const OPERATION_MAX_LENGTH = 32;
const ROUTE_MAX_LENGTH = 160;
const LONG_DIGIT_RUN = /\d{17,}/;
const OPERATION_FALLBACK = 'other';

let collector: FixedMeasurementCollector | null = null;
let flushRedis: Redis | null = null;
let flushTimer: NodeJS.Timeout | null = null;
// Depth of in-flight flush EVALs: while a flush is in flight its own
// datastore operations (the flush EVAL itself) are suppressed so the
// telemetry never becomes self-referential.
let flushDepth = 0;

export function isApiMetricsEnabled(): boolean {
  return process.env.PERF_METRICS_ENABLED !== 'false';
}

function getCollector(): FixedMeasurementCollector {
  if (collector === null) {
    // Default maxSeries (256): the ledger must stay bounded.
    collector = new FixedMeasurementCollector('api');
  }
  return collector;
}

/** Gate + contain: telemetry never escapes into the application. */
function withCollector(write: (target: FixedMeasurementCollector) => void): void {
  if (!isApiMetricsEnabled()) {
    return;
  }
  try {
    write(getCollector());
  } catch {
    // A rejected label or an overflowed series must not break the hot path.
  }
}

/**
 * Normalize an operation name into the fixed, privacy-safe operation
 * grammar. Values, SQL fragments, and long digit runs collapse to "other".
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
  const lower = method.toLowerCase();
  return /^[a-z]{1,10}$/.test(lower) ? lower : 'unknown';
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
 * Normalize an Express route template. Only mount/route templates are passed
 * here (never the raw request path): long digit runs become "id", query and
 * protocol shapes cannot survive, and URL-shaped input degrades to
 * "unknown" so no scheme:// value can ever reach a label.
 */
export function sanitizeRouteTemplate(route: unknown): string {
  if (typeof route !== 'string' || route.length === 0) {
    return 'unknown';
  }
  if (route.includes('://')) {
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
  const joined = route.startsWith('/') ? `/${segments.join('/')}` : segments.join('/');
  return joined.length > ROUTE_MAX_LENGTH ? joined.slice(0, ROUTE_MAX_LENGTH) : joined;
}

/** One completed HTTP request, as measured by the API middleware. */
export interface ApiRequestRecord {
  method: string;
  route: string;
  statusCode: number;
  requestBytes: number;
  responseBytes: number;
  milliseconds: number;
}

/** Count one datastore operation with an optional sampled byte estimate. */
export function recordApiOperation(
  lane: 'redis' | 'postgres',
  operation: string,
  bytes?: SampledBytes,
): void {
  if (lane !== 'redis' && lane !== 'postgres') {
    return;
  }
  if (flushDepth > 0) {
    return;
  }
  const labels: Record<string, string> = { lane, operation: sanitizeOperation(operation) };
  withCollector((target) => {
    target.increment('datastore.op', labels);
    if (bytes !== undefined && Number.isFinite(bytes.bytes) && bytes.bytes >= 0) {
      target.addBytes('datastore.op', labels, bytes.bytes, bytes.sampled === true);
    }
  });
}

export function observeDatastoreOperation(
  lane: 'redis' | 'postgres',
  operation: string,
  milliseconds: number,
): void {
  if (lane !== 'redis' && lane !== 'postgres') {
    return;
  }
  if (flushDepth > 0) {
    return;
  }
  const labels: Record<string, string> = { lane, operation: sanitizeOperation(operation) };
  withCollector((target) => {
    target.observe('datastore.latency', labels, milliseconds);
  });
}

/**
 * Record one completed HTTP request. Labels carry the sanitized method,
 * the route template, and the status class only; bytes are the request
 * content-length plus the exact response payload bytes (unsampled — HTTP
 * byte accounting is exact, not estimated). The api.request series counts
 * requests and bytes; api.latency observes the measured duration.
 */
export function recordApiRequest(record: ApiRequestRecord): void {
  const labels: Record<string, string> = {
    method: sanitizeMethod(record.method),
    route: sanitizeRouteTemplate(record.route),
    status: sanitizeStatus(record.statusCode),
  };
  const totalBytes = record.requestBytes + record.responseBytes;
  withCollector((target) => {
    target.increment('api.request', labels);
    if (Number.isFinite(totalBytes) && totalBytes >= 0) {
      target.addBytes('api.request', labels, totalBytes, false);
    }
  });
  withCollector((target) => {
    target.observe('api.latency', labels, record.milliseconds);
  });
}

/**
 * Start the flush timer. Idempotent: a second start replaces the timer.
 * The timer is unref'd so telemetry never holds the process open. When
 * metrics are disabled the Redis handle is still remembered (so stop stays
 * symmetric) but nothing is scheduled or recorded.
 */
export function startApiMetrics(redis: Redis): void {
  flushRedis = redis;
  if (!isApiMetricsEnabled()) {
    return;
  }
  try {
    if (flushTimer !== null) {
      clearInterval(flushTimer);
    }
    flushTimer = setInterval(() => {
      void flushApiMetrics();
    }, FLUSH_INTERVAL_MS);
    flushTimer.unref?.();
  } catch {
    // Telemetry startup must never break API boot.
  }
}

/** Clear the flush timer and perform one final best-effort flush. */
export async function stopApiMetrics(): Promise<void> {
  try {
    if (flushTimer !== null) {
      clearInterval(flushTimer);
      flushTimer = null;
    }
  } catch {
    // Ignore: the final flush below is best-effort regardless.
  }
  await flushApiMetrics();
}

async function flushApiMetrics(): Promise<void> {
  if (!isApiMetricsEnabled()) {
    return;
  }
  const redis = flushRedis;
  if (redis === null) {
    return;
  }
  let batch: MeasurementAggregate[];
  try {
    batch = getCollector().drain();
  } catch {
    return;
  }
  if (batch.length === 0) {
    return;
  }
  flushDepth += 1;
  try {
    const flush = buildRedisFlush('api', new Date(), batch);
    await redis.eval(flush.script, 1, flush.key, flush.args[0], flush.args[1]);
  } catch {
    // Drop a failed batch rather than buffering without bound.
  } finally {
    flushDepth -= 1;
  }
}

export { apiMetricsMiddleware } from './middleware.js';