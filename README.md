# pterodactyl-mcp

MCP server for managing one or more Pterodactyl-compatible hosting panels through **one MCP endpoint**. Supports HTTP (Streamable HTTP) and stdio transports.

## Features

- **One connector / one URL** operates multiple configured panels, including panels from different hosting providers.
- **Cross-panel server discovery** searches Client API-accessible servers across all configured panels and returns exact `panel_id` + `server_id` pairs.
- **Panel discovery** lists safe panel metadata and enabled API capabilities without exposing credentials.
- **Admin tools** (Application API) manage users, servers, nodes, locations, nests, eggs, databases, and allocations.
- **Client tools** (Client API) control servers, files, backups, schedules, subusers, databases, startup variables, and network allocations.
- **WebSocket console** provides real-time console streaming with connections isolated per panel.
- **Backward compatibility** preserves the original single-panel environment variables.

## Multi-panel configuration

Set one environment variable named `PTERODACTYL_PANELS` to a JSON array. Each entry has:

| Field | Required | Description |
|---|---|---|
| `id` | Yes | Unique routing ID (1–32 letters/numbers/underscore/hyphen; begins with a letter or number) |
| `name` | No | Friendly display name; defaults to `id` |
| `url` | Yes | Panel base URL (HTTP or HTTPS) |
| `appKey` | At least one key | Application API key (`ptla_*`) for admin tools |
| `clientKey` | At least one key | Client API key (`ptlc_*`) for client, discovery, and WebSocket tools |

Example (replace placeholders with your actual panels and keys; never commit real keys):

```json
[
  {
    "id": "hosting-a",
    "name": "Hosting Provider A",
    "url": "https://panel-a.example.com",
    "appKey": "ptla_REPLACE_ME",
    "clientKey": "ptlc_REPLACE_ME"
  },
  {
    "id": "hosting-b",
    "name": "Hosting Provider B",
    "url": "https://panel-b.example.com",
    "clientKey": "ptlc_REPLACE_ME"
  }
]
```

Each configured panel needs a unique `id`, but server identifiers are not guaranteed to be unique between panels. A panel without an Application API key cannot run admin tools; a panel without a Client API key cannot run client tools, cross-panel discovery, or WebSocket tools.

## Recommended AI workflow

The agent does not need to know the hosting provider or panel ID in advance:

1. Call `pterodactyl_list_panels` to inspect configured panel names and capabilities. This response contains no API keys.
2. Call `pterodactyl_search_servers` with a distinctive `query` (for example, a server name). Omit `query` to list visible servers. The tool searches every configured panel with Client API access.
3. Select the matching result and copy its `panel_id` and `server_id` **from that same result**.
4. Pass both values to the server-specific tool. Never reuse a `server_id` with a different result's `panel_id`; duplicate identifiers can exist on separate hosts.
5. If more than one result could be the requested server, ask the user which hosting panel is correct before taking action.

Discovery scans up to 10 pages (100 servers per page) per panel by default. `max_pages` can be set from 1 to 20. If the scan reaches its cap, `pagination_truncated` identifies the panels that still had more pages. Failed panels are reported separately and do not discard results from healthy panels. Panels without a Client API key are reported in `skipped_panels`; they cannot be searched through the Client API.

For a single configured panel, `panel_id` is optional and defaults to that panel. For multiple panels, server-specific tools require `panel_id`.

## Legacy single-panel configuration

Existing deployments can continue using:

- `PTERODACTYL_URL`
- `PTERODACTYL_APP_KEY` (optional)
- `PTERODACTYL_CLIENT_KEY` (optional)

Do not combine the JSON configuration with legacy variables; startup rejects mixed configuration to avoid silently selecting the wrong credentials.

## Setup and deploymen

```bash
npm ci
npm run build
npm tes
npm star
```

The HTTP MCP endpoint remains `/mcp`; health check is `/health`. Existing clients keep using the same deployed MCP URL. Configure panel credentials in the hosting service's environment-variable settings, not in source code, and restart or redeploy after changing them.

## Security notes

- API keys are read only from environment configuration and are never returned by discovery tools.
- Do not commit real credentials or paste them into public issues/logs.
- Use HTTPS for remote panel URLs.
- Give each API key only the permissions it needs.
- Server-discovery results intentionally include only basic identification/status fields, not credentials or file contents.

## License

[MIT](LICENSE)
