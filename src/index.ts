#!/usr/bin/env node

import "dotenv/config";
import express, { NextFunction, Request, Response } from "express";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { PanelRegistry } from "./lib/multi-panel.js";
import { hasAccess, type AccessScope } from "./lib/access-scope.js";
import { AgentCoordinator } from "./lib/agent-coordinator.js";
import { runWithAgent } from "./lib/agent-context.js";
import { withAgentAuthorization } from "./lib/agent-authorization.js";
import { registerTools } from "./tools/index.js";
import { registerAgentTools } from "./tools/agents.js";
import { authenticateCommandCenterToken, commandCenterHealth, commandCenterRouter, contentDisposition, initializeCommandCenter, isCommandCenterConfigured, recordToolActivity, registerCommandCenterTools, setPanelRegistry } from "./command-center.js";

// A rejected promise that nobody awaited (for example a database blip inside a request handler)
// must never take the whole server, and with it the Pterodactyl tools, down.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection (server kept running):", reason instanceof Error ? reason.stack ?? reason.message : reason);
});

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
setPanelRegistry(registry); // coordinator server access uses the client API only
for (const panel of registry.listSafe()) {
  console.error(`Panel "${panel.id}": admin=${panel.admin_api_enabled}, client=${panel.client_api_enabled}, websocket=${panel.websocket_enabled}`);
}

function createServer(accessScope: AccessScope): McpServer {
  const server = new McpServer({ name: "pterodactyl-mcp", version: "0.4.0" });

  // In the integrated deployment, the original Pterodactyl bridge is registered
  // directly. Command Centre authorization/auditing wraps only its own tools,
  // so project permissions and audit persistence cannot become a dependency
  // of a Pterodactyl API call.
  if (hasAccess(accessScope, "pterodactyl")) registerTools(server, registry);

  if (isCommandCenterConfigured()) {
    if (hasAccess(accessScope, "command_center")) {
      const commandCenterServer = withAgentAuthorization(server, coordinator, recordToolActivity);
      registerCommandCenterTools(commandCenterServer);
    }
  } else if (coordinator.enabled && hasAccess(accessScope, "command_center")) {
    // Preserve the legacy coordinator tools on installations that have not
    // configured the PostgreSQL-backed Command Centre.
    const legacyServer = withAgentAuthorization(server, coordinator, recordToolActivity);
    registerAgentTools(legacyServer, coordinator);
  }
  return server;
}

async function startStdio() {
  await initializeCommandCenter();
  const server = createServer(isCommandCenterConfigured() ? "pterodactyl" : coordinator.enabled ? "both" : "pterodactyl");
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

async function startHttp() {
  const commandCenterReady = await initializeCommandCenter();
  if (!commandCenterReady && !coordinator.enabled && process.env.MCP_ALLOW_UNAUTHENTICATED !== "true") {
    // Without the Command Centre database or a bootstrap token there is no
    // credential to check, so /mcp would hand full Pterodactyl control to
    // anyone who can reach the port. Fail loudly instead; local-only
    // deployments can opt in explicitly.
    throw new Error("Refusing to start unauthenticated: configure the Command Centre (DATABASE_URL + COMMAND_CENTER_ADMIN_TOKEN + COMMAND_CENTER_ENCRYPTION_KEY) or MCP_BOOTSTRAP_TOKEN, or set MCP_ALLOW_UNAUTHENTICATED=true for a trusted local-only deployment.");
  }
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "8mb" }));
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.get("/", (_req, res) => res.redirect("/dashboard"));

  async function dashboardIdentity(req: Request, res: Response) {
    if (!coordinator.enabled) {
      res.status(503).json({ error: "The monitoring room requires MCP_BOOTSTRAP_TOKEN to be configured." });
      return undefined;
    }
    const authorization = req.header("authorization") ?? "";
    const match = authorization.match(/^Bearer\s+(.+)$/i);
    if (!match) {
      res.status(401).json({ error: "Sign in with an AI peer or dashboard operator bearer token." });
      return undefined;
    }
    const identity = await coordinator.authenticate(match[1].trim());
    if (!identity) {
      res.status(401).json({ error: "Invalid or revoked bearer token." });
      return undefined;
    }
    return identity;
  }

  if (!commandCenterReady) {
    app.get("/dashboard", (_req: Request, res: Response) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
      res.sendFile(join(process.cwd(), "public", "dashboard.html"));
    });
  }

  app.get("/legacy-dashboard", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    res.sendFile(join(process.cwd(), "public", "dashboard.html"));
  });

  app.get("/api/dashboard/snapshot", async (req: Request, res: Response) => {
    try {
      const identity = await dashboardIdentity(req, res);
      if (!identity) return;
      res.setHeader("Cache-Control", "no-store");
      res.json({ ...(await coordinator.dashboardSnapshot()), currentAgent: identity });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : "Dashboard snapshot failed." });
    }
  });

  app.get("/api/dashboard/events", async (req: Request, res: Response) => {
    let unsubscribe: (() => void) | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    try {
      const identity = await dashboardIdentity(req, res);
      if (!identity) return;
      const rawAfter = Number(req.query.after ?? req.header("last-event-id") ?? 0);
      const afterSeq = Number.isSafeInteger(rawAfter) && rawAfter > 0 ? rawAfter : 0;
      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders();
      const send = (event: { seq: number }) => {
        if (!res.destroyed && !res.writableEnded) res.write(`id: ${event.seq}\nevent: activity\ndata: ${JSON.stringify(event)}\n\n`);
      };
      const subscription = await coordinator.subscribeEvents(send, afterSeq);
      unsubscribe = subscription.unsubscribe;
      if (subscription.resetRequired) res.write(`event: reset\ndata: ${JSON.stringify({ reason: "Event history retention window was exceeded; reload the snapshot." })}\n\n`);
      for (const event of subscription.backlog) send(event);
      res.write(`event: connected\ndata: ${JSON.stringify({ agent_id: identity.id, after_seq: afterSeq })}\n\n`);
      const bearerToken = (req.header("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
      heartbeat = setInterval(async () => {
        if (res.destroyed || res.writableEnded) return;
        try {
          const stillValid = await coordinator.authenticate(bearerToken);
          if (!stillValid) {
            res.write(`event: auth_revoked\ndata: ${JSON.stringify({ error: "This peer token was revoked." })}\n\n`);
            res.end();
            return;
          }
          res.write(": heartbeat\n\n");
        } catch {
          res.end();
        }
      }, 20000);
      res.on("close", () => {
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe?.();
      });
    } catch (error) {
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe?.();
      if (!res.headersSent) res.status(500).json({ error: error instanceof Error ? error.message : "Event stream failed." });
      else res.end();
    }
  });

  app.post("/api/dashboard/chat", async (req: Request, res: Response) => {
    try {
      const identity = await dashboardIdentity(req, res);
      if (!identity) return;
      if (typeof req.body?.body !== "string") { res.status(400).json({ error: "A message body is required." }); return; }
      res.json(await coordinator.postChat(identity, req.body.body));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Could not post message." });
    }
  });

  app.post("/api/dashboard/agents", async (req: Request, res: Response) => {
    try {
      const identity = await dashboardIdentity(req, res);
      if (!identity) return;
      if (typeof req.body?.name !== "string") { res.status(400).json({ error: "An agent name is required." }); return; }
      res.json(await coordinator.createAgent({ name: req.body.name }));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Could not create peer." });
    }
  });

  app.post("/api/dashboard/revoke", async (req: Request, res: Response) => {
    try {
      const identity = await dashboardIdentity(req, res);
      if (!identity) return;
      if (typeof req.body?.agent_id !== "string") { res.status(400).json({ error: "An agent ID is required." }); return; }
      res.json(await coordinator.revokeAgent(req.body.agent_id, identity));
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Could not revoke peer." });
    }
  });

  app.post("/api/dashboard/files", async (req: Request, res: Response) => {
    try {
      const identity = await dashboardIdentity(req, res);
      if (!identity) return;
      if (typeof req.body?.filename !== "string" || typeof req.body?.base64 !== "string") {
        res.status(400).json({ error: "Filename and Base64 file bytes are required." }); return;
      }
      const uploaded = await coordinator.uploadFile(identity, {
        filename: req.body.filename,
        contentType: typeof req.body.contentType === "string" ? req.body.contentType : undefined,
        base64: req.body.base64,
        recipient: "*",
      });
      await coordinator.recordActivity(identity, { type: "file_uploaded", summary: `${uploaded.filename} · ${uploaded.sizeBytes} bytes · SHA-256 ${uploaded.sha256}` });
      res.json(uploaded);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "File upload failed." });
    }
  });

  app.get("/api/dashboard/files/:id", async (req: Request, res: Response) => {
    try {
      const identity = await dashboardIdentity(req, res);
      if (!identity) return;
      const fileId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
      const file = await coordinator.downloadFile(identity, fileId);
      await coordinator.recordActivity(identity, { type: "file_downloaded", summary: `${file.filename} · ${file.sizeBytes} bytes` });
      res.setHeader("Content-Type", file.contentType);
      res.setHeader("Content-Length", String(file.sizeBytes));
      res.setHeader("Content-Disposition", contentDisposition(file.filename));
      res.setHeader("X-Content-SHA256", file.sha256);
      res.send(Buffer.from(file.base64, "base64"));
    } catch (error) {
      res.status(404).json({ error: error instanceof Error ? error.message : "File not found." });
    }
  });

  if (commandCenterReady) app.use(commandCenterRouter);

  // Chat-app connectors (ChatGPT, Claude.ai) cannot send a custom Authorization header.
  // Opt in with MCP_ALLOW_URL_TOKEN=true to also accept the bearer token as /mcp/<token>.
  const allowUrlToken = process.env.MCP_ALLOW_URL_TOKEN === "true";
  const mcpPaths = allowUrlToken ? ["/mcp", "/mcp/:token"] : ["/mcp"];
  // The endpoint is stateless (POST only). Answer probes for an SSE stream or session
  // teardown with a clean 405 instead of an HTML 404 so MCP clients do not treat it as a failure.
  const methodNotAllowed = (_req: Request, res: Response) => {
    res.setHeader("Allow", "POST");
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. This MCP endpoint is stateless; use POST." }, id: null });
  };
  app.get(mcpPaths, methodNotAllowed);
  app.delete(mcpPaths, methodNotAllowed);

  app.post(mcpPaths, async (req: Request, res: Response) => {
    try {
      let identity;
      let accessScope: AccessScope = commandCenterReady ? "pterodactyl" : coordinator.enabled ? "both" : "pterodactyl";
      const authorization = req.header("authorization") ?? "";
      const match = authorization.match(/^Bearer\s+(.+)$/i);
      const urlToken = allowUrlToken && typeof req.params.token === "string" ? req.params.token.trim() : "";
      const presentedToken = match ? match[1].trim() : urlToken;
      if (presentedToken) {
        const token = presentedToken;
        let commandIdentity;
        try {
          commandIdentity = await authenticateCommandCenterToken(token);
        } catch (error) {
          // Database unreachable: legacy peers must still be able to sign in,
          // and everyone else gets an honest 503 instead of a 500.
          console.error("Command Centre token check failed:", error instanceof Error ? error.message : error);
          if (!coordinator.enabled) { res.status(503).json({ error: "The Command Centre database is temporarily unavailable. Try again in a moment." }); return; }
        }
        if (commandIdentity) {
          identity = { id: commandIdentity.id, name: commandIdentity.name, role: commandIdentity.role === "owner" ? "owner" as const : "peer" as const, accessScope: commandIdentity.accessScope };
          accessScope = commandIdentity.accessScope;
        } else if (coordinator.enabled) {
          identity = await coordinator.authenticate(token);
          // Legacy MCP credentials continue to manage Pterodactyl. They do not
          // implicitly receive the new database-backed Command Centre tools.
          accessScope = commandCenterReady ? "pterodactyl" : "both";
        }
        if (!identity) { res.status(401).json({ error: "Invalid MCP bearer token." }); return; }
      } else if (commandCenterReady || coordinator.enabled) {
        res.status(401).json({ error: "Bearer token required." }); return;
      }
      const handle = async () => {
        const server = createServer(accessScope);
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
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  app.get("/health", async (_req: Request, res: Response) => {
    try {
      if (commandCenterReady) await commandCenterHealth();
      res.json({ status: "ok", configured_panels: registry.panelCount });
    } catch {
      // The Pterodactyl tools and the owner token do not need the database, so a database outage must not
      // make the host restart the whole service. Report it, but stay "up".
      res.json({ status: "degraded", database: "unreachable", configured_panels: registry.panelCount });
    }
  });

  // Last in the chain: malformed JSON, oversized bodies and other thrown errors answer with JSON, not an HTML stack page.
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
    const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 500;
    const safeStatus = status >= 400 && status < 600 ? status : 500;
    if (safeStatus >= 500) console.error("Unhandled request error:", error);
    res.status(safeStatus).json({ error: safeStatus === 413 ? "The request body is too large." : safeStatus < 500 ? "The request could not be read." : "Internal server error." });
  });

  const port = getPort();
  const server = app.listen(port, () => {
    console.log(`Pterodactyl MCP + EzUHC Command Centre listening on http://localhost:${port}`);
    console.log("Dashboard: /dashboard · shared MCP: /mcp");
  });

  // Render sends SIGTERM on every deploy: let running requests finish instead of cutting them off.
  const shutdown = (signal: string) => {
    console.log(`${signal} received: finishing in-flight requests before exit.`);
    server.close(() => process.exit(0));
    if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
    // Long-lived SSE streams would otherwise hold the process for the full grace period.
    setTimeout(() => { if (typeof server.closeAllConnections === "function") server.closeAllConnections(); }, 5000).unref();
    setTimeout(() => process.exit(0), 20000).unref();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

if (transportMode === "stdio") startStdio().catch((error) => { console.error("MCP startup failed:", error); process.exit(1); });
else startHttp().catch((error) => { console.error("HTTP server startup failed:", error); process.exit(1); });
