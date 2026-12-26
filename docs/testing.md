# Testing and local development

This is the authoritative verification route for the repository. Run commands from the repository root on Node.js 20.19.4, which matches CI.

## Automated verification

Install the locked dependency tree, then run the retained suites and builds:

```bash
npm ci
DATABASE_URL=postgresql://test:test@127.0.0.1:1/test \
REDIS_URL=redis://127.0.0.1:1 \
DISCORD_TOKEN=test-token-for-ci \
DISCORD_CLIENT_ID=123456789012345678 \
NODE_ENV=test \
npm test
npm run build
npm run lint --workspaces --if-present
npm run audit:prod
```

`npm run build` compiles `shared` once before the bot, backend, and frontend consumers. The current automated suites are unit and migration-discovery tests and do not require live PostgreSQL, Redis, or Discord connections. They are not database integration coverage.

The configured workspace lint command currently exercises only `bot`, because the backend and frontend do not define lint scripts. Expanding lint coverage is separate work; do not interpret a passing lint job as repository-wide lint coverage.

The production audit is a visible CI policy check. Treat a failure as an outstanding dependency finding; do not disable or weaken the policy to make CI green.

The root `npm test` runs the script tests (`npm run test:scripts`) before the workspace suites. The CI test job invokes workspace tests directly, so it also has an explicit `Run script tests` step.

## Performance and measurement verification

- **Script tests** — `npm run test:scripts` runs `node --test scripts/*.test.mjs`. These cover the pure parsers and CLI argument handling of `scripts/perf-net-snapshot.mjs` (interface-counter parsing, snapshot diffing, allowlist enforcement).
- **Matcher benchmark** — `npm run perf:matcher` runs a deterministic matcher-stage microbenchmark (fixed seed, exactly 205 rules, checksummed corpus, warmup, hit and miss cases). It imports the real matcher from `bot/src/utils/wordFilterRephrase.ts` and compares it against a clearly labeled benchmark-only precompiled hypothesis. Self-checks (rule count, differential equivalence, hit/miss corpus integrity) must pass, and every reported time must be finite and positive or the script exits 1. It is a regression gate for the matcher stage only — never quote its ratio as an end-to-end speedup.
- **Gateway compression image probe** — verify inside the actual bot image, not just locally:

  ```bash
  docker build -f docker/Dockerfile.bot -t wall-e-bot:measurement-test .
  docker run --rm --entrypoint node wall-e-bot:measurement-test /app/bot/scripts/probe-gateway-compression.mjs
  ```

  Expected output is exactly `{"compression":"zlib-stream"}` with exit 0. A JSON error object with nonzero exit means zlib-sync is missing or unloadable in the image; do not weaken the optional dependency to make this pass. CI runs the same probe in the Docker job against `wall-e-bot:test`. Locally, `npm run probe:gateway-compression -w bot` runs the same script against the workspace tree.
- **Short-soak verification** — container wire deltas are captured with `scripts/perf-net-snapshot.mjs` (allowlisted compose containers only, explicit `--output`, exclusive create, UTC timestamp and git SHA recorded):

  ```bash
  npm run perf:net-snapshot -- --output measurements/<label>-before.json
  # ...run the workload window...
  npm run perf:net-snapshot -- --output measurements/<label>-after.json
  npm run perf:net-snapshot -- --diff measurements/<label>-before.json measurements/<label>-after.json
  ```

  The diff refuses mismatched container sets and nondecreasing counters, so a container restart can never masquerade as a delta. Query the hourly measurement hashes with the commands in [docs/measurement/wire-ledger.md](measurement/wire-ledger.md). Short soaks are useful only as preliminary checks; acceptance requires seven representative days per the ledger's window rules.

## Local Compose environment

Copy `.env.example` to `.env` and supply the required Discord credentials, `SESSION_SECRET`, and the 64-character hexadecimal `TOKEN_ENCRYPTION_KEY`. Then start the development stack:

```bash
npm run docker:dev
# Equivalent explicit command:
docker compose -f docker/docker-compose.dev.yml up --build
```

Development endpoints:

| Service | Endpoint |
|---|---|
| Frontend dashboard | `http://localhost:3002` |
| Backend API | `http://localhost:3001` |
| PostgreSQL | `localhost:5432` |
| Redis | `localhost:6379` |

Run migrations through the maintained workspace runner:

```bash
npm run db:migrate
```

The runner discovers ordered SQL and data migrations, locks concurrent runners, wraps each pending migration in a transaction, and verifies stored checksums. Never edit an applied migration; add a new forward migration.

Register slash commands only against an intentional Discord application:

```bash
npm run deploy-commands -w bot
```

## Manual smoke checks

Automated tests do not replace Discord/OAuth checks. For a release candidate, use a non-production guild and verify:

1. Discord OAuth login and logout, including an expired-session redirect.
2. A retained settings update appears in the bot without overwriting unrelated settings.
3. One moderation action, ticket open/close, and custom command execution.
4. A scheduled message and auto-delete rule through one bot process.
5. Manual configuration snapshot create, restore, and delete, remembering that this is not a database backup.
6. `/health` for liveness and `/health/ready` for PostgreSQL/Redis readiness.

Do not use live-guild actions or deploy commands as part of ordinary unit verification.

## Container and Compose checks

Build the frontend production image, including its TypeScript pass, and render every Compose variant before deployment:

```bash
docker build -f docker/Dockerfile.frontend -t wall-e-frontend:test .
docker compose --env-file .env -f docker/docker-compose.dev.yml config --quiet
docker compose --env-file .env -f docker/docker-compose.yml config --quiet
```

These commands validate configuration and images only. Deployment steps and the required migrate-before-replacement order live in [README.md](../README.md#production-compose-deployment).
