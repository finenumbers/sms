# Finenumbers SMS Service

White-label SMS messaging and billing platform with a client portal, admin panel, and two-phase kopek-accurate billing (`Hold -> Capture / Release`).

## Architecture

- **`packages/shared` (`@finenumbers/shared`)** — Pure TypeScript calculation engine (0 runtime dependencies): GSM-7 / UCS-2 encoding & PDU calculation, phone number normalization, `{{variable}}` template engine, integer kopek money arithmetic, and shared Client / Admin API DTOs.
- **`apps/server` (`@finenumbers/server`)** — Node.js 22 + Fastify 5 + PostgreSQL 16 + Drizzle ORM + `pg-boss` background workers (rate-limited SMS sending, DLR/inbound polling, TTL hold expiration, read-only number sync).
- **`apps/web` (`@finenumbers/web`)** — Lightweight multi-page TypeScript frontend built with Vite and `@knadh/oat` CSS.

## Quick Start (Docker Compose)

```bash
cp .env.example .env
docker compose up --build
```

- Client Portal: `http://localhost:3000/` (create client accounts in Admin Panel)
- Admin Panel: `http://localhost:3000/admin` (default admin: `admin@finenumbers.com` / `Admin12345!`)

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

## Testing & Build

```bash
# Run shared unit tests
npm run test:shared

# Run server integration tests (requires PostgreSQL)
npm run test:server

# Build all workspaces
npm run build
```

## Production Deployment

Production runs via **Portainer Stack** ([`docker-compose.prod.yml`](./docker-compose.prod.yml)), **GitHub Actions + GHCR** ([`.github/workflows/deploy.yml`](./.github/workflows/deploy.yml)), and an external **Nginx Proxy Manager**.

See [`docs/DEPLOY.md`](./docs/DEPLOY.md) and [`.env.production.example`](./.env.production.example) for the complete setup, Nginx Proxy Manager configuration, PostgreSQL backups, and Runexis webhook cutover checklist.
