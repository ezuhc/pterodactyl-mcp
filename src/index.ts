#!/usr/bin/env node

import "dotenv/config";
import express, { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PanelRegistry } from "./lib/multi-panel.js";
import { AgentCoordinator } from "./lib/agent-coordinator.js";
import { runWithAgent } from "./lib/agent-context.js";
import { withAgentAuthorization } from "./lib/agent-authorization.js";
import { registerTools } from "./tools/index.js";
import { registerAgentTools } from "./tools/agents.js";

const transportMode = process.argv.includes("--stdio") ? "stdio" : "http";

function getPort(): number {
  const idx = process.argv.indexOf("--port");
  if (idx !== -1 && process.argv[idx + 1]) return parseInt(process.argv[idx + 1], 10);
  return parseInt(process.env.PORT ?? "3000", 10);
}

const coordinator = new AgentCoordinator();

let registry: PanelRegistry;
try {
  registry = PanelRegistry.fromEnvironment();
} catch (error) {
  console.error("Invalid Pterodactyl panel configuration:", error instanceof Error ? error.message : "Unknown configuration error");
  process.exit(1);
}

console.error(`Configured ${registry.panelCount} Pterodactyl hosting panel(s): ${registry.panelIds.join(", ")}`);
for (const panel of registry.listSafe()) {
  console.error(`Panel "${panel.id}": admin=${panel.admin_api_enabled}, client=${panel.client_api_enabled}, websocket=${panel.websocket_enabled}`);
}

function createServer(): McpServer {
  const server = new McpServer({ name: "pterodactyl-mcp", version: "0.3.0" });
  const authorized = withAgentAuthorization(server, coordinator);
  registerTools(authorized, registry);
  if (coordinator.enabled) registerAgentTools(authorized, coordinator);
  return server;
}

async function startStdio() {
  const server = createServer();
  const transport = new StdioServerTransport();
  if (coordinator.enabled) {
    const token = process.env.MCP_AGENT_TOKEN ?? "";
    const identity = await coordinator.authenticate(token);
    if (!identity) throw new Error("MCP authentication failed: set a valid MCP_AGENT_TOKEN.");
    await runWithAgent(identity, () => server.connect(transport));
    return;
  }
  await server.connect(transport);
}

function startHttp() {
  const app = express();
  app.use(express.json({ limit: "8mb" }));

  app.post("/mcp", async (req: Request, res: Response) => {
    try {
      let identity;
      if (coordinator.enabled) {
        const authorization = req.header("authorization") ?? "";
        const match = authorization.match(/^Bearer\s+(.+)$/i);
        if (!match) { res.status(401).json({ error: "Bearer token required." }); return; }
        identity = await coordinator.authenticate(match[1].trim());
        if (!identity) { res.status(401).json({ error: "Invalid MCP bearer token." }); return; }
      }
      const handle = async () => {
        const server = createServer();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on("close", () => {
          transport.close();
          server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      };
      if (identity) await runWithAgent(identity, handle);
      else await handle();
    } catch (error) {
      console.error("Error handling MCP request:", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", configured_panels: registry.panelCount });
  });

  const port = getPort();
  app.listen(port, () => {
    console.log(`Pterodactyl MCP server listening on http://localhost:${port}/mcp`);
  });
}

if (transportMode === "stdio") startStdio();
else startHttp();
