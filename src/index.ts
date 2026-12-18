#!/usr/bin/env node

import "dotenv/config";
import express, { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PterodactylClient } from "./lib/pterodactyl.js";
import { WebSocketManager } from "./lib/websocket.js";
import { registerTools, type ToolClients } from "./tools/index.js";

const transportMode = process.argv.includes("--stdio") ? "stdio" : "http";

function getPort(): number {
  const idx = process.argv.indexOf("--port");
  if (idx !== -1 && process.argv[idx + 1]) return parseInt(process.argv[idx + 1], 10);
  return parseInt(process.env.PORT ?? "3000", 10);
}

function buildClients(url?: string, appKey?: string, clientKey?: string): ToolClients {
  const clients: ToolClients = {};
  if (!url) return clients;
  if (appKey) clients.admin = new PterodactylClient({ baseUrl: url, apiKey: appKey });
  if (clientKey) {
    clients.client = new PterodactylClient({ baseUrl: url, apiKey: clientKey });
    clients.wsManager = new WebSocketManager(clients.client.client, url.replace(/\/+$/, ""));
  }
  return clients;
}

// Host 1 is required and keeps the original Render environment variable names.
const host1Url = process.env.PTERODACTYL_URL;
const host1Clients = buildClients(
  host1Url,
  process.env.PTERODACTYL_APP_KEY,
  process.env.PTERODACTYL_CLIENT_KEY,
);
if (!host1Url || (!host1Clients.admin && !host1Clients.client)) {
  console.error("Missing Host 1 PTERODACTYL_URL or API key.");
  process.exit(1);
}

// Host 2 is optional and isolated behind /mcp2.
const host2Url = process.env.PTERODACTYL_URL_2;
const host2Clients = buildClients(
  host2Url,
  process.env.PTERODACTYL_APP_KEY_2,
  process.env.PTERODACTYL_CLIENT_KEY_2,
);
const hasHost2 = Boolean(host2Url && (host2Clients.admin || host2Clients.client));
if (host2Url && !hasHost2) {
  console.warn("Host 2 URL is set but no Host 2 API key is configured; /mcp2 is disabled.");
}

function createServer(clients: ToolClients, label: string): McpServer {
  const server = new McpServer({ name: `pterodactyl-mcp-${label}`, version: "0.1.0" });
  registerTools(server, clients);
  return server;
}

function createStatelessHandler(clients: ToolClients, label: string) {
  return async (req: Request, res: Response) => {
    let server: McpServer | undefined;
    let transport: StreamableHTTPServerTransport | undefined;
    try {
      server = createServer(clients, label);
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport?.close();
        void server?.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error(`Error handling ${label} MCP request:`, error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  };
}

async function startStdio() {
  const server = createServer(host1Clients, "host1");
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function startHttp() {
  const app = express();
  app.use(express.json());

  app.post("/mcp", createStatelessHandler(host1Clients, "host1"));
  if (hasHost2) {
    app.post("/mcp2", createStatelessHandler(host2Clients, "host2"));
  } else {
    app.post("/mcp2", (_req: Request, res: Response) => {
      res.status(503).json({ error: "Host 2 is not configured." });
    });
  }

  // These booleans indicate configured credentials, not a live upstream API test.
  app.get("/health", (_req: Request, res: Response) => {
    res.json({ status: "ok", host1: true, host2: hasHost2 });
  });

  const port = getPort();
  app.listen(port, () => {
    console.log(`Pterodactyl MCP bridge listening on port ${port}; Host 1=/mcp; Host 2=${hasHost2 ? "/mcp2" : "disabled"}`);
  });
}

if (transportMode === "stdio") startStdio();
else startHttp();
