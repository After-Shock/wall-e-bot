/**
 * Privacy-safe measurement aggregation core.
 *
 * Pure in-memory aggregation of fixed-cardinality counters and fixed-bucket
 * latency histograms for the wire/runtime optimization baseline. Privacy is
 * structural, not conventional: the API only accepts metric names and labels
 * from a strict allowlist, rejects anything that could carry a raw Discord ID,
 * URL, query string, token, or payload fragment, and never stores or emits
 * request/response content. No Redis/Discord/Express dependencies live here.
 */

/** Latency bucket upper bounds in milliseconds; values above the last bound land in a +Inf bucket. */
export const LATENCY_BUCKETS_MS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000] as const;

/** The only label keys measurement may carry. Anything else is rejected at the call boundary. */
export const ALLOWED_LABEL_KEYS: ReadonlySet<string> = new Set([
  'stage',
  'method',
  'route',
  'status',
  'operation',
  'lane',
  'outcome',
]);

/** Eight-day retention for hourly measurement hashes. */
export const METRIC_WINDOW_TTL_SECONDS = 8 * 24 * 60 * 60;

export type MetricComponent = 'bot' | 'api';

/** One drained series: a stable key plus accumulated numeric state. */
export interface MeasurementAggregate {
  key: string;
  count: number;
  bytes: number;
  sampledBytes: number;
  samples: number;
  totalMs: number;
  buckets: number[];
}

/** A transient byte estimate; only sampled observations contribute to sampledBytes. */
export interface SampledBytes {
  bytes: number;
  sampled: boolean;
}

const MAX_LABEL_VALUE_LENGTH = 160;
const MAX_METRIC_NAME_LENGTH = 160;
const MAX_SERIES_KEY_LENGTH = 2048;
const DEFAULT_MAX_SERIES = 256;
const DEFAULT_SAMPLE_EVERY = 100;
const DROPPED_SERIES_KEY = '__dropped__';
const BUCKET_COUNT = LATENCY_BUCKETS_MS.length + 1;
// A single observation longer than one day is a stuck timer, not a latency.
const MAX_OBSERVED_DURATION_MS = 24 * 60 * 60 * 1000;
// Accumulators must stay integers-safe so drained values flush losslessly.
const MAX_ACCUMULATED_VALUE = Number.MAX_SAFE_INTEGER;
// One default-budget drain (maxSeries) plus the __dropped__ series is the
// largest batch a single collector can produce.
const MAX_FLUSH_BATCH = DEFAULT_MAX_SERIES + 1;

// C0 and C1 control characters plus DEL: never legitimate in a label. Checked
// with charCodeAt rather than a regex literal so the no-control-regex lint
// rule stays enabled and the check stays complete.
function containsControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1F || (code >= 0x7F && code <= 0x9F)) {
      return true;
    }
  }
  return false;
}
// URL-shaped: a scheme:// prefix anywhere, or a protocol-relative "//" prefix.
const URL_SHAPED_PATTERN = /(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|^\/\/)/;
// Runs of 17+ digits: Discord snowflake width (17-20) and beyond. A bare
// 16-digit run is not snowflake width and stays allowed.
const LONG_DIGIT_RUN_PATTERN = /\d{17,}/;
// Metric names are dotted identifiers; the pattern excludes separators,
// control characters, "?", ":", and slashes by construction.
const METRIC_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)*$/;
// The characters that give a series key its grammar (name|key=value&key=value).
// A label value containing any of them could split into, or collide with, a
// different series, so they are rejected at the value boundary.
const SERIES_KEY_SEPARATOR_PATTERN = /[&|=]/;

/**
 * Validate one label value. Shared by the recording boundary
 * (assertSafeMetricLabel) and the flush boundary series-key parser, so a value
 * that is safe to record is also safe to re-parse from a flushed key.
 *
 * Throws without ever echoing the rejected value into the error message.
 */
function assertSafeLabelValue(key: string, value: string): void {
  if (typeof value !== 'string') {
    throw new TypeError('metric label value must be a string');
  }
  if (value.length === 0) {
    throw new RangeError(`metric label "${key}" value must not be empty`);
  }
  if (containsControlCharacter(value)) {
    throw new RangeError(`metric label "${key}" value contains control characters`);
  }
  if (value.length > MAX_LABEL_VALUE_LENGTH) {
    throw new RangeError(`metric label "${key}" value exceeds ${MAX_LABEL_VALUE_LENGTH} characters`);
  }
  if (SERIES_KEY_SEPARATOR_PATTERN.test(value)) {
    throw new RangeError(`metric label "${key}" value contains a series key separator`);
  }
  if (value.includes('?')) {
    throw new RangeError(`metric label "${key}" value contains a query string`);
  }
  if (URL_SHAPED_PATTERN.test(value)) {
    throw new RangeError(`metric label "${key}" value is URL-shaped`);
  }
  if (LONG_DIGIT_RUN_PATTERN.test(value)) {
    throw new RangeError(`metric label "${key}" value contains a long digit run`);
  }
}

/**
 * Validate one label key/value pair against the privacy allowlist.
 *
 * Throws without ever echoing the rejected value (or an unknown key) into the
 * error message, so validation failures cannot leak identifiers into logs.
 */
export function assertSafeMetricLabel(key: string, value: string): void {
  if (typeof key !== 'string') {
    throw new TypeError('metric label key must be a string');
  }
  if (!ALLOWED_LABEL_KEYS.has(key)) {
    throw new TypeError('metric label key is not in the approved allowlist');
  }
  assertSafeLabelValue(key, value);
}

function assertSafeMetricName(name: string): void {
  if (typeof name !== 'string') {
    throw new TypeError('metric name must be a string');
  }
  if (
    name.length === 0 ||
    name.length > MAX_METRIC_NAME_LENGTH ||
    !METRIC_NAME_PATTERN.test(name) ||
    LONG_DIGIT_RUN_PATTERN.test(name)
  ) {
    throw new TypeError('metric name must be a dot-separated identifier without long digit runs');
  }
}

function assertNonNegativeFiniteNumber(
  value: number,
  field: string,
  max: number = MAX_ACCUMULATED_VALUE,
): void {
  if (typeof value !== 'number') {
    throw new TypeError(`${field} must be a number`);
  }
  if (!Number.isFinite(value)) {
    throw new RangeError(`${field} must be finite`);
  }
  if (value < 0) {
    throw new RangeError(`${field} must not be negative`);
  }
  if (value > max) {
    throw new RangeError(`${field} must not exceed ${max}`);
  }
}

/**
 * Guard one accumulator update. Callers compute the candidate total, pass it
 * here, and only then write it back, so a rejected addition never leaves a
 * partially mutated series behind. A freshly created series (all-zero state)
 * can never trip this guard because every input is already capped.
 */
function assertAccumulatedValue(total: number, field: string): void {
  if (total > MAX_ACCUMULATED_VALUE) {
    throw new RangeError(`${field} accumulation must not exceed ${MAX_ACCUMULATED_VALUE}`);
  }
}

/**
 * Build the stable series key for a name/label pair.
 *
 * Label keys are sorted so the key depends only on the set of pairs, never on
 * insertion order: the same observation always lands in the same series and
 * produces byte-identical flush payloads.
 */
function buildSeriesKey(name: string, labels: Record<string, string>): string {
  assertSafeMetricName(name);
  if (labels === null || typeof labels !== 'object') {
    throw new TypeError('labels must be an object');
  }
  const keys = Object.keys(labels).sort();
  for (const key of keys) {
    assertSafeMetricLabel(key, labels[key] as string);
  }
  if (keys.length === 0) {
    return name;
  }
  return `${name}|${keys.map((key) => `${key}=${labels[key]}`).join('&')}`;
}

/** First bucket whose upper bound is >= the duration; the last index is the +Inf bucket. */
function bucketIndexFor(milliseconds: number): number {
  for (let i = 0; i < LATENCY_BUCKETS_MS.length; i += 1) {
    if (milliseconds <= LATENCY_BUCKETS_MS[i]) {
      return i;
    }
  }
  return LATENCY_BUCKETS_MS.length;
}

function emptyBuckets(): number[] {
  return new Array<number>(BUCKET_COUNT).fill(0);
}

interface SeriesState {
  count: number;
  bytes: number;
  sampledBytes: number;
  samples: number;
  totalMs: number;
  buckets: number[];
}

/**
 * Fixed-cardinality, fixed-bucket measurement collector.
 *
 * The series map is bounded by `maxSeries`; overflow never retains the
 * rejected labels and instead increments one internal dropped-series counter,
 * which surfaces in `drain()` under the fixed key `__dropped__`. Invalid names,
 * labels, numbers, and durations throw and leave aggregates untouched. Durations
 * are capped at one day and every accumulator at Number.MAX_SAFE_INTEGER; each
 * update is computed and guarded before it is written, so a rejected addition
 * never partially mutates a series.
 */
export class FixedMeasurementCollector {
  private readonly series = new Map<string, SeriesState>();
  private readonly maxSeries: number;
  private droppedSeriesCount = 0;

  constructor(component: MetricComponent, options?: { maxSeries?: number }) {
    if (component !== 'bot' && component !== 'api') {
      throw new TypeError('component must be "bot" or "api"');
    }
    const maxSeries = options?.maxSeries ?? DEFAULT_MAX_SERIES;
    if (typeof maxSeries !== 'number') {
      throw new TypeError('maxSeries must be a number');
    }
    if (!Number.isInteger(maxSeries) || maxSeries < 1) {
      throw new RangeError('maxSeries must be a positive integer');
    }
    this.maxSeries = maxSeries;
  }

  /** Record `by` events (default 1) for one series. */
  increment(name: string, labels: Record<string, string>, by: number = 1): void {
    const key = buildSeriesKey(name, labels);
    assertNonNegativeFiniteNumber(by, 'increment amount');
    const state = this.ensureSeries(key);
    if (state !== null) {
      const count = state.count + by;
      assertAccumulatedValue(count, 'increment amount');
      state.count = count;
    }
  }

  /**
   * Record a byte estimate for one series. Non-sampled estimates contribute
   * to `bytes` only; sampled estimates also contribute to `sampledBytes` and
   * increment `samples` so runtimes can extrapolate totals from a subset.
   */
  addBytes(name: string, labels: Record<string, string>, bytes: number, sampled: boolean = false): void {
    const key = buildSeriesKey(name, labels);
    assertNonNegativeFiniteNumber(bytes, 'bytes');
    const state = this.ensureSeries(key);
    if (state === null) {
      return;
    }
    const nextBytes = state.bytes + bytes;
    const nextSampledBytes = sampled ? state.sampledBytes + bytes : state.sampledBytes;
    const nextSamples = sampled ? state.samples + 1 : state.samples;
    assertAccumulatedValue(nextBytes, 'bytes');
    assertAccumulatedValue(nextSampledBytes, 'sampled bytes');
    assertAccumulatedValue(nextSamples, 'samples');
    state.bytes = nextBytes;
    state.sampledBytes = nextSampledBytes;
    state.samples = nextSamples;
  }

  /** Record one latency observation in milliseconds. */
  observe(name: string, labels: Record<string, string>, milliseconds: number): void {
    const key = buildSeriesKey(name, labels);
    assertNonNegativeFiniteNumber(milliseconds, 'milliseconds', MAX_OBSERVED_DURATION_MS);
    const state = this.ensureSeries(key);
    if (state === null) {
      return;
    }
    const index = bucketIndexFor(milliseconds);
    const count = state.count + 1;
    const totalMs = state.totalMs + milliseconds;
    const bucket = state.buckets[index] + 1;
    assertAccumulatedValue(count, 'count');
    assertAccumulatedValue(totalMs, 'total milliseconds');
    assertAccumulatedValue(bucket, 'bucket counts');
    state.count = count;
    state.totalMs = totalMs;
    state.buckets[index] = bucket;
  }

  /** Return every aggregate sorted by key, then clear all collector state. */
  drain(): MeasurementAggregate[] {
    const aggregates: MeasurementAggregate[] = [];
    for (const [key, state] of this.series) {
      aggregates.push({
        key,
        count: state.count,
        bytes: state.bytes,
        sampledBytes: state.sampledBytes,
        samples: state.samples,
        totalMs: state.totalMs,
        buckets: [...state.buckets],
      });
    }
    if (this.droppedSeriesCount > 0) {
      aggregates.push({
        key: DROPPED_SERIES_KEY,
        count: this.droppedSeriesCount,
        bytes: 0,
        sampledBytes: 0,
        samples: 0,
        totalMs: 0,
        buckets: emptyBuckets(),
      });
      this.droppedSeriesCount = 0;
    }
    this.series.clear();
    aggregates.sort((a, b) => {
      if (a.key < b.key) return -1;
      if (a.key > b.key) return 1;
      return 0;
    });
    return aggregates;
  }

  /** Get or create a series; on overflow count the drop and return null without retaining labels. */
  private ensureSeries(key: string): SeriesState | null {
    const existing = this.series.get(key);
    if (existing !== undefined) {
      return existing;
    }
    if (this.series.size >= this.maxSeries) {
      this.droppedSeriesCount += 1;
      return null;
    }
    const created: SeriesState = {
      count: 0,
      bytes: 0,
      sampledBytes: 0,
      samples: 0,
      totalMs: 0,
      buckets: emptyBuckets(),
    };
    this.series.set(key, created);
    return created;
  }
}

/** True on the first call (sequence 0) and every `every`-th call thereafter. */
export function shouldSample(sequence: number, every: number = DEFAULT_SAMPLE_EVERY): boolean {
  if (typeof sequence !== 'number') {
    throw new TypeError('sequence must be a number');
  }
  if (!Number.isInteger(sequence) || sequence < 0) {
    throw new RangeError('sequence must be a non-negative integer');
  }
  if (typeof every !== 'number') {
    throw new TypeError('every must be a number');
  }
  if (!Number.isInteger(every) || every < 1) {
    throw new RangeError('every must be a positive integer');
  }
  return sequence % every === 0;
}

// One EVAL per flush: HINCRBYFLOAT every non-zero numeric field of every
// series into the hourly hash, then refresh the eight-day TTL. Zero-valued
// fields and buckets are skipped so idle series never create Redis fields.
// KEYS[1] is the hash key, ARGV[1] the TTL in seconds, ARGV[2] the JSON-encoded
// batch.
const REDIS_FLUSH_SCRIPT = `local key = KEYS[1]
local ttl = tonumber(ARGV[1])
local batch = cjson.decode(ARGV[2])
local flushed = 0
for i = 1, #batch do
  local s = batch[i]
  if s.count ~= 0 then
    redis.call('HINCRBYFLOAT', key, s.key .. ':count', s.count)
  end
  if s.bytes ~= 0 then
    redis.call('HINCRBYFLOAT', key, s.key .. ':bytes', s.bytes)
  end
  if s.sampledBytes ~= 0 then
    redis.call('HINCRBYFLOAT', key, s.key .. ':sampled_bytes', s.sampledBytes)
  end
  if s.samples ~= 0 then
    redis.call('HINCRBYFLOAT', key, s.key .. ':samples', s.samples)
  end
  if s.totalMs ~= 0 then
    redis.call('HINCRBYFLOAT', key, s.key .. ':total_ms', s.totalMs)
  end
  for j = 0, #s.buckets - 1 do
    if s.buckets[j + 1] ~= 0 then
      redis.call('HINCRBYFLOAT', key, s.key .. ':bucket:' .. j, s.buckets[j + 1])
    end
  end
  flushed = flushed + 1
end
redis.call('EXPIRE', key, ttl)
return flushed`;

/**
 * Parse and validate a series key at the flush boundary.
 *
 * Keys reaching Redis come from drain() or from a hand-crafted aggregate, so
 * this re-derives the grammar the collector enforces instead of trusting the
 * string: the key must be the fixed __dropped__ series, or a valid metric
 * name, optionally followed by a canonical label section whose keys are
 * allowlisted, unambiguous (no duplicate keys), and whose values pass the same
 * checks as the recording boundary. The former whole-string control-character,
 * query-string, URL-shape, and long-digit-run checks are subsumed by that
 * parse. Throws without echoing a rejected key into the error message.
 */
function assertSafeFlushSeriesKey(key: string): void {
  if (typeof key !== 'string') {
    throw new TypeError('series key must be a string');
  }
  if (key.length === 0) {
    throw new RangeError('series key must not be empty');
  }
  if (key.length > MAX_SERIES_KEY_LENGTH) {
    throw new RangeError('series key exceeds the length cap');
  }
  if (key === DROPPED_SERIES_KEY) {
    return;
  }
  const separator = key.indexOf('|');
  if (separator === -1) {
    assertSafeMetricName(key);
    return;
  }
  assertSafeMetricName(key.slice(0, separator));
  const labelSection = key.slice(separator + 1);
  if (labelSection.length === 0) {
    throw new RangeError('series key label section is malformed');
  }
  const seenLabelKeys = new Set<string>();
  for (const pair of labelSection.split('&')) {
    const assignment = pair.indexOf('=');
    if (assignment === -1) {
      throw new RangeError('series key label pair is malformed');
    }
    const labelKey = pair.slice(0, assignment);
    const value = pair.slice(assignment + 1);
    if (!ALLOWED_LABEL_KEYS.has(labelKey)) {
      throw new RangeError('series key label key is not in the approved allowlist');
    }
    if (seenLabelKeys.has(labelKey)) {
      throw new RangeError('series key carries a duplicate label key');
    }
    assertSafeLabelValue(labelKey, value);
    seenLabelKeys.add(labelKey);
  }
}

function assertSafeAggregateForFlush(aggregate: MeasurementAggregate): void {
  assertSafeFlushSeriesKey(aggregate.key);
  const numericFields: Array<[string, number]> = [
    ['count', aggregate.count],
    ['bytes', aggregate.bytes],
    ['sampledBytes', aggregate.sampledBytes],
    ['samples', aggregate.samples],
    ['totalMs', aggregate.totalMs],
  ];
  for (const [field, value] of numericFields) {
    assertNonNegativeFiniteNumber(value, `aggregate ${field}`);
  }
  if (!Array.isArray(aggregate.buckets)) {
    throw new TypeError('aggregate buckets must be an array');
  }
  if (aggregate.buckets.length !== BUCKET_COUNT) {
    throw new RangeError(`aggregate buckets must have exactly ${BUCKET_COUNT} entries`);
  }
  for (const count of aggregate.buckets) {
    assertNonNegativeFiniteNumber(count, 'aggregate bucket counts');
  }
}

/**
 * Encode one bounded Redis flush batch: the hourly UTC hash key, a single Lua
 * script, and two string arguments (TTL seconds, JSON payload).
 *
 * The payload is re-validated at this boundary — series keys are re-parsed
 * against the collector grammar and buckets must be exactly the fixed ladder —
 * and serialized field-by-field, so hand-crafted aggregates can smuggle neither
 * raw IDs, malformed keys, nor extra properties into Redis.
 */
export function buildRedisFlush(
  component: MetricComponent,
  at: Date,
  batch: MeasurementAggregate[],
): { key: string; script: string; args: [string, string] } {
  if (component !== 'bot' && component !== 'api') {
    throw new TypeError('component must be "bot" or "api"');
  }
  if (!(at instanceof Date)) {
    throw new TypeError('at must be a Date');
  }
  if (Number.isNaN(at.getTime())) {
    throw new RangeError('at must be a valid Date');
  }
  if (!Array.isArray(batch)) {
    throw new TypeError('batch must be an array');
  }
  if (batch.length > MAX_FLUSH_BATCH) {
    throw new RangeError(`batch must not exceed ${MAX_FLUSH_BATCH} aggregates`);
  }

  const year = String(at.getUTCFullYear()).padStart(4, '0');
  const month = String(at.getUTCMonth() + 1).padStart(2, '0');
  const day = String(at.getUTCDate()).padStart(2, '0');
  const hour = String(at.getUTCHours()).padStart(2, '0');

  const sanitized = batch.map((aggregate) => {
    assertSafeAggregateForFlush(aggregate);
    return {
      key: aggregate.key,
      count: aggregate.count,
      bytes: aggregate.bytes,
      sampledBytes: aggregate.sampledBytes,
      samples: aggregate.samples,
      totalMs: aggregate.totalMs,
      buckets: aggregate.buckets,
    };
  });

  return {
    key: `perf:v1:${component}:${year}${month}${day}${hour}`,
    script: REDIS_FLUSH_SCRIPT,
    args: [String(METRIC_WINDOW_TTL_SECONDS), JSON.stringify(sanitized)],
  };
}