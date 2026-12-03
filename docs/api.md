# HTTP API

The same handler serves the Node server and the Cloudflare Worker. Responses are JSON. Successful executions return `{ "data": ... }`; failures return `{ "error": "<code>" }`.

Connecting an AI agent? See [Connecting agents](agents.md) for the tool-calling pattern and the [MCP server](#mcp).

## Authentication

Every route except `/health` and `/ready` requires `Authorization: Bearer <GORI_API_KEY>`. `/v1/admin/*` is separate and uses only `GORI_ADMIN_KEY` (see [Admin API](#admin-api)). On every other route, two kinds of bearer token are accepted:

- **Operator key** (`GORI_API_KEY`): deployment-level access that executes tools with the platform keys entered in the dashboard, for every integration not switched off. It cannot use OpenDART, which has no platform key.
- **Workspace API key** (`gori_` followed by 64 hex characters): executes tools for the integrations its workspace may use (see [integration access](operations.md#integration-access)), with the workspace's own key or the platform key, never another workspace's. Revoked or unknown keys return 401. Create keys and credentials with the admin API or the dashboard, or on Node with the operator CLI (`npm run admin`).
- **Key scope and expiry.** A workspace key can be created with a `scope` (a list of tool IDs such as `kakao.search_places`, or `<prefix>.*` wildcards such as `gmail.*`) and an `expires_at`. A scoped key sees only its tools in `GET /v1/tools` and MCP `tools/list`, and calling any other tool answers 403 `tool_not_allowed`, recorded like any refused call. The connection routes (`GET /v1/connections`, `GET` and `DELETE /v1/connections/{id}`, `POST /v1/connections/start`, MCP `list_connections`) need a scope that reaches a Gmail tool. After `expires_at` the key answers 401 `unauthorized`, like a revoked key. Neither can be changed after creation: create a new key instead. Keys without a scope or expiry can use every tool and never expire.

## Routes

### `GET /health`

Public liveness check. Always `200 {"name":"Gori","nameKo":"고리","status":"ok"}`, including when the API key or storage is not configured.

### `GET /ready`

Public readiness check for orchestrators. Calls `ping()` on the configured store.

| Status | Body | Meaning |
| --- | --- | --- |
| 200 | `{"status":"ready"}` | Store reachable. |
| 503 | `{"error":"storage_unavailable"}` | `ping()` failed. |

The Worker serves the same route and pings D1.

### `GET /v1/tools`

Returns `{ "tools": [...] }`. Each tool has `id`, `provider`, an English `title` and `summary`, a Korean `description`, and a JSON Schema `inputSchema`. Current tools: `naver.search_news` and `kakao.search_places`, both taking `{ "query": string }` of 1 to 200 characters with no extra properties, and the read-only Gmail tools `gmail.search_messages` (`{ query, max_results 1–25, connection? }`) and `gmail.get_message` (`{ id, connection? }`), which run against a workspace's [OAuth connection](#oauth-connections). The OpenDART tools search Korean corporate disclosures: `dart.list_disclosures` (`{ corp_code?, start_date?, end_date?, type?, market?, final_only?, page?, page_size? }`; dates `YYYY-MM-DD`, at most three months apart without `corp_code`) and `dart.get_company` (`{ corp_code }`, the 8-digit DART code from search results). They return OpenDART's JSON as is; a search with no results is an empty `list`, an unknown company is `404 no_data`, and OpenDART's daily limit (about 20,000 calls per key) is `429 provider_error`. The list holds only the tools of integrations the caller may use, narrowed further by a key's [scope](#authentication); whether a workspace has a key for a tool is decided when it is called.

### `POST /v1/tools/{id}/execute`

Body: a JSON object matching the tool's `inputSchema`. Tool IDs match `[a-z_.]+`. Returns `200 { "data": <provider JSON> }` with the provider response unchanged.

```sh
curl http://localhost:3000/v1/tools/kakao.search_places/execute \
  -H "Authorization: Bearer $GORI_API_KEY" \
  -H 'Content-Type: application/json' -d '{"query":"성수 카페"}'
```

### `POST /mcp`

The [MCP server](#mcp). Same authentication as the routes above: a missing or wrong key is `401` with `WWW-Authenticate: Bearer realm="gori"` and a plain JSON body, before any JSON-RPC is read.

## MCP

`POST /mcp` speaks the Model Context Protocol over stateless Streamable HTTP: one JSON-RPC 2.0 message per request, always answered with `application/json`. There are no sessions (Gori never sends `Mcp-Session-Id`) and no streaming. Protocol versions `2025-11-25`, `2025-06-18` and `2025-03-26` are supported; a request without `MCP-Protocol-Version` is treated as `2025-03-26`. Only the `tools` capability exists.

| Request | Response |
| --- | --- |
| Any method except `POST` | `405`, `Allow: POST` |
| `Origin` header not listed in `GORI_MCP_ALLOWED_ORIGINS` | `403 { "error": "origin_not_allowed" }`; a request with no `Origin` is accepted |
| Unsupported `MCP-Protocol-Version` | `400`, JSON-RPC `-32600` |
| Body over 16 384 bytes | `413`, JSON-RPC `-32600` |
| Invalid JSON, a batch (array), or a malformed message | `400`, JSON-RPC `-32700` or `-32600` |
| A notification (no `id`), for example `notifications/initialized` | `202`, empty body |

Methods: `initialize`, `ping`, `tools/list` (every catalog tool in one page) and `tools/call`; any other method is JSON-RPC `-32601`.

**Tool names.** `.` becomes `_`: `naver.search_news` is `naver_search_news`. The description combines the English summary, the Korean description and the canonical ID.

**`tools/call`.** `params.name` is the MCP name and `params.arguments` an object (default `{}`). Success returns the provider JSON as one text item plus `structuredContent`. Tool failures are normal results with `isError: true` and one text item `<code>: <fixed sentence>`; provider response bodies, your arguments and secrets never appear in it. The codes are the [error codes](#error-codes) below (`invalid_input` includes the tool's input schema so the model can correct the call). An unknown tool name or a malformed `params` is a JSON-RPC `-32602` error.

**Usage.** Each `tools/call` is recorded like an HTTP execution, with the channel `mcp` instead of `http` (the `channel` field of [`GET /v1/admin/executions`](#admin-api)). `initialize`, `ping`, `tools/list`, notifications and rejected requests record nothing.

## Monthly quota

On deployments with storage, a workspace can have a monthly allowance of successful tool calls, counted per UTC calendar month and shared by the HTTP API and MCP. The limit is the workspace's own value, else its plan's (the plan of its subscription, else the default plan), else the operator default `GORI_DEFAULT_MONTHLY_CALLS`, else none. A plan that leaves the monthly allowance empty falls through to the operator default. The operator key and the admin API are never limited.

- One call counts when it succeeds (status 200). Failed calls (invalid input, missing credentials, provider errors) do not use up allowance.
- Over the limit, the call is refused before any provider is contacted: `429 { "error": "quota_exceeded" }` with `Retry-After` (seconds until the next UTC month). This is Gori's own limit; a provider's 429 is `provider_error`. Over MCP it is a tool error: `quota_exceeded: this workspace has used its monthly allowance of <n> calls; it resets on <date>.`
- Responses for a limited workspace key carry `X-Gori-Quota-Limit`, `X-Gori-Quota-Remaining` and `X-Gori-Quota-Reset` (ISO 8601 UTC). They are absent when no limit applies.
- A limit of `0` refuses every call. Calls made before a limit was set are not counted. Refused calls are recorded like any execution, with the error code `quota_exceeded`.

## Rate limits

On deployments with storage, each workspace's tool calls to each provider (`naver`, `kakao`, `google`, `dart`) are limited per UTC minute across all its keys. The limit is the workspace plan's value for that provider, else `GORI_RATE_LIMITS`, else 60 (`0` turns a provider's limit off). The operator key is never limited.

- A call counts when it is attempted, whether the provider succeeds or fails. Calls refused before that are not counted: `tool_not_allowed`, an invalid or oversized body, and for Gmail tools invalid input or a missing connection.
- Over the limit, the call is refused before any provider is contacted and before the monthly quota: `429 { "error": "rate_limited" }` with `Retry-After` (whole seconds until the next UTC minute, at least 1). It does not use up the monthly allowance and is recorded with the error code `rate_limited`.
- Over MCP the same refusal is a tool error: `rate_limited: too many calls to <provider> this minute; retry after <n> seconds.`

## OAuth connections

On deployments with storage, a workspace can connect accounts through OAuth (Google first) and let agents use them without handling tokens. An admin configures the provider's OAuth app once in the dashboard (see [Operations](operations.md#oauth-connections)); a workspace then connects one or more accounts, and a tool that needs an account takes an optional `connection` input.

- **End users.** An app that serves many people sends `Gori-User-Id: <id>` (1 to 128 printable ASCII characters, no spaces; your own id for the person, such as `user-42`) on the connection routes, tool calls and `/mcp`. Every connection belongs to one user, and those requests see and use only that user's connections. Without the header a request acts for the workspace's own accounts (user `''`), which is what the dashboard connects and what existing keys used before. Another user's connection answers exactly like a missing one. A header that does not match is `400 invalid_input` on those routes, `/mcp` included (an HTTP error, before JSON-RPC).
- **Tools that need a connection** (`gmail.search_messages`, `gmail.get_message`, read-only) accept `connection`: the label or id of one of the user's connections. Omit it when the user has exactly one usable (`active` or `needs_reauth`) connection for the provider. With several and none named the call fails with `409 connection_required`, listing the available labels: `{ "error": "connection_required", "connections": ["home", "work"] }`. Pending and failed connections are never chosen; naming a pending one is `409 connection_pending`, and naming a failed or expired one is `409 connection_expired`. The operator key has no connections and gets `403 provider_not_connected`.
- `GET /v1/connections` (workspace key) returns `{ "connections": [{ id, provider, label, account_ref, status, status_reason, scopes, expires_at }] }` for the header's user, never tokens. `status` is `pending` (started, waiting for the person), `active`, `needs_reauth`, `failed` (`status_reason` `denied` or `exchange_failed`) or `expired` (pending past `expires_at`). A connection made with the workspace's own OAuth app becomes `needs_reauth` with `status_reason` `oauth_app_changed` when that app's client ID changes or the app is removed; reconnecting it restores it. Pending, failed and expired rows have `label` and `account_ref` null until the account is known. Over MCP the tool `list_connections` returns only `active` and `needs_reauth` connections, the ones an agent can name. Pending and failed rows older than 24 hours are removed when the workspace next starts a connection.
- `GET /v1/connections/{id}` (workspace key) returns one connection in the same shape, so an app can poll a flow it started. `DELETE /v1/connections/{id}` revokes the grant at the provider (best effort, and only when no other connection in any workspace uses the same account), deletes the connection, returns `{ id }`, and is audited as `connection.delete` with actor `api`. Both answer `404 connection_not_found` for a connection of another user or workspace.
- `POST /v1/connections/start` (workspace key) with `{ "provider": "google", "label": "work" }` (`label` optional) returns `{ "connection_id", "authorize_url": "https://…", "expires_at" }`. The connection exists from this moment as `pending`, for the header's user. A person opens that URL, approves access at the provider, and is returned to Gori; the connection then becomes `active` (or `failed`). The URL is a bearer capability for 10 minutes: whoever approves with it connects their own account to this user, so hand it only to the person who should connect, and do not post it in shared places. The label defaults to the account's email. Connecting an account the same user already has refreshes its tokens and scopes and keeps its label; the connection that remains is the new `connection_id`, and the older one is removed.
- `GET /v1/oauth/callback` is where the provider sends the browser. It needs no key: a one-use `state` (random, valid for 10 minutes, bound to the workspace and PKCE) is the only authority. What it answers depends on who started the flow. A flow started with a workspace key (the URL is usually handed to a person who has no dashboard session) gets a small self-contained HTML page with a fixed message (`connected`, `reconnected`, `denied` or `failed`, in English and Korean) and nothing from the request. A flow started from the dashboard (the admin route) gets `302` to the dashboard's connections page with `oauth=<result>`. A replayed, expired or unknown state is `400 { "error": "invalid_state" }`. It requires `GORI_PUBLIC_URL`.
- Renaming and disconnecting are admin actions (see the admin API); a workspace key cannot remove an account.
- Access tokens refresh automatically shortly before they expire. If the provider revokes the grant, the connection becomes `needs_reauth` and calls fail with `409 connection_expired` until someone connects the account again.
- Quota: calls refused for a missing, unknown, expired or under-scoped connection do not use allowance; a successful call counts once, like any other.

## Limits

- Request bodies above 4096 bytes are rejected (16 384 for `/mcp`). On the HTTP routes the Node server closes with an empty 413 while reading (on `/mcp` it answers a JSON-RPC `-32600` body); the shared handler counts streamed bytes and cancels reading as soon as the limit is exceeded, returning 413 `payload_too_large`.
- Provider calls time out after 10 seconds and do not follow redirects.
- Gori's own limits are the per-minute [rate limits](#rate-limits) and the optional [monthly quota](#monthly-quota). Provider 429 responses, and OpenDART's daily-limit status, are passed through as `provider_error` with status 429.

## Error codes

| Status | Code | Cause |
| --- | --- | --- |
| 400 | `invalid_json` | Body is not valid JSON. |
| 400 | `invalid_input` | The arguments do not match the tool's `inputSchema` (for Naver and Kakao: a missing or empty `query`, over 200 characters, or extra properties; for OpenDART also an impossible date, a start after the end or after today, or a range over three months without `corp_code`). |
| 401 | `unauthorized` | Missing, wrong, revoked or expired bearer token. |
| 403 | `integration_not_enabled` | The tool's integration is off, or restricted to plans and workspaces that do not include this one. Also on `POST /v1/connections/start` for such a provider. |
| 403 | `tool_not_allowed` | The workspace key's scope does not include this tool (or, on the connection routes, any tool that uses a connection). |
| 404 | `not_found` | Unknown route. |
| 404 | `unknown_tool` | Tool ID not in the catalog. |
| 404 | `no_data` | The provider found nothing for the request (for example an unknown `corp_code`). |
| 400 | `invalid_state` | OAuth callback with a replayed, expired or unknown state. |
| 404 | `connection_not_found` | The named `connection`, or the `{id}` on `GET` or `DELETE /v1/connections/{id}`, is not one of this user's connections in this workspace. |
| 409 | `connection_required` | The tool needs an OAuth connection and none was named (with several) or none exists; the body lists the labels. |
| 409 | `connection_pending` | The named connection is still waiting for the person to approve it at the provider. |
| 409 | `connection_expired` | The connection's access was revoked or expired; connect the account again. |
| 409 | `connection_scope_missing` | The connection was not granted the permission the tool needs. |
| 409 | `provider_disabled` | The provider's OAuth app is not configured or not enabled on this deployment. |
| 409 | `oauth_app_not_configured` | `POST /v1/connections/start`: the workspace is set to use its own OAuth app for the provider and has none. |
| 409 | `oauth_not_configured` | `GORI_PUBLIC_URL` is not set, so OAuth flows are unavailable. |
| 413 | `payload_too_large` | Body over 4096 bytes. |
| 429 | `rate_limited` | The workspace reached its per-minute limit for this provider; wait `Retry-After` seconds. |
| 429 | `quota_exceeded` | The workspace has used its monthly call allowance (Gori's own limit, not the provider's). |
| 429 | `provider_error` | Provider returned 429, or OpenDART reported its daily limit (status `020`). |
| 500 | `internal_error` | Unhandled failure in the Node adapter. |
| 403 | `provider_not_connected` | Workspace key with no key to use for the tool's provider: no own key and no platform key, or the key source pinned to one that is missing. |
| 500 | `credential_unavailable` | Stored credentials cannot be decrypted (missing or wrong encryption key). |
| 502 | `provider_error` | Provider returned any other non-2xx status, a body that is not JSON, or (OpenDART) an error status in an HTTP 200 body, including an unregistered or expired key. |
| 502 | `provider_unavailable` | Network error, timeout, or redirect from the provider. |
| 503 | `service_not_configured` | Neither `GORI_API_KEY` nor storage is available, or (Worker) the `DB` binding or another setting is missing or invalid. |
| 503 | `provider_not_configured` | Operator key: no platform key is stored for the tool's provider. |
| 503 | `storage_unavailable` | `/ready` could not reach the store. |

Provider error bodies are never forwarded to clients. Error codes are stable identifiers; translate them in presentation layers rather than changing them.

## Admin API

The admin API manages integrations, workspaces, API keys, provider credentials, plans, subscriptions and history over HTTP, for the dashboard and for scripts. It is off unless `GORI_ADMIN_KEY` is set; with it unset every `/v1/admin/*` path answers `404 {"error":"not_found"}`.

Authenticate with `Authorization: Bearer <GORI_ADMIN_KEY>`. This key is separate from the tool-call key: `GORI_API_KEY` and workspace keys do not work here, and the admin key does not work on `/v1/tools`. Missing or wrong tokens return `401 {"error":"unauthorized"}`. Responses are JSON with `Cache-Control: no-store`. Writes need `Content-Type: application/json` (415 otherwise), valid JSON (400 `invalid_json`), and at most 4096 bytes (413 `payload_too_large`). There are no CORS headers: serve the dashboard from the same origin.

| Method and path | Body | Result |
| --- | --- | --- |
| `GET /v1/admin/me` |  | `{ kind, actor, role }` |
| `GET /v1/admin/providers` |  | `[{ id, fields }]`: providers and the secret fields each needs |
| `GET /v1/admin/tools` |  | `[{ id, provider, title }]`: the tool catalog, for choosing a key's scope |
| `GET /v1/admin/workspaces?limit&cursor` |  | `{ items: [{ id, name, created_at }], next_cursor }` |
| `POST /v1/admin/workspaces` | `{ "name" }` | 201, the workspace |
| `GET /v1/admin/workspaces/{id}` |  | the workspace with its `subscription` (`{ id, name, plan: { id, name } }` or null), its effective `plan` (`{ id, name, source }` or null, `source` `subscription` or `default_plan`), its `integrations` (`[{ id, kind, allowed, key_source, uses }]`: `kind` `platform_key`, `own_key_only` or `oauth`; `key_source` `platform`, `own` or null for automatic; `uses` is the key a call would use now, or for Google the OAuth app a new connection would use: `own`, `platform` or `none`), its `rate_limits` (`{ [provider]: { limit, used, source } }`, `used` counting this UTC minute, `limit` 0 meaning off, `source` `subscription`, `default_plan`, `env` or `builtin`) and its `quota`: `{ limit, source, period, used, remaining, resets_at }` (`limit` is null without a limit; `source` is `workspace`, `subscription`, `default_plan`, `env` or null) |
| `PUT /v1/admin/workspaces/{id}/quota` | `{ "monthly_call_limit": 100 }` | the new `quota`. An integer from 0 to 2 147 483 647 sets the workspace limit; `null` follows the plan, else the operator default. Audited as `quota.set`. |
| `PUT /v1/admin/workspaces/{id}/subscription` | `{ "subscription_id": "…" }` or `null` | the workspace, as from `GET`. `null` leaves the subscription; the default plan then applies. Audited as `subscription.set` with `{ from, to }`. |
| `PUT /v1/admin/workspaces/{id}/integrations/{provider}` | `{ "key_source": "platform" \| "own" \| null }` | `{ provider, key_source }`. `null` goes back to automatic (own key if set, else the platform key). For `google` it picks the OAuth app for new connections: the workspace's own, the Gori app, or automatic (own app if set). `platform` not for `dart`. Audited as `workspace.integration.set` with `{ from, to }`. |
| `GET /v1/admin/integrations` |  | `[{ id, kind, access, platform_configured, plan_grants, workspace_grants }]` for `naver`, `kakao`, `dart` and `google`. `kind` is `platform_key`, `own_key_only` or `oauth`; `access` is `off`, `all` or `restricted` (`off` when never set). |
| `GET /v1/admin/integrations/{id}` |  | the same, plus `plans: [{ id, name }]` and `workspaces: [{ id, name }]` |
| `PUT /v1/admin/integrations/{id}/access` | `{ "access", "plans"?, "workspaces"? }` | the integration. `plans` and `workspaces` are id lists (at most 500 each), allowed only with `restricted`, and replace the previous ones; unknown ids are 400 `invalid_input`. Audited as `integration.access` with `{ from, to }`. |
| `PUT /v1/admin/integrations/{id}/key` | `{ "secrets": { … } }` | `{ id, platform_configured, updated_at }`, never the secret. Fields as for workspace credentials; only `naver` and `kakao`. Audited as `integration.key.set`. |
| `DELETE /v1/admin/integrations/{id}/key` |  | `{ deleted: true }`; 404 `not_found` when none is stored. Audited as `integration.key.delete`. |
| `GET /v1/admin/plans` |  | `[{ id, name, monthly_call_limit, rate_limits, is_default, created_at, subscription_count, fallback_workspace_count }]`. `fallback_workspace_count` is the number of workspaces without a subscription when the plan is the default, else 0. |
| `POST /v1/admin/plans` | `{ "name", "monthly_call_limit"?, "rate_limits"?, "is_default"? }` | 201, the plan. `name` 1–80 characters, unique; `monthly_call_limit` null (inherit) or 0 to 2 147 483 647; `rate_limits` an object of provider to 0 to 2 147 483 647 (a missing provider inherits); `is_default` true makes it the only default. Audited as `plan.set`. |
| `PATCH /v1/admin/plans/{id}` | any of the `POST` fields | the plan; changes apply to the next call. Audited as `plan.set`. |
| `DELETE /v1/admin/plans/{id}` |  | `{ deleted: true }`; 409 `plan_in_use` while a subscription uses it. Deleting the default plan sends workspaces without a subscription to the operator defaults. Audited as `plan.delete`. |
| `GET /v1/admin/subscriptions` |  | `[{ id, name, plan_id, plan_name, created_at, workspace_ids }]` |
| `POST /v1/admin/subscriptions` | `{ "name", "plan_id" }` | 201, the subscription. Audited as `subscription.set`. |
| `PATCH /v1/admin/subscriptions/{id}` | `{ "name"?, "plan_id"? }` | the subscription. Audited as `subscription.set`. |
| `DELETE /v1/admin/subscriptions/{id}` |  | `{ deleted: true }`; its workspaces fall back to the default plan. Audited as `subscription.delete`. |
| `GET /v1/admin/workspaces/{id}/keys` |  | `[{ id, name, created_at, revoked_at, scope, expires_at }]` (`scope` null means all tools; `expires_at` null means never) |
| `POST /v1/admin/workspaces/{id}/keys` | `{ "name", "scope"?, "expires_at"? }` | 201, `{ id, name, created_at, scope, expires_at, token }`. The token appears only here. `scope`: a non-empty list of catalog tool IDs or `<prefix>.*`, no repeats; `expires_at`: a future ISO-8601 date (`2027-06-01`, read as UTC) or date-time with `Z` or an offset (`2027-06-01T09:00+09:00`), up to year 9999, stored in UTC. Anything else is 400 `invalid_input`. Audited as `api_key.create` with the scope and expiry. |
| `DELETE /v1/admin/workspaces/{id}/keys/{keyId}` |  | `{ id, revoked_at }`; repeating it succeeds |
| `GET /v1/admin/workspaces/{id}/credentials` |  | `[{ provider, key_id, updated_at }]`, never secrets |
| `PUT /v1/admin/workspaces/{id}/credentials/{provider}` | `{ "secrets": { … } }` | `{ provider, updated_at }` |
| `DELETE /v1/admin/workspaces/{id}/credentials/{provider}` |  | `{ provider }`; succeeds when nothing was stored |
| `POST /v1/admin/credentials/rotate` |  | `{ rotated, failed: [{ kind, workspace_id, provider, key_id }] }` (`kind` is `credential`, `platform_credential`, `oauth_provider`, `workspace_oauth_app` or `connection`; `workspace_id` is null for platform keys and provider apps); rotates credentials, platform keys, OAuth provider apps, workspace OAuth apps and connections; 200 even when some rows cannot be decrypted |
| `GET /v1/admin/oauth/providers` |  | `[{ id, title, configured, enabled, client_id, scopes, allowed_scopes, redirect_uri }]` for every built-in provider, never the secret. `redirect_uri` is what to register with the provider (null without `GORI_PUBLIC_URL`). |
| `PUT /v1/admin/oauth/providers/{provider}` | `{ "client_id", "client_secret"?, "scopes"? }` | the provider as listed. `client_secret` is required the first time and write-only (omitted keeps the stored one); `scopes` must be allowed for the provider (`openid` and `email` are always added). Audited as `oauth_provider.set` without the secret. `enabled` is ignored: whether workspaces can use the app is the Google integration's access. |
| `DELETE /v1/admin/oauth/providers/{provider}` |  | `{ provider }`; existing connections stop working until the app is configured again |
| `GET /v1/admin/workspaces/{id}/connections` |  | `[{ id, user_id, provider, label, account_ref, status, status_reason, scopes, last_error_code, expires_at, oauth_app, created_at }]`, every user's (`user_id` `''` for workspace accounts; `oauth_app` `platform` or `workspace`, null for connections made before workspace apps existed, which use the Gori app) |
| `GET /v1/admin/workspaces/{id}/oauth-apps` |  | `[{ id, title, configured, client_id, scopes, allowed_scopes, redirect_uri, connections }]`: the workspace's own OAuth app per provider, never the secret. `connections` counts the active connections made with it. |
| `PUT /v1/admin/workspaces/{id}/oauth-apps/{provider}` | `{ "client_id", "client_secret"?, "scopes"? }` | the app as listed, plus `reconnect`. Same rules as the Gori app. A different `client_id` marks the connections made with the old one `needs_reauth` (`status_reason` `oauth_app_changed`); `reconnect` says how many. Audited as `workspace.oauth_app.set` with `{ client_id, scopes, secret_changed, reconnect }`. |
| `DELETE /v1/admin/workspaces/{id}/oauth-apps/{provider}` |  | `{ provider, reconnect }`; its connections are marked `needs_reauth`. `404 not_found` without an app. Audited as `workspace.oauth_app.delete`. |
| `POST /v1/admin/workspaces/{id}/connections/start` | `{ "provider", "label"? }` | `{ connection_id, authorize_url, expires_at }`, as for a workspace key, for the workspace accounts. `403 integration_not_enabled` when the workspace may not use the provider; `409 oauth_app_not_configured` when its key source is `own` and it has no OAuth app |
| `PATCH /v1/admin/workspaces/{id}/connections/{connectionId}` | `{ "label" }` | `{ id, label }`; audited as `connection.rename` |
| `DELETE /v1/admin/workspaces/{id}/connections/{connectionId}` |  | `{ id }`; revokes the grant at the provider (best effort), then deletes; audited as `connection.delete` |
| `GET /v1/admin/usage?workspace&since&until&by` |  | `[{ key, count, success, error, avg_duration_ms }]`; `by` is `day` (default), `tool`, `outcome` or `workspace` |
| `GET /v1/admin/executions?workspace&since&until&limit&cursor` |  | `{ items, next_cursor }`, newest first; each item has a `channel` (`http` or `mcp`) |
| `GET /v1/admin/audit?workspace&since&until&limit&cursor` |  | `{ items, next_cursor }`, newest first |

- `workspace` omitted means every workspace; `workspace=operator` selects operator rows.
- `since` and `until` accept `<n>d`, `<n>h`, a date (`2026-11-08`, UTC midnight) or a time with a zone (`2026-11-08T10:00:00Z`). `since` is inclusive and `until` exclusive.
- `limit` is 1–200 (default 50). Pass a response's `next_cursor` as `cursor` for the next page; it is opaque and stays valid as new rows arrive. A malformed cursor is `400 invalid_input`.
- A wrong method on a known path returns `405` with `Allow`.

Admin errors use `{ "error": code, "message": … }`; the message never includes secrets.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_input` | A field, id, date, limit or cursor failed validation. |
| 403 | `forbidden` | Reserved for roles; not returned today. |
| 404 | `not_found` | Unknown workspace, key, plan, subscription or path, or the admin API is off. |
| 409 | `credentials_not_configured` | The server has no `GORI_ENCRYPTION_KEYS`. |
| 409 | `provider_disabled` | The provider's OAuth app is not configured or not enabled. |
| 409 | `oauth_not_configured` | `GORI_PUBLIC_URL` is not set. |
| 409 | `label_taken` | Another connection of that provider in the workspace already has the label. |
| 409 | `plan_in_use` | A subscription uses the plan; move or delete the subscription first. |
| 409 | `plan_name_taken` | Another plan already has the name. |
| 500 | `credential_unavailable` | Stored credentials cannot be decrypted. |
| 500 | `internal_error` | Unexpected failure; no detail is returned. |

Example:

```sh
curl -X POST http://localhost:3000/v1/admin/workspaces \
  -H "Authorization: Bearer $GORI_ADMIN_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Acme"}'
```
