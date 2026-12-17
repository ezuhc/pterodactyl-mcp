# pterodactyl-mcp

MCP server for managing one or more [Pterodactyl Panel](https://pterodactyl.io) hosting accounts through **one MCP endpoint**. Supports HTTP (Streamable HTTP) and stdio transports.

## Features

- **One connector / one URL** can operate multiple Pterodactyl panels.
- **Admin tools** (application API) — manage users, servers, nodes, locations, nests, eggs, databases, and allocations.
- **Client tools** (client API) — control servers, files, backups, schedules, subusers, databases, startup variables, and network allocations.
- **WebSocket console** — real-time console streaming with connections isolated per hosting panel.
- **Cross-host server discovery** — `pterodactyl_list_panels` lists safe panel metadata and `pterodactyl_search_servers` searches visible servers across all Client-API-enabled panels without exposing credentials.
- **Backward compatibility** — the original single-panel environment variables still work unchanged.

## Multi-panel configuration

Set one environment variable named `PTERODACTYL_PANELS` to a JSON array. Each entry has:

| Field | Required | Description |
|---|---|---|
| `id` | Yes | Unique routing ID (1–32 letters/numbers/underscore/hyphen; begins with a letter or number) |
| `name` | No | Friendly display name; defaults to `id` |
| `url` | Yes | Panel base URL (HTTP or HTTPS) |
| `appKey` | At least one key | Application API key (`ptla_*`) for admin tools |
| `clientKey` | At least one key | Client API key (`ptlc_*`) for client and WebSocket tools |

Example:

```json
[
  {
    "id": "primary",
    "name": "Primary Hosting",
    "url": "https://panel.example.com",
    "appKey": "ptla_...",
    "clientKey": "ptlc_..."
  },
  {
    "id": "other-host",
    "name": "Other Hosting",
    "url": "https://another-panel.example.com",
    "clientKey": "ptlc_..."
  }
]
```

### Recommended AI workflow

1. Call `pterodactyl_list_panels` to see configured providers and enabled API capabilities.
2. Call `pterodactyl_search_servers` to search by server name or list servers visible through Client API access. It scans each eligible panel independently and reports skipped panels, panel failures, and pagination truncation.
3. Copy the exact `panel_id` and `server_id` from the **same result** into every later server-specific call. Server identifiers are not globally unique. If several results match, ask which server the user intends.

The global search tool is read-only. It scans up to 10 pages per panel by default (100 servers per page); set `max_pages` up to 20 for larger accounts. A panel without a Client API key is reported as skipped; a panel with only an Application API key cannot be included in this search. Server-specific tools still accept an explicit `panel_id`. A panel without an Application API key cannot run admin tools, and a panel without a Client API key cannot run client or WebSocket tools.

For one configured panel, `panel_id` is optional and defaults to that panel.

### Legacy single-panel configuration

Existing deployments do not need to change. If `PTERODACTYL_PANELS` is not set, the server continues to read:

- `PTERODACTYL_URL`
- `PTERODACTYL_APP_KEY` (optional)
- `PTERODACTYL_CLIENT_KEY` (optional)

Do not combine the JSON configuration with legacy variables; startup rejects mixed configuration to avoid silently selecting the wrong credentials.

## Setup

```bash
npm install
npm run build
npm start
```

The HTTP MCP endpoint remains `/mcp`; health check is `/health`. The public MCP URL/deployment does not need to change. Update only the environment variables in the existing deployment and restart it.

## MCP client configuration

Connect your AI tool to the same deployed MCP URL as before. No second connector or MCP server is required.

## Security notes

- API keys are read only from environment configuration and are never returned by the panel discovery tool.
- Do not commit real credentials or paste them into public issues/logs.
- Use HTTPS for remote panel URLs.
- Give each API key only the permissions it needs.

## License

[MIT](LICENSE)
