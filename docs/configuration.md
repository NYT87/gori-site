# Configuration reference

All configuration is read from environment variables. The Node app (`apps/server`) reads `process.env`; root `npm run dev` and `npm start` load `.env` first. The Cloudflare Worker reads Wrangler secrets and bindings. Docker Compose maps `.env` to container variables in `compose.yaml`. Start from `.env.example` and never commit `.env`.

## HTTP API

| Variable | Required | Used by | Notes |
| --- | --- | --- | --- |
| `GORI_API_KEY` | Yes | Node, Worker | Operator bearer token for every route except `/health` and `/ready`. Without it protected routes answer 503 `service_not_configured`. At least 32 characters; the server refuses to start otherwise, naming the variable but never its value. Generate with `openssl rand -hex 32`. |
| `GORI_ENCRYPTION_KEYS` | Yes | Node, Worker | Key ring for platform and workspace provider keys: comma-separated `id:base64key` entries (ids of 1–32 letters, digits, `_` or `-`; each key 32 bytes). The first entry encrypts new data; the others only decrypt. Whitespace and trailing commas are ignored. Generate an entry with `npm run admin -- encryption-key generate [id]`. Startup fails without it, and error messages never include key material. |
| `GORI_ADMIN_KEY` | To use integrations | Node, Worker | Enables the admin API (`/v1/admin/*`, see [API](api.md#admin-api)) and the dashboard, where integrations are switched on and provider keys entered; without it every integration stays off. At least 32 characters, different from `GORI_API_KEY`, and not shaped like a workspace key (`gori_` plus 64 hex characters); the server refuses to start otherwise, naming the variable but never its value. Unset or empty keeps the admin API off: every `/v1/admin/*` path answers 404. The admin dashboard at `/admin/` is served exactly when the admin API is on (there is no separate setting). Generate with `openssl rand -hex 32`. |
| `GORI_DEFAULT_MONTHLY_CALLS` | No | Node, Worker (with storage) | Default monthly allowance of successful tool calls per workspace: an integer from 0 to 2 147 483 647. Unset or empty means no limit. A workspace's plan, or its own limit, overrides it (see [Plans](operations.md#plans-and-subscriptions)); the operator key is never limited. Invalid values stop the server at startup. |
| `GORI_RATE_LIMITS` | No | Node, Worker (with storage) | Per-minute limit on each workspace's tool calls to each provider, as comma-separated `provider:limit` (providers `dart`, `google`, `kakao`, `naver`; integers from 0 to 2 147 483 647), for example `naver:30,google:20`. Unlisted providers get **60**; `0` turns a provider's limit off. A workspace's plan overrides it per provider. An unknown provider or bad number stops startup with a message naming the variable, never its value. See [Rate limits](operations.md#rate-limits). |
| `GORI_RETENTION_DAYS` | No | Worker (with storage) | Days to keep execution records and audit events: a whole number from 1 to 36500. Unset or empty (the default) keeps them forever. When set, the Worker's daily cron deletes older ones. The Node server checks the value at startup but never deletes anything; prune there with `usage prune` and `audit prune` from cron (see [Operations](operations.md#usage-and-audit)). Invalid values stop the server, or make the Worker answer 503. |
| `GORI_PLATFORM_NAME` | No | Node, Worker | The name the admin dashboard shows in its sidebar and browser tab, for a deployment under its own name (for example `Acme Cloud`). Defaults to `Gori`. At most 40 characters, no control characters; an invalid value fails startup, naming the variable but not the value. The dashboard reads it from `/admin/config.json`, which needs no sign-in and holds nothing else. To change the icon too, replace `apps/dashboard/public/favicon.svg`. |
| `GORI_PUBLIC_URL` | For OAuth connections | Node, Worker | The public origin of this deployment, for example `https://gori.example` (http or https, no path, query or credentials). The OAuth redirect URI to register with a provider is `<GORI_PUBLIC_URL>/v1/oauth/callback`, and a flow started from the dashboard returns the browser to `<GORI_PUBLIC_URL>/admin/` (flows started with a workspace key end on a plain result page and need no dashboard). Unset, OAuth flows answer `oauth_not_configured`. An invalid value fails startup, naming the variable but not the value. Provider client IDs and secrets are not environment variables: an admin sets them in the dashboard. |
| `GORI_MCP_ALLOWED_ORIGINS` | No | Node, Worker | Comma-separated origins (for example `https://app.example.com`; case and a trailing slash are ignored) that may call `/mcp` from a browser. Empty or unset: requests with any `Origin` header are refused with 403; agents and IDEs send none and are always accepted. |
| `GORI_ACTOR` | No | Node CLI | Name recorded as the actor of admin actions in the audit log when `--actor` is not passed. Defaults to `cli:<operating system user>`. |
| `PORT` | No | Node | Listen port, default `3000`. Compose publishes it on `127.0.0.1` only. |

## Providers

Provider keys are never environment variables. An admin enters them on the dashboard's **Integrations** page (platform keys) or a workspace's credentials tab (a workspace's own keys), and switches each integration on there (see [Integration access](operations.md#integration-access)). The server ignores `NAVER_CLIENT_ID`, `NAVER_CLIENT_SECRET`, `KAKAO_REST_API_KEY` and `OPENDART_API_KEY`, and logs `env_credentials_ignored` with the names (never the values) while any is set.

| Integration | Tools | Key |
| --- | --- | --- |
| Naver | `naver.search_news` | NAVER API HUB application credentials (`clientId`, `clientSecret`). Legacy Naver Developers credentials do not work. Platform key or the workspace's own. |
| Kakao | `kakao.search_places` | REST API key (`restApiKey`) of a Kakao application with the Local API enabled. Platform key or the workspace's own. |
| OpenDART | `dart.list_disclosures`, `dart.get_company` | The 40-character key (`apiKey`) from [opendart.fss.or.kr](https://opendart.fss.or.kr), one per member. OpenDART's terms forbid letting third parties use a key, so there is no platform key: each workspace enters its own. |
| Google | `gmail.search_messages`, `gmail.get_message` | The platform's OAuth app (client ID and secret), set on the Google integration page; workspaces connect accounts. |

## Storage (Node)

| Variable | Required | Notes |
| --- | --- | --- |
| `GORI_STORAGE` | Yes | `sqlite` or `postgres`. Unset or any other value fails startup (`GORI_STORAGE is required (sqlite or postgres)`). |
| `GORI_SQLITE_PATH` | With `sqlite` | Database file path. The parent directory must exist and be writable. WAL mode creates `-wal` and `-shm` siblings. |
| `DATABASE_URL` | No | PostgreSQL connection string, for example `postgresql://user:password@host:5432/gori`. Takes precedence over `PG*`. |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGSSLMODE` | No | Standard libpq variables read by the `pg` driver when `DATABASE_URL` is unset. Compose sets these. |

The pool uses a 10 second connection timeout and at most 10 connections. The database user needs privileges to create tables for migrations. For remote databases configure verified TLS as your provider requires.

## Docker Compose only

| Variable | Required | Notes |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | Yes | Password for the bundled PostgreSQL service and the app's `PGPASSWORD`. Compose refuses to start when it is empty; `.env.example` leaves it empty on purpose. |

## Cloudflare Workers

Set `GORI_API_KEY`, `GORI_ENCRYPTION_KEYS`, `GORI_ADMIN_KEY` and, for OAuth, `GORI_PUBLIC_URL` with `npx wrangler secret put` (`GORI_DEFAULT_MONTHLY_CALLS`, `GORI_RATE_LIMITS`, `GORI_RETENTION_DAYS` and `GORI_MCP_ALLOWED_ORIGINS` may be plain `vars`). For local development put them in an ignored `.dev.vars` file.

Storage is the D1 binding `DB` in `wrangler.jsonc`, with `migrations_dir` pointing at `packages/storage/migrations`; replace the placeholder `database_id` with your own. The binding and `GORI_ENCRYPTION_KEYS` are required: without either, every request answers 503 `service_not_configured` and the log names what is missing. The dashboard comes from the `ASSETS` binding (`apps/dashboard/public`) and is served when `GORI_ADMIN_KEY` is set. The Worker checks its configuration on the first request in each isolate; if anything is invalid, every request answers 503 `service_not_configured` and the log names the variable, never its value. `GORI_STORAGE`, `GORI_SQLITE_PATH`, the PostgreSQL variables and `PORT` do not apply to the Worker.

## Tests

| Variable | Notes |
| --- | --- |
| `GORI_TEST_POSTGRES_URL` | Connection string of a disposable PostgreSQL database. When set, the storage suite runs the live PostgreSQL test in a uniquely named schema that it drops afterwards. Unset skips it. |

## Build-time

`NODE_ENV=production` is set in the Dockerfile. The application does not branch on it.
