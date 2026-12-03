# Platform direction

Gori connects Korean services to applications and AI agents through a common tool catalog, managed connections, and execution API. The agreed delivery order is developer API first, then an English-first dashboard with Korean localization, initially covering Naver and Kakao. Gori is intended to be open source and independently deployable, with a future managed SaaS offering built from the same core.

## Runtime boundary

Use Web Request, Response, fetch, and Web Crypto in shared code. Keep Node-specific HTTP, filesystem, and database-driver code in adapters. `packages/core` is stateless and portable; `packages/storage` exposes a portable store contract with Node-only entry points (`sqlite`, `postgres`, `node`) and a Workers entry point (`d1`). The Docker deployment has no Cloudflare dependency, and the Worker must never import a Node-only entry point.

## Next milestones

1. Introduce workspaces, scoped API keys, and persistent connections. Workspaces, workspace API keys, the admin API and encrypted per-workspace provider credentials run on Node (SQLite or PostgreSQL) and on the Worker (D1); see Storage below. Workspace keys can be limited to chosen tools and given an expiry.
2. OAuth connections: implemented for Google with read-only Gmail tools (see [OAuth connections](#oauth-connections)): expiring one-use state, a fixed redirect, lazy token refresh, revocation, and strict workspace ownership checks, with provider apps configured dynamically by an admin. Still open: more providers and write tools (which need idempotency controls first), and Naver and Kakao OAuth for tools that act on a user's own account (the current Naver and Kakao tools use application keys). Provider permissions determine available actions; login alone does not grant arbitrary service access.
3. Add execution records, credential-redacted audit events, per-workspace quotas, and provider-aware rate limits. Done: per-minute limits per workspace and provider (`GORI_RATE_LIMITS`). Done: plans and subscriptions set per-workspace monthly and per-minute limits from the dashboard, with the environment values as fallback. Retry only safe operations; require idempotency controls before adding writes.
4. Expose tool discovery and execution through MCP and a typed SDK, backed by the same authorization layer. MCP is implemented (stateless Streamable HTTP at `/mcp`, `tools` only); the typed SDK is open.
5. Build an English-first dashboard with Korean localization for connections, tools, API keys, and execution history. Done: it is served alongside the API on both deployment targets.

## Deployment parity

Cloudflare can use D1 and Queues behind interfaces. Node deployments, including Docker, choose storage through `openStore(env)` from `@gori/storage/node`: `GORI_STORAGE=sqlite` (with `GORI_SQLITE_PATH` on a persistent volume) or `GORI_STORAGE=postgres`. The default Docker Compose stack uses PostgreSQL. Every adapter implements the same store contract, including `ping()` and `close()`. A local job runner will implement the same interfaces as Queues. Avoid making Cloudflare bindings part of connector contracts.

## Current limits

The operator bearer key is deployment-level access with the platform keys. Storage is required (Node with `GORI_STORAGE`, the Worker with a D1 `DB` binding): workspace API keys authenticate requests and execute tools for the integrations their workspace may use, with the workspace's own encrypted key or the platform key. Workspaces, keys and credentials are managed through an admin API (`/v1/admin/*`, enabled by a separate `GORI_ADMIN_KEY`) and the operator CLI; both call the same admin service. OAuth connections let a workspace connect several accounts (Google first) that tools use through an optional `connection` input. MCP clients connect at `/mcp` with the same keys; each tool call is executed and recorded through the same code as the HTTP route, with a `channel` (`http` or `mcp`) on the usage record. Deployments with storage record every authenticated tool execution and every admin action (visible through the operator CLI); an optional monthly call allowance per workspace is enforced atomically before each call (a counter in the store, reserved before the call and returned when it fails); billing export, plans and burst rate limits do not exist yet. Provider results retain their original shape. Do not market this initial slice as hosted multi-tenant infrastructure until isolation and lifecycle controls are implemented and tested.

## OAuth connections

Provider apps (client ID, encrypted client secret, allowed scopes, enabled flag) live in the store and are managed by an admin through the admin service, so they change without a restart. The provider's endpoints are not data: each built-in provider (`packages/core/src/oauth/providers.js`) fixes its https authorization, token, revoke and user-info URLs, so an admin cannot point the server at an address of their choosing.

A workspace can also have its own OAuth app per provider (`workspace_oauth_apps`, the client secret encrypted under the authenticated data `gori:workspace_oauth_apps:v1:<workspace_id>:<provider>` and included in key rotation as `workspace_oauth_app`). The workspace's key source picks the app when a connection starts; the state and the connection record it (`oauth_app` `platform` or `workspace`, and the client id), and the callback, every refresh and every tool call use that app. A workspace connection whose app was removed or now has another client id is marked `needs_reauth` (`oauth_app_changed`): the admin action that changes the app marks them at once, and the call-time check catches any a crash in between missed. Connections made with the Gori app, and older rows that recorded no app, keep the earlier behaviour: no client id check, and a missing or disabled Gori app answers `provider_disabled` on a tool call (`provider_unavailable` at refresh) without changing them.

A connection belongs to one workspace and one provider account. Starting a connection stores only the SHA-256 hash of a random one-use `state` with the workspace, label and an encrypted PKCE verifier, valid for 10 minutes. The provider returns the browser to `GET /v1/oauth/callback`, which needs no API key: the state decides the workspace, the redirect URI is fixed (`GORI_PUBLIC_URL` plus the callback path), and the response redirects to a fixed dashboard page. Provider failures become a result code and are never forwarded.

Tokens are one encrypted JSON blob per connection, bound to the workspace and connection id. `runTool` validates input and resolves the connection before reserving quota (so a refused call costs nothing), then passes a fresh access token to the tool. Refresh is lazy: within a process callers share one refresh, and across processes a `token_version` compare-and-set decides the winner, so a rotated refresh token is never lost; the loser uses the winner's tokens. A revoked grant marks the connection `needs_reauth` and calls fail with `connection_expired` until the account is connected again. The usage record stores the connection id (not the label or account). Admin and CLI paths call the same service; connect and reauth events are audited by the flow itself.

A started flow's authorization URL is a bearer capability for its 10-minute life: whoever approves with it connects their own account to the issuing workspace. The state fixes the workspace on the server, so a callback cannot be redirected into another workspace, but the URL should be handed only to the person meant to connect (a multi-tenant deployment should treat a workspace key that can start flows as able to ask any person to connect an account to that workspace). Each connection belongs to an end user of the workspace, named by the app with the `Gori-User-Id` header (`''`, the workspace accounts, without it); a connection exists from the start of its flow as `pending` and the callback settles it as `active` or `failed`, so an app can poll it. Limits today: deployments with storage only (Node or the Worker with D1), one provider (Google) with read-only tools, and the dashboard holds the admin key, so connecting from the dashboard goes through admin routes while agents use the workspace-key routes.

## Admin service

Management goes through one business layer, `@gori/core/admin`, that knows nothing about HTTP: input validation, authorization, existence checks, cursor pagination, store and audit calls, and `AdminError` codes. Adapters stay thin: the Node server maps routes to service methods and error codes to HTTP statuses, and the operator CLI calls the same methods, so rules cannot drift between them. Every call takes an admin principal (`{ kind, actor, role }`). Today `GORI_ADMIN_KEY` resolves to one owner principal; per-user accounts will add another resolver returning the same shape, and `authorize(principal, action)` is the single place roles will be decided. Audit events record the principal's `actor`.

## Self-hosted core and managed service

Start as a modular application, not separate network services. Share connectors, tool schemas, OAuth lifecycle, workspace authorization, execution, MCP, and the dashboard between self-hosted and hosted deployments. Keep workspace IDs in future persistence and authorization contracts from the start, even when a self-hosted instance has only one workspace.

The self-hosted edition must work without a Gori cloud account, license server, telemetry endpoint, or billing service. Operators supply their own provider credentials, storage, and encryption keys. Keep operational features such as API keys, usage visibility, and configurable quotas in the shared core. A managed service adds provisioning, subscriptions, payments, and fleet operations around that core; do not fork connector implementations.

Introduce logical module boundaries as features arrive:

- **Execution:** authenticated tool requests, connection ownership, validation, provider calls, and normalized errors.
- **Usage:** durable execution events and aggregate usage reports, available to self-hosted operators and SaaS alike.
- **Policy:** local admission controls and quotas; SaaS may supply plan limits through the same interface.
- **Billing:** an optional consumer of usage records, responsible for subscriptions, pricing, credits, and payment-provider integration. Connectors never call it.

Keep these modules in one deployment initially. Extract a billing worker or managed control service only when needed. Neither Docker nor Workers should require a separate metering server.

## Usage contract

Distinguish Gori executions from provider requests: a retry can create multiple provider requests for one execution. Record an execution ID, workspace ID, tool ID, timestamps, outcome, provider-attempt count, and schema version. Exclude tokens, request bodies, search text, and provider results from billing events.

Use unique event IDs and idempotent aggregation so redelivery cannot double-count usage. Define billable units explicitly when SaaS pricing is introduced; do not equate every failed attempt with a paid action. Reserve quota atomically before execution where strict limits are required. Persist admission and finalization records locally, then export asynchronously through an outbox. A payment-provider outage must not sit in the provider-call path; cached policy and an explicit reconciliation policy govern behavior.

Usage reports and quota enforcement are separate concerns: reports may lag, while admission controls need concurrency-safe counters. Self-hosting defaults to no commercial limits, with optional operator-defined limits and provider rate-limit protection.

## Dashboard

`apps/dashboard` is a framework-free, build-free operator console: plain ES modules and CSS served as static files at `/dashboard/` (by the Node server from disk, by the Worker from Workers Static Assets), on the same origin as the API (so the admin API needs no CORS). It talks only to `/v1/admin`, signs in with the admin key (kept in `sessionStorage`), and renders server data with text nodes only, never as HTML. It reuses the nyt87 design system through a pinned, committed copy under `public/vendor/`, so a self-hosted build needs no private package. Screens: overview (usage, errors, latency), workspaces with API keys and credentials, executions, and the audit log. Per-user accounts will change how the principal is resolved on the server, not these screens. Both deployments send the same security headers and apply the same path checks.

## Dashboard localization

English (`en`) is the default interface language; Korean (`ko`) is a supported locale. Keep all user-facing strings in locale catalogs, use stable translation keys, and fall back to English for missing translations. Persist an explicit language selection per user; use English before a preference is set. Format dates and numbers with locale-aware APIs and keep timezone selection separate from language.

API routes, tool IDs, error codes, and storage values remain language-independent. Translate labels and error messages in presentation layers. Preserve Korean service names and provider content where appropriate. Test catalog completeness and both locales as dashboard functionality is added.

## Open-source release readiness

The open-source distribution should include the shared core, connectors, dashboard, migrations, and deployment documentation. The repository is licensed under GNU AGPL v3.0 only (`AGPL-3.0-only`); see the root LICENSE. Keep managed-only modules optional for building and running the self-hosted distribution. A separate package or service does not by itself establish that proprietary licensing is permissible; assess any future differently licensed components against the AGPL obligations before release.

All boundaries described above are planned architecture. The current implementation is the API slice described under Current limits plus the storage foundation described under Storage.

## Monorepo organization

npm workspaces manage `apps/*` and `packages/*`, with one root lockfile. `packages/core` owns portable execution and API code. `packages/storage` owns persistence, migrations, and database adapters. `apps/server` and `apps/worker` adapt that core to Node/Docker and Cloudflare respectively. Applications depend on shared packages through package exports; shared packages must not import application code. Keep deployment configuration at the root so both targets use the same checkout and lockfile.

Create additional workspaces only as their implementation begins. The operator dashboard lives in `apps/dashboard`; usage and optional billing can become shared packages with explicit interfaces. No billing workspace exists yet.

## Storage

`packages/storage` provides workspace creation and lookup, API-key issuance, authentication, and workspace-scoped revocation behind one contract. `createStore(adapter)` builds that contract from two adapter primitives, `run(sql, values)` and `first(sql, values)`, and supplies default `ping()` and `close()` implementations that adapters may override. Three adapters exist:

| Adapter | Entry point | Runtime | Migrations |
| --- | --- | --- | --- |
| SQLite (`node:sqlite`) | `@gori/storage/sqlite` | Node 24+ | Applied at open, one transaction per file, checksum table |
| PostgreSQL (`pg`) | `@gori/storage/postgres` | Node 24+ | Applied at open, one transaction per batch under an advisory lock, checksum table |
| Cloudflare D1 | `@gori/storage/d1` | Workers | Applied by Wrangler before deploy, primary-first session |

Migrations are numbered SQL files in `packages/storage/migrations/`, shared by every dialect. A same-named file under `migrations/<dialect>/` overrides the shared file for that dialect only when its SQL must differ; today no override exists. SQLite and PostgreSQL record a SHA-256 checksum per applied file and refuse to start if an applied file changes, so schema changes are always new numbered files.

Node deployments choose an adapter with `openStore(env)` from `@gori/storage/node`, driven by `GORI_STORAGE`. The adapter is opened before the HTTP server listens, so a storage failure stops the process with the underlying error attached as `cause`. `/ready` calls `ping()` and reports 503 while storage is unreachable; `/health` stays a liveness check. Graceful shutdown closes the server, then the store.

Tokens are 256 random bits and only SHA-256 digests are persisted. Store methods are internal building blocks: callers must authorize workspace management before invoking them, and `authenticate` is the only source of a caller's workspace identity.

Workspace API keys authenticate HTTP requests: `handleRequest` receives the store and resolves a principal (operator or workspace) per request, with the set of integrations it may use (one query per request, so access and plan changes apply to the next call). Integration access lives in `integrations` (one row per provider: `access` `off`, `all` or `restricted`, and the encrypted platform key under the authenticated data `gori:platform_credentials:v1:<provider>`), `integration_grants` (plan or workspace rows, removed with their plan or workspace) and `workspace_integrations` (a workspace's pinned key source). A provider without a row is off. Provider keys are never read from the environment. Provider credentials are stored per workspace, encrypted at rest with AES-256-GCM under a versioned key ring (`GORI_ENCRYPTION_KEYS`), bound to their workspace and provider as authenticated data so a moved ciphertext fails to decrypt. A workspace pinned to its own key never falls back to the platform key, nor the reverse. Key scopes and expiry follow. OAuth provider apps and connections are encrypted the same way (see below). Verification status: SQLite persistence, the PostgreSQL adapter and migration runner (with mocks), and a D1 contract double are tested (the Worker's suite runs admin, workspace keys, quotas, executions and OAuth connections, including a token refresh, end to end on that double); a live PostgreSQL test runs only when `GORI_TEST_POSTGRES_URL` is set, and the Docker Compose stack has been verified locally; live D1 has not been exercised.

Operational details live in [operations](operations.md); the environment reference is in [configuration](configuration.md).
