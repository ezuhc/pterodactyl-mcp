# Pterodactyl MCP

MCP server for managing one or more Pterodactyl hosting accounts through one endpoint. Supports Streamable HTTP (`/mcp`) and stdio transports.

## Features

- One MCP endpoint can operate multiple Pterodactyl panels.
- Application API tools manage panel users, servers, nodes, locations, eggs, databases and allocations.
- Client API tools manage servers, files, backups, schedules, databases and subusers.
- WebSocket console streaming with per-panel connection isolation.
- Read-only cross-panel server discovery with exact panel/server routing.
- Optional authenticated multi-agent coordinator: separate AI identities, explicit role-based tool access, durable agent messaging, task delegation, team oversight, shared project knowledge and binary file exchange over the same MCP endpoint.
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

Attach a persistent Render disk and mount it at `/var/data` before enabling the coordinator for real use. Without persistent storage, agent identities, messages, tasks, knowledge and exchanged files are stored in the container filesystem and may be lost when the instance is replaced. File bytes are kept under `/var/data/agent-files`; the manifest is `/var/data/agent-coordinator.json`. The JSON/file store is designed for **one running application instance**; do not scale this service horizontally or run multiple replicas against the same files. A shared transactional database/object-storage backend is required before horizontal scaling.

### Connecting agents

1. Connect the owner AI to the existing MCP endpoint `https://<your-render-host>/mcp` and set its Authorization header to `Bearer <MCP_BOOTSTRAP_TOKEN>`.
2. Call `agent_create` as owner. Choose `manager`, `worker`, or `observer`. The returned `ezm_...` token is displayed once; save it directly in that agent's MCP client as a secret header: `Authorization: Bearer <agent-token>`.
3. Repeat for each AI. Give each AI its own identity and token. Never reuse the owner token for workers.
4. Use `agent_list` to inspect agents and `agent_revoke` to immediately revoke a compromised or retired agent token.

### Roles

- `owner`: bootstrap credential only; unrestricted access to all registered Pterodactyl tools and coordinator administration.
- `manager`: trusted operational lead. Can create workers/observers, revoke workers/observers, create and reassign tasks, inspect the team inbox, message/broadcast, maintain shared knowledge, share files, start/stop/restart servers, issue console commands, manage ordinary server files and schedules, create backups, and read Application API information. Managers cannot create/revoke other managers or perform owner-only deletion, credential, restore, reinstall or panel-administration actions.
- `worker`: can claim/update tasks, send direct messages to any agent, inspect server state, and perform bounded file-development operations (`write_file`, `create_folder`, `rename_files`, `copy_file`, `compress_files`, `decompress_file`). Workers cannot power-cycle servers, broadcast, administer agents, or run panel-admin operations.
- `observer`: read-only server and project access. Observers can read their inbox and download files explicitly shared with them, but cannot send messages or modify tasks, agents, knowledge or files.

### Shared coordination tools

- `agent_message_send`, `agent_inbox`, `agent_team_inbox`, `agent_message_mark_read`: direct messaging, manager/owner team-wide audit, and broadcasts (`recipient: "*"`). Messages are delivered oldest-first and remain queued until each recipient acknowledges them. Broadcast recipients are snapshotted when the message is sent, so agents added later do not receive historical broadcasts. The queue never silently discards unread messages; it rejects new writes if 5,000 messages are all unacknowledged.
- `task_create`, `task_list`, `task_assign`, `task_claim`, `task_update`: durable task delegation, reassignment, claim, progress and result reporting. Assignment, claim, blocked, review and completion events automatically notify the task creator or new assignee.
- `knowledge_put`, `knowledge_search`: manager/owner-maintained shared project notes and verified operational context.
- `agent_file_upload`, `agent_file_list`, `agent_file_download`, `agent_file_share`, `agent_file_delete`: binary file transfer over the same MCP deployment. Files are stored in the persistent data directory, indexed by random IDs, protected by per-agent access checks, and verified with SHA-256 when downloaded. Each file is limited to 5 MiB, with a 256 MiB total storage quota and 1,000-file cap. Workers can upload to the owner or a manager; managers can forward or broadcast files. Observers can download only files shared with them. File bytes are returned as standard Base64 so the receiving AI client can reconstruct them.
- `agent_create`, `agent_list`, `agent_revoke`: owner-managed identity lifecycle, with worker/observer creation and revocation delegated to managers.

The MCP server provides the shared mailbox, task board, knowledge store and file exchange; it does not force a model to wake up or invoke another model by itself. Each connected AI client (or a separate orchestrator using model APIs) must poll `agent_inbox`/`task_list`, execute its work and publish results. Clients should acknowledge messages only after processing them; repeated inbox reads before acknowledgement intentionally return the same messages (at-least-once delivery). This keeps model choice independent from server access and avoids tying the gateway to one model provider.

Do not store API keys, passwords, session tokens or other secrets in shared knowledge or transferred files. Agent tokens are stored as SHA-256 hashes and are never returned after creation. The coordinator data directory and `agent-files` subdirectory are permission-restricted; back up the persistent Render disk before changing deployments. The file exchange is a shared transfer mailbox, not a substitute for source control or encrypted secret storage.

## Setup and tests

```bash
npm ci
npm run build
npm test
npm audit --audit-level=high
npm start
```

The HTTP MCP endpoint is `/mcp`; health check is `/health`.
