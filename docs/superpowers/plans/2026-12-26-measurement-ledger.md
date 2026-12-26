# Measurement Ledger Implementation Plan

> **For agentic workers:** REQUIRED: Use superpowers:subagent-driven-development (if subagents available) or superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add privacy-safe, bounded measurement of current-production wire traffic and p50/p95/p99 latency so later optimization PRs have a frozen, reproducible baseline.

**Architecture:** Bot and backend processes aggregate fixed-cardinality counters and fixed-bucket histograms in memory, then flush one bounded batch per minute to hourly Redis hashes with an eight-day TTL. Application metrics provide attribution and latency; container `/proc/net/dev` snapshots provide authoritative wire totals. Measurement never records raw Discord IDs, URLs, message content, request/response bodies, tokens, SQL parameters, Redis values, or payload bodies.

**Tech Stack:** TypeScript, Node.js 20, Jest, `node:test`, Express, discord.js, ioredis, node-postgres, Docker Compose, Redis Lua, ESM scripts.

---

## Scope and file map

This plan implements PR1 only. It does not optimize runtime behavior.

- `shared/src/measurement.ts`: pure allowlist, fixed buckets, aggregation, sampling, and Redis-batch encoding. No Redis/Discord/Express dependencies.
- `bot/src/utils/perfMetrics.ts`: bot singleton, Redis flush loop, stage helper, Discord REST attribution, and Gateway-compression state probe.
- `bot/src/utils/instrumentRedis.ts`: wraps ioredis `sendCommand` for operation counts and sampled pre-RESP byte estimates.
- `bot/src/utils/instrumentPg.ts`: wraps each pg client query for operation counts and sampled pre-protocol byte estimates.
- `bot/src/events/messageCreate.ts`, `messageUpdate.ts`, `services/AutoModService.ts`, `services/LevelingService.ts`: latency stage boundaries only.
- `bot/src/structures/Client.ts`, `services/CacheService.ts`, `services/DatabaseService.ts`: lifecycle and datastore instrumentation hooks.
- `dashboard/backend/src/metrics/runtime.ts`: backend singleton and Redis flush loop.
- `dashboard/backend/src/metrics/middleware.ts`: API latency, route-template/status labels, request header bytes, and response payload bytes.
- `dashboard/backend/src/metrics/instrumentRedis.ts`, `instrumentPg.ts`: backend datastore attribution.
- `dashboard/backend/src/index.ts`, `redis.ts`, `db/index.ts`: lifecycle and instrumentation wiring.
- `bot/scripts/probe-gateway-compression.mjs`: production-image dependency probe; root `scripts/` is not copied into the bot image.
- `scripts/perf-net-snapshot.mjs`: authoritative container RX/TX snapshot.
- `scripts/matcher-benchmark.mjs`: reproducible current/precompiled-hypothesis matcher benchmark.
- `docs/measurement/wire-ledger.md`: frozen-baseline template and protocol-boundary definitions.
- `docs/monitoring.md`, `docs/testing.md`, `.github/workflows/ci.yml`, package scripts: operational and CI wiring.

Do not add Prometheus, OpenTelemetry, Grafana, a sidecar, a queue, a database table, or per-guild labels.

## Chunk 1: Measurement core and bot

### Task 1: Privacy-safe aggregation core

**Files:**
- Create: `shared/src/measurement.ts`
- Modify: `shared/src/index.ts`
- Create: `bot/tests/utils/measurement.test.ts`

- [ ] **Step 1: Write failing collector tests**

Test the desired public API:

```ts
import {
  FixedMeasurementCollector,
  LATENCY_BUCKETS_MS,
  assertSafeMetricLabel,
  buildRedisFlush,
} from '@wall-e/shared';

test('places exact boundaries in the first inclusive bucket', () => {
  const collector = new FixedMeasurementCollector('bot');
  collector.observe('message.stage', { stage: 'automod.words' }, 10);
  const [entry] = collector.drain();
  expect(entry.buckets[LATENCY_BUCKETS_MS.indexOf(10)]).toBe(1);
});

test('rejects raw Discord IDs and unapproved label keys', () => {
  expect(() => assertSafeMetricLabel('route', '/guilds/123456789012345678')).toThrow();
  expect(() => assertSafeMetricLabel('guildId', 'anything')).toThrow();
});

test('drain is bounded and removes collected values', () => {
  const collector = new FixedMeasurementCollector('api', { maxSeries: 2 });
  collector.increment('api.request', { method: 'GET', route: '/health', status: '2xx' });
  collector.increment('api.request', { method: 'POST', route: '/auth/logout', status: '2xx' });
  collector.increment('api.request', { method: 'GET', route: '/overflow', status: '2xx' });
  expect(collector.drain()).toHaveLength(2);
  expect(collector.drain()).toEqual([]);
});

test('encodes one Redis eval batch without label values outside the allowlist', () => {
  // Assert one key, one JSON payload, eight-day TTL, and no raw IDs.
});
```

- [ ] **Step 2: Run the test and verify RED**

Run: `npm run test -w bot -- --runInBand tests/utils/measurement.test.ts`  
Expected: FAIL because `shared/src/measurement.ts` and exports do not exist.

- [ ] **Step 3: Implement the minimal pure collector**

Implement:

```ts
export const LATENCY_BUCKETS_MS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000] as const;
export const ALLOWED_LABEL_KEYS = new Set(['stage', 'method', 'route', 'status', 'operation', 'lane', 'outcome']);
export const METRIC_WINDOW_TTL_SECONDS = 8 * 24 * 60 * 60;

export interface MeasurementAggregate {
  key: string;
  count: number;
  bytes: number;
  sampledBytes: number;
  samples: number;
  totalMs: number;
  buckets: number[];
}

export interface SampledBytes {
  bytes: number;
  sampled: boolean;
}

export class FixedMeasurementCollector {
  constructor(component: 'bot' | 'api', options?: { maxSeries?: number });
  increment(name: string, labels: Record<string, string>, by?: number): void;
  addBytes(name: string, labels: Record<string, string>, bytes: number, sampled?: boolean): void;
  observe(name: string, labels: Record<string, string>, milliseconds: number): void;
  drain(): MeasurementAggregate[];
}

export function assertSafeMetricLabel(key: string, value: string): void;
export function shouldSample(sequence: number, every?: number): boolean; // first and every Nth
export function buildRedisFlush(component: 'bot' | 'api', at: Date, batch: MeasurementAggregate[]): {
  key: string;
  script: string;
  args: [ttlSeconds: string, json: string];
};
```

Runtime checks must reject unknown label keys, control characters, values longer than 160 characters, query strings, URLs, and 17-20 digit Discord snowflakes. Series overflow increments one internal dropped-series counter without retaining the rejected label. `buildRedisFlush` must emit one Lua `EVAL` payload that `HINCRBYFLOAT`s numeric fields and expires the hourly key.
Tasks 2 and 3 import `SampledBytes` from `@wall-e/shared`.

- [ ] **Step 4: Run targeted and shared builds; verify GREEN**

Run:

```bash
npm run test -w bot -- --runInBand tests/utils/measurement.test.ts
npm run build -w shared
```

Expected: targeted tests PASS; shared TypeScript build exits 0.

- [ ] **Step 5: Commit**

```bash
git add shared/src/measurement.ts shared/src/index.ts bot/tests/utils/measurement.test.ts
git commit -m "feat(metrics): add bounded privacy-safe collector"
```

### Task 2: Bot measurement runtime and boundary hooks

**Files:**
- Create: `bot/src/utils/perfMetrics.ts`
- Create: `bot/src/utils/instrumentRedis.ts`
- Create: `bot/src/utils/instrumentPg.ts`
- Create: `bot/tests/utils/perfMetrics.test.ts`
- Create: `bot/tests/utils/instrumentDatastores.test.ts`
- Modify: `bot/src/structures/Client.ts`
- Modify: `bot/src/services/CacheService.ts`
- Modify: `bot/src/services/DatabaseService.ts`
- Modify: `bot/src/events/messageCreate.ts`
- Modify: `bot/src/events/messageUpdate.ts`
- Modify: `bot/src/services/AutoModService.ts`
- Modify: `bot/src/services/LevelingService.ts`

- [ ] **Step 1: Write failing bot runtime tests**

Cover separately:

1. `measureBotStage('automod.words', fn)` records latency and preserves the exact resolved value or rejection.
2. A Redis flush failure is swallowed and the interval is `unref()`'d.
3. Discord REST measurement records only method, the `response` event's privacy-safe `request.route` bucket template (never raw `request.path`), status class, and `content-length`. The event carries no duration, so REST latency is recorded by wrapping the documented `RESTOptions.makeRequest` function with `process.hrtime.bigint()` and `observe()`. Prove a fake body/token/ID never enters the drained batch.
4. Gateway probe returns `zlib-stream`, `identify-fallback`, or `none` from fake shard state and never logs shard or guild IDs.
5. Redis instrumentation records command class, sampled lengths, and per-command latency via `observe()`, while preserving values/errors.
6. PostgreSQL instrumentation classifies only `select|insert|update|delete|transaction|other`, samples transient byte lengths, records per-query latency via `observe()`, and preserves callback/promise behavior.

- [ ] **Step 2: Run bot tests and verify RED**

Run:

```bash
npm run test -w bot -- --runInBand tests/utils/perfMetrics.test.ts tests/utils/instrumentDatastores.test.ts
```

Expected: FAIL because the runtime and instrumenters do not exist.

- [ ] **Step 3: Implement the minimal bot runtime**

`perfMetrics.ts` must expose:

```ts
export function startBotMetrics(redis: Redis, rest: REST, ws: WebSocketManager): void;
export async function stopBotMetrics(): Promise<void>;
export async function measureBotStage<T>(stage: BotStage, fn: () => Promise<T>): Promise<T>;
export function observeBotStage(stage: BotStage, milliseconds: number): void;
export function recordBotOperation(lane: 'redis' | 'postgres' | 'discord-rest', operation: string, bytes?: SampledBytes): void;
export function observeDatastoreOperation(lane: 'redis' | 'postgres', operation: string, milliseconds: number): void;
export function gatewayCompressionState(ws: unknown): 'zlib-stream' | 'identify-fallback' | 'none';
```

Use `process.hrtime.bigint()`. Flush every 60 seconds with one best-effort Redis `eval`; drop a failed batch rather than buffering without bound. `PERF_METRICS_ENABLED=false` makes every function a no-op. Do not log payloads or identifiers.

Redis instrumentation wraps the constructed ioredis client's `sendCommand`; it may inspect command names and transient argument lengths but must not retain arguments. PostgreSQL instrumentation attaches on `Pool`'s `connect` event and wraps each new client's `query`; it may inspect the SQL verb and transient sampled lengths but must not retain SQL or parameters. Sampling is first call and every 100th call per operation.
Both instrumenters time every wrapped operation with `process.hrtime.bigint()` and report metric `datastore.op` with labels `{ lane, operation }`. Counts and sampled bytes remain separate from latency observations.

- [ ] **Step 4: Add top-level and named stage boundaries**

Measure these exact stages without changing control flow:

- `message.total`, `message.whitelist`, `message.automod`, `message.leveling`, `message.commands`, `message.ticket`
- `automod.config`, `automod.spam`, `automod.words`, `automod.links`
- `leveling.config`, `leveling.cooldown`, `leveling.xp`, `leveling.levelup`
- edit path: same stages with `outcome: edit`

Use `try/finally` for total latency so early returns and thrown errors are recorded. Preserve fire-and-forget ticket behavior; record dispatch time and operation count, not fake completion latency.

- [ ] **Step 5: Wire lifecycle and datastore hooks**

- Construct instrumented Redis in `CacheService.connect()` before commands execute.
- Instrument every new pg client in `DatabaseService.connect()`.
- Start bot metrics after Redis connects and before event handlers load.
- Stop/flush metrics before Redis/Postgres close during shutdown.
- Attach Discord REST response and Gateway state probes only after client construction; never consume a response body.

- [ ] **Step 6: Verify GREEN and no behavior regression**

Run:

```bash
npm run test -w bot -- --runInBand tests/utils/perfMetrics.test.ts tests/utils/instrumentDatastores.test.ts
npm run test -w bot -- --runInBand tests/services/AutoModService.test.ts tests/services/DatabaseService.test.ts
npm run build -w shared
npm run build -w bot
```

Expected: all targeted tests PASS; builds exit 0.

- [ ] **Step 7: Commit**

```bash
git add bot/src bot/tests/utils/perfMetrics.test.ts bot/tests/utils/instrumentDatastores.test.ts
git commit -m "feat(metrics): instrument bot latency and network operations"
```

## Chunk 2: Dashboard, reproducibility, and ledger

### Task 3: Dashboard/API and datastore instrumentation

**Files:**
- Create: `dashboard/backend/src/metrics/runtime.ts`
- Create: `dashboard/backend/src/metrics/middleware.ts`
- Create: `dashboard/backend/src/metrics/instrumentRedis.ts`
- Create: `dashboard/backend/src/metrics/instrumentPg.ts`
- Create: `dashboard/backend/src/metrics/runtime.test.ts`
- Create: `dashboard/backend/src/metrics/middleware.test.ts`
- Create: `dashboard/backend/src/metrics/instrumentDatastores.test.ts`
- Modify: `dashboard/backend/src/index.ts`
- Modify: `dashboard/backend/src/redis.ts`
- Modify: `dashboard/backend/src/db/index.ts`

- [ ] **Step 1: Write failing backend tests**

Use `node:test`, `node:assert/strict`, Express, and Supertest. Prove:

- `/api/guilds/123456789012345678/config` records route `/api/guilds/:guildId/config`, never the raw ID.
- response byte counting works for `res.json`, chunked `res.write` + `res.end`, and empty responses.
- request bytes use only `content-length`, never the parsed body.
- statuses map to `2xx|3xx|4xx|5xx|other`; unmatched requests use `__unmatched__`.
- the finish/close race records once.
- `PERF_METRICS_ENABLED=false` records nothing and responses remain byte-identical.
- Redis/pg wrappers preserve success and original errors, never emit argument/parameter values, and record per-operation latency via `observe()`.

- [ ] **Step 2: Run backend tests and verify RED**

Run:

```bash
npm run build -w shared
npm test -w dashboard/backend
```

Expected: FAIL because the new `src/metrics/*.test.ts` files are picked up by the existing glob and import runtime/middleware modules that do not exist. Do not pass `--test-name-pattern` after the positional file glob: Node ignores it there, and a zero-match filter can exit successfully.

- [ ] **Step 3: Implement backend runtime and middleware**

Mirror the bot's collector and 60-second one-EVAL flush semantics. `measureApiRequests` must start before Helmet/session/routes, wrap `res.write` and `res.end` without changing overload behavior, and record on `finish` or `close` exactly once. Route labels come only from Express mount/route templates; never use `originalUrl`, `path`, query strings, params, or headers.

The runtime exports:

```ts
export function startApiMetrics(redis: Redis): void;
export async function stopApiMetrics(): Promise<void>;
export function apiMetricsMiddleware(req: Request, res: Response, next: NextFunction): void;
export function recordApiOperation(lane: 'redis' | 'postgres', operation: string, bytes?: SampledBytes): void;
export function observeDatastoreOperation(lane: 'redis' | 'postgres', operation: string, milliseconds: number): void;
```

- [ ] **Step 4: Wire Redis, PostgreSQL, and shutdown**

- Instrument the shared backend Redis client immediately after construction.
- Instrument new pg clients from the pool `connect` event.
- Register API middleware before Helmet and sessions so session Redis time is included.
- Flush metrics before `db.end()` and `redis.quit()` in shutdown.
- Telemetry failures remain best-effort and must never change HTTP status or error identity.

- [ ] **Step 5: Verify GREEN**

Run:

```bash
npm run build -w shared
npm test -w dashboard/backend
npm run build -w dashboard/backend
```

Expected: backend tests PASS; TypeScript build exits 0.

- [ ] **Step 6: Commit**

```bash
git add dashboard/backend/src
git commit -m "feat(metrics): instrument API and datastore boundaries"
```

### Task 4: Reproducible probes, snapshots, ledger, and CI

**Files:**
- Create: `bot/scripts/probe-gateway-compression.mjs`
- Create: `scripts/perf-net-snapshot.mjs`
- Create: `scripts/perf-net-snapshot.test.mjs`
- Create: `scripts/matcher-benchmark.mjs`
- Create: `docs/measurement/wire-ledger.md`
- Modify: `docs/monitoring.md`
- Modify: `docs/testing.md`
- Modify: `package.json`
- Modify: `bot/package.json`
- Modify: `.github/workflows/ci.yml`

- [ ] **Step 1: Write failing script tests**

`perf-net-snapshot.test.mjs` must test exported pure parsers:

```js
test('parses eth0 RX and TX bytes from proc net dev', () => {
  const sample = 'eth0: 123 1 0 0 0 0 0 0 456 2 0 0 0 0 0 0';
  assert.deepEqual(parseNetDev(sample, 'eth0'), { rxBytes: 123, txBytes: 456 });
});

test('computes non-negative deltas for identical container sets', () => {
  assert.deepEqual(diffSnapshots(before, after), expected);
});
```

Run: `node --test scripts/perf-net-snapshot.test.mjs`  
Expected: FAIL because the snapshot module does not exist.

- [ ] **Step 2: Implement scripts minimally**

- `bot/scripts/probe-gateway-compression.mjs`: use `createRequire(import.meta.url)('zlib-sync')` because bare `require` does not exist in ESM. Print JSON `{ "compression": "zlib-stream" }` on success; print a JSON error object and exit nonzero when unavailable or unloadable. This path ships through the existing `COPY bot ./bot` image step and resolves the same dependency discord.js uses.
- `perf-net-snapshot.mjs`: execute `docker exec <allowlisted-container> cat /proc/net/dev`, parse `eth0`, capture UTC timestamp and git SHA, write JSON only to an explicitly supplied `--output`; support pure `parseNetDev` and `diffSnapshots` exports. Allowlisted containers: `wall-e-bot`, `wall-e-backend`, `wall-e-frontend`, `wall-e-postgres`, `wall-e-redis`.
- `matcher-benchmark.mjs`: fixed seeded corpus, 205 rules, warmup, no-hit/hit cases, current implementation and a clearly labeled benchmark-only precompiled hypothesis; output JSON and human-readable microseconds/message. Do not claim an end-to-end multiple.

- [ ] **Step 3: Add scripts and CI probe**

Add package scripts:

```json
"test:scripts": "node --test scripts/*.test.mjs",
"perf:net-snapshot": "node scripts/perf-net-snapshot.mjs",
"perf:matcher": "node --import tsx scripts/matcher-benchmark.mjs"
```

Make root `test` run `test:scripts` before workspace tests. The CI test job invokes workspace tests directly and bypasses the root script, so add a `Run script tests` step executing `npm run test:scripts` after its existing test step.

In the Docker CI job, add `load: true` to the bot `docker/build-push-action` step so the tagged image is available to later steps, then run:

```yaml
      - name: Probe gateway compression in built image
        run: docker run --rm --entrypoint node wall-e-bot:test /app/bot/scripts/probe-gateway-compression.mjs
```

Do not weaken optional-dependency failures silently.

- [ ] **Step 4: Write ledger and operational documentation**

`docs/measurement/wire-ledger.md` must include:

- frozen baseline commit, topology, start/end UTC, workload units, cache warmth;
- raw container RX/TX deltas and normalized bytes per message/request;
- application attribution boundary for API, Discord REST, pg, and Redis, each labeled as pre-encryption payload or on-wire;
- explicit residual definitions for browser-to-nginx static assets, bot-to-Discord Gateway, and TLS/WebSocket/HTTP framing so each container total is either at least 95% attributed or its residual is reported;
- browser static class split from nginx access logs and frontend container RX/TX; Gateway totals from the bot container plus compression-state explanation, never claimed as payload attribution;
- soak definition with exact before/after commands, message/request workload units, cache-warmth notes, and window rules: seven representative days for acceptance and every shorter window labeled preliminary;
- note that the scripts plus ledger query commands are the production soak harness; a production-shaped staging replay is deferred until the first behavioral PR needing pre-production comparison;
- p50/p95/p99 absolute milliseconds and improvement multiples;
- residual percentage and explanation when attribution is below 95%;
- Gateway compression activity and controlled staging comparison;
- exact commands to take before/after snapshots and query hourly Redis hashes;
- explicit statement that historical 46.4% browser savings do not count against this baseline.

Amend `docs/monitoring.md` to describe the bounded eight-day measurement window, kill switch, retention, privacy rules, and removal review. Amend `docs/testing.md` with script tests, matcher benchmark, image probe, and short-soak verification.

- [ ] **Step 5: Verify scripts and full repository**

Run:

```bash
node --test scripts/perf-net-snapshot.test.mjs
npm run perf:matcher
npm run build -w shared
npm test
npm run lint --workspaces --if-present
npm run build
npm run audit:prod
docker build -f docker/Dockerfile.bot -t wall-e-bot:measurement-test .
docker run --rm --entrypoint node wall-e-bot:measurement-test /app/bot/scripts/probe-gateway-compression.mjs
```

Expected: all commands exit 0; benchmark reports finite positive values; probe reports `zlib-stream`.

- [ ] **Step 6: Commit**

```bash
git add scripts bot/scripts docs/measurement docs/monitoring.md docs/testing.md package.json bot/package.json .github/workflows/ci.yml
git commit -m "feat(metrics): add reproducible wire ledger tooling"
```

### Task 5: Final privacy, failure, and scope verification

**Files:**
- Modify only files required to resolve review findings.

- [ ] **Step 1: Run the privacy grep and metric registry tests**

Run:

```bash
rg -n "guildId|userId|channelId|messageId|token|content|payload|originalUrl|req\.path" shared/src/measurement.ts shared/src/index.ts bot/src/utils/perfMetrics.ts bot/src/utils/instrumentRedis.ts bot/src/utils/instrumentPg.ts bot/src/events/messageCreate.ts bot/src/events/messageUpdate.ts bot/src/services/AutoModService.ts bot/src/services/LevelingService.ts bot/src/structures/Client.ts bot/src/services/CacheService.ts bot/src/services/DatabaseService.ts dashboard/backend/src/metrics dashboard/backend/src/index.ts dashboard/backend/src/redis.ts dashboard/backend/src/db/index.ts
npm run test -w bot -- --runInBand tests/utils/measurement.test.ts tests/utils/perfMetrics.test.ts
npm test -w dashboard/backend
```

Expected: any matches are benign legitimate `content-length` header reads, type names, comments, or explicit rejection tests; no emitted labels or stored values contain forbidden data.

- [ ] **Step 2: Exercise failure behavior**

Tests must prove Redis flush failure, datastore rejection, disabled metrics, series overflow, and shutdown flushing do not change application results or errors.

- [ ] **Step 3: Run all fresh verification**

Run:

```bash
npm run build -w shared
npm test
npm run lint --workspaces --if-present
npm run build
npm run audit:prod
git diff --check
```

Expected: zero failures; lint has zero errors; builds and audit exit 0; diff check is clean.

- [ ] **Step 4: Request two-stage review**

First request spec-compliance review against `docs/superpowers/specs/2026-12-25-wire-runtime-optimization-design.md`. Resolve every missing/extra requirement. Then request code-quality/security review of the complete diff and resolve every critical or important finding.

- [ ] **Step 5: Open the PR and collect a short soak**

Push `perf/measurement-ledger`, open a PR against `main`, and require all GitHub checks. After merge and safe deployment, take an immediate before snapshot, run a short operational soak, take an after snapshot, and populate a clearly labeled preliminary ledger. The acceptance baseline remains the required seven-day representative window; do not call a short soak the final baseline.

---

## Rollback

- Runtime kill switch: set `PERF_METRICS_ENABLED=false` and restart bot/backend.
- Code rollback: revert the measurement PR; it creates no schema migrations and no persistent keys beyond eight-day Redis TTLs.
- Redis pressure: disable metrics; hourly keys expire automatically.
- Measurement artifacts contain aggregate counters only and can be deleted without affecting application state.
