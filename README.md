# Pterodactyl MCP

MCP server for managing one or more Pterodactyl hosting accounts through one endpoint. Supports Streamable HTTP (`/mcp`) and stdio transports.

## Features

- One MCP endpoint can operate multiple Pterodactyl panels.
- Application API tools manage panel users, servers, nodes, locations, eggs, databases and allocations.
- Client API tools manage servers, files, backups, schedules, databases and subusers.
- WebSocket console streaming with per-panel connection isolation.
- Read-only cross-panel server discovery with exact panel/server routing.
- Optional authenticated multi-agent coordinator: separate AI identities, role-based tool access, private messages, task delegation and shared project knowledge.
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

## Optional multi-agent mode

Multi-agent mode is disabled unless `MCP_BOOTSTRAP_TOKEN` is set. When enabled, **every HTTP MCP request must include** `Authorization: Bearer <token>`. This protects the existing Pterodactyl tools as well as the coordinator tools; unauthenticated clients receive HTTP 401.

Configure these Render environment variables:

- `MCP_BOOTSTRAP_TOKEN`: a unique random secret of at least 32 characters. Treat it as the owner credential. Do not put it in source code, chat messages, or a public repository.
- `COORDINATOR_DATA_DIR`: set to `/var/data` when a persistent Render disk is mounted at `/var/data`.

Attach a persistent Render disk and mount it at `/var/data` before enabling the coordinator for real use. Without persistent storage, agent identities, messages, tasks and knowledge are stored in the container filesystem and may be lost when the instance is replaced. The JSON store is designed for **one running application instance**; do not scale this service horizontally or run multiple replicas against the same file. A shared PostgreSQL/Redis backend is required before horizontal scaling.

### Connecting agents

1. Connect the owner AI to the existing MCP endpoint `https://<your-render-host>/mcp` and set its Authorization header to `Bearer <MCP_BOOTSTRAP_TOKEN>`.
2. Call `agent_create` as owner. Choose `manager`, `worker`, or `observer`. The returned `ezm_...` token is displayed once; save it directly in that agent's MCP client as a secret header: `Authorization: Bearer <agent-token>`.
3. Repeat for each AI. Give each AI its own identity and token. Never reuse the owner token for workers.
4. Use `agent_list` to inspect agents and `agent_revoke` to immediately revoke a compromised or retired agent token.

### Roles

- `owner`: bootstrap credential only; unrestricted access to all registered Pterodactyl tools and coordinator administration.
- `manager`: can plan and delegate tasks, message agents, maintain shared knowledge, use normal server-management tools and read Application API information. High-impact deletion and panel-administration operations remain owner-only.
- `worker`: can claim and update assigned tasks, communicate with agents, search/add project knowledge, inspect server state and perform bounded file-development operations (`write_file`, `create_folder`, `rename_files`, `copy_file`, `compress_files`, `decompress_file`). It cannot power-cycle servers or run panel-admin operations.
- `observer`: read-only server and project access.

### Shared coordination tools

- `agent_message_send`, `agent_inbox`, `agent_message_mark_read`: direct agent communication and broadcasts (`recipient: "*"`).
- `task_create`, `task_list`, `task_claim`, `task_update`: a shared task queue with assignment, status and result reporting.
- `knowledge_put`, `knowledge_search`: shared project notes and verified operational context.
- `agent_create`, `agent_list`, `agent_revoke`: owner-controlled identity lifecycle.

The MCP server provides the shared mailbox, task board and knowledge store; it does not force a model to wake up or invoke another model by itself. Each connected AI client (or a separate orchestrator using model APIs) must poll `agent_inbox`/`task_list`, execute its work and publish results. This keeps model choice independent from server access and avoids tying the gateway to one model provider.

Do not store API keys, passwords, session tokens or other secrets in shared knowledge. Agent tokens are stored as SHA-256 hashes and are never returned after creation.

## Setup and tests

```bash
npm ci
npm run build
npm test
npm audit --audit-level=high
npm start
```

The HTTP MCP endpoint is `/mcp`; health check is `/health`.
