# Wire Ledger — production baseline and comparison record

This ledger is the single record of the frozen production baseline and every
accepted before/after comparison for the wire/runtime optimization program.
Rules it enforces (from
[the design spec](../superpowers/specs/2026-12-25-wire-runtime-optimization-design.md)):

- Container interface RX/TX deltas over a fixed soak window are the
  authoritative **total**; application counters are the **attribution**. A
  container's interface total mixes external and datastore lanes and is never
  per-lane authoritative.
- Normalized bytes = lane bytes ÷ frozen workload units (messages for bot
  lanes, requests for API/browser lanes). Raw totals and normalized values are
  both reported; **the acceptance gate uses normalized values**.
- Application-attributed subtotals must explain **at least 95%** of the
  corresponding container total, or the residual is explicitly reported as TLS,
  WebSocket, HTTP, or other framing overhead. Pre-encryption payload counters
  are never pretended to equal interface bytes.
- Every number records its protocol boundary: compressed browser/Gateway wire
  bytes are never compared with uncompressed application payload sizes.
- **Seven representative days** of continuous aggregate-only production data
  are required before declaring a program result. **Every shorter window is
  labeled PRELIMINARY** and can never be an acceptance result.
- The historical browser optimization (a recorded cold session of 506,571 →
  271,544 bytes, a 46.4% reduction) is **context only. It does not count
  against, or toward, this baseline.** All targets are measured against the
  frozen production baseline recorded below, nothing else.

> **Status: NOT MEASURED.** Every baseline value below is an explicit
> placeholder. No baseline data has been invented. A value is filled in only
> from an exact command recorded in this ledger, at window end, before the
> eight-day Redis TTL expires the underlying hashes.

## 1. Frozen baseline

| Field | Value |
|---|---|
| Baseline commit (git SHA) | `<FROZEN-BASELINE-SHA — record via `git rev-parse HEAD` at freeze time>` |
| Deployment topology | `<TOPOLOGY — record: host, docker compose variant, container/image tags, nginx/Traefik config version>` |
| Window start (UTC) | `<YYYY-MM-DDTHH:MM:SSZ — record the timestamp inside the before-snapshot JSON>` |
| Window end (UTC) | `<YYYY-MM-DDTHH:MM:SSZ — record the timestamp inside the after-snapshot JSON>` |
| Window length | `<N days — must be ≥ 7 for acceptance; shorter = PRELIMINARY>` |
| Workload units (bot lanes) | Messages: sum of `bot.stage|stage=message.total` `:count` over the window (`<VALUE — not measured>`) |
| Workload units (API/browser lanes) | Requests: sum of `api.request*` `:count` over the window (`<VALUE — not measured>`) |
| Cache warmth | `<WARM or COLD — record how the window was entered (e.g. process uptime, Redis population state); keep identical across before/after>` |
| Rule/command distribution, message mix, route mix, status mix | `<RECORD — observed during the window; comparisons must keep these constant>` |
| Gateway compression state | `<ACTIVE (zlib-stream) / INACTIVE — verify with the image probe and ws logs; required for any Gateway byte comparison>` |

## 2. Raw container RX/TX deltas and normalized bytes

Exact commands (run from the repository root; the CLI allows exactly the five
compose containers, requires an explicit `--output`, refuses to overwrite an
existing file, and refuses to diff snapshots whose container sets differ or
whose counters moved backwards):

```bash
# Before the window (start):
npm run perf:net-snapshot -- --output measurements/<label>-before.json

# After the window (end):
npm run perf:net-snapshot -- --output measurements/<label>-after.json

# Deltas (JSON, nonnegative bytes per container):
npm run perf:net-snapshot -- --diff measurements/<label>-before.json measurements/<label>-after.json
```

Record the diff output verbatim, then normalize:

| Container | RX delta (bytes) | TX delta (bytes) | Messages or requests in window | RX bytes per unit | TX bytes per unit |
|---|---|---|---|---|---|
| wall-e-bot | `<not measured>` | `<not measured>` | `<bot units>` | `<computed>` | `<computed>` |
| wall-e-backend | `<not measured>` | `<not measured>` | `<API units>` | `<computed>` | `<computed>` |
| wall-e-frontend | `<not measured>` | `<not measured>` | `<browser units>` | `<computed>` | `<computed>` |
| wall-e-postgres | `<not measured>` | `<not measured>` | n/a (cross-check only) | n/a | n/a |
| wall-e-redis | `<not measured>` | `<not measured>` | n/a (cross-check only) | n/a | n/a |

wall-e-postgres and wall-e-redis totals are cross-checked against the sum of
client-side `datastore.op` bytes (bot + backend); the difference is protocol
framing, health checks, and replication overhead — report it, never absorb it.

## 3. Application attribution boundaries

Each lane below is labeled with its protocol boundary. All `:bytes` values in
Redis are **pre-encryption application payload**, never on-wire bytes; on-wire
totals come only from the container RX/TX deltas in section 2.

| Lane | Series (component hash) | Boundary | Byte semantics |
|---|---|---|---|
| Dashboard API | `api.request\|method=&route=&status=` (`perf:v1:api:*`) | pre-encryption payload | Exact: request content-length + exact response payload bytes (unsampled) |
| Discord REST | `discord.rest\|method=&route=&status=` (`perf:v1:bot:*`) | pre-encryption payload | Response `content-length` header only; request bodies are not counted |
| PostgreSQL (bot + backend) | `datastore.op\|lane=postgres&operation=` | pre-encryption payload | **Sampled estimate** (default: every 100th operation); `:sampled_bytes` + `:samples` allow extrapolation |
| Redis (bot + backend) | `datastore.op\|lane=redis&operation=` | pre-encryption payload | **Sampled estimate**, same semantics as PostgreSQL |
| Bot → Discord Gateway | none recorded | on-wire only | Not payload-attributed; see section 5 |

Attribution subtotals per window (fill from the Redis queries in section 8):

| Lane | Attributed bytes (window) | % of owning container total | Residual % | Residual explanation |
|---|---|---|---|---|
| API (wall-e-backend) | `<not measured>` | `<must be ≥ 95% or report residual>` | `<not measured>` | `<TLS + HTTP framing + /health probes + datastore sampling error>` |
| Discord REST (wall-e-bot) | `<not measured>` | `<≥ 95% or report>` | `<not measured>` | `<Gateway WS/TLS/WS framing dominates; see section 5>` |
| PostgreSQL (both) | `<not measured>` | `<≥ 95% or report>` | `<not measured>` | `<pg protocol framing, health checks, sampling error>` |
| Redis (both) | `<not measured>` | `<≥ 95% or report>` | `<not measured>` | `<redis protocol framing, sampling error>` |

**When attribution is below 95%**, the residual percentage and its explanation
are mandatory ledger entries — a gap is reported, never hidden or reallocated.

## 4. Residual definitions

Each container total is either ≥ 95% attributed or its residual is reported
under these fixed definitions:

- **Browser-to-nginx static assets** (wall-e-frontend + host nginx): residual
  of the frontend container total after subtracting the static asset class
  split (section 5). Composed of TLS handshake/bulk encryption overhead, HTTP
  header framing, and compression framing where nginx compresses.
- **Bot-to-Discord Gateway** (wall-e-bot): the bot container residual after
  subtracting Discord REST and datastore attribution. This is **on-wire
  WebSocket/TLS traffic and is never claimed as payload attribution** (section
  5). The Gateway compression state at window time must be recorded, because a
  compression change moves this residual without moving any payload counter.
- **TLS/WebSocket/HTTP framing** (all containers): the irreducible remainder
  on every container: TLS record overhead and handshakes, HTTP/1.1 and
  WebSocket frame headers, and (for datastores) wire protocol framing. This is
  the floor of every residual and the reason payload counters and interface
  counters can never be made equal.

## 5. Browser static split and Gateway totals (method, not attribution)

- **Browser static class split**: derive from the **nginx access logs** — group
  served bytes by asset class (`*.js`, `*.css`, `*.html`, images, fonts,
  sourcemaps) — and cross-check the class sum against the **wall-e-frontend
  container RX/TX delta** from section 2. Report the split as its own ledger
  table row set; it is the only place browser bytes are classed.
- **Gateway totals**: taken from the **wall-e-bot container RX/TX delta**
  (section 2) minus REST and datastore attribution. Record the **compression
  state** (zlib-stream active or not, per the image probe and ws logs) so a
  before/after window with different compression state is interpretable.
  Gateway bytes are **never** claimed as payload attribution: the measurement
  layer records no Gateway frame bytes, and the spec forbids comparing
  compressed wire bytes with uncompressed payload sizes.
- **Controlled staging comparison**: when a Gateway-affecting change is being
  evaluated, run a controlled staging comparison (same workload, compression
  state toggled or pinned, identical window length) and record it here as a
  separate PRELIMINARY or acceptance entry, never mixed with production
  windows.

## 6. Latency ledger

Record p50/p95/p99 as **absolute milliseconds** and as **improvement
multiples** (baseline ÷ new) for every series below. Derivation from the
hourly hashes: cumulative bucket counts (`:bucket:0`…`:bucket:13`, bounds
[1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000] ms, bucket 13 =
+Inf); the quantile's bucket is found by cumulative count, then linearly
interpolated within the bucket bounds. **If the quantile lands in the +Inf
bucket, report `>10000 ms` — never invent a number.**

| Stage / surface | Series | p50 (ms) | p95 (ms) | p99 (ms) | Multiple vs baseline |
|---|---|---|---|---|---|
| Message received → handler completion | `bot.stage\|stage=message.total` | `<not measured>` | `<not measured>` | `<not measured>` | `<n/a for baseline>` |
| Whitelist | `bot.stage\|stage=message.whitelist` | `<not measured>` | … | … | … |
| AutoMod (config/spam/words/links) | `bot.stage\|stage=message.automod`, `automod.config`, `automod.spam`, `automod.words`, `automod.links` | `<not measured>` | … | … | … |
| Leveling (config/cooldown/xp/levelup) | `bot.stage\|stage=leveling.*` | `<not measured>` | … | … | … |
| Commands / tickets | `bot.stage\|stage=message.commands`, `message.ticket` | `<not measured>` | … | … | … |
| Discord REST | `discord.rest.latency\|method=` | `<not measured>` | … | … | … |
| PostgreSQL | `datastore.latency\|lane=postgres&operation=` | `<not measured>` | … | … | … |
| Redis | `datastore.latency\|lane=redis&operation=` | `<not measured>` | … | … | … |
| Dashboard API request → response | `api.latency\|method=&route=&status=` | `<not measured>` | … | … | … |

Separate Discord-controlled time (Discord REST, Gateway) from
application-controlled time in every comparison. Statistically sparse routes
are reported separately, never allowed to distort aggregate percentiles. Edit
path stages carry `outcome=edit` and are separate series — record them
separately, never folded into create-path numbers.

## 7. Soak definition

A soak is one frozen comparison window:

1. Freeze the baseline: record section 1 (commit, topology, start, end, units,
   cache warmth) and take the **before** snapshot:
   `npm run perf:net-snapshot -- --output measurements/<label>-before.json`
2. Run the window: **≥ 7 representative days for acceptance**; every shorter
   window is labeled PRELIMINARY. Extend the window when event volume is too
   low for stable p95. Keep topology, window shape, and workload normalization
   constant.
3. Take the **after** snapshot:
   `npm run perf:net-snapshot -- --output measurements/<label>-after.json`
4. Immediately (within the eight-day TTL) run the Redis queries in section 8
   and record sections 2, 3, and 6 values into a ledger entry. After TTL
   expiry the hourly hashes are gone; the ledger entry is the record.
5. Compute normalized bytes, attribution percentages, residuals, and latency
   multiples; apply the ≥ 95% rule.

Workload units are the frozen counts from section 1 (messages / requests).
Cache-warmth notes are mandatory: a before/after pair entered with different
cache warmth is invalid.

**Harness status:** the snapshot CLI plus the Redis query commands in section
8 **are** the production soak harness. A reproducible production-shaped staging
replay is **deferred** until the first behavioral PR that needs a
pre-production comparison; until then, staging work uses unit microbenchmarks
(`npm run perf:matcher`, a regression gate for its stage only) and the
production windows above.

## 8. Ledger query commands

Hourly hashes: `perf:v1:bot:YYYYMMDDHH` and `perf:v1:api:YYYYMMDDHH` (UTC
hour), eight-day TTL, refreshed on every flush. Redis runs without auth in
`wall-e-redis`.

```bash
# One hour:
docker exec wall-e-redis redis-cli --no-raw HGETALL 'perf:v1:bot:2026122613'
docker exec wall-e-redis redis-cli --no-raw HGETALL 'perf:v1:api:2026122613'

# All 24 hours of a UTC day (example: 2026-12-26):
for h in $(seq -w 0 23); do
  docker exec wall-e-redis redis-cli HGETALL "perf:v1:bot:20261226${h}"
done
```

Field semantics per series key `<key>`: `<key>:count` (operations),
`<key>:bytes` (exact bytes where recorded), `<key>:sampled_bytes` +
`<key>:samples` (sampled datastore estimates), `<key>:total_ms` (summed
latency), `<key>:bucket:<j>` (latency histogram, bounds above). Zero-valued
fields are never created, so an absent field means zero.

Window aggregates (sum over all hours of the window):

| Aggregate | Value |
|---|---|
| Total bot messages (`bot.stage\|stage=message.total` count) | `<not measured>` |
| Total API requests (`api.request*` count) | `<not measured>` |
| Total REST response bytes (`discord.rest*` bytes) | `<not measured>` |
| Total API payload bytes (`api.request*` bytes) | `<not measured>` |
| Total datastore bytes, postgres lane (sampled) | `<not measured>` |
| Total datastore bytes, redis lane (sampled) | `<not measured>` |

## 9. Gateway compression activity

| Field | Value |
|---|---|
| Compression state during window | `<ACTIVE (zlib-stream) / INACTIVE — verify via `docker run --rm --entrypoint node wall-e-bot:<tag> /app/bot/scripts/probe-gateway-compression.mjs` and ws startup logs>` |
| Probe output recorded | `<paste the single JSON line the probe printed>` |
| Controlled staging comparison | `<none recorded / link to PRELIMINARY entry>` |

A change in compression state between before and after invalidates any Gateway
byte comparison; record both states and run the controlled staging comparison
from section 5 before drawing a conclusion.

## 10. Ledger entry template

Copy this block per window; fill every field or write `not measured`:

```markdown
## Window <label> — <ACCEPTANCE | PRELIMINARY>
- Baseline commit: <sha> | Compared commit: <sha>
- Start (UTC): <ts> | End (UTC): <ts> | Days: <n>
- Workload units: <messages> / <requests> | Cache warmth: <warm/cold>
- Snapshot before: measurements/<label>-before.json (gitSha <sha>, capturedAtUtc <ts>)
- Snapshot after: measurements/<label>-after.json (gitSha <sha>, capturedAtUtc <ts>)
- Raw deltas: <paste diff JSON>
- Normalized bytes: <table>
- Attribution: API <x>% | REST <x>% | pg <x>% | redis <x>% (≥95% rule: pass/fail; residual explanations)
- Latency p50/p95/p99 + multiples: <table>
- Gateway compression state: <active/inactive>; staging comparison: <link/none>
- Result: <improved / regressed / neutral> vs <target>, with normalized-value evidence
```

## Window preliminary-0831c7e — PRELIMINARY

This 69.513-second smoke window verifies that the deployed measurement path is
operational. It is **not** the frozen baseline, does not satisfy the seven-day
acceptance window, and makes no improvement or 50% wire-reduction claim.

- Baseline/deployed commit: `0831c7e44231637c41aa162bfd257e64c9e56977`
- Topology: `racknerd-big`, production Compose, bot/backend/frontend recreated;
  existing Postgres and Redis containers retained
- Start (UTC): `2026-12-26T16:34:15.018Z`
- End (UTC): `2026-12-26T16:35:24.531Z`
- Workload: 25 local `GET /health`, 25 local `GET /health/ready`, and
  25 local frontend `GET /` requests, plus three incidental live API requests
  recorded during the window (53 API requests total)
- Cache warmth: warm datastores; newly restarted bot and API processes
- Gateway compression: active; the deployed image probe returned
  `{"compression":"zlib-stream"}`
- Snapshots:
  `measurements/preliminary-0831c7e-before.json` and
  `measurements/preliminary-0831c7e-after.json`

### Raw deltas

| Container | RX bytes | TX bytes | Normalization |
|---|---:|---:|---|
| wall-e-bot | 4,743 | 8,839 | No message normalization; no controlled messages |
| wall-e-backend | 36,130 | 90,287 | 681.7 RX / 1,703.5 TX bytes per recorded API request (53) |
| wall-e-frontend | 14,233 | 31,579 | 569.3 RX / 1,263.2 TX bytes per controlled frontend request (25) |
| wall-e-postgres | 9,664 | 8,857 | Cross-check only |
| wall-e-redis | 13,328 | 3,093 | Cross-check only |

### Application attribution and residuals

- API `api.request` fields recorded 5,966 exact pre-encryption payload bytes.
  Against the backend container's 126,417 total interface bytes, that is 4.72%
  direct API-payload attribution and a **95.28% preliminary residual**. The
  residual includes HTTP/TCP framing, request headers, health-check datastore
  traffic, Redis/Postgres protocol traffic, and sampled rather than exact
  datastore attribution. This short synthetic window is unsuitable for the
  ≥95% acceptance test.
- Frontend nginx served 25 controlled 623-byte HTML bodies (15,575 bytes),
  34.00% of the frontend container's 45,812 interface bytes. The **66.00%
  preliminary residual** includes request/response headers, TCP framing, and
  connection effects. Static asset classes were not exercised.
- Bot, Postgres, and Redis attribution percentages were not computed: the
  window had no controlled Discord message workload and is too short for the
  first/every-100 datastore samples to be representative.

### Runtime verification

- Redis created both `perf:v1:api:2026122616` and
  `perf:v1:bot:2026122616`; observed TTLs were 691,169 and 691,170 seconds,
  respectively (approximately eight days).
- API route-template counts included `/health` = 25 and `/health/ready` = 26;
  no raw request path or Discord ID appeared in the keys inspected.
- Bot datastore fields used only fixed lane/operation labels such as
  `postgres/select`, `postgres/insert`, `redis/client`, and `redis/setex`.
- p50/p95/p99: not reported; one minute of synthetic traffic is not a useful
  latency distribution.
- Operational result: deployment healthy (backend readiness green, frontend
  HTTP 200, bot connected and serving four guilds). Performance result:
  **not measured**; collect seven representative days for acceptance.
