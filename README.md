# Pterodactyl MCP Bridge

A single-host, stateless MCP bridge for one Pterodactyl panel.

## Render environment variables
- `PTERODACTYL_URL` — panel base URL
- `PTERODACTYL_CLIENT_KEY` — Client API key (or `PTERODACTYL_APP_KEY` for Admin API tools)

## MCP endpoint
`https://<your-render-service>.onrender.com/mcp`

## Health
`GET /health` reports that the bridge process is running and its panel credentials are configured. It does not guarantee the upstream panel is reachable.

The MCP transport is stateless Streamable HTTP.

Build: `corepack pnpm install --frozen-lockfile && corepack pnpm build`
Start: `corepack pnpm start`
