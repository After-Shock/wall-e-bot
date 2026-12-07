# ADR-003: Session-Based Auth over JWT

## Status: Accepted

## Context
The dashboard SPA needs to authenticate users via Discord OAuth2. Options: stateless JWT tokens or server-side sessions stored in Redis.

## Decision
Use `express-session` with `connect-redis` store. Session ID in HttpOnly cookie. Sessions expire after 7 days.

## Consequences
- **Enables:** Instant session revocation (delete from Redis); no token expiry window; full server-side control; Redis persistence survives backend restarts
- **Prevents:** Stateless horizontal scaling without Redis (but Redis is already required); mobile app usage without cookie support
- **Trade-offs:** Redis becomes a dependency for all authenticated requests; Redis failure = all users logged out

## Alternatives
- **JWT (stateless):** Can't revoke without a blocklist (which defeats statelessness); 7-day JWTs create long attack windows if leaked
- **Short JWT + refresh token:** Adds complexity; still requires server-side refresh token store (equivalent to sessions)

## Riker's Review
Session auth is the right call for a web dashboard. The critical gap is that Redis runs without AOF persistence — a Redis restart logs everyone out. Enable `--appendonly yes` to close this gap. See FAILURE_MODES.md.
