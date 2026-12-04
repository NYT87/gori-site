# Operations

How the Node deployment behaves in production. For the Worker, see [Cloudflare Workers](#cloudflare-workers) at the end.

## Startup sequence

1. `openStore(process.env)` runs before the HTTP server listens. With `GORI_STORAGE` unset the server refuses to start: provider keys and integration access live in storage. If any of `NAVER_CLIENT_ID`, `NAVER_CLIENT_SECRET`, `KAKAO_REST_API_KEY` or `OPENDART_API_KEY` is still set, it logs one `env_credentials_ignored <names>` line (never values).
2. Opening a store applies pending migrations. SQLite wraps each file in `BEGIN IMMEDIATE`; PostgreSQL wraps the whole batch in one transaction and takes a transaction-scoped advisory lock, so several replicas starting at once apply the schema exactly once.
3. Every applied migration's SHA-256 checksum is compared with the recorded one. A mismatch aborts startup with `Applied migration changed: <file>`.
4. Any storage failure exits the process with `Storage initialization failed (GORI_STORAGE=...)` and the driver error attached as `cause`, so the log shows the real reason: missing driver, refused connection, authentication, or checksum.
5. The server listens on `0.0.0.0:$PORT`.

## Health and readiness

- `/health` is liveness. It never touches storage and needs no credentials.
- `/ready` is readiness. It pings the store and returns 503 `storage_unavailable` while the database is unreachable. Point load balancers and the Compose healthcheck at `/ready`.

Idle pool errors from PostgreSQL are logged as `PostgreSQL idle connection failed: <message>` and do not crash the process. The next request obtains a fresh connection.

## Shutdown

On `SIGINT` or `SIGTERM` the server stops accepting connections, waits for in-flight requests, closes the store, and exits 0. If that takes more than 10 seconds the process exits 1. Give the container at least that long before a kill signal.

## Docker Compose

```sh
docker compose up --build -d     # build the image, start PostgreSQL, then Gori
docker compose logs -f gori      # follow application logs
docker compose down              # stop; the database volume survives
docker compose down -v           # stop and delete the database volume
```

The stack publishes only `127.0.0.1:${PORT:-3000}`; PostgreSQL has no published port. Put HTTPS termination in front of Gori for remote use. The app waits for the PostgreSQL healthcheck before starting and restarts unless stopped.

## Workspace credentials

Each workspace's provider credentials (Naver, Kakao, OpenDART) are encrypted at rest with the key ring in `GORI_ENCRYPTION_KEYS`, which is required. Manage them with `npm run admin -- <command>` (or `docker compose exec gori node apps/server/src/admin.js <command>`): `workspace create|list|quota`, `key create|list|revoke`, `credential set|list|delete|rotate`, `oauth provider list|set|delete`, `connection list`, `encryption-key generate`. API key tokens and secrets are shown or read once and never logged.

Rotating the encryption key:

1. `npm run admin -- encryption-key generate k2` and put the new entry **first** in `GORI_ENCRYPTION_KEYS`, keeping the old one.
2. Restart the server, then run `credential rotate`. It re-encrypts workspace credentials, platform keys, OAuth provider apps, workspace OAuth apps and OAuth connections, prints `rotated <n>`, and exits 1, naming the kind (and workspace and provider where there is one), for any row that cannot be decrypted.
3. Run `credential list <workspaceId>` for each workspace; when every `key` shows the new id, remove the old entry.

Losing every key that encrypted a row makes those credentials unrecoverable: re-enter them with `credential set`. Requests for such a workspace return 500 `credential_unavailable` and the server logs the workspace id, provider and key id, never secrets.

## Integration access

Every integration (Naver, Kakao, OpenDART, Google) has an access mode, set on the dashboard's **Integrations** page:

- **Off** (the default for anything new, and for everything on a fresh install): no workspace can use it, and neither can the operator key.
- **All workspaces.**
- **Restricted**: a workspace may use it when its effective plan (its subscription's plan, else the default plan) is ticked, or when the workspace itself is picked. Ticking a plan applies to every workspace on it; a workspace with no plan can be allowed only by name. To keep an integration for paying customers, tick every plan except the free one.

A call to an integration a workspace may not use answers `403 integration_not_enabled` before any quota, rate limit or provider is touched, and is recorded. `GET /v1/tools` and MCP `tools/list` leave those tools out. Access is read on every request, so a change, or a workspace moving to another plan, applies to the next call.

**Keys.** Naver and Kakao can have a platform key, entered on the integration's page and encrypted like workspace credentials. A workspace uses its own key if it has one, otherwise the platform key; on the workspace page an admin can pin it to **Platform** or **Own** instead (a pinned source never falls back to the other: without that key the call answers `403 provider_not_connected`). OpenDART never has a platform key. Google's platform credential is its OAuth app. The operator key (`GORI_API_KEY`) uses only platform keys, so it cannot call OpenDART. Changes are audited as `integration.access`, `integration.key.set`, `integration.key.delete` and `workspace.integration.set`, never with a secret.

**Upgrading.** The migration that adds access switches Naver, Kakao and an enabled Google app on for all workspaces when the database already has workspaces, so nothing changes for them; OpenDART starts off. A new database, including one for a deployment that used to run without storage on `GORI_API_KEY` alone, starts with everything off: operator calls answer `integration_not_enabled` until an admin switches the integrations on and enters their keys. Keys that were in the environment are not imported: enter them on the Integrations page, then remove the variables.

## Usage and audit

Every authenticated `POST /v1/tools/<id>/execute` request that reaches the handler is recorded once, including ones rejected for `payload_too_large`, `invalid_json`, `unknown_tool` or `invalid_input` (a tool name outside the catalog is recorded as `unknown`): principal (operator or workspace), workspace and key ids, tool id, outcome, error code, HTTP status, provider attempts, duration and start time. Every admin action (workspace create, API key create/revoke, credential set/delete/rotate, quota set) is recorded as an audit event with the actor, a target id and non-secret details.

Never recorded: requests that fail on a storage error before the handler finishes (they return 500), search text, request bodies, provider responses, tokens, secrets, IP addresses, authentication failures, and catalog reads. A recording failure is logged as `usage_record_failed tool=<id>` and never changes the response. Without storage (Node without `GORI_STORAGE`, or the Worker without its `DB` binding) nothing is recorded.

Query with `npm run admin -- usage|executions|audit` (add `--json` for scripting; see the README for flags). Date-only values such as `2026-11-08` mean UTC midnight.

By default execution rows and audit events are kept forever. To delete old ones on Node, run `usage prune --before <date>` (executions) and `audit prune --before <date>` (audit events) yourself, for example from a daily system cron job. On the Worker, set `GORI_RETENTION_DAYS` and its daily cron (03:17 UTC, in `wrangler.jsonc`) deletes both once they are older than that many days, logging `retention_pruned executions=<n> audit_events=<n>`; without the variable the cron does nothing.

## Admin API

`GORI_ADMIN_KEY` turns on `/v1/admin/*` (see the [API](api.md#admin-api)). Treat it like a root credential: it can create keys and replace provider credentials. It is separate from `GORI_API_KEY` so a leaked agent key cannot manage the platform. Rotating it means setting a new value (at least 32 characters) and restarting; there is no overlap period, so update the dashboard and scripts together. Unset it to switch the admin API off.

Give each agent its own key with only the tools it needs (`scope`) and an expiry, so a leaked key reaches less and stops working on its own. Create keys in the dashboard (Tools and Expires in the create form), the admin API or `npm run admin -- key create <workspace> <name> --scope 'gmail.*' --expires 2027-06-01`. Scope and expiry cannot be changed later; replace the key instead.

The admin API has no rate limiting and no CORS. Put HTTPS and, for internet-facing deployments, request limiting or an IP allow-list in front of it, and serve any browser dashboard from the same origin. Admin actions are audited with the actor `admin-key`.

## Plans and subscriptions

A fresh install has no plans and no limits. To give workspaces limits you can change without a redeploy, use the dashboard:

- **Plans** (Plans page): each sets a monthly allowance of successful tool calls and calls per minute for each provider. An empty field inherits the server default (`GORI_DEFAULT_MONTHLY_CALLS`, `GORI_RATE_LIMITS`), and with nothing set there is no limit. Mark one plan as the default for workspaces without a subscription.
- **Subscriptions** (Subscriptions page): a subscription puts one or more workspaces on a plan. Every workspace in it gets the plan's full allowance; there is no shared pool. A workspace is in at most one subscription, and you can change it from the workspace page too.

A workspace's limit is, in order: its own monthly limit ("Set limit"), its subscription's plan, the default plan, the environment variable, then none. Plans do not stack: a subscribed workspace never takes values from the default plan. Changes apply to the next call. When the allowance runs out, calls fail with `quota_exceeded` until the next UTC month; Gori does no billing. A plan used by a subscription cannot be deleted; deleting or unmarking the default plan sends workspaces without a subscription back to the environment values, and the dashboard says how many first. Every change is audited (`plan.set`, `plan.delete`, `subscription.set`, `subscription.delete`).

The environment variables stay as the safeguard under every plan: they apply wherever a plan leaves a value empty and to every workspace while no plan exists, so upgrading changes nothing until you create plans. The admin API reports where each limit comes from (`source`: `workspace`, `subscription`, `default_plan`, `env`, `builtin`); the value that was `default` before plans is now `env`.

## Free tier and quotas

Without plans, to cap what a workspace can do for free, set `GORI_DEFAULT_MONTHLY_CALLS` (for example `1000`): every workspace then gets that many successful tool calls per UTC month, and further calls get `quota_exceeded` (429) until the month rolls over. When a workspace starts paying, raise its own limit in the dashboard (workspace page, "Set limit"), with `admin workspace quota <workspaceId> --set <n>`, or through `PUT /v1/admin/workspaces/{id}/quota`; `--clear` returns it to the plan or the default. Each change is audited (`quota.set`). Usage is counted only while a limit applies. Gori does no billing: you decide the numbers and when to raise them.

## Rate limits

Each workspace's tool calls to each provider are limited per UTC minute across all its keys, so a leaked key or a looping agent cannot burn through the workspace's own provider allowance. The default is 60 calls a minute per provider; change it per plan in the dashboard, or for every workspace whose plan leaves it empty with `GORI_RATE_LIMITS` (for example `naver:30,kakao:60,google:20`, and `0` turns a provider's limit off). Every attempted call counts, including ones the provider fails, and units are never given back. A refused call answers 429 `rate_limited` with `Retry-After`, shows in executions, and does not use the monthly quota. The operator key and the admin API are not limited. The counter is one database row per workspace and provider, exact across Node processes and Worker isolates. The workspace page in the dashboard shows each limit and this minute's use.

**Upgrading:** the limit is on by default. A workload that makes more than 60 calls a minute to one provider starts getting `rate_limited` after the upgrade; set `GORI_RATE_LIMITS=naver:0,kakao:0,google:0` to keep the old behaviour, or raise the limits.

## OAuth connections

OAuth connections let a workspace connect accounts (Google first, read-only Gmail tools) and let agents use them. It needs storage, `GORI_ENCRYPTION_KEYS` and `GORI_PUBLIC_URL`, on Node and on the Worker alike.

1. Set `GORI_PUBLIC_URL` to the address people reach the dashboard on (for example `https://gori.example`) and restart.
2. In the provider's console (for Google: a Google Cloud project, OAuth consent screen, then an OAuth client of type "Web application"), add the redirect URI shown on the dashboard's Google **Integration** page (`<GORI_PUBLIC_URL>/v1/oauth/callback`). Google restricts Gmail permissions to verified apps for public use; a self-hosted app in testing mode can connect the accounts listed as test users.
3. On that page (or `npm run admin -- oauth provider set google --client-id <id>`, with the secret on stdin or at a hidden prompt), enter the client ID and secret and choose permissions, then set the integration's access so workspaces can use it. Changes apply immediately without a restart. The secret is write-only: it is never shown again, and an empty field on later saves keeps the stored one.

   **A workspace's own OAuth app.** By default every workspace connects through the Gori app above. A workspace can use its own instead, for its own name on the consent screen, its own permissions and its own provider quota: on the workspace's **Credentials** tab, under OAuth apps, enter its client ID, secret and permissions. Register the same redirect URI (`<GORI_PUBLIC_URL>/v1/oauth/callback`) in that app. The workspace's Google key choice decides which app new connections use: Automatic (its own app if it has one, else the Gori app), Gori app, or Own app. Each connection keeps the app it was made with. Changing the workspace app's client ID, or removing it, marks the accounts connected through it "Needs reconnecting" at once (the dashboard asks first and says how many); changing only the secret or permissions keeps them. Replacing or removing the Gori app behaves as before. Audited as `workspace.oauth_app.set` and `workspace.oauth_app.delete`.

4. On a workspace's **Connections** tab, choose Connect, approve access at the provider, and the account appears. Repeat for more accounts; agents pick one with the `connection` input. Rename or disconnect from the same tab.

Tokens are encrypted like workspace credentials and refresh automatically; if the provider revokes access the connection shows "Needs reconnecting" and calls fail with `connection_expired` until the account is connected again. Switching the integration off or deleting its app stops its tools immediately without deleting connections. Disconnecting revokes the grant at the provider on a best-effort basis; Google revokes a grant per user and OAuth client, so if the same Google account is connected in two workspaces of this deployment, disconnecting it in one can send the other to "Needs reconnecting" at its next refresh. Provider setup, renames and disconnects are audited (`oauth_provider.set`, `oauth_provider.delete`, `connection.rename`, `connection.delete`), as are connects and reconnects (`connection.create`, `connection.reconnect`, actor `oauth`) and a grant found revoked (`connection.reauth_required`); no audit event contains a token, code or client secret. Logs carry only the provider and an HTTP status for a failed exchange or refresh.

## Dashboard

The operator dashboard is a set of static files served by the Node server at `/admin/`, on the same port as the API, and only when the admin API is enabled (`GORI_ADMIN_KEY` set); otherwise every `/admin` path answers 404. `/dashboard` is kept free for a future user-facing dashboard. Signing in asks for the admin key, which the browser keeps in `sessionStorage` for the life of the tab and sends only as a bearer token to `/v1/admin`. Signing out or closing the tab discards it. There is no throttling of failed sign-ins (the key is at least 32 characters): put request limiting in front of the server on public networks, as for the admin API.

Every dashboard response carries `Content-Security-Policy` (`default-src 'none'`, scripts, styles, images and connections only from the same origin, no framing), `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. If a reverse proxy strips or replaces these headers, the dashboard still works but loses that protection.

The design system under `apps/dashboard/public/vendor/` is a pinned, committed copy, so building and running Gori needs no private package token. The copy carries the design system's MIT licence and the notices for the icon artwork (`LICENSE`, `THIRD-PARTY-NOTICES.md`); keep both with it. To update it, a maintainer edits `apps/dashboard/vendor/versions.json`, runs `NODE_AUTH_TOKEN=<GitHub token with read:packages> npm run vendor:dashboard`, and commits the changed files; a test fails if the files and the pinned versions disagree or a vendored file was edited by hand.

## Schema changes and upgrades

Migrations run automatically at startup, so an upgrade is: back up, deploy the new image, confirm `/ready`. There is no manual migrate command. If startup reports a checksum mismatch, a committed migration file was edited after it was applied; restore the original file and add a new numbered migration instead.

Rollback of application code is safe only while the newer schema is still compatible with the older code. Write migrations additively where possible.

## Backups

- **PostgreSQL:** `docker compose exec postgres pg_dump -U gori gori > backup.sql`, or snapshot the `postgres_data` volume while the service is stopped.
- **SQLite:** stop the app or use `sqlite3 <path> ".backup <dest>"`. Copying the file alone is not enough in WAL mode; the `-wal` and `-shm` files must go with it.

Backups contain only token hashes, never tokens, but they do contain workspace and key names.

## Capacity notes

- The PostgreSQL pool holds at most 10 connections per process with a 10 second connect timeout.
- SQLite runs in WAL mode with a 5 second busy timeout and is suitable for a single process on a persistent volume.
- Request bodies are capped at 4096 bytes and provider calls at 10 seconds; see [api.md](api.md).

## Verification status

The Docker image and Compose stack with PostgreSQL have been verified locally: health, readiness, migrations, restart, database outage recovery, and startup failure reporting. Cloudflare deployment remains unverified against a live D1 database. These are recorded development checks, not a guarantee for a new deployment; verify the stack in your staging environment before production use.

## Cloudflare Workers

The Worker runs the same handler, admin API and dashboard as Node, storing data in D1 (the `DB` binding in `wrangler.jsonc`). It differs from Node in these ways:

- **Startup.** There is no process start. On the first request in each isolate, the Worker checks its configuration and loads the encryption key ring. It opens a new D1 session for every request, so a read never comes from a replica that has not caught up (a revoked key stops working at once). If a check fails, every request answers 503 `service_not_configured` and the log line (`worker_setup_failed: ...`) names the variable, never its value. A failed setup is not cached; the next request tries again.
- **Readiness.** `/ready` pings D1 and answers 503 `storage_unavailable` when it cannot.
- **Migrations.** Wrangler applies them, not the Worker: run `npx wrangler d1 migrations apply DB --remote` before deploying a version that adds one. Never edit an applied migration.
- **Dashboard.** The dashboard is served from Workers Static Assets (`apps/dashboard/public`) at `/dashboard/`, with the same security headers and path checks as Node. It exists only when D1 and `GORI_ADMIN_KEY` are configured.
- **Admin and keys.** There is no operator CLI on the Worker. Use the admin API or the dashboard to manage workspaces, keys, credentials and OAuth apps, and to re-encrypt everything after an encryption-key change (`POST /v1/admin/credentials/rotate`). To rotate keys, put the new key first in the `GORI_ENCRYPTION_KEYS` secret, keep the old one after it, call the rotate route, then remove the old key.
- **Retention.** A daily cron trigger deletes execution records and audit events older than `GORI_RETENTION_DAYS`, only when that variable is set (see [Usage and audit](#usage-and-audit)).
- **Backups.** Use D1 Time Travel or `npx wrangler d1 export`.
