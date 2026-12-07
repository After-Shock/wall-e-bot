# ADR-004: Monorepo Structure

## Status: Accepted

## Context
The project has three runtime components (bot, backend, frontend) that share types and constants. Options: separate repos or a monorepo.

## Decision
Single monorepo with npm workspaces: `bot/`, `dashboard/backend/`, `dashboard/frontend/`, `shared/`.

## Consequences
- **Enables:** Atomic commits across services; `@wall-e/shared` package for cross-service types; single git history; one Docker build context
- **Prevents:** Independent deployment cadence per service (all deploy together); service-specific CI optimization
- **Trade-offs:** `node_modules` at root + per-workspace creates hoisting complexity; all services must be compatible at any commit

## Alternatives
- **Separate repos:** Independent deployments but shared types require a published package or manual sync; cross-service changes need multiple PRs
- **Turborepo/Nx:** Would add build caching and task orchestration but adds tooling complexity for a small team

## Riker's Review
Monorepo is appropriate for this team size and deployment model (all-or-nothing Docker Compose deploy). If services diverge in deployment cadence (e.g., bot deploys hourly, dashboard weekly), reconsider.
