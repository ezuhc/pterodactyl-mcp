import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { PterodactylClient } from "./pterodactyl.js";
import { WebSocketManager } from "./websocket.js";

export interface PanelDefinition {
  id: string;
  name: string;
  url: string;
  appKey?: string;
  clientKey?: string;
}

export interface PanelRuntime {
  definition: PanelDefinition;
  admin?: PterodactylClient;
  client?: PterodactylClient;
  wsManager?: WebSocketManager;
}

const panelContext = new AsyncLocalStorage<string>();
const PANEL_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

function parsePanelDefinitions(): PanelDefinition[] {
  const raw = process.env.PTERODACTYL_PANELS;
  const legacyUrl = process.env.PTERODACTYL_URL?.trim();
  const legacyAppKey = process.env.PTERODACTYL_APP_KEY?.trim();
  const legacyClientKey = process.env.PTERODACTYL_CLIENT_KEY?.trim();

  if (raw?.trim()) {
    if (legacyUrl || legacyAppKey || legacyClientKey) {
      throw new Error(
        "Use either PTERODACTYL_PANELS or the legacy PTERODACTYL_URL / API key variables, not both.",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("PTERODACTYL_PANELS must contain valid JSON.");
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error("PTERODACTYL_PANELS must be a non-empty JSON array.");
    }
    return parsed.map((item: unknown, index: number) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(`PTERODACTYL_PANELS[${index}] must be an object.`);
      }
      const value = item as Record<string, unknown>;
      const id = typeof value.id === "string" ? value.id.trim().toLowerCase() : "";
      const name = typeof value.name === "string" && value.name.trim() ? value.name.trim() : id;
      const url = typeof value.url === "string" ? value.url.trim() : "";
      const appKey = typeof value.appKey === "string" && value.appKey.trim() ? value.appKey.trim() : undefined;
      const clientKey = typeof value.clientKey === "string" && value.clientKey.trim() ? value.clientKey.trim() : undefined;

      if (!PANEL_ID_PATTERN.test(id)) {
        throw new Error(`Invalid panel id at PTERODACTYL_PANELS[${index}]. Use 1-32 letters, numbers, "_" or "-", starting with a letter or number.`);
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        throw new Error(`Invalid URL for panel "${id}".`);
      }
      if (!["https:", "http:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
        throw new Error(`Panel "${id}" URL must be an HTTP(S) URL without embedded credentials, query or fragment.`);
      }
      if (parsedUrl.protocol === "http:") console.error(`WARNING: panel "${id}" uses http:// - API keys will travel in cleartext.`);
      if (!appKey && !clientKey) {
        throw new Error(`Panel "${id}" must have appKey and/or clientKey.`);
      }
      if (appKey && !appKey.startsWith("ptla_")) {
        throw new Error(`Panel "${id}" appKey must be an Application API key (ptla_*).`);
      }
      if (clientKey && !clientKey.startsWith("ptlc_")) {
        throw new Error(`Panel "${id}" clientKey must be a Client API key (ptlc_*).`);
      }
      return { id, name, url: parsedUrl.toString().replace(/\/$/, ""), appKey, clientKey };
    });
  }

  if (!legacyUrl) {
    throw new Error(
      "Missing PTERODACTYL_PANELS or legacy PTERODACTYL_URL environment variable.",
    );
  }
  if (!legacyAppKey && !legacyClientKey) {
    throw new Error("At least one legacy Pterodactyl API key is required.");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(legacyUrl);
  } catch {
    throw new Error("PTERODACTYL_URL must be a valid HTTP(S) URL.");
  }
  if (!["https:", "http:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    throw new Error("PTERODACTYL_URL must be an HTTP(S) URL without embedded credentials, query or fragment.");
  }
  if (parsedUrl.protocol === "http:") console.error("WARNING: PTERODACTYL_URL uses http:// - API keys will travel in cleartext.");
  if (legacyAppKey && !legacyAppKey.startsWith("ptla_")) throw new Error("PTERODACTYL_APP_KEY must be an Application API key (ptla_*).");
  if (legacyClientKey && !legacyClientKey.startsWith("ptlc_")) throw new Error("PTERODACTYL_CLIENT_KEY must be a Client API key (ptlc_*).");
  return [{
    id: "default",
    name: "Default panel",
    url: parsedUrl.toString().replace(/\/$/, ""),
    appKey: legacyAppKey,
    clientKey: legacyClientKey,
  }];
}

export class PanelRegistry {
  private readonly panels = new Map<string, PanelRuntime>();
  readonly defaultPanelId: string | undefined;

  constructor(definitions: PanelDefinition[]) {
    if (definitions.length === 0) throw new Error("At least one Pterodactyl panel is required.");
    for (const definition of definitions) {
      definition.id = definition.id.toLowerCase();
      if (this.panels.has(definition.id)) {
        throw new Error(`Duplicate Pterodactyl panel id "${definition.id}".`);
      }
      const runtime: PanelRuntime = { definition };
      if (definition.appKey) {
        runtime.admin = new PterodactylClient({ baseUrl: definition.url, apiKey: definition.appKey });
      }
      if (definition.clientKey) {
        runtime.client = new PterodactylClient({ baseUrl: definition.url, apiKey: definition.clientKey });
        runtime.wsManager = new WebSocketManager(
          runtime.client.client,
          definition.url.replace(/\/+$/, ""),
        );
      }
      this.panels.set(definition.id, runtime);
    }
    this.defaultPanelId = definitions.length === 1 ? definitions[0].id : undefined;
  }

  static fromEnvironment(): PanelRegistry {
    return new PanelRegistry(parsePanelDefinitions());
  }

  listSafe() {
    return [...this.panels.values()].map(({ definition, admin, client }) => ({
      id: definition.id,
      name: definition.name,
      url: definition.url,
      admin_api_enabled: Boolean(admin),
      client_api_enabled: Boolean(client),
      websocket_enabled: Boolean(client),
    }));
  }

  get(panelId?: string): PanelRuntime {
    const selected = panelId ?? panelContext.getStore() ?? this.defaultPanelId;
    if (!selected) {
      throw new Error("panel_id is required because multiple hosting panels are configured. Use pterodactyl_list_panels to see valid IDs.");
    }
    const panel = this.panels.get(selected.toLowerCase());
    if (!panel) {
      throw new Error(`Unknown panel_id "${selected}". Use pterodactyl_list_panels to see valid IDs.`);
    }
    return panel;
  }

  runInPanel<T>(panelId: string, callback: () => T): T {
    return panelContext.run(panelId, callback);
  }

  get panelCount(): number {
    return this.panels.size;
  }

  get panelIds(): string[] {
    return [...this.panels.keys()];
  }
}

export function createRoutedClient(registry: PanelRegistry, scope: "admin" | "client"): PterodactylClient {
  const apiName = scope === "admin" ? "application" : "client";
  const apiProxy = new Proxy({}, {
    get(_target, property) {
      return (...args: unknown[]) => {
        const panel = registry.get();
        const client = scope === "admin" ? panel.admin : panel.client;
        if (!client) {
          throw new Error(`The selected panel "${panel.definition.id}" has no ${scope} API key configured.`);
        }
        const api = (client as any)[apiName];
        const method = api[property as keyof typeof api];
        if (typeof method !== "function") return method;
        return Reflect.apply(method, api, args);
      };
    },
  });
  return new Proxy({} as PterodactylClient, {
    get(_target, property) {
      if (property === apiName) return apiProxy;
      return undefined;
    },
  });
}

export function createRoutedWebSocketManager(registry: PanelRegistry): WebSocketManager {
  return new Proxy({} as WebSocketManager, {
    get(_target, property) {
      return (...args: unknown[]) => {
        const panel = registry.get();
        if (!panel.wsManager) {
          throw new Error(`The selected panel "${panel.definition.id}" has no Client API key for WebSocket access.`);
        }
        const method = (panel.wsManager as any)[property];
        if (typeof method !== "function") return method;
        return Reflect.apply(method, panel.wsManager, args);
      };
    },
  });
}

/**
 * Adds a panel_id field to every registered tool and establishes request-scoped
 * routing. Existing tool implementations remain unchanged; their client calls
 * are delegated to the selected panel's own API client.
 */
export function withPanelRouting(server: any, registry: PanelRegistry): any {
  const originalTool = server.tool.bind(server);
  return new Proxy(server, {
    get(target, property, receiver) {
      if (property === "tool") {
        return (...args: any[]) => {
          const schema = args[2] ?? {};
          const handler = args[3];
          const panelField = registry.panelCount > 1
            ? z.string().min(1).describe(`Copy this exact panel_id from pterodactyl_search_servers or pterodactyl_list_panels. Valid IDs: ${registry.panelIds.join(", ")}.`)
            : z.string().optional().describe("Hosting panel ID (optional when only one panel is configured).");
          args[2] = { ...schema, panel_id: panelField };
          if (typeof handler === "function") {
            args[3] = (input: Record<string, unknown>, ...rest: unknown[]) => {
              const panelId = typeof input?.panel_id === "string" ? input.panel_id : registry.defaultPanelId;
              if (!panelId) {
                throw new Error(`panel_id is required. Valid panel IDs: ${registry.panelIds.join(", ")}.`);
              }
              const { panel_id: _panelId, ...toolInput } = input ?? {};
              return registry.runInPanel(panelId, () => handler(toolInput, ...rest));
            };
          }
          return originalTool(...args);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
