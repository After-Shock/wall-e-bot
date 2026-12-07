# ADR-002: JSONB for Guild Configuration

## Status: Accepted

## Context
Each Discord guild has dozens of configurable settings (leveling, moderation, tickets, logging, etc.) that evolve as features are added. Options are: one column per setting, one row per setting (EAV), or a single JSONB blob.

## Decision
Store guild configuration as a single `config JSONB` column in `guild_configs`. Feature areas are nested keys within the blob.

## Consequences
- **Enables:** Schema flexibility — adding a new setting requires no migration; deep merge updates via `jsonb_set`; single row per guild for simple lookups
- **Prevents:** Column-level indexing on config fields; FK constraints on config values; easy querying across guilds for a specific setting value
- **Trade-offs:** Config shape is not enforced at DB level — application must validate; TypeScript types for config must be maintained manually

## Alternatives
- **Column per setting:** Requires migration for every new feature; too rigid for a rapidly evolving feature set
- **EAV (key-value rows):** Querying is complex; no type safety; serialization overhead

## Riker's Review
Appropriate choice given rapid feature iteration. The risk is config schema drift. Mitigation: define a strict TypeScript type for the full config shape in `@wall-e/shared` and validate on read with Zod. Currently not implemented — this is tech debt.
