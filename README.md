# pterodactyl-mcp

MCP server for managing one or more [Pterodactyl Panel](https://pterodactyl.io) hosting accounts through **one MCP endpoint**. Supports HTTP (Streamable HTTP) and stdio transports.

## Features

- **One connector / one URL** can operate multiple Pterodactyl panels.
- **Admin tools** (application API) — manage users, servers, nodes, locations, nests, eggs, databases, and allocations.
- **Client tools** (client API) — control servers, files, backups, schedules, subusers, databases, startup variables, and network allocations.
- **WebSocket console** — real-time console streaming with connections isolated per hosting panel.
- **Panel discovery** — `pterodactyl_list_panels` lists safe panel metadata without exposing credentials.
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
    "id": "nextyhost",
    "name": "NextyHost",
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

When more than one panel is configured, tools accept a required `panel_id` argument. First call `pterodactyl_list_panels`, then use the matching ID on every hosting operation. For example, `list_servers(panel_id="nextyhost")`. The same server identifier may exist on different panels; routing always uses the explicit panel ID. A panel without an Application API key cannot run admin tools, and a panel without a Client API key cannot run client or WebSocket tools.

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
