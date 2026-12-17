import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PanelRegistry } from "../lib/multi-panel.js";
import { json } from "./helpers.js";

/** Read-only search across every configured panel with Client API access. */
export function registerDiscoveryTools(server: McpServer, registry: PanelRegistry) {
  server.tool(
    "pterodactyl_search_servers",
    "Search or list servers across every configured hosting panel with Client API access. Call before server operations when the exact panel_id + server_id pair is unknown. Server identifiers may repeat across panels: always copy both values from the same result into later tools. Reports panels that are skipped, failed, or only partially scanned. Read-only; does not change servers.",
    {
      query: z.string().optional().describe("Optional case-insensitive substring to match server name, identifier, UUID, description, or node."),
      max_pages: z.number().int().min(1).max(20).optional().describe("Maximum pages scanned per panel; defaults to 10, maximum 20. Each page requests 100 servers."),
    },
    async ({ query, max_pages }) => {
      const pageLimit = max_pages ?? 10;
      const needle = query?.trim().toLocaleLowerCase();
      const safePanels = registry.listSafe();
      const skippedPanels = safePanels
        .filter((panel) => !panel.client_api_enabled)
        .map((panel) => ({ panel_id: panel.id, panel_name: panel.name, reason: "Client API key not configured" }));

      const panelResults = await Promise.all(safePanels
        .filter((panel) => panel.client_api_enabled)
        .map(async (safePanel) => {
          const matches: Array<Record<string, unknown>> = [];
          let pagesFetched = 0;
          let totalPages: number | undefined;
          try {
            const runtime = registry.get(safePanel.id);
            if (!runtime.client) throw new Error("Client API unavailable");
            for (let page = 1; page <= pageLimit; page++) {
              const response = await runtime.client.client.listServers({ page, per_page: 100 });
              pagesFetched++;
              const servers = response.data ?? [];
              for (const item of servers) {
                const server = item.attributes;
                const searchable = [server.name, server.identifier, server.uuid, server.description, server.node]
                  .join(" ").toLocaleLowerCase();
                if (!needle || searchable.includes(needle)) {
                  matches.push({
                    panel_id: safePanel.id,
                    panel_name: safePanel.name,
                    server_id: server.identifier,
                    name: server.name,
                    uuid: server.uuid,
                    description: server.description,
                    node: server.node,
                    status: server.status,
                  });
                }
              }
              totalPages = response.meta?.pagination?.total_pages;
              if (!totalPages || page >= totalPages || servers.length === 0) break;
            }
            return {
              panel_id: safePanel.id,
              pages_fetched: pagesFetched,
              total_pages: totalPages ?? null,
              truncated: totalPages !== undefined && pagesFetched < totalPages,
              matches,
            };
          } catch (cause) {
            return {
              panel_id: safePanel.id,
              pages_fetched: pagesFetched,
              total_pages: totalPages ?? null,
              truncated: false,
              matches,
              error: cause instanceof Error ? cause.message : "Panel request failed",
            };
          }
        }));

      return json({
        query: query ?? null,
        results: panelResults.flatMap((panel) => panel.matches),
        panels_scanned: panelResults.map(({ matches: _matches, ...panel }) => panel),
        skipped_panels: skippedPanels,
        partial: panelResults.some((panel) => "error" in panel || panel.truncated) || skippedPanels.length > 0,
        note: "Use each result's panel_id and server_id together. Server identifiers are not globally unique.",
      });
    },
  );
}
