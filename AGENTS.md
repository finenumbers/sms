# AGENTS.md — Finenumbers SMS Service

Permanent architecture, security, domain, API, UI, and release rules for this repository. Follow every rule below unconditionally unless the user explicitly overrides it.

## 1. Repository & Workspace Boundaries
- Monorepo workspaces:
  - `packages/shared` (`@finenumbers/shared`): **0 runtime dependencies** — pure TypeScript used by both server and browser (PDU/encoding, phone normalization, `{{var}}` templates, integer kopek math, shared DTOs).
  - `apps/server` (`@finenumbers/server`): Node.js 22, Fastify 5, PostgreSQL 16, Drizzle ORM, `pg-boss`.
  - `apps/web` (`@finenumbers/web`): Vite MPA, TypeScript, `@knadh/oat@1.1.0`.
- **Public repository (`finenumbers/sms`)**: never commit `.env*`, credentials, private server hostnames/SSH aliases, or internal audit reports.

## 2. Strict White-Label Isolation (Non-Negotiable)
- **Zero mentions of `Runexis` or `DIDAPI`** (or internal upstream provider IDs) in:
  - Client HTML/source (`apps/web/index.html`, `apps/web/login.html`, `apps/web/src/client/**`) and built client bundles;
  - `/api/client/*` and `/api/auth/*` responses and error messages (`apps/server/src/app.ts`, `sanitizeClientError`);
  - Client CSV/XLSX exports.
- Upstream provider errors on `/api/client/*` and `/api/auth/*` must always map to generic carrier messages.
- Admin routes (`/admin`, `/api/admin/*`) and webhook endpoints (`/api/hooks/*`) may reference Runexis.
- Always run `npm run check:whitelabel` after `npm run build` when touching `apps/web` or `packages/shared`.

## 3. Billing, Money & Concurrency Invariants
- **Integer kopeks only**: store money as `BIGINT` in PostgreSQL and integer numbers in TypeScript (`packages/shared/src/money.ts`). Never use floating-point math for money.
- **Two-phase billing (`Hold -> Capture / Release`)**:
  - Atomically reserve funds (`held_kopeks` + `balance_transactions`) before enqueueing send jobs.
  - Capture only on `delivered`; release on `failed` or `expired`; adjust hold if actual provider PDU differs (`adjustHold`).
- **Canonical DB lock order (deadlock prevention)**: ALWAYS acquire **`clients FOR UPDATE` before `outgoing_messages FOR UPDATE`**. Never reverse this order.
- **Minimize lock duration**: in `launchCampaign`, keep UUID generation and multi-MB `campaign_source_files` inserts **outside** `clients FOR UPDATE`, while keeping the financial reservation (`outgoing_messages`, `balance_transactions`, `clients.held_kopeks`) strictly atomic.
- Insufficient available balance (`balance_kopeks - held_kopeks < amount`) must return **HTTP `402`** (`INSUFFICIENT_BALANCE`) for both single SMS and `launchCampaign`.

## 4. SMS Domain, Phones, Templates & XLSX Rules
- **Terminal SMS statuses**: exactly 3 — `delivered`, `failed`, `expired` (non-terminal: `queued`, `sending`, `sent`). Terminal statuses are irreversible.
- **Phone rules**: enforce strict Russian DEF recipient validation (`79XXXXXXXXX`, `validateRussianDefRecipient`); display numbers in UI and exports as `+7 (XXX) XXX-XX-XX` (`formatPhoneDisplay`).
- **Bulk uploads & campaign reports**:
  - Store original uploaded XLSX files in `campaign_source_files`.
  - `/api/client/campaigns/:id/report.xlsx` is available **only after campaign finalization** and must stream rows via `streamClientCampaignReportMessages` (keyset) into `exportCampaignReportXlsx(AsyncIterable)` using `ExcelJS.stream.xlsx.WorkbookWriter`.
- **NEVER use `ExcelJS.WorkbookReader`**: it crashes on real `.xlsx` files. Preserve all anti-zip-bomb upload caps in `apps/server/src/services/sms.service.ts` (25 MB upload, 64 MB unzipped, 2,000 entries, 100x ratio over 4 MB, 200 columns, 4,000 chars/cell).
- **Spreadsheet formula injection**: pass all CSV/XLSX text cells through `sanitizeSpreadsheetCell` (`apps/server/src/services/export.service.ts`).
- **XLSX templates (`packages/shared/src/template.ts`)**: prefer exact-case column match (`exactLookup`) before case-insensitive fallback (`lowerLookup`); support single `{`/`}` inside column names; reject nested `{{`/`}}`.

## 5. External API Constraints (Runexis DIDAPI & PSTN)
- **Runexis numbers are strictly READ-ONLY**: `apps/server/src/integrations/runexis/live-client.ts` must never purchase, book, allocate, or release numbers. Outgoing capability is determined by `dom_out || int_out`.
- **Runexis `GET /api/v1/sms/statistic` quirk**: Runexis rejects `incoming=true/false` (HTTP `400`) and fails with HTTP `500` on `incoming=1/0`. Never send `incoming` in query params; filter by `item.incoming` server-side.
- **Global Runexis webhooks (`dlr-url`, `hook-url`) are account-wide**: never apply or overwrite them from local dev or tests — it breaks production traffic.
- **Webhooks & upstream hardening**:
  - Compare `webhookSecret` with `timingSafeStringEqual`; always redact secrets from paths, logs, and headers (`redactWebhookPath`, `sanitizeHeaders`).
  - Support both JSON and `application/x-www-form-urlencoded` (GET/POST) webhook deliveries and record `provider_message_ids`.
  - Keep SSRF DNS/IP validation (`isPrivateOrReservedIp`) in `LiveRunexisClient` when `enforcePublicHost` is enabled.
  - Keep admin settings non-blocking: `GET /api/admin/settings` supports `?includeRemote=false` (with an 8s remote timeout); admin UI loads remote webhook state asynchronously via `GET /api/admin/settings/remote-webhooks`.
- **PSTN enrichment (`pstn.finenumbers.com`)**: supports API-key mode (`/api/v1/lookup`) and public ranges mode (`/api/ranges`); preserve remaining L1 cache TTL from `fetchedAt` alongside L2 DB cache; keep live lookup budgets (`LIST_MAX_LIVE_PSTN_LOOKUPS`, `LIST_PSTN_TIME_BUDGET_MS`) on list endpoints so PSTN slowness never stalls tables.

## 6. Database, Migrations, Pagination & Runtime
- **Schema and migration sync**: migrations run via the custom idempotent `apps/server/src/db/migrate.ts` (and one-off `schema_migrations` entries), **not** `drizzle-kit push`. Mirror every table, index, and `CHECK` change between `apps/server/src/db/schema.ts` and `apps/server/src/db/migrate.ts`.
- **Cursor pagination**: use lossless microsecond UTC cursors (`apps/server/src/lib/cursor.ts`, `YYYY-MM-DD"T"HH24:MI:SS.US"Z"` + `id`) with strict calendar-date validation (no silent JS Date rollover). Date filter `to=YYYY-MM-DD` must use strict `< nextDay 00:00:00Z`.
- **Background cleanups**: delete expired sessions and old webhook logs only in bounded CTE batches (`batchSize`/`maxBatches`).
- **Exactly 1 `app` replica**: `uploadStore`, login rate limiter, SMS send-rate throttler, and scheduler timers live in process memory. Never run multiple `app` replicas.
- **Container & network isolation**: `postgres` stays only on the private `internal` network (never `proxy`, never host-published). Production `app` runs with `read_only: true` and `/tmp` tmpfs (64 MB) — never write to the app filesystem.
- **Fastify proxy & HTTP headers**: keep `trustProxy` as a function checking `hop < TRUST_PROXY && isPrivateOrReservedIp(address)`. Keep `Cache-Control: no-store` on `/api/client/*`, `/api/admin/*`, `/api/auth/*` and baseline security headers (`nosniff`, `DENY`, `same-origin`).
- **Graceful shutdown order** (`apps/server/src/app.ts`): close HTTP first (10s timeout) -> `workers.stop()` -> `registry.dispose()`.

## 7. Frontend & Design System Contracts
- Stack & style: `@knadh/oat@1.1.0`, full-width layout, `#231F20` + `#FEE700`, `Golos Text Variable`, dark admin topbar (`fn-topnav--admin`), `.fn-table--fit`, cursor-based infinite scroll (`apps/web/src/lib/infinite-list.ts`).
- **Logos are untouchable**: never modify `apps/web/public/assets/fn-icon.svg` (`170:170`) or `apps/web/public/assets/fn-wordmark.svg` (`423:158`).
- **Unified sidebar width**: keep navigation items in `apps/web/index.html` and `apps/web/admin.html` mutually mirrored inside each page's `.fn-sidebar-width-sizer`.
- **Toasts above dialogs**: keep `#fn-toast-region` on `popover="manual"` so notifications render in the top layer above native `<dialog>`.

## 8. Testing, Local Safety & Release Checklist
- Do not drop or reset the local `finenumbers_sms` database unless explicitly asked.
- Tests mutating `process.env` must call `resetConfigForTests()` in `afterEach`.
- **Mandatory verification before commit / release** (matches `.github/workflows/deploy.yml`):
  ```bash
  npm run build
  npm run typecheck
  npm run check:whitelabel
  npm run test:shared
  npm run test:web
  REQUIRE_DB_TESTS=true npm run test:server
  docker build .
  ```
- **Release & deploy flow**:
  - `push` / `pull_request` to `main` runs CI verification only and does **not** update `:latest` or deploy production.
  - Production deploys exclusively on a published stable GitHub Release (`vX.Y.Z`) matching `origin/main HEAD` (`gh release create vX.Y.Z --target main --generate-notes`), which builds/pushes GHCR tags and triggers the Portainer stack webhook.
  - After release, verify `GET https://sms.finenumbers.com/health` returns the expected version and both containers are `healthy`.
