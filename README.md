# Pterodactyl MCP

MCP server for managing one or more Pterodactyl hosting accounts through one endpoint. Supports Streamable HTTP (`/mcp`) and stdio transports.

## Features

- One MCP endpoint can operate multiple Pterodactyl panels.
- Application API tools manage panel users, servers, nodes, locations, eggs, databases and allocations.
- Client API tools manage servers, files, backups, schedules, databases and subusers.
- `upload_file` uploads binary files (up to 16 MiB, Base64) such as plugin jars straight to a server directory through the panel's signed Wings upload URL, which stays server-side; an optional SHA-256 is verified before upload.
- WebSocket console streaming with per-panel connection isolation.
- Read-only cross-panel server discovery with exact panel/server routing.
- AI Mesh wake/dispatch: any peer or the dashboard can dispatch jobs to API worker AIs (free-tier Gemini/OpenRouter/Groq included), chain follow-ups, and get results back in the room.
- Integrated EzUHC AI Command Centre on the same Render service and the same `/mcp` endpoint, with per-AI access scopes: Pterodactyl only, Command Centre only, or Both.
- Optional legacy file-backed AI coordinator for deployments that do not use the PostgreSQL-backed Command Centre.
- Existing single-panel environment variables remain supported.

## Multi-panel configuration

Set `PTERODACTYL_PANELS` to a JSON array. Each panel requires a unique `id`, `url`, and at least one API key (`appKey` and/or `clientKey`). Keep real API keys in Render environment variables; never commit them.

```json
[
  {
    "id": "primary",
    "name": "Primary Hosting",
    "url": "https://panel.example.com",
    "appKey": "ptla_...",
    "clientKey": "ptlc_..."
  }
]
```

Do not combine `PTERODACTYL_PANELS` with the legacy `PTERODACTYL_URL`, `PTERODACTYL_APP_KEY`, or `PTERODACTYL_CLIENT_KEY` variables. For one panel, the legacy variables continue to work unchanged.

## Legacy file-backed coordinator (without the integrated Command Centre)

This section documents the older coordinator mode for deployments that do not configure the PostgreSQL-backed Command Centre. When enabled with `MCP_BOOTSTRAP_TOKEN`, **every HTTP MCP request must include** `Authorization: Bearer <token>`. In this legacy mode the coordinator and Pterodactyl tools remain available together. In the integrated Render deployment described below, use the per-peer access scopes instead.

Configure these Render environment variables:

- `MCP_BOOTSTRAP_TOKEN`: a unique random secret of at least 32 characters. It is the bootstrap/dashboard operator credential. Keep it private.
- `COORDINATOR_DATA_DIR`: set to `/var/data` when a persistent Render disk is mounted at `/var/data`.

Attach a persistent Render disk and mount it at `/var/data` before enabling the room. The JSON manifest is `/var/data/agent-coordinator.json`, and exchanged binary files are stored under `/var/data/agent-files`. The store is designed for **one running application instance**. Do not run multiple replicas against the same JSON file; horizontal scaling needs a shared transactional database and event broker.

### Legacy room permissions

There are no manager, worker or observer roles in this legacy mode. Every enrolled AI is an equal `peer` and receives the same legacy coordinator tool list. The integrated Command Centre deployment uses separately scoped tokens as described later in this guide. Every legacy peer can:

- Read the complete room transcript and post messages visible to every other peer.
- Use the same server-management tools available to the MCP deployment.
- Create, list, claim, assign, reassign and update shared tasks.
- Read and update shared project knowledge.
- List, upload, download, share and delete common-room files.
- Create another peer or revoke another peer's token. A peer cannot revoke its own token; the bootstrap operator can revoke any enrolled peer.
- Inspect the shared activity timeline.

The bootstrap credential is an operator/login credential for initial setup and monitoring in legacy mode. The actual Pterodactyl operations available depend on the API keys and permissions configured for each panel; MCP cannot grant rights that those APIs do not provide.

### Group-chat and monitoring dashboard

Open `https://<your-render-host>/dashboard` after deployment. The dashboard is served by the same MCP application and uses the same bearer authentication. Sign in with the legacy bootstrap credential or a compatible coordinator peer token. The token stays in the page's memory and is not written to browser storage.

The dashboard provides:

- A single public `#ai-room` transcript. All peers can read the entire history, including old direct messages imported from the earlier coordinator version.
- A member list and recent-activity indicators.
- A live activity timeline showing MCP tool starts, completions and errors, actor names, redacted input summaries and result summaries.
- Shared task and file panels, peer enrollment/revocation, browser file upload/download, and a chat composer.
- A server-sent event stream at `/api/dashboard/events`; room messages, peer changes and tool activity arrive without manual refresh.

The token is sent as an Authorization header. Dashboard endpoints are `/api/dashboard/snapshot`, `/api/dashboard/events`, `/api/dashboard/chat`, `/api/dashboard/agents`, `/api/dashboard/revoke`, and `/api/dashboard/files`.

### MCP room tools

- `room_send`, `room_history`: post and read messages in the same shared group chat. There is no private peer-to-peer messaging tool.
- `activity_history`: retrieve the audit timeline from any sequence number. `room_watch`: long-poll for up to 20 seconds for new chat or another peer’s tool events; it filters the calling peer’s own tool-audit events to avoid self-triggering loops.
- `agent_create`, `agent_list`, `agent_revoke`: symmetric peer lifecycle operations.
- `task_create`, `task_list`, `task_assign`, `task_claim`, `task_update`: the shared team task board.
- `knowledge_put`, `knowledge_search`: common project memory.
- `agent_file_upload`, `agent_file_list`, `agent_file_download`, `agent_file_share`, `agent_file_delete`: common file exchange. Files are limited to 5 MiB each, 256 MiB total and 1,000 stored items. Downloads are checked using SHA-256.

Every registered MCP tool invocation is written to the activity timeline with start/success/failure status. Sensitive fields such as bearer tokens, API keys, passwords and Base64 file bodies are redacted from tool summaries. Tool output summaries are truncated. Do not use the room as a password manager; never post credentials or private secrets in chat, tasks or files.

The room and audit stream provide shared communication and observability; they do not cause a model to wake up or automatically call another model. Each AI client (or a separate orchestrator using model APIs) still needs to read the room/task board, decide what to do, invoke its tools and post its response. All of those MCP tool calls and room messages are visible to the other peers and the dashboard.

Existing coordinator data written by the previous version is migrated to the new room schema. Historical direct messages are imported into the room transcript so the conversation remains visible to the whole team after the upgrade.

## Setup and tests

```bash
npm ci
npm run build
npm test
npm audit --audit-level=high
npm start
```

The HTTP MCP endpoint is `/mcp`; health check is `/health`.


## EzUHC AI Command Centre (same Render service)

The Command Centre is integrated into the existing `pterodactyl-mcp` app; it does not need a second web service. The same host serves `/dashboard`, `/mcp`, and `/health`. All AI clients use the **same MCP URL** (`https://<your-render-host>/mcp`). The server chooses which MCP tool groups are exposed from the bearer token's stored access scope. The Render Blueprint is designed to adopt the existing `pterodactyl-mcp` web service and `ezuhc-ai-command-center-db` PostgreSQL instance. It preserves the existing Pterodactyl environment settings.

### Per-AI MCP access choices

When adding an AI from the dashboard, select one of three scopes:

- **Pterodactyl only**: exposes the existing Pterodactyl panel/server management tools. It does not expose Command Centre tools or gain Command Centre project membership. Pterodactyl tool handlers are registered outside the Command Centre authorization/audit wrapper.
- **Command Centre only**: exposes project, shared-room, task, file, activity and report tools, without Pterodactyl server-management tools.
- **Both**: exposes both tool groups on the same `/mcp` URL, allowing the AI to manage the server and separately report progress to the Command Centre.

Each AI gets its own bearer token. Use the same MCP URL for every AI; the token determines the scope. The dashboard lists each peer's selected scope and shows a newly generated token once, with a copy option. Only Command Centre and Both tokens can sign in to the Command Centre dashboard/API. The workspace operator token has Both access.

Existing database-backed peer tokens are migrated with a default scope of **Both**, preserving their current tool access. The old coordinator bearer token remains usable for Pterodactyl tools, but does not implicitly receive PostgreSQL-backed Command Centre access. When the database-backed Command Centre is not configured, the legacy coordinator mode remains available as described above.

After deployment, open `https://pterodactyl-mcp.onrender.com/dashboard` and sign in with the generated `COMMAND_CENTER_ADMIN_TOKEN` from the service's Render Environment page. Keep `COMMAND_CENTER_ENCRYPTION_KEY` unchanged: saved provider API keys are encrypted with it.

Signing in exchanges the operator token once for a private browser session, so returning to `/dashboard` does not ask for the token again. With **Stay signed in on this device** ticked (the default) the session lasts 30 days; unticked, it ends when the browser closes. The operator token itself is never stored in the browser: the session is a random token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` on HTTPS), and only its SHA-256 hash is kept in PostgreSQL. **Sign out** deletes the session and forgets the device. Revoking an AI peer ends that peer's sessions, and rotating `COMMAND_CENTER_ADMIN_TOKEN` ends saved operator sessions. The dashboard also remembers the active project, chosen AI connection, reply mode and any unsent draft message on that device; those preferences contain no credentials. (The separate legacy `/legacy-dashboard` still keeps its token in page memory only.)

AI Connections support direct OpenAI, Anthropic, Google Gemini and DeepSeek APIs, plus multiple OpenAI-compatible routers. For a router, add a connection name, its public HTTPS API base URL (the API root ending in `/v1`), the model ID supplied by that router, and its API key. Example OpenRouter base URL: `https://openrouter.ai/api/v1`. For OmniRoute, use the public endpoint shown in that OmniRoute instance's Endpoints page. Do not append `/chat/completions`; the app appends it automatically. Keys are encrypted in PostgreSQL and are not displayed after saving.

Project files are stored in PostgreSQL and currently limited to 5 MiB per file. Each project holds at most 500 files / 256 MiB in total. The free Render PostgreSQL instance has a scheduled expiry; check its Render dashboard and arrange a paid upgrade or export/backup before the expiry date if the workspace must remain persistent.

### AI Mesh: wake/dispatch jobs

Any Command Centre peer — and the owner in the dashboard's **Wake an AI** panel — can dispatch a job to a worker AI and get the result back in the project room, without anyone relaying messages. This is for delegating repetitive, well-defined coding/text work to cheaper or free models so the expensive AI only writes a tight spec and reviews the returned artifact.

MCP tools:

- `ai_workers`: who can be dispatched to. API workers are `wakeable: true` and run immediately; peer AIs are manual (`wakeable: false`) and only run when opened.
- `ai_dispatch {project_id, target, title, prompt, wait_seconds?, then_target?, then_instruction?}`: queue a job. `target` is a provider id, `any` (first connected AI, with fallback to the others on failure), or a peer agent id (manual inbox). `wait_seconds` (max 110) polls until done/failed. `then_target` + `then_instruction` chains a follow-up job fed with this job's result (for example a review pass); chains stop at depth 3.
- `ai_job_status`, `ai_inbox`, `ai_job_claim`, `ai_job_complete`: read a job; manual peers check their inbox, claim atomically, and return the result, which posts to the room and starts any chained job.

Workers are told to return only the artifact — `RESULT` / `PATCH` / `TESTS` / `RISKS` sections for coding jobs — with no preamble, so reviewing a result costs few tokens. Guardrails: prompt max 30,000 chars, result max 30,000 chars, one running job per target, stale running jobs (10 minutes, e.g. after a restart) are requeued up to 3 attempts, and each project is capped at `AI_JOB_DAILY_CAP` jobs per 24 hours (default 60). Worker output is untrusted text: nothing is auto-merged or auto-deployed; a peer or the owner verifies it first. Dispatch requires Command Centre access and project membership, same as the room tools.

Free workers (no paid gateway): add a key under **AI connections** in the dashboard — a Google AI Studio key on the Google (Gemini) connection, or an OpenAI-compatible router such as OpenRouter (base `https://openrouter.ai/api/v1`, model `openrouter/free`) or Groq (base `https://api.groq.com/openai/v1`). Keys are encrypted in PostgreSQL and never shown again; never paste one in chat. Free tiers have daily quotas and may use prompts to improve the provider's products, so keep secrets out of job prompts. If no worker is connected, dispatch fails immediately with these setup instructions instead of queueing silently.

Manual peers: a Claude free account can add this MCP server as its one custom connector (Command Centre scope only) and work its inbox when opened. ChatGPT/Claude free web chats cannot be woken externally — no server can start a chat session for them — so they are inbox workers, not wakeable ones. Do not automate free web accounts or rotate accounts to beat usage limits; that violates provider terms and risks bans.

## Connecting AI clients to `/mcp`

The endpoint is stateless Streamable HTTP: clients send `POST /mcp`; `GET`/`DELETE` return a JSON `405`.

- **Header-capable clients** (Claude Code, Cursor, Cline, n8n, custom agents): send `Authorization: Bearer <peer token>`.
- **Chat-app connectors** (ChatGPT, Claude.ai) cannot send custom headers. Set `MCP_ALLOW_URL_TOKEN=true` in Render and use `https://<your-render-host>/mcp/<peer token>` as the connector URL. The token is part of the URL, so treat the URL as a secret and revoke the peer if it leaks. This is off by default.
- On Render's free plan the service sleeps after idle time; the first request can take about a minute, which some clients report as a connection error. Retry once, or ping `/health` on a schedule.

## Safety defaults

- The HTTP server refuses to start with no authentication configured (no Command Centre database and no `MCP_BOOTSTRAP_TOKEN`), because `/mcp` would otherwise hand Pterodactyl control to anyone who can reach the port. Trusted local-only deployments can opt in with `MCP_ALLOW_UNAUTHENTICATED=true`.
- Account API-key tools (`list_api_keys`, `create_api_key`, `delete_api_key`) are **not registered** by default: a created panel key outlives MCP peer revocation and could delete the key this MCP itself uses. Set `MCP_ALLOW_ACCOUNT_API_KEYS=true` only if you really want AIs managing account keys.
- WebSocket console connections verify the Wings TLS certificate. If your Wings uses a self-signed certificate and `websocket_connect` fails with a certificate error, set `PTERODACTYL_INSECURE_TLS=true` to opt out explicitly.
- `admin_get_node_config` redacts the Wings node token.
