# Wire and Runtime Optimization Design

**Date:** 2026-12-25  
**Status:** Proposed  
**Scope:** Browser/dashboard, bot/Discord, PostgreSQL, and Redis traffic; bot message-processing and dashboard/API latency.

## Objective

Reduce normalized application bytes sent and received over the wire by at least 50% against a production baseline recorded by the measurement PR on the then-current deployment, while pursuing a 10x reduction in current-production p95 latency where the application controls the work. The current deployment already includes the merged browser and Gateway changes described below; their historical savings are context, not progress against the new baseline.

The two targets have different boundaries:

- The byte target covers browser-to-dashboard, bot-to-Discord Gateway and REST, and application-to-PostgreSQL/Redis traffic.
- The latency target covers end-to-end bot message processing and dashboard/API responses, with per-stage measurements separating application work from Discord network time.

A literal 10x end-to-end improvement is not promised before measurement. Discord dispatch, REST, and processing time impose a floor outside this application's control. The program must report that floor rather than relabel or conceal a missed target.

## Evidence Already Available

These figures come from the pre-spec browser capture, read-only production queries, and an ad-hoc matcher benchmark. They are useful hypotheses, but none is yet reproducible from a committed artifact. The measurement PR must commit the ledger, the exact production-safe query definitions, and the matcher benchmark script. Until then, exclude these figures from acceptance arithmetic and label them unverified in reports.

The existing browser optimizations reduced a recorded cold session from 506,571 bytes to 271,544 bytes, a 46.4% reduction. Within that session:

- cold API bytes fell 80.6%;
- warm API bytes fell 79.1%;
- admin polling traffic fell 100%;
- cold asset bytes fell 24.9%; and
- entry-route loading fell 59%.

Discord Gateway zlib compression was already merged, but `zlib-sync` is an optional native dependency and the image can fall back to uncompressed operation. The expected 70-85% reduction has not been verified on the production workload and therefore does not count toward the target. The measurement PR must expose whether compression is active in the deployed image and compare a controlled compressed/uncompressed staging run before attributing a benefit.

The current production data shape is small: four guild configurations, an average of 51.3 blocked-word rules per guild, a maximum of 205 rules, and 71 enabled custom commands across three guilds. PostgreSQL statistics show high call volume against tiny configuration tables; they do not justify elaborate database scaling.

The current message path repeatedly reads guild configuration, performs Redis and database work for leveling, compiles regular expressions per message, and issues a ticket activity `UPDATE` for every guild message. A synthetic benchmark using 205 blocked-word rules measured:

| Case | Current | Precompiled | Improvement |
|---|---:|---:|---:|
| No match | 172.40 microseconds/message | 17.53 microseconds/message | 9.8x |
| Match | 185.50 microseconds/message | 22.46 microseconds/message | 8.3x |

This is evidence for a matcher-stage improvement, not yet evidence for a 10x end-to-end improvement.

## First-Principles Review

### What is unnecessary or weakly assumed

1. **Optimizing before establishing a complete byte ledger.** The browser result is measured, but Gateway, Discord REST, PostgreSQL, and Redis wire bytes are not. Those surfaces must be measured before further savings are credited.
2. **Treating tiny-table sequential scans as a database-index problem.** With four guild configs and 71 commands, repeated calls are the problem. Eliminating calls is preferable to tuning scans.
3. **Compiling the same rules for every message.** Rules change infrequently and messages arrive frequently. Compilation belongs on configuration refresh, not in the message path.
4. **Reading the same guild configuration independently for AutoMod, leveling, and custom commands.** One message needs one coherent runtime view, not several cache/database lookups.
5. **Updating ticket activity in channels that cannot be open tickets.** The database round trip is avoidable when channel membership is known locally.
6. **Fetching Discord metadata when the bot or a bounded snapshot already has it.** Cache-first lookup and request coalescing should precede any new infrastructure.
7. **Assuming compression estimates are results.** Gateway compression remains a hypothesis until wire bytes are observed before and after it.
8. **Assuming 10x end-to-end latency is always physically possible.** Application stages may improve by 10x while an external network floor limits the end-to-end multiple.
9. **Building a cross-table mutation clock to beat already accepted TTLs.** Existing cache TTLs define the current staleness contract. A new durable version table and a hook on every mutation would add coordination risk without improving the required bound.

### What should be deleted

After replacements have baked successfully, delete:

- per-message blocked-word and custom-command regular-expression compilation;
- duplicate per-message guild-config reads;
- the uncached prefix/config database read in the custom-command path;
- the leveling pre-read and multi-round-trip transaction when a single atomic statement has equivalent semantics;
- ticket activity updates for channels not known to contain open tickets;
- superseded read-through helpers and feature-flag fallbacks after the final production bake; and
- instrumentation that collects no decision-useful signal after the final report, while retaining low-cardinality operational metrics.

### What should not be built

Do not add sharding, workers, CQRS, a new message queue, Aho-Corasick, database partitioning, or multi-replica coordination for the present workload. Do not select an external CDN vendor as part of this program. Do not weaken ticket or XP durability to obtain benchmark wins.

## Measurement Contract

The first optimization PR is measurement-only. No later change counts toward either target without an apples-to-apples before/after result.

### Byte accounting

Measure bytes sent and received for:

- browser to nginx/dashboard, by asset and API response class;
- nginx to backend;
- backend to PostgreSQL and Redis;
- bot to PostgreSQL and Redis;
- bot to Discord Gateway; and
- bot to Discord REST, by endpoint class.

Use container or interface RX/TX counters as the authoritative total over a fixed soak window. A container's interface total mixes its external and datastore lanes and is not authoritative for per-lane attribution. Use application counters for attribution: operation counts, response classes, and aggregate encoded byte sizes.

Normalized bytes means lane bytes divided by frozen workload units: messages for bot lanes and requests for API/browser lanes, split further where payload class materially differs. Report raw totals and normalized values; the acceptance gate uses normalized values. Application-attributed subtotals should explain at least 95% of the corresponding container total or explicitly report the residual as TLS, WebSocket, HTTP, or other framing overhead. Do not pretend pre-encryption payload counters can exactly equal interface bytes.

Record the protocol boundary used for every number. Compressed browser and Gateway wire bytes must not be compared with uncompressed application payload sizes.

### Latency accounting

Record p50, p95, and p99 for:

- message received to handler completion;
- dashboard/API request received to response completion;
- whitelist, config/snapshot, spam, word matching, link matching, command matching, leveling cooldown, XP persistence, ticket activity, Discord REST, PostgreSQL, and Redis stages.

Report both absolute milliseconds and improvement multiples. Separate Discord-controlled time from application-controlled time wherever possible.

### Workload and comparison rules

- Establish a continuous aggregate-only production baseline for at least seven representative days before declaring a program result.
- Use the current production rule and command distribution, observed message mix, API route mix, cache warmth, and response status mix.
- Keep deployment topology, observation window, and workload normalization constant across comparisons.
- Supplement production measurement with a reproducible production-shaped staging replay and unit microbenchmarks.
- Treat statistically sparse routes separately rather than allowing them to distort aggregate percentiles.

### Privacy and cardinality

Metrics may contain stage names, route templates, operation classes, status classes, counters, histograms, and byte totals. They must never contain message content, payload bodies, tokens, session data, attachment URLs, SQL parameters, Redis values, or raw user/guild/channel/message IDs.

Guild-level canary analysis must use a short-lived in-memory ordinal or a tightly bounded allowlist label, never a raw identifier. CI must test metric names and label keys against an allowlist.

## Proposed Runtime Design

### 1. One versioned runtime snapshot per guild

Create an in-process, immutable snapshot containing the parsed guild configuration and the derived data needed by the message path: AutoMod settings, leveling settings, command prefix, custom commands, and compiled matchers. Keep whitelist resolution independent because its existing 60-second Redis read-through is security-sensitive, bounded, and fail-closed. Keep the open-ticket channel set as a separate runtime index because ticket transitions have different update and fallback semantics.

Each message obtains one snapshot reference and passes it through the pipeline. A refresh builds a complete replacement and swaps it atomically; readers never observe a partially rebuilt snapshot.

Reuse existing delete-on-write invalidation and add Redis pub/sub only as a fast notification after a successful commit. Snapshot components retain the cache TTLs they replace: 300 seconds for guild config and 60 seconds for custom commands. Lazy expiry triggers a single-flight PostgreSQL rebuild, so lost pub/sub cannot extend staleness beyond today's bound. Do not add a version table, an authoritative mutation clock, or a separate reconciliation loop.

Each in-process snapshot has a monotonically increasing local generation for diagnostics and atomic swaps; it is not a distributed consistency protocol. On restart, the bot rebuilds snapshots from PostgreSQL. Redis accelerates invalidation; PostgreSQL remains the source of truth.

### 2. Compile matchers when snapshots change

Compile blocked-word rules and custom-command regular expressions once while building the snapshot. Pre-normalize allowed link domains at the same time. Reset any stateful regular expression before each use and preserve existing per-rule match collection, ordering, and response behavior.

The edit path in `messageUpdate.ts` re-runs AutoMod and edit-enabled custom commands; it must use the same snapshot and compiled matchers as `messageCreate.ts`.

Keep matcher compilation in its own PR even if the snapshot type reserves a field for it. This isolates semantic risk and permits differential testing against the old implementation.

### 3. Simplify leveling without weakening correctness

Replace the member pre-read plus transaction sequence with one PostgreSQL round trip that inserts or increments XP, message count, and derived level and returns the values needed for the existing reward semantics. The current code compares against the stored pre-update level; the replacement must preserve that behavior under concurrent grants. If a single readable statement cannot return an exact old/new result without fragile SQL, prefer a simple stored SQL function or retain the transaction rather than silently switching to a formula-derived previous level. Evaluate dropping the derivable `level` column separately, but do not couple that migration to the hot-path PR without evidence that its complexity is justified.

Do not add an in-process cooldown front cache by default. At the current scale it duplicates Redis authority and creates expiry/failover edge cases. Reconsider it only if measurement shows a material p95 contribution; if built, a failed `SET NX` must return `PTTL` atomically and the local denial must expire no later than that remaining authoritative lifetime.

Concurrency tests must prove the new statement cannot double-grant, lose XP, or emit duplicate level-up events.

### 4. Gate ticket activity by known open channels

Maintain an in-process set of channels whose tickets are open or claimed. Load it at startup, update it synchronously with successful ticket state transitions, and reconcile it on the existing 60-second scheduler tick rather than a new loop. All current ticket-state mutation paths are bot-side; tests must enumerate them. Only known-member channels skip the existing predicate check: while startup or reconciliation state is uncertain, fall back to the current database update.

This deletes zero-row updates from ordinary guild channels. It does not batch, delay, or make asynchronous an update for a known open ticket. If membership is uncertain or the index is not ready, fall back to the existing update path.

Add or adjust a partial index only if an `EXPLAIN (ANALYZE, BUFFERS)` on the actual ticket queries demonstrates a need. The primary win is deleting calls, not indexing a tiny lookup.

### 5. Serve Discord metadata cache-first

In the bot, check discord.js member and channel caches before making REST calls. Coalesce concurrent misses by key so they produce one in-flight request.

For dashboard endpoints that currently require Discord roles, channels, emojis, or stats, first reuse the backend's existing short-TTL Redis read-through and in-flight-coalescing pattern. These are user-initiated admin reads, not a per-message lane. Only if measurement still shows material latency or wire cost should the bot maintain bounded Redis snapshots from Gateway state and events. The backend then reads those snapshots first and falls back to live Discord REST when a snapshot is absent, too old, incomplete, or the bot is unhealthy.

Any bot-maintained metadata entries need schema versions, update timestamps, TTLs, explicit size caps, and a defined fallback when Redis rejects writes. Never store message content. Measure the added bot-to-Redis traffic: if maintaining a snapshot costs more bytes than it removes from Discord/backend traffic, delete that snapshot path.

### 6. Finish low-risk browser byte work

Add display-appropriate size parameters to unsized Discord CDN avatar, icon, and emoji URLs. Preserve existing precompressed static assets, immutable caching, route splitting, and reduced polling. Add a browser-transfer budget to prevent regression rather than introducing a new CDN layer without evidence.

## Failure Semantics

- **Whitelist:** keep the existing independent fail-closed read-through. Under the current implementation, revocation takes effect within its 60-second TTL; do not claim immediate revocation unless a tested invalidation hook is added. If Redis is unavailable, read PostgreSQL; if the authoritative check fails, deny.
- **Configuration:** fall back from Redis coordination to PostgreSQL. A last-good snapshot may be served only within the same maximum staleness already permitted by current cache TTLs. Beyond that bound, use the current failure behavior.
- **Invalidation:** pub/sub is a fast-path notification; lazy TTL expiry is the correctness bound. Refreshes are single-flight per guild.
- **Discord metadata:** stale or absent snapshots fall back to live Discord. If both fail, preserve the endpoint's current explicit error rather than returning invented empty data.
- **Metrics:** telemetry failure must not block message handling or API responses. Drop or aggregate metrics under backpressure; never buffer unbounded payload detail.
- **Rollout:** every behavioral optimization has a feature flag and a tested old path until its bake completes.

## Testing Strategy

Use test-driven changes for every behavioral PR.

1. **Measurement tests:** validate byte-boundary accounting, histogram units, label allowlists, and absence of forbidden content. Use best-effort Redis aggregate counters and fixed-bucket histograms, consistent with the repository's existing health-key approach; do not introduce a metrics stack for four guilds.
2. **Snapshot tests:** cover initial load, atomic swap, concurrent readers, invalidation, lost pub/sub followed by TTL expiry, restart, Redis failure, PostgreSQL fallback, TTL bounds, and independent fail-closed whitelist behavior.
3. **Matcher differential tests:** run old and new implementations over generated and curated corpora covering Unicode, punctuation, word boundaries, wildcard rules, case sensitivity, overlapping rules, invalid regexes, stateful regex reuse, hits, misses, and the `messageUpdate` edit path. Require identical results.
4. **Leveling integration tests:** cover concurrent grants, cooldowns, reconnect, inserts, increments, level boundaries, message counts, rollback, and event parity.
5. **Ticket tests:** enumerate and cover every actual status mutation path, including boot load, create, close, channel deletion, scheduler auto-close, reconciliation, uncertain membership fallback, and unchanged `last_activity` semantics. Do not invent unsupported claim or reopen transitions merely because the schema permits those statuses.
6. **Metadata tests:** cover Gateway updates, TTL/schema rejection, bot health, bounded eviction, live fallback, and N concurrent misses producing one REST call.
7. **Performance gates:** compare production-shaped p50/p95/p99 and exact byte totals. A microbenchmark is a regression gate for its stage, not a substitute for end-to-end measurement.
8. **Operational drills:** disable each feature flag, restart bot/backend, interrupt Redis, and verify recovery before broad rollout.

## PR and Rollout Sequence

Each PR is independently reviewable, benchmarked, revertible, and deployed before the next behavioral layer depends on it.

1. **Measurement:** privacy-safe Redis aggregate counters, fixed-bucket latency histograms, production-shaped soak harness, Gateway compression-activity probe, committed reproducibility artifacts, and baseline ledger. Amend `docs/monitoring.md` to distinguish this bounded measurement program from a permanent metrics stack. No behavior change.
2. **CDN sizing:** display-sized Discord assets and browser-transfer regression budgets.
3. **Runtime snapshots:** immutable guild snapshot with a local generation, existing invalidation, pub/sub fast path, lazy TTL expiry, and shared parsed config. Matchers still use old semantics.
4. **Precompiled matchers:** blocked words, custom-command regexes, and normalized link-domain data, guarded by differential tests.
5. **Leveling:** single-statement XP update; add the local cooldown front cache only if measurements justify it.
6. **Open-ticket channel index:** eliminate ordinary-channel ticket updates while preserving known-ticket durability.
7. **Discord metadata:** first cache-first lookup, backend read-through caching, and coalescing; add bot-maintained Redis snapshots only for surfaces with measured residual net benefit.
8. **Final measurement and deletion:** run the final production comparison, remove obsolete paths and expired flags after a successful bake, and document the achieved boundaries honestly.

Roll out each behavioral PR in staging, then to the lowest-traffic production guild, then to all guilds. Use 48-72 hours for a canary and at least seven days for the full bake; extend windows when event volume is too low for stable p95. Roll back on error-rate regression, whitelist anomalies, XP parity failures, ticket activity anomalies, byte regression on another lane, or statistically meaningful p95 regression.

## Acceptance Criteria

The program is complete only when:

- a production ledger accounts for all in-scope wire lanes using consistent boundaries;
- total normalized production bytes are at least 50% below the measurement PR's frozen baseline, with raw totals also reported and normalization unchanged;
- p50/p95/p99 are reported for end-to-end and application-controlled stages;
- any 10x claim names the exact stage and workload that achieved it;
- Discord-controlled latency is shown separately when it prevents end-to-end 10x;
- functional parity, privacy tests, failure drills, and rollback drills pass;
- each optimization has a measured benefit greater than its ongoing complexity and wire cost; and
- superseded code and temporary flags have been removed after the production bake.

If the first ledger demonstrates that the remaining controllable lanes cannot physically yield 50%, stop and revise the target in writing before behavioral optimization PRs begin. Do not redefine normalization or quietly count the historical browser result. A measured feasibility limit is an acceptable finding; an ambiguous denominator is not.

If the measured system is already at or beyond a target, or a proposed layer has no net benefit, leave that part alone. The preferred order remains: delete, simplify, optimize, then automate.
