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
  registerDiscoveryTools(server, registry);
  // This discovery tool intentionally has no panel_id: it tells the AI which
  // IDs are available before it makes a panel-specific request.
  server.tool(
    "pterodactyl_list_panels",
    "List configured Pterodactyl hosting panels and their enabled API capabilities. Does not reveal API keys or other secrets.",
    {},
    async () => ({
      content: [{ type: "text" as const, text: JSON.stringify({ panels: registry.listSafe() }, null, 2) }],
    }),
  );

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
