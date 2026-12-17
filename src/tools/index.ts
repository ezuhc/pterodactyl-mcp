import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PanelRegistry } from "../lib/multi-panel.js";
import {
  createRoutedClient,
  createRoutedWebSocketManager,
  withPanelRouting,
} from "../lib/multi-panel.js";
import { registerAdminTools } from "./admin.js";
import { registerClientTools } from "./client.js";
import { registerWebSocketTools } from "./websocket.js";
import { registerDiscoveryTools } from "./discovery.js";

export function registerTools(server: McpServer, registry: PanelRegistry) {
  // This discovery tool intentionally has no panel_id: it tells the AI which
  // IDs are available before it makes a panel-specific request.
  server.tool(
    "pterodactyl_list_panels",
    "List configured Pterodactyl hosting panels and their enabled API capabilities. Does not reveal API keys or other secrets. Use this first to inspect provider IDs and API availability, then call pterodactyl_search_servers to find a target server.",
    {},
    async () => ({
      content: [{ type: "text" as const, text: JSON.stringify({ panels: registry.listSafe() }, null, 2) }],
    }),
  );

  registerDiscoveryTools(server, registry);

  const routedServer = withPanelRouting(server, registry);
  const hasAdmin = registry.listSafe().some((panel) => panel.admin_api_enabled);
  const hasClient = registry.listSafe().some((panel) => panel.client_api_enabled);

  if (hasAdmin) {
    registerAdminTools(routedServer, createRoutedClient(registry, "admin"));
  }
  if (hasClient) {
    registerClientTools(routedServer, createRoutedClient(registry, "client"));
    registerWebSocketTools(routedServer, createRoutedWebSocketManager(registry));
  }
}
