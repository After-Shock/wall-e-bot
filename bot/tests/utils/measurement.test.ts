import { describe, expect, it } from '@jest/globals';
import {
  ALLOWED_LABEL_KEYS,
  assertSafeMetricLabel,
  buildRedisFlush,
  FixedMeasurementCollector,
  LATENCY_BUCKETS_MS,
  METRIC_WINDOW_TTL_SECONDS,
  shouldSample,
  type MeasurementAggregate,
  type SampledBytes,
} from '@wall-e/shared';

const EMPTY_BUCKETS = () => Array.from({ length: LATENCY_BUCKETS_MS.length + 1 }, () => 0);

describe('measurement constants', () => {
  it('exposes the fixed latency bucket ladder', () => {
    expect(LATENCY_BUCKETS_MS).toEqual([1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]);
  });

  it('exposes exactly the seven approved label keys', () => {
    expect([...ALLOWED_LABEL_KEYS].sort()).toEqual([
      'lane',
      'method',
      'operation',
      'outcome',
      'route',
      'stage',
      'status',
    ]);
  });

  it('keeps the retention window at eight days', () => {
    expect(METRIC_WINDOW_TTL_SECONDS).toBe(8 * 24 * 60 * 60);
  });
});

describe('assertSafeMetricLabel', () => {
  it('accepts safe values for every approved key', () => {
    expect(() => assertSafeMetricLabel('stage', 'automod.words')).not.toThrow();
    expect(() => assertSafeMetricLabel('method', 'GET')).not.toThrow();
    expect(() => assertSafeMetricLabel('route', '/api/guilds/:guildId/config')).not.toThrow();
    expect(() => assertSafeMetricLabel('status', '2xx')).not.toThrow();
    expect(() => assertSafeMetricLabel('operation', 'hgetall')).not.toThrow();
    expect(() => assertSafeMetricLabel('lane', 'redis')).not.toThrow();
    expect(() => assertSafeMetricLabel('outcome', 'edit')).not.toThrow();
  });

  it('rejects keys outside the allowlist', () => {
    expect(() => assertSafeMetricLabel('guildId', 'anything')).toThrow(TypeError);
    expect(() => assertSafeMetricLabel('userId', 'anything')).toThrow(TypeError);
    expect(() => assertSafeMetricLabel('', 'anything')).toThrow(TypeError);
    expect(() => assertSafeMetricLabel('Stage', 'anything')).toThrow(TypeError);
  });

  it('rejects control characters', () => {
    expect(() => assertSafeMetricLabel('stage', 'ok\u0000')).toThrow(RangeError);
    expect(() => assertSafeMetricLabel('stage', 'ok\u001B')).toThrow(RangeError);
    expect(() => assertSafeMetricLabel('stage', 'ok\u007F')).toThrow(RangeError);
  });

  it('rejects values longer than 160 characters but allows exactly 160', () => {
    expect(() => assertSafeMetricLabel('route', 'a'.repeat(160))).not.toThrow();
    expect(() => assertSafeMetricLabel('route', 'a'.repeat(161))).toThrow(RangeError);
  });

  it('rejects query strings', () => {
    expect(() => assertSafeMetricLabel('route', '/health?debug=1')).toThrow(RangeError);
    expect(() => assertSafeMetricLabel('route', '/health?')).toThrow(RangeError);
  });

  it('rejects URL-shaped values', () => {
    expect(() => assertSafeMetricLabel('route', 'https://example.com/health')).toThrow(RangeError);
    expect(() => assertSafeMetricLabel('route', 'http://example.com')).toThrow(RangeError);
    expect(() => assertSafeMetricLabel('route', 'ws://example.com/socket')).toThrow(RangeError);
    expect(() => assertSafeMetricLabel('route', '//cdn.example.com/asset.js')).toThrow(RangeError);
  });

  it('rejects 17-20 digit Discord snowflakes, standalone or embedded in a path', () => {
    expect(() => assertSafeMetricLabel('route', '/guilds/123456789012345678')).toThrow(RangeError);
    expect(() => assertSafeMetricLabel('operation', '12345678901234567')).toThrow(RangeError);
    expect(() => assertSafeMetricLabel('operation', '12345678901234567890')).toThrow(RangeError);
    expect(() => assertSafeMetricLabel('operation', '1234567890123456')).not.toThrow();
  });

  it('rejects empty and non-string values and keys', () => {
    expect(() => assertSafeMetricLabel('stage', '')).toThrow(RangeError);
    expect(() => assertSafeMetricLabel('stage', 42 as unknown as string)).toThrow(TypeError);
    expect(() => assertSafeMetricLabel('stage', null as unknown as string)).toThrow(TypeError);
    expect(() => assertSafeMetricLabel(42 as unknown as string, 'ok')).toThrow(TypeError);
  });

  it('never echoes a rejected value or key back in the error message', () => {
    let message = '';
    try {
      assertSafeMetricLabel('route', 'https://secret.example.com/path?token=abc');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toContain('secret.example.com');
    expect(message).not.toContain('token=abc');

    message = '';
    try {
      assertSafeMetricLabel('userToken', 'secret-value');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toContain('userToken');
    expect(message).not.toContain('secret-value');
  });
});

describe('FixedMeasurementCollector.increment', () => {
  it('counts default increments of one per call', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.increment('message.total', { stage: 'total' });
    collector.increment('message.total', { stage: 'total' });
    const [entry] = collector.drain();
    expect(entry.count).toBe(2);
    expect(entry.key).toBe('message.total|stage=total');
  });

  it('honors a custom increment amount', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.increment('message.total', { stage: 'total' }, 5);
    const [entry] = collector.drain();
    expect(entry.count).toBe(5);
  });

  it('aggregates repeated observations of the same series', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.increment('api.request', { method: 'GET', route: '/health', status: '2xx' }, 2);
    collector.increment('api.request', { method: 'GET', route: '/health', status: '2xx' }, 3);
    const drained = collector.drain();
    expect(drained).toHaveLength(1);
    expect(drained[0].count).toBe(5);
  });

  it('rejects invalid metric names and label values without corrupting aggregates', () => {
    const collector = new FixedMeasurementCollector('bot');
    expect(() => collector.increment('bad name', {})).toThrow(TypeError);
    expect(() => collector.increment('', {})).toThrow(TypeError);
    expect(() => collector.increment('metric.name', { guildId: '123456789012345678' })).toThrow(TypeError);
    expect(() => collector.increment('metric.name', { stage: 42 as unknown as string })).toThrow(TypeError);
    expect(() => collector.increment('metric.name', { stage: 'ok' }, -1)).toThrow(RangeError);
    expect(() => collector.increment('metric.name', { stage: 'ok' }, Number.NaN)).toThrow(RangeError);
    expect(() => collector.increment('metric.name', { stage: 'ok' }, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(collector.drain()).toEqual([]);
  });

  it('rejects an invalid component and maxSeries at construction', () => {
    expect(() => new FixedMeasurementCollector('web' as unknown as 'bot')).toThrow(TypeError);
    expect(() => new FixedMeasurementCollector('bot', { maxSeries: 0 })).toThrow(RangeError);
    expect(() => new FixedMeasurementCollector('bot', { maxSeries: -1 })).toThrow(RangeError);
    expect(() => new FixedMeasurementCollector('bot', { maxSeries: 1.5 })).toThrow(RangeError);
    expect(() => new FixedMeasurementCollector('bot', { maxSeries: Number.NaN })).toThrow(RangeError);
  });
});

describe('FixedMeasurementCollector.addBytes', () => {
  it('records non-sampled bytes without counting samples', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.addBytes('datastore.op', { lane: 'redis', operation: 'get' }, 512);
    const [entry] = collector.drain();
    expect(entry.bytes).toBe(512);
    expect(entry.sampledBytes).toBe(0);
    expect(entry.samples).toBe(0);
    expect(entry.count).toBe(0);
  });

  it('records sampled bytes into both byte totals and the sample count', () => {
    const collector = new FixedMeasurementCollector('bot');
    const sampled: SampledBytes = { bytes: 256, sampled: true };
    collector.addBytes('datastore.op', { lane: 'postgres', operation: 'query' }, sampled.bytes, sampled.sampled);
    collector.addBytes('datastore.op', { lane: 'postgres', operation: 'query' }, 64);
    const [entry] = collector.drain();
    expect(entry.bytes).toBe(320);
    expect(entry.sampledBytes).toBe(256);
    expect(entry.samples).toBe(1);
  });

  it('rejects invalid byte amounts without corrupting aggregates', () => {
    const collector = new FixedMeasurementCollector('bot');
    expect(() => collector.addBytes('datastore.op', { lane: 'redis' }, -1)).toThrow(RangeError);
    expect(() => collector.addBytes('datastore.op', { lane: 'redis' }, Number.NaN)).toThrow(RangeError);
    expect(() => collector.addBytes('datastore.op', { lane: 'redis' }, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => collector.addBytes('datastore.op', { lane: 'redis' }, '64' as unknown as number)).toThrow(TypeError);
    expect(collector.drain()).toEqual([]);
  });
});

describe('FixedMeasurementCollector.observe', () => {
  it('places exact boundaries in the first inclusive bucket', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.observe('message.stage', { stage: 'automod.words' }, 10);
    const [entry] = collector.drain();
    expect(entry.buckets[LATENCY_BUCKETS_MS.indexOf(10)]).toBe(1);
  });

  it('places each duration in the right bucket, including the +Inf bucket', () => {
    const cases: Array<[number, number]> = [
      [0, 0],
      [1, 0],
      [1.5, 1],
      [2, 1],
      [5, 2],
      [10, 3],
      [25, 4],
      [10000, LATENCY_BUCKETS_MS.length - 1],
      [10000.5, LATENCY_BUCKETS_MS.length],
      [1_000_000, LATENCY_BUCKETS_MS.length],
    ];
    for (const [milliseconds, expected] of cases) {
      const collector = new FixedMeasurementCollector('bot');
      collector.observe('message.stage', { stage: 'total' }, milliseconds);
      const [entry] = collector.drain();
      expect(entry.buckets).toHaveLength(LATENCY_BUCKETS_MS.length + 1);
      expect(entry.buckets[expected]).toBe(1);
      expect(entry.buckets.filter((count) => count > 0)).toEqual([1]);
    }
  });

  it('accumulates count and totalMs across observations', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.observe('message.stage', { stage: 'automod.words' }, 10);
    collector.observe('message.stage', { stage: 'automod.words' }, 25);
    const [entry] = collector.drain();
    expect(entry.count).toBe(2);
    expect(entry.totalMs).toBe(35);
    expect(entry.buckets[3]).toBe(1);
    expect(entry.buckets[4]).toBe(1);
  });

  it('rejects invalid durations without corrupting aggregates', () => {
    const collector = new FixedMeasurementCollector('bot');
    expect(() => collector.observe('message.stage', { stage: 'total' }, -1)).toThrow(RangeError);
    expect(() => collector.observe('message.stage', { stage: 'total' }, Number.NaN)).toThrow(RangeError);
    expect(() => collector.observe('message.stage', { stage: 'total' }, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => collector.observe('message.stage', { stage: 'total' }, '12' as unknown as number)).toThrow(TypeError);
    expect(collector.drain()).toEqual([]);
  });
});

describe('FixedMeasurementCollector series keys', () => {
  it('builds stable keys independent of label insertion order', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.increment('api.request', { method: 'GET', route: '/health', status: '2xx' });
    collector.increment('api.request', { status: '2xx', route: '/health', method: 'GET' });
    const drained = collector.drain();
    expect(drained).toHaveLength(1);
    expect(drained[0].count).toBe(2);
    expect(drained[0].key).toBe('api.request|method=GET&route=/health&status=2xx');
  });

  it('sorts drained aggregates by key for a deterministic payload', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.increment('z.series', {});
    collector.increment('a.series', {});
    collector.increment('m.series', {});
    const drained = collector.drain();
    expect(drained.map((entry) => entry.key)).toEqual(['a.series', 'm.series', 'z.series']);
  });
});

describe('FixedMeasurementCollector maxSeries overflow', () => {
  it('retains no rejected labels and counts drops in one fixed internal series', () => {
    const collector = new FixedMeasurementCollector('api', { maxSeries: 2 });
    collector.increment('api.request', { method: 'GET', route: '/health', status: '2xx' });
    collector.increment('api.request', { method: 'POST', route: '/auth/logout', status: '2xx' });
    collector.increment('api.request', { method: 'GET', route: '/overflow', status: '2xx' });
    collector.increment('api.request', { method: 'GET', route: '/overflow', status: '2xx' });

    const drained = collector.drain();
    expect(drained).toHaveLength(3);
    const dropped = drained.find((entry) => entry.key === '__dropped__');
    expect(dropped).toBeDefined();
    expect(dropped?.count).toBe(2);
    expect(dropped?.bytes).toBe(0);
    expect(dropped?.buckets).toEqual(EMPTY_BUCKETS());

    // The retained series are intact; the rejected label value appears nowhere.
    const payload = JSON.stringify(drained);
    expect(payload).not.toContain('/overflow');
    expect(payload).toContain('/health');
    expect(payload).toContain('/auth/logout');

    // Drain clears everything, including the drop counter.
    expect(collector.drain()).toEqual([]);
  });

  it('still rejects unsafe labels when the series budget is exhausted', () => {
    const collector = new FixedMeasurementCollector('api', { maxSeries: 1 });
    collector.increment('api.request', { method: 'GET' });
    expect(() => collector.increment('api.request', { guildId: '123456789012345678' })).toThrow(TypeError);
    const drained = collector.drain();
    expect(drained).toHaveLength(1);
    expect(drained[0].key).toBe('api.request|method=GET');
  });
});

describe('FixedMeasurementCollector.drain', () => {
  it('returns full aggregates and then clears them', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.increment('message.total', { stage: 'total' }, 2);
    collector.addBytes('message.total', { stage: 'total' }, 100, true);
    collector.observe('message.total', { stage: 'total' }, 1);

    const drained = collector.drain();
    expect(drained).toHaveLength(1);
    const entry: MeasurementAggregate = drained[0];
    expect(entry).toEqual({
      key: 'message.total|stage=total',
      count: 3,
      bytes: 100,
      sampledBytes: 100,
      samples: 1,
      totalMs: 1,
      buckets: [1, ...EMPTY_BUCKETS().slice(1)],
    });
    expect(entry.buckets[0]).toBe(1);

    expect(collector.drain()).toEqual([]);
  });

  it('starts fresh series from zero after a drain', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.observe('message.stage', { stage: 'total' }, 30);
    collector.drain();
    collector.observe('message.stage', { stage: 'total' }, 30);
    const [entry] = collector.drain();
    expect(entry.count).toBe(1);
    expect(entry.totalMs).toBe(30);
  });

  it('detaches returned aggregates from internal state', () => {
    const collector = new FixedMeasurementCollector('bot');
    collector.observe('message.stage', { stage: 'total' }, 3);
    const drained = collector.drain();
    drained[0].buckets[2] = 999;
    drained[0].count = 999;
    collector.observe('message.stage', { stage: 'total' }, 3);
    const [fresh] = collector.drain();
    expect(fresh.count).toBe(1);
    expect(fresh.buckets[2]).toBe(1);
  });
});

describe('shouldSample', () => {
  it('samples the first call and every Nth call with the default rate', () => {
    expect(shouldSample(0)).toBe(true);
    expect(shouldSample(99)).toBe(false);
    expect(shouldSample(100)).toBe(true);
    expect(shouldSample(101)).toBe(false);
    expect(shouldSample(200)).toBe(true);
  });

  it('honors a custom rate', () => {
    expect(shouldSample(0, 3)).toBe(true);
    expect(shouldSample(1, 3)).toBe(false);
    expect(shouldSample(2, 3)).toBe(false);
    expect(shouldSample(3, 3)).toBe(true);
    expect(shouldSample(6, 3)).toBe(true);
  });

  it('rejects invalid sequences and rates', () => {
    expect(() => shouldSample(-1)).toThrow(RangeError);
    expect(() => shouldSample(1.5)).toThrow(RangeError);
    expect(() => shouldSample(Number.NaN)).toThrow(RangeError);
    expect(() => shouldSample('0' as unknown as number)).toThrow(TypeError);
    expect(() => shouldSample(0, 0)).toThrow(RangeError);
    expect(() => shouldSample(0, -5)).toThrow(RangeError);
    expect(() => shouldSample(0, 2.5)).toThrow(RangeError);
  });
});

describe('buildRedisFlush', () => {
  const at = new Date(Date.UTC(2026, 11, 26, 5, 30, 45));

  const safeBatch = (): MeasurementAggregate[] => {
    const collector = new FixedMeasurementCollector('api');
    collector.increment('api.request', { method: 'GET', route: '/api/guilds/:guildId/config', status: '2xx' });
    collector.addBytes('datastore.op', { lane: 'redis', operation: 'get' }, 128, true);
    collector.observe('api.request', { method: 'GET', route: '/health', status: '2xx' }, 12);
    return collector.drain();
  };

  it('encodes the hourly UTC key with an eight-day TTL and one JSON argument', () => {
    const batch = safeBatch();
    const flush = buildRedisFlush('bot', at, batch);
    expect(flush.key).toBe('perf:v1:bot:2026122605');
    expect(flush.args).toHaveLength(2);
    expect(flush.args[0]).toBe(String(METRIC_WINDOW_TTL_SECONDS));
    expect(flush.args[0]).toBe('691200');
    expect(JSON.parse(flush.args[1])).toEqual(batch);
  });

  it('uses the component in the hourly key', () => {
    expect(buildRedisFlush('api', at, []).key).toBe('perf:v1:api:2026122605');
  });

  it('emits one Lua script that HINCRBYFLOATs numeric fields and EXPIREs the key', () => {
    const flush = buildRedisFlush('bot', at, safeBatch());
    expect(typeof flush.script).toBe('string');
    expect(flush.script).toContain('HINCRBYFLOAT');
    expect(flush.script).toContain('EXPIRE');
    expect(flush.script).toContain('KEYS[1]');
    expect(flush.script).toContain('ARGV[1]');
    expect(flush.script).toContain('ARGV[2]');
    expect(flush.script).toContain('cjson.decode');
  });

  it('carries only safe aggregates in the payload, never raw IDs', () => {
    const flush = buildRedisFlush('api', at, safeBatch());
    const payload = flush.args[1];
    expect(payload).not.toMatch(/(^|[^\d])\d{17,}([^\d]|$)/);
    expect(payload).not.toContain('123456789012345678');
    expect(payload).not.toContain('?');
    expect(payload).not.toContain('://');
    expect(payload).toContain('/api/guilds/:guildId/config');
  });

  it('accepts an empty batch as a valid TTL-refresh flush', () => {
    const flush = buildRedisFlush('bot', at, []);
    expect(flush.args[1]).toBe('[]');
    expect(flush.script).toContain('EXPIRE');
  });

  it('rejects invalid components, timestamps, batches, and aggregates', () => {
    expect(() => buildRedisFlush('web' as unknown as 'bot', at, [])).toThrow(TypeError);
    expect(() => buildRedisFlush('bot', new Date('not a date'), [])).toThrow(RangeError);
    expect(() => buildRedisFlush('bot', 'not a date' as unknown as Date, [])).toThrow(TypeError);
    expect(() => buildRedisFlush('bot', at, 'not a batch' as unknown as MeasurementAggregate[])).toThrow(TypeError);
    expect(() =>
      buildRedisFlush('bot', at, [
        { key: 'x|guildId=123456789012345678', count: 1, bytes: 0, sampledBytes: 0, samples: 0, totalMs: 0, buckets: EMPTY_BUCKETS() },
      ]),
    ).toThrow(RangeError);
    expect(() =>
      buildRedisFlush('bot', at, [
        { key: 'x', count: -1, bytes: 0, sampledBytes: 0, samples: 0, totalMs: 0, buckets: EMPTY_BUCKETS() },
      ]),
    ).toThrow(RangeError);
    expect(() =>
      buildRedisFlush('bot', at, [
        { key: 'x', count: 1, bytes: Number.NaN, sampledBytes: 0, samples: 0, totalMs: 0, buckets: EMPTY_BUCKETS() },
      ]),
    ).toThrow(RangeError);
    expect(() =>
      buildRedisFlush('bot', at, [
        { key: '', count: 1, bytes: 0, sampledBytes: 0, samples: 0, totalMs: 0, buckets: EMPTY_BUCKETS() },
      ]),
    ).toThrow(RangeError);
  });
});

describe('measurement boundary hardening', () => {
  const at = new Date(Date.UTC(2026, 11, 26, 5, 30, 45));

  const aggregate = (key: string, overrides: Partial<MeasurementAggregate> = {}): MeasurementAggregate => ({
    key,
    count: 1,
    bytes: 0,
    sampledBytes: 0,
    samples: 0,
    totalMs: 0,
    buckets: EMPTY_BUCKETS(),
    ...overrides,
  });

  describe('label value separators', () => {
    it('rejects &, |, = in label values so series keys cannot collide', () => {
      expect(() => assertSafeMetricLabel('stage', 'total|method=GET')).toThrow(RangeError);
      expect(() => assertSafeMetricLabel('stage', 'total&method=POST')).toThrow(RangeError);
      expect(() => assertSafeMetricLabel('route', '/a=b')).toThrow(RangeError);
      expect(() => assertSafeMetricLabel('route', '/a|b')).toThrow(RangeError);
      expect(() => assertSafeMetricLabel('route', '/a&b')).toThrow(RangeError);
    });

    it('refuses records whose labels would smuggle canonical key separators', () => {
      const collector = new FixedMeasurementCollector('bot');
      collector.increment('api.request', { method: 'GET', route: '/health', status: '2xx' });
      expect(() => collector.increment('api.request', { stage: 'GET|route=/health&status=2xx' })).toThrow(RangeError);
      expect(() => collector.increment('api.request', { stage: 'x=y' })).toThrow(RangeError);
      const drained = collector.drain();
      expect(drained).toHaveLength(1);
      expect(drained[0].key).toBe('api.request|method=GET&route=/health&status=2xx');
    });
  });

  describe('flush batch shape', () => {
    it('requires flush aggregates to carry exactly 14 buckets', () => {
      expect(() =>
        buildRedisFlush('bot', at, [aggregate('message.total', { buckets: EMPTY_BUCKETS().slice(0, 13) })]),
      ).toThrow(RangeError);
      expect(() =>
        buildRedisFlush('bot', at, [aggregate('message.total', { buckets: [...EMPTY_BUCKETS(), 0] })]),
      ).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('message.total', { buckets: [] })])).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('message.total')])).not.toThrow();
    });

    it('rejects batches larger than the default series budget plus the dropped series', () => {
      const makeBatch = (size: number): MeasurementAggregate[] =>
        Array.from({ length: size }, (_, i) => aggregate(`series.${i}`));
      expect(() => buildRedisFlush('bot', at, makeBatch(257))).not.toThrow();
      expect(() => buildRedisFlush('bot', at, makeBatch(258))).toThrow(RangeError);
    });
  });

  describe('numeric caps', () => {
    it('caps observed durations at 86_400_000 ms', () => {
      const collector = new FixedMeasurementCollector('bot');
      collector.observe('message.stage', { stage: 'total' }, 86_400_000);
      expect(() => collector.observe('message.stage', { stage: 'total' }, 86_400_001)).toThrow(RangeError);
      const [entry] = collector.drain();
      expect(entry.count).toBe(1);
      expect(entry.totalMs).toBe(86_400_000);
    });

    it('caps byte and increment amounts at Number.MAX_SAFE_INTEGER', () => {
      const collector = new FixedMeasurementCollector('bot');
      collector.addBytes('datastore.op', { lane: 'redis' }, Number.MAX_SAFE_INTEGER);
      collector.increment('message.total', { stage: 'total' }, Number.MAX_SAFE_INTEGER);
      expect(() =>
        collector.addBytes('datastore.op', { lane: 'redis' }, Number.MAX_SAFE_INTEGER + 1),
      ).toThrow(RangeError);
      expect(() =>
        collector.increment('message.total', { stage: 'total' }, Number.MAX_SAFE_INTEGER + 1),
      ).toThrow(RangeError);
      const drained = collector.drain();
      expect(drained).toHaveLength(2);
      expect(drained[0].bytes).toBe(Number.MAX_SAFE_INTEGER);
      expect(drained[1].count).toBe(Number.MAX_SAFE_INTEGER);
    });

    it('refuses accumulation overflow without partial mutation and keeps prior state flushable', () => {
      const collector = new FixedMeasurementCollector('bot');
      collector.addBytes('datastore.op', { lane: 'redis' }, Number.MAX_SAFE_INTEGER);
      collector.observe('datastore.op', { lane: 'redis' }, 1);
      collector.increment('counter', {}, Number.MAX_SAFE_INTEGER);

      expect(() => collector.addBytes('datastore.op', { lane: 'redis' }, 1)).toThrow(RangeError);
      expect(() => collector.addBytes('datastore.op', { lane: 'redis' }, 1, true)).toThrow(RangeError);
      expect(() => collector.increment('counter', {}, 1)).toThrow(RangeError);

      const drained = collector.drain();
      expect(drained).toHaveLength(2);
      const bytes = drained.find((entry) => entry.key === 'datastore.op|lane=redis');
      const counter = drained.find((entry) => entry.key === 'counter');
      expect(bytes).toEqual({
        key: 'datastore.op|lane=redis',
        count: 1,
        bytes: Number.MAX_SAFE_INTEGER,
        sampledBytes: 0,
        samples: 0,
        totalMs: 1,
        buckets: [1, ...EMPTY_BUCKETS().slice(1)],
      });
      expect(counter?.count).toBe(Number.MAX_SAFE_INTEGER);
      expect(counter?.buckets).toEqual(EMPTY_BUCKETS());
      // The untouched prior state still encodes a valid flush.
      expect(() => buildRedisFlush('bot', at, drained)).not.toThrow();
    });
  });

  describe('flush boundary series keys', () => {
    it('accepts canonical keys produced by the collector', () => {
      expect(() => buildRedisFlush('bot', at, [aggregate('message.total')])).not.toThrow();
      expect(() =>
        buildRedisFlush('bot', at, [aggregate('api.request|method=GET&route=/health&status=2xx')]),
      ).not.toThrow();
    });

    it('rejects hand-crafted keys that are not valid metric names', () => {
      expect(() => buildRedisFlush('bot', at, [aggregate('bad name')])).toThrow(TypeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('a.123456789012345678')])).toThrow(TypeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('a'.repeat(161))])).toThrow(TypeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('')])).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('a'.repeat(2049))])).toThrow(RangeError);
    });

    it('rejects malformed or non-allowlisted label sections at the flush boundary', () => {
      expect(() => buildRedisFlush('bot', at, [aggregate('a|')])).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('a|stage')])).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('a|stage=ok|lane=redis')])).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('a|guildId=ok')])).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('a|stage=ok&stage=dup')])).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('a|stage=')])).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate('a|stage=a=b')])).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate(`a|stage=${'x'.repeat(161)}`)])).toThrow(RangeError);
      expect(() => buildRedisFlush('bot', at, [aggregate(`a|stage=${'1'.repeat(17)}`)])).toThrow(RangeError);
    });
  });

  describe('Lua flush script', () => {
    it('skips zero-valued numeric fields and zero buckets', () => {
      const flush = buildRedisFlush('bot', at, []);
      expect(flush.script).toContain('s.count ~= 0');
      expect(flush.script).toContain('s.bytes ~= 0');
      expect(flush.script).toContain('s.sampledBytes ~= 0');
      expect(flush.script).toContain('s.samples ~= 0');
      expect(flush.script).toContain('s.totalMs ~= 0');
      expect(flush.script).toContain('s.buckets[j + 1] ~= 0');
    });
  });

  describe('payload sanitization', () => {
    it('strips extra and getter properties from flushed aggregates', () => {
      let getterInvoked = false;
      const crafty = {
        key: 'message.total|stage=total',
        count: 1,
        bytes: 0,
        sampledBytes: 0,
        samples: 0,
        totalMs: 0,
        buckets: EMPTY_BUCKETS(),
        rawPayload: 'secret-payload',
        get userId(): string {
          getterInvoked = true;
          return '123456789012345678';
        },
      };
      const flush = buildRedisFlush('bot', at, [crafty]);
      expect(getterInvoked).toBe(false);
      expect(flush.args[1]).not.toContain('secret-payload');
      expect(flush.args[1]).not.toContain('123456789012345678');
      expect(Object.keys(JSON.parse(flush.args[1])[0]).sort()).toEqual(
        ['buckets', 'bytes', 'count', 'key', 'sampledBytes', 'samples', 'totalMs'].sort(),
      );
    });

    it('flushes the fixed __dropped__ series', () => {
      const collector = new FixedMeasurementCollector('api', { maxSeries: 1 });
      collector.increment('api.request', { method: 'GET' });
      collector.increment('api.request', { method: 'POST' });
      collector.increment('api.request', { method: 'PUT' });
      const drained = collector.drain();
      expect(drained.map((entry) => entry.key)).toEqual(['__dropped__', 'api.request|method=GET']);
      const flush = buildRedisFlush('api', at, drained);
      const payload = JSON.parse(flush.args[1]) as Array<{ key: string; count: number }>;
      expect(payload).toContainEqual(expect.objectContaining({ key: '__dropped__', count: 2 }));
      expect(() => buildRedisFlush('bot', at, [aggregate('__dropped__', { count: 3 })])).not.toThrow();
    });
  });
});