import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ClientServer } from "../lib/types.js";
import type { PanelRegistry } from "../lib/multi-panel.js";
import { json } from "./helpers.js";

const PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 10;
const HARD_MAX_PAGES = 20;

export interface ServerDiscoveryOptions {
  query?: string;
  max_pages?: number;
}

function safePanelError(error: unknown): string {
  const message = error instanceof Error ? error.message : "Panel request failed.";
  return message
    .replace(/ptl[ac]_[A-Za-z0-9]+/gi, "[REDACTED]")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .slice(0, 240);
}

function matchesQuery(server: ClientServer, query: string): boolean {
  const haystack = [server.name, server.identifier, server.uuid, server.description, server.node]
    .filter((value): value is string => typeof value === "string")
    .join("\n")
    .toLowerCase();
  return haystack.includes(query);
}

/**
 * Search servers visible to the configured Client API keys across all panels.
 * Server identifiers are only unique within their panel, so every match keeps
 * its panel_id alongside server_id. Scanning is bounded to avoid runaway API use.
 */
export async function searchServersAcrossPanels(
  registry: PanelRegistry,
  options: ServerDiscoveryOptions = {},
) {
  const query = options.query?.trim().toLowerCase() ?? "";
  const maxPages = Math.min(HARD_MAX_PAGES, Math.max(1, Math.floor(options.max_pages ?? DEFAULT_MAX_PAGES)));
  const matches: Array<{
    panel_id: string;
    panel_name: string;
    server_id: string;
    name: string;
    uuid: string;
    node: string;
    description: string;
    status: string | null;
  }> = [];
  const skipped: Array<{ panel_id: string; panel_name: string; reason: string }> = [];
  const failures: Array<{ panel_id: string; panel_name: string; error: string }> = [];
  const truncated: Array<{ panel_id: string; panel_name: string; pages_scanned: number; total_pages: number }> = [];
  const scannedPanelIds = new Set<string>();

  const panels = registry.listSafe();
  const work = panels.map(async (panel) => {
    if (!panel.client_api_enabled) {
      skipped.push({ panel_id: panel.id, panel_name: panel.name, reason: "No Client API key configured; this panel cannot be searched for user-visible servers." });
      return;
    }

    try {
      const client = registry.get(panel.id).client;
      if (!client) {
        skipped.push({ panel_id: panel.id, panel_name: panel.name, reason: "Client API is unavailable." });
        return;
      }

      let totalPages = 1;
      let pagesScanned = 0;
      for (let page = 1; page <= maxPages && page <= totalPages; page++) {
        const response = await client.client.listServers({ page, per_page: PAGE_SIZE });
        pagesScanned++;
        scannedPanelIds.add(panel.id);
        const rows = Array.isArray(response?.data) ? response.data : [];
        for (const item of rows) {
          const server = item?.attributes as ClientServer | undefined;
          if (!server || typeof server.identifier !== "string") continue;
          if (query && !matchesQuery(server, query)) continue;
          matches.push({
            panel_id: panel.id,
            panel_name: panel.name,
            server_id: server.identifier,
            name: typeof server.name === "string" ? server.name : server.identifier,
            uuid: typeof server.uuid === "string" ? server.uuid : "",
            node: typeof server.node === "string" ? server.node : "",
            description: typeof server.description === "string" ? server.description : "",
            status: typeof server.status === "string" || server.status === null ? server.status : null,
          });
        }
        const reportedPages = response?.meta?.pagination?.total_pages;
        if (Number.isFinite(reportedPages) && reportedPages >= 1) {
          totalPages = Math.floor(reportedPages);
        } else {
          totalPages = rows.length === PAGE_SIZE ? page + 1 : page;
        }
        if (rows.length === 0) break;
      }
      if (totalPages > maxPages && pagesScanned >= maxPages) {
        truncated.push({ panel_id: panel.id, panel_name: panel.name, pages_scanned: pagesScanned, total_pages: totalPages });
      }
    } catch (error) {
      failures.push({ panel_id: panel.id, panel_name: panel.name, error: safePanelError(error) });
    }
  });

  await Promise.all(work);
  matches.sort((a, b) => a.panel_id.localeCompare(b.panel_id) || a.name.localeCompare(b.name) || a.server_id.localeCompare(b.server_id));
  skipped.sort((a, b) => a.panel_id.localeCompare(b.panel_id));
  failures.sort((a, b) => a.panel_id.localeCompare(b.panel_id));
  truncated.sort((a, b) => a.panel_id.localeCompare(b.panel_id));
  return {
    query: query || null,
    results: matches,
    panels_scanned: scannedPanelIds.size,
    skipped_panels: skipped,
    failed_panels: failures,
    pagination_truncated: truncated,
    instructions: "For every server-specific tool, copy panel_id and server_id from the same result. Server IDs may repeat across different panels. If multiple results match the requested server, ask the user to identify the correct hosting panel before making changes.",
  };
}

export function registerDiscoveryTools(server: McpServer, registry: PanelRegistry) {
  server.tool(
    "pterodactyl_search_servers",
    "Search game servers across every configured hosting panel with a Client API key. Use this before any server-specific operation when the hosting panel or server ID is unknown. Returns exact panel_id + server_id pairs; IDs may repeat across hosts. Search is bounded to at most 20 pages per panel (100 servers per page). Panels without Client API access are reported as skipped.",
    {
      query: z.string().optional().describe("Optional case-insensitive text to match against server name, identifier, UUID, description, or node name. Omit to list visible servers."),
      max_pages: z.number().int().min(1).max(HARD_MAX_PAGES).optional().describe("Maximum pages to scan per panel (100 servers per page; default 10; maximum 20)."),
    },
    async ({ query, max_pages }) => json(await searchServersAcrossPanels(registry, { query, max_pages })),
  );
}
