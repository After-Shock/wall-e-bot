# ADR-001: Raw SQL over ORM

## Status: Accepted

## Context
The backend needs to query PostgreSQL for guild configuration, user management, moderation logs, and complex multi-table operations. The choice between an ORM (Prisma, TypeORM, Drizzle) and raw SQL with `pg` driver affects query flexibility, type safety, and migration management.

## Decision
Use raw parameterized SQL via the `pg` driver directly. No ORM.

## Consequences
- **Enables:** Full SQL control; complex JSONB operations (`jsonb_set`, deep merge); custom index strategies; transaction control
- **Prevents:** Auto-generated migrations; ORM-level type safety for query results; automatic relation loading
- **Trade-offs:** Query results are typed manually (`as any` proliferates — see TECH_DEBT.md); schema and query must be kept in sync manually

## Alternatives
- **Prisma:** Type-safe queries but JSONB support is limited and JSONB-heavy `guild_configs` table would require awkward workarounds
- **Drizzle:** Lighter weight, better JSONB support, but adds complexity for a team already comfortable with SQL
- **TypeORM:** Heavy, decorator-based, poor JSONB story

## Riker's Review
The ORM rejection is valid for the JSONB-heavy config model. However, the absence of an ORM has allowed `as any` casts to proliferate. A zod-based result validator layer should be added at the service level to recapture type safety without adopting an ORM.
