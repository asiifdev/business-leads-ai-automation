# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Prospex — a self-hosted, open-source outreach platform for selling to local businesses: Google Maps lead scraping, scoring, AI drafts in the owner's own voice, a human-approval Outbox, WhatsApp sending (Baileys) with pacing limits, replies and follow-ups as drafts, and a CRM pipeline. Turborepo/pnpm monorepo.

## Commands

Run everything from the repo root; use `--filter` to target a single package.

```bash
pnpm install                                          # install all workspaces
docker compose up -d                                  # start PostgreSQL 16 + Redis 7 for local dev
pnpm --filter @prospex/database db:push               # push Prisma schema (dev)
pnpm --filter @prospex/database db:migrate            # create/apply a migration (dev)
pnpm --filter @prospex/database db:deploy             # apply migrations (CI/prod)
pnpm --filter @prospex/database exec prisma generate  # regenerate Prisma client (needed after schema.prisma changes)
pnpm --filter @prospex/database db:studio             # Prisma Studio

pnpm --filter @prospex/api dev                        # NestJS API, http://localhost:3001 (prefix /api)
pnpm --filter @prospex/web dev                        # Next.js dashboard, http://localhost:3000
pnpm --filter @prospex/marketing dev                  # marketing site, http://localhost:3002

pnpm --filter @prospex/api exec tsc --noEmit          # typecheck API — must be clean before a PR
pnpm --filter @prospex/web exec tsc --noEmit          # typecheck web — must be clean before a PR
pnpm build                                             # turbo build (all apps)
pnpm lint                                              # turbo lint (all apps)

pnpm --filter @prospex/api test                        # unit tests (node:test via tsx): parser, style stats, send policy, opt-out, draft risk
DATABASE_URL=... WORKSPACE_ID=... pnpm --filter @prospex/api exec tsx scripts/pipeline-check.ts   # sender + inbound against a real DB with a fake WhatsApp provider
API_URL=http://localhost:3999/api DATABASE_URL=... pnpm --filter @prospex/api exec tsx scripts/sources-check.ts   # sources + file import against a RUNNING API on a scratch database (SKIP_OSM=true skips public services)
DATABASE_URL=... pnpm --filter @prospex/api exec tsx scripts/enrichment-check.ts   # reading websites and Instagram/Facebook pages against a real DB with stand-in pages (LIVE=true also reads real public pages)
DATABASE_URL=... pnpm --filter @prospex/api exec tsx scripts/data-quality-check.ts   # repeats, closed listings, WhatsApp/e-mail gates against a real DB (use a scratch database)
DATABASE_URL=... pnpm --filter @prospex/api exec tsx scripts/progressive-save-check.ts   # batches, branches and later-source fills against a real DB (use a scratch database; needs the pgvector extension)
DATABASE_URL=... pnpm --filter @prospex/api exec tsx scripts/delete-check.ts   # deleting a campaign or lead: what goes with it, what is kept, what is refused (use a scratch database)
DATABASE_URL=... pnpm --filter @prospex/api exec tsx scripts/campaign-report.ts <campaignId> [--terms a,b]   # read-only report on one campaign: repeats, relevance, contact details, geography
pnpm test:e2e                                          # Playwright e2e against localhost:3000/3001 (servers must already be running)
pnpm test:e2e:ui                                       # Playwright UI mode
npx playwright test tests/e2e/leads.spec.ts            # run a single e2e spec
```

Tests: `apps/api` has unit tests next to the code (`*.test.ts`, run with `pnpm --filter @prospex/api test`) and `scripts/pipeline-check.ts`; `tests/e2e/*.spec.ts` (Playwright) runs against a fully built+running stack (see `.github/workflows/ci.yml`: build API/web, start both, poll `/api/health`, then run tests). Set `WHATSAPP_DISABLED=true` in CI so the sender and Baileys stay off.

Env files: copy `.env.example` to `apps/api/.env` and `packages/database/.env`. Required vars are validated at API boot via Joi in `apps/api/src/app.module.ts` (`DATABASE_URL`, `JWT_SECRET` ≥16 chars, `ENCRYPTION_KEY` base64, etc.) — the API will refuse to start if these are missing/invalid.

## Architecture

### Monorepo layout
- `apps/api` — NestJS 10 REST API, all routes under global prefix `/api`, Swagger at `/api/docs`
- `apps/web` — Next.js 16 (App Router) dashboard, route groups `(auth)` and `(dashboard)`
- `apps/marketing` — separate Next.js app for the marketing/landing site (port 3002)
- `packages/database` — single source of truth for the Prisma schema (`prisma/schema.prisma`); `src/index.ts` just re-exports `@prisma/client`. Both `api` and other packages depend on `@prospex/database` as a workspace package rather than importing Prisma directly.
- `packages/types` — shared TypeScript types across apps
- `_legacy` — old pre-monorepo script-based scraper; not part of the active build graph, do not wire it into `apps/*`

### Multi-tenancy
Everything in Prisma is scoped under `Workspace` (`packages/database/prisma/schema.prisma`): `Campaign`, `Lead`, `Contact`, `Integration`, `ApiKey` all carry a `workspaceId`. `WorkspaceMember` links `User`↔`Workspace` with a `role`. Auth (`apps/api/src/auth`) uses JWT sessions (`Session`/`Account` models, bcrypt) plus a separate `ApiKeyGuard` for API-key auth (`apps/api/src/auth/api-key.guard.ts`) — most endpoints resolve the acting workspace via the `@CurrentWorkspace()` decorator, not just the user.

### Lead sources (`apps/api/src/scraper`)
Read `docs/architecture.md` ("Lead sources"). Invariants to keep:
- **Every source implements `LeadSource` and returns the shared `RawSourceLead`**; scoring, repeats, enrichment and data quality never branch on where a lead came from. A source never invents a business: it returns nothing or throws.
- **Sources must be free to run.** No paid place, enrichment or verification API. Anything that needs a key or a card is out; the only paid dependency is the AI provider.
- **Public services are used lightly**: identified by `User-Agent`, few requests, size-capped answers, a pause between places. Operator-set URLs (`OVERPASS_URL`, `GEOCODER_URL`) are not user input; anything a user types never becomes a URL or is written into a query unescaped (`osm-overpass.ts` only writes `[a-z0-9_:]` tokens and `[A-Za-z0-9 '&-]` phrases).
- **A later source fills only what an earlier one left**; merging goes through `mergeSourceLeads`, and the order of sources decides whose details win. Leads are stored in batches while a source runs (`SourceRequest.onBatch`), so details from a later source for an already stored lead are written by `LeadsService.applyFills` (empty fields only, source recorded). A source must return the same lead objects it handed to `onBatch`.
- **Imported files and pasted text are untrusted**: size and row caps, linear parsers with hostile-input tests, a file's type is decided from its bytes. A regex with an unanchored `+` at the end (`/x+$/`) is quadratic on a long run followed by a mismatch (`)))))…x`); trim with a loop, check length first, and test that shape, not only all-matching runs. Bad values are dropped and counted, never stored.
- **Check a site's terms and robots.txt before writing a scraper, and record the result in `docs/lead-sources.md`.** Directories and marketplaces reviewed there are closed; reopen only with written permission, an open licence or an API.
- New sources need their terms of use stated in `docs/features.md` and `docs/lead-sources.md`.
- **Overture/DuckDB:** values reach the query only as bound parameters (the dataset address is checked by `assertSafeDataset`); never select `bbox.<field>` in a query that filters on it; DuckDB stays a lazy import so a machine that cannot run it loses one source, not the app.

### Campaign → scrape → score pipeline
1. `POST /api/scraper/campaigns/:id/start` (`apps/api/src/scraper/scraper.controller.ts`) enqueues a BullMQ job on the `scraper` queue (Redis-backed, `scraper.module.ts`).
2. `ScraperProcessor` is the worker: it drives `GoogleMapsScraperService` (Playwright) and updates `Campaign.status`/`progress` (`draft → running → completed|failed`).
3. Raw leads are scored by `LeadIntelligenceService` (rule-based, no AI needed). For HIGH-priority leads `MarketingAiService` may add email/LinkedIn/call notes (`marketingContent.source === "llm"`); it returns `null` when no AI provider is configured. It never produces canned text, and it no longer writes WhatsApp/Instagram messages.

State is threaded through by hand rather than a state machine, so when changing this pipeline check `scraper.controller`, `scraper.processor`, the `ai` services and `campaigns.service`.

### AI (`apps/api/src/ai`)
- `AiClientService.forWorkspace(workspaceId)` returns the OpenAI-compatible client for that workspace: its saved `openai` integration (key, models, base URL; cached 30 s, `invalidate()` on save) or else the server `.env` (`OPENAI_*`, `EMBEDDING_MODEL`). Never hold a global client and never read `OPENAI_*` outside this service. A workspace key never inherits the server's base URL or model names. With neither, `enabled` is false and AI features refuse to run. Workspace base URLs go through `assertAllowedBaseUrl` (public https only when `EDITION=hosted`). Every request sends `Prospex/<version>` as the user agent; `OPENAI_EXTRA_HEADERS` (JSON, validated at boot in `ai/ai-headers.ts`) adds headers, and when the base URL is `opencode.ai` a hashed, stable per-workspace `x-opencode-session` is filled in for OpenCode Go.
- `KnowledgeService`: chunks and vectors (pgvector), two-tier confidence (high/low/none) so drafts do not state facts the knowledge base lacks.
- `StyleService` + `chat-import/`: parse WhatsApp exports, compute style statistics, store anonymized (incoming → reply) pairs with embeddings, retrieve similar pairs. Never store raw chats. Vectors are only compared within the same `embeddingModel` and `dimensions`.
- `chat-import/style-prompt.ts` builds prompts. Text from outside (scraped listings, customers, exported chats) must stay inside `<data_*>` / `<pesan_pelanggan>` delimiters and go through `clip()`; do not interpolate it into instructions.

### Marketing (`apps/api/src/marketing`)
Read `docs/marketing-brief.md` and `docs/architecture.md` first. Invariants to keep:
- **Anything that opens a user-supplied address goes through `url-fetch.ts` (and `SafeProxy` for the browser).** Never call `fetch` or open a page with a user URL directly.
- **Parsers stay linear.** No regex that can backtrack on `<` without `>`; search for tag ends within a bounded window; cap output while building it. The tests include hostile inputs with time limits: keep adding to them.
- **Evidence must be grounded.** `groundBrief` removes numbers, customers, testimonials and prices that are not in the sources. The draft writer may only mention proof that is in the brief.
- **Customer search terms are business types**, not job titles or the seller's own services (`isCustomerBusinessTerm`).
- PDF parsing runs in a worker thread; keep it that way.
- The scraper never fabricates leads. If you need fake data for a test use `SCRAPER_MODE=fixture`.
- Lead scores come from listing signals plus `FitService`; do not reintroduce hard-coded industry or city weights.

### Messaging (`apps/api/src/messaging`)
Read `docs/architecture.md` and `docs/whatsapp-outbox.md` first. Invariants to keep:
- **Nothing sends without approval.** Drafts (`ai_outreach`, `ai_reply`, `ai_followup`, `manual`) enter the queue only through `MessagingService.approve`.
- **Claim, then send.** `SenderService` claims a message with `updateMany(status: approved → sending)`. A message found in `sending` after a restart is marked failed, never resent.
- **Send policy is pure** (`send-policy.ts`) and unit tested. Change limits there, not inline.
- **WhatsApp is behind `WhatsappProvider`**, routed per workspace by `WhatsappGateway`. The official Cloud API is a hosted-only feature (`whatsapp.cloud_api`) delivered by a separate private package, never committed here. See `docs/editions.md`.
- **The conversation is whole.** The owner's own phone messages (`fromMe`) are recorded by `InboundService.handleOwnMessage`, **only for numbers that belong to a lead**; never store another chat. Classification and drafts read both sides through `conversation-loader.ts`; bubbles count as one answer only when written within 3 minutes of each other; a draft is skipped when the owner already answered and replaces any older waiting draft.
- **Files and link previews.** Files go through `AttachmentService` (type from the bytes, never the name; one folder per workspace). A link card is built through `marketing/url-fetch.ts`, never by Baileys' own builder. The official-API connection must refuse files, never send the text alone.
- **Checks with a fake provider stay in their own workspace**: use `sender.tick(workspaceId)`.
- **Opt-out is absolute.** `message_opt_outs` is checked at approve time and again at send time.
- **Sales craft lives in `messaging/sales-playbook.ts`** (persona, craft, market wording, language-independent checks). No prompt names an industry, country or language, and **no prompt or check limits length**. Hard facts need a source; plausible situations put as a question do not. Spelling rules (`normalizeDraft`) and honorific rewriting apply only to Indonesian/English; every other language uses `language: "other"` and model-written replies. Read `docs/sales-playbook.md` before changing prompts.
- Inbound text from customers is untrusted: keep it delimited in prompts, and keep `draftRisks`/`looksLikeInjection` flagging.

### Email (`apps/api/src/email`)
Read `docs/email-channel.md` first. Same rules as WhatsApp: drafts need approval (`MessagingService.approve` branches on `channel`), the sender claims `approved -> sending` atomically, opt-outs (`email_opt_outs`) are checked at draft, approve and send. Extra invariants: every message carries the footer and `List-Unsubscribe` headers; the unsubscribe GET never changes state; the SMTP host goes through `resolvePublic` and only allowed ports; never return `passwordEnc` to a client. WhatsApp code must filter `channel: "whatsapp"` (counts, queue, follow-ups, crash recovery) because both channels share `outbound_messages`.

### Enrichment (`apps/api/src/leads`)
- **Read only what the business published for the public**, through `marketing/url-fetch.ts` (never `fetch` on a lead's address). A social page is read through its preview tags only: one request, no posts, no followers, no login, no browser; a login wall means "unreachable", never a guess. Add a platform only after checking that its preview is public and its terms allow it.
- **Fill gaps only, with a source.** A value from the listing is never replaced; every filled field is recorded in `fieldMeta`. Addresses from structured data go through `cleanEmail` like printed ones; a number from structured data fills `phone` only if it is a mobile number.
- **Text from a lead's own pages is untrusted**: it reaches prompts only through `aboutLine`, inside `<data_bisnis>`, clipped, as background.

### Data quality (`apps/api/src/leads`)
Read `docs/architecture.md` ("Data quality"). Invariants to keep:
- **Drafting is gated before any AI call.** `draftGate` (pure, in `data-quality.ts`) decides from the lead's facts, recomputed at the time (not the stored `dataQuality`, which is for display and filters). Bulk drafting in `MessagingService` and `EmailService` uses it; a single hand-made draft is flagged through `qualityRiskLabels`, never blocked.
- **Only free checks.** DNS for e-mail domains, the pages already fetched, the workspace's own WhatsApp for numbers. No paid verification or enrichment service, and no SMTP probing.
- **"Unknown" is not "bad".** A failed lookup stores nothing and lets the draft go ahead; only a definite answer (`false`) blocks.
- **Repeats are kept, not dropped, and branches are leads.** `LeadsService.createMany` marks repeats (`duplicateOfId`, a self relation that sets null when the original is deleted); shared hosts (Instagram, Linktree, marketplaces) never count as a shared website. The same phone or website at a place more than `BRANCH_MIN_M` away is a branch (`branchOfId`): its own lead, informational only, never merged and never a repeat. Do not key anything on a phone number alone.
- New fields on a lead need a source in `fieldMeta`.

### Deleting
Deleting a campaign or a lead deletes everything derived from it, **in the database** (`onDelete: Cascade`), not in service code: leads, `LeadActivity`, `FollowUp`, and every `OutboundMessage` and `InboundMessage` of those leads. A new table that points at a lead or campaign must cascade too. **Opt-outs (`message_opt_outs`, `email_opt_outs`) are never deleted with a lead**, and inbound messages from numbers that never matched a lead stay. A running campaign, and anything with a message in `sending`, is refused. Known consequence: the sender's hourly and daily caps count `sent` rows, so deleting sent messages lowers those counts.

### Workspaces
One login can belong to many workspaces (businesses). The JWT carries the active `workspaceId`; `POST /workspace/switch` checks membership and issues a new token. Everything a business owns (brief, style, knowledge, WhatsApp, email, AI provider, campaigns, leads) hangs off `workspaceId`, so new per-business state must too. `JwtGuard` re-checks the membership behind the token (10 s cache), so removal works at once. Changing the AI provider or integrations, testing it, and re-indexing need `assertOwnerOrAdmin` (`auth/roles.ts`); a missing user id is refused. The web app reloads after a switch so no data from the previous business stays in memory.

### Entitlements and limits
`apps/api/src/entitlements`: the host asks an `EntitlementProvider` what a workspace owner may do; plans, prices, subscriptions and payments are **never** added to this repository (they live in the private `@alatpintar/cloud` package, loaded via `ALATPINTAR_CLOUD_PLUGIN`). Add new limits as keys in `PlanLimits` and enforce them through `LimitsService`; never hard-code plan names or numbers here. Drafts are gated and counted in `MessageWriterService`, the single place every AI draft passes through. See docs/editions.md.

### Secrets at rest
Integration secrets (e.g. a workspace's own OpenAI key under `Settings → Integrations`) are encrypted with AES-256-GCM using `ENCRYPTION_KEY` before being stored — never store or log third-party API keys in plaintext.

### Cross-cutting API conventions
- Global `ValidationPipe({ transform: true, whitelist: true })` — DTOs (`*/dto/*.dto.ts`, `class-validator`) are the contract; unknown properties are stripped, not just ignored.
- Global `HttpExceptionFilter` (`apps/api/src/common/filters`) normalizes error responses.
- Global `ThrottlerGuard` (60 req/60s default) applies to every route unless overridden.
- Module-per-domain layout under `apps/api/src/*` (`campaigns`, `leads`, `analytics`, `export`, `settings`, `workspace`, `ai`, `messaging`) — each is `*.module.ts` + `*.controller.ts` + `*.service.ts` + optional `dto/`; follow this shape for new domains.

### Frontend
`apps/web` uses shadcn/ui primitives (`src/components/ui`) + Tailwind, feature components grouped by domain under `src/components/{leads,campaigns,analytics,settings,integrations,dashboard,auth,layout,style,outbox}` mirroring the API's module boundaries. UI text goes through `useI18n().t(key)`: add every new string to `src/lib/i18n/en.ts` and `id.ts` (Indonesian must define every key). Server components may import only from `src/lib/i18n/lang.ts` (the rest is a client module). Talks to the API via `NEXT_PUBLIC_API_URL` (must include the `/api` path).

## Conventions
- **This is open source: never commit real data.** No real prospect names, numbers, chats, prices or offers of the owner's businesses, no workspace or lead IDs, no private repository names, in code, tests, fixtures, docs or the changelog. Use invented examples (example.com, "Contoh Digital Agency"). Words specific to one business (a client's name, a case study) come from the user's own brief at run time, never from the source.
- **Docs follow the code.** Any feature, improvement or fix updates `README.md`, `docs/` and `CHANGELOG.md` in the same change, and every claim is checked against the code (endpoints, environment variables, scripts, behaviour), not written from memory. Mark what was only tested with a stand-in as "Simulated" in `docs/features.md`.
- Conventional Commits (`feat(leads): ...`, `fix(auth): ...`) — see `CONTRIBUTING.md`.
- TypeScript everywhere; avoid `any`.
- CI (`ci.yml`) runs on self-hosted runners and gates on: typecheck (API+web) → build (API+web) → e2e (Playwright against a real Postgres+Redis+built servers). Any PR should pass `tsc --noEmit` on both `api` and `web` locally first.
