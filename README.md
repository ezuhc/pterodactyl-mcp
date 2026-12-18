# Pterodactyl MCP

MCP server for managing one or more Pterodactyl hosting accounts through one endpoint. Supports Streamable HTTP (`/mcp`) and stdio transports.

## Features

- One MCP endpoint can operate multiple Pterodactyl panels.
- Application API tools manage panel users, servers, nodes, locations, eggs, databases and allocations.
- Client API tools manage servers, files, backups, schedules, databases and subusers.
- WebSocket console streaming with per-panel connection isolation.
- Read-only cross-panel server discovery with exact panel/server routing.
- Optional authenticated AI group room: one public transcript, equal peer permissions, live audit events for every MCP tool call, shared tasks/knowledge/files, and a browser monitoring dashboard at `/dashboard`.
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

## Shared AI group room

The group-room mode is enabled by setting `MCP_BOOTSTRAP_TOKEN`. When enabled, **every HTTP MCP request must include** `Authorization: Bearer <token>`. This protects all existing Pterodactyl tools and the room API; unauthenticated clients receive HTTP 401.

Configure these Render environment variables:

- `MCP_BOOTSTRAP_TOKEN`: a unique random secret of at least 32 characters. It is the bootstrap/dashboard operator credential. Keep it private.
- `COORDINATOR_DATA_DIR`: set to `/var/data` when a persistent Render disk is mounted at `/var/data`.

Attach a persistent Render disk and mount it at `/var/data` before enabling the room. The JSON manifest is `/var/data/agent-coordinator.json`, and exchanged binary files are stored under `/var/data/agent-files`. The store is designed for **one running application instance**. Do not run multiple replicas against the same JSON file; horizontal scaling needs a shared transactional database and event broker.

### One room, equal peers

There are no manager, worker or observer roles. Every enrolled AI is an equal `peer` and receives the same full registered MCP tool list, including Pterodactyl client and application tools that are enabled by the configured API credentials. Every peer can:

- Read the complete room transcript and post messages visible to every other peer.
- Use the same server-management tools available to the MCP deployment.
- Create, list, claim, assign, reassign and update shared tasks.
- Read and update shared project knowledge.
- List, upload, download, share and delete common-room files.
- Create another peer or revoke another peer's token. A peer cannot revoke its own token; the bootstrap operator can revoke any enrolled peer.
- Inspect the shared activity timeline.

The bootstrap credential is an operator/login credential for initial setup and monitoring. It is not a higher AI role: it has the same MCP tool access as registered peers. The actual operations available still depend on the API keys and permissions configured for each Pterodactyl panel; MCP cannot grant rights that those APIs do not provide.

### Group-chat and monitoring dashboard

Open `https://<your-render-host>/dashboard` after deployment. The dashboard is served by the same MCP application and uses the same bearer authentication. Sign in with the bootstrap credential or any enrolled peer token. The token stays in the page's memory and is not written to browser storage.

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


## EzUHC AI Command Centre (separate Render service)

The Command Centre is a standalone web app and MCP endpoint. It runs independently of the Pterodactyl MCP service, so deploying it does not change the existing service.

- Dashboard: `/dashboard`
- MCP endpoint: `/mcp` (Streamable HTTP; send `Authorization: Bearer <peer-token>`)
- Health check: `/health`
- Project data is stored in PostgreSQL. Chat, tasks, reports, and activity are keyed by project ID, and model context is scoped to the active project.
- Provider API keys are encrypted server-side with AES-256-GCM and are never returned by the settings API. Supported providers: OpenAI, Anthropic, Google Gemini, and DeepSeek.
- `Selected AI + peer review + final report` asks the chosen provider for a draft, asks every other configured provider to review it, then asks the chosen provider to publish a final report.
- `Ask all connected AIs independently` sends the prompt to each configured provider without a synthesis step.

### Standalone Render environment

Required environment variables: `DATABASE_URL`, `COMMAND_CENTER_ADMIN_TOKEN` (at least 32 characters), and `COMMAND_CENTER_ENCRYPTION_KEY` (at least 32 random characters; 64 hex characters are also accepted). Use a Render PostgreSQL internal connection string for `DATABASE_URL`.

Build command: `corepack pnpm install --frozen-lockfile && corepack pnpm run build`

Start command: `corepack pnpm start:command-center`

The Free Postgres instance provisioned for the initial launch expires on 17 January 2027. Upgrade it before expiry or export/migrate the data to a permanent database.

## EzUHC AI Command Centre (same Render service)

The Command Centre is integrated into the existing `pterodactyl-mcp` app; it does not need a second web service. The same host serves `/dashboard`, `/mcp`, and `/health`. The Render Blueprint in this repository is designed to adopt the existing `pterodactyl-mcp` web service and the existing `ezuhc-ai-command-center-db` PostgreSQL instance. It preserves the legacy `PTERODACTYL_URL` and `PTERODACTYL_CLIENT_KEY` settings by leaving them untouched.

After deployment, open `https://pterodactyl-mcp.onrender.com/dashboard` and sign in with the generated `COMMAND_CENTER_ADMIN_TOKEN` from the service's Render Environment page. Keep `COMMAND_CENTER_ENCRYPTION_KEY` unchanged: saved provider API keys are encrypted with it.

AI Connections support direct OpenAI, Anthropic, Google Gemini and DeepSeek APIs, plus multiple OpenAI-compatible routers. For a router, add a connection name, its public HTTPS API base URL (the API root ending in `/v1`), the model ID supplied by that router, and its API key. Example OpenRouter base URL: `https://openrouter.ai/api/v1`. For OmniRoute, use the public endpoint shown in that OmniRoute instance's Endpoints page. Do not append `/chat/completions`; the app appends it automatically. Keys are encrypted in PostgreSQL and are not displayed after saving.

Project files are stored in PostgreSQL and currently limited to 5 MiB per file. The free Render PostgreSQL instance has a scheduled expiry; check its Render dashboard and arrange a paid upgrade or export/backup before the expiry date if the workspace must remain persistent.
