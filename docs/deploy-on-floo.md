# Deploy Prospex on Floo

[Floo](https://getfloo.com) runs web apps in production with managed Postgres,
secrets and environment variables, logs, scheduled jobs, and file storage,
all managed by your agent through its remote MCP server or API. This guide is
the Floo equivalent of the Docker production stack
(`docker-compose.prod.yml`): the dashboard and the API run as two Floo apps,
and Postgres is Floo's managed Postgres instead of the `postgres` container.

Floo offers a 7-day free trial.

## What maps to what

| `docker-compose.prod.yml` service | On Floo |
| --- | --- |
| `web` (Next.js dashboard, port 3000) | A Floo app built from `apps/web` |
| `api` (NestJS API, port 3001) | A second Floo app built from `apps/api` |
| `postgres` (`pgvector/pgvector:pg16`) | Floo managed Postgres, exposed to the API as `DATABASE_URL` |
| `nginx` | Not needed; each Floo app gets its own public https URL |
| `redis` (BullMQ scraping queue) | **Not provided by Floo.** Keep an external Redis and point `REDIS_URL` at it |
| `wa_auth` and `attachments` volumes | **Read the caveats below before relying on WhatsApp sending** |

## 1. Connect your agent to Floo

Add the remote Floo MCP server to your agent's MCP configuration. It speaks
Streamable HTTP and authenticates with OAuth, or with your Floo API key as a
bearer token:

```json
{
  "mcpServers": {
    "floo": {
      "type": "http",
      "url": "https://api.getfloo.com/mcp",
      "headers": {
        "Authorization": "Bearer ${FLOO_KEY}"
      }
    }
  }
}
```

See the [Floo MCP guide](https://getfloo.com/docs/guides/mcp) for the full
tool list. From here, ask your agent to create the two apps and the database
below, or use the Floo API directly.

## 2. Create the database

Create a managed Postgres database on Floo and note its connection string.
Prospex stores embeddings in `pgvector` columns (see
`packages/database/prisma/migrations/20261010000000_ai_knowledge_pgvector`),
and the migrations create the extension, so the database user needs permission
to run `CREATE EXTENSION vector`. If your Floo database does not allow that,
enable the `vector` extension on it before running migrations.

Apply the schema from your machine, pointing Prisma at the Floo database:

```bash
DATABASE_URL="postgresql://<user>:<password>@<host>:5432/<database>" \
  pnpm --filter @prospex/database db:deploy
```

## 3. Deploy the API

Create a Floo app for the API from this repository, using the existing
`apps/api/Dockerfile` build (the same image `docker-compose.prod.yml` builds,
which includes the Playwright Chromium the scraper needs). Set these
environment variables as Floo secrets, mirroring `.env.example` and the
`api` service in `docker-compose.prod.yml`:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | The Floo managed Postgres connection string from step 2 |
| `REDIS_URL` | Your external Redis, for example `redis://:<password>@<host>:6379` |
| `JWT_SECRET` | A strong secret, at least 16 characters (`openssl rand -base64 32`) |
| `ENCRYPTION_KEY` | 32 random bytes, base64 (`openssl rand -base64 32`) |
| `OPENAI_API_KEY` | Your AI provider key, or empty to run with AI features off |
| `OPENAI_BASE_URL` | Required when `OPENAI_API_KEY` is set, for example `https://api.openai.com/v1` |
| `OPENAI_MODEL` | Required when `OPENAI_API_KEY` is set, for example `gpt-4o-mini` |
| `EMBEDDING_MODEL` | Required when `OPENAI_API_KEY` is set, for example `text-embedding-3-small` |
| `PORT` | `3001` |
| `NEXT_PUBLIC_APP_URL` | The dashboard's Floo URL from step 4 |
| `PUBLIC_API_URL` | This API's public https URL plus `/api`; email sending stays blocked until this is a public https address (see [email-channel.md](email-channel.md)) |
| `EDITION` | `community` |

Note the API's public URL once it is deployed; the dashboard needs it next.
Check `GET /api/health` on that URL before continuing.

## 4. Deploy the dashboard

Create a second Floo app for the dashboard from `apps/web`, using
`apps/web/Dockerfile`, with:

| Variable | Value |
| --- | --- |
| `NEXT_PUBLIC_API_URL` | The API app's public URL plus `/api`, for example `https://<api-app>/api` |

`NEXT_PUBLIC_*` values are baked in at build time, so rebuild the dashboard
if the API URL ever changes. After the dashboard is up, go back to the API
app and set `NEXT_PUBLIC_APP_URL` (and `CORS_ORIGINS`, if the dashboard is on
a different origin) to the dashboard's URL, then redeploy the API.

Open the dashboard URL, register, and create your first campaign, exactly as
in the README quickstart.

## Caveats

These parts of the Docker stack have no direct Floo equivalent, so plan for
them rather than discovering them in production:

- **Redis.** The BullMQ scraping queue needs Redis 7. Floo does not provide
  it, so run Redis somewhere reachable (a small hosted Redis works) and set
  `REDIS_URL`. Without it, scraping jobs do not run.
- **WhatsApp sessions and attachments.** In Docker, `WA_AUTH_DIR` and
  `ATTACHMENTS_DIR` live on persistent volumes; lose them and every WhatsApp
  number must be re-linked by scanning the code again. Confirm your Floo app
  has persistent storage mounted at those paths before linking a number you
  care about, and keep treating the session directory like a password.
- **Chromium.** The API image installs Playwright's Chromium for Google Maps
  scraping and site reading, and sets `PLAYWRIGHT_NO_SANDBOX` for containers.
  Keep that setting in the Floo build, and expect scraping to be the most
  memory-hungry part of the deployment.
- **One API instance.** The WhatsApp sender, follow-up scheduling, and
  pacing caps assume a single API process. Do not scale the API app to
  multiple instances without checking those paths first.

## Updating

Redeploy both apps from the new revision, and run
`pnpm --filter @prospex/database db:deploy` against the Floo database
whenever a release adds migrations, before the new API starts serving.
