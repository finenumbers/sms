# Finenumbers SMS Service

White-label SMS messaging and billing platform with a client portal, admin panel, and two-phase kopek-accurate billing (`Hold -> Capture / Release`).

## Architecture

- **`packages/shared` (`@finenumbers/shared`)** — Pure TypeScript engine (0 runtime dependencies): GSM-7 / UCS-2 encoding & PDU calculation, Russian DEF phone normalization & formatting, `{{variable}}` template rendering, integer kopek arithmetic, and shared Client / Admin API DTOs.
- **`apps/server` (`@finenumbers/server`)** — Node.js 22 + Fastify 5 + PostgreSQL 16 + Drizzle ORM + `pg-boss` background workers (rate-limited SMS dispatch, DLR/inbound polling, TTL hold expiration, read-only number sync) + optional PSTN carrier/GAR lookup cache.
- **`apps/web` (`@finenumbers/web`)** — Lightweight multi-page TypeScript frontend built with Vite and `@knadh/oat` CSS.

### Key Architectural Guarantees

- **Strict white-label client isolation** — Upstream provider names and internal IDs never appear in the client UI, client bundles, `/api/client/*` or `/api/auth/*` payloads/errors, or client exports (enforced in CI via `npm run check:whitelabel`).
- **Two-phase kopek billing** — All balances and ledger entries use integer kopeks (`BIGINT`) with atomic `Hold -> Capture / Release` transitions and canonical row lock ordering (`clients FOR UPDATE` -> `outgoing_messages FOR UPDATE`).
- **Read-only provider numbers** — Upstream number inventory is synced read-only; the service never purchases, books, or releases numbers.
- **Scalable tables & exports** — Lossless microsecond UTC cursor pagination for infinite-scroll lists, original bulk XLSX storage in PostgreSQL (`campaign_source_files`), and streaming XLSX report generation after campaign finalization.
- **Single `app` replica** — Run **exactly 1 replica** of `app` (in-memory bulk upload buffer, login rate limiter, send-rate throttler, and worker timers).
- **Idempotent migrations** — Schema updates are applied via `npm run db:migrate` (`apps/server/src/db/migrate.ts` + `schema_migrations`), not `drizzle-kit push`.

For detailed engineering invariants and contributor rules, see [`AGENTS.md`](./AGENTS.md).

## Quick Start (Docker Compose)

```bash
cp .env.example .env
docker compose up --build
```

- Client Portal: `http://localhost:3000/` (create client accounts in Admin Panel)
- Admin Panel: `http://localhost:3000/admin` (default dev admin: `admin@finenumbers.com` / `Admin12345!`)

## Local Development

```bash
# 1. Install dependencies
npm install

# 2. Start PostgreSQL
docker compose up -d postgres

# 3. Copy env file
cp .env.example .env

# 4. Build shared engine
npm run build:shared

# 5. Run migrations and seed
npm run db:migrate
npm run db:seed

# 6. Run backend & frontend dev servers
npm run dev:server
npm run dev:web
```

## Verification, Testing & Build

```bash
# Build all workspaces
npm run build

# Typecheck all workspaces
npm run typecheck

# Verify client white-label bundle isolation (requires build)
npm run check:whitelabel

# Run shared unit tests
npm run test:shared

# Run frontend unit tests (happy-dom)
npm run test:web

# Run server unit & PostgreSQL integration tests (requires running PostgreSQL)
REQUIRE_DB_TESTS=true npm run test:server

# Verify production container build
docker build .
```

## Production Deployment

Production runs via **Portainer Stack** ([`docker-compose.prod.yml`](./docker-compose.prod.yml)), **GitHub Actions + GHCR** ([`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml)), and an external **Nginx Proxy Manager**:

- Every `push` / `pull_request` to `main` runs CI verification (`build`, `typecheck`, `check:whitelabel`, `test:shared`, `test:web`, PostgreSQL integration tests, and Docker build check) without deploying production.
- Publishing a stable **GitHub Release** (`vX.Y.Z`) from `origin/main HEAD` builds and publishes `ghcr.io/finenumbers/sms:vX.Y.Z` + `:latest` and triggers the Portainer stack webhook.

See [`docs/DEPLOY.md`](./docs/DEPLOY.md) and [`.env.production.example`](./.env.production.example) for the complete setup, Nginx Proxy Manager configuration, PostgreSQL backups, and Runexis webhook cutover checklist.
