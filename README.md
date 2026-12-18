# Multi-Host Pterodactyl MCP Bridge

One Render Node.js service exposes isolated, stateless MCP endpoints for Pterodactyl hosts.

## Host 1 (required)
- `PTERODACTYL_URL`
- `PTERODACTYL_CLIENT_KEY` (optional `PTERODACTYL_APP_KEY`)
- MCP endpoint: `/mcp`

## Host 2 (optional)
- `PTERODACTYL_URL_2`
- `PTERODACTYL_CLIENT_KEY_2` (optional `PTERODACTYL_APP_KEY_2`)
- MCP endpoint: `/mcp2`

## Health
`GET /health` returns `status`, `host1`, and `host2`. The host booleans report whether credentials are configured; they do not claim the upstream panel API has been reached successfully.

Both MCP routes use stateless Streamable HTTP transports, so Render restarts do not depend on in-memory MCP session IDs.

Build: `corepack pnpm install --frozen-lockfile && corepack pnpm build`
Start: `corepack pnpm start`

**Security:** The guide's no-sign-in connector model means anyone who obtains an endpoint URL can invoke the configured Pterodactyl tools. Keep both URLs private and do not post them in public chats or screenshots.
