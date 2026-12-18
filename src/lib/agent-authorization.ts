import type { AgentCoordinator } from "./agent-coordinator.js";
import { currentAgent } from "./agent-context.js";

/** Every enrolled AI peer receives the same complete set of MCP tools. */
export function isToolAllowed(_name: string, role: string): boolean {
  return role === "owner" || role === "peer";
}

function safeText(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b(ptla|ptlc|ezm)_[A-Za-z0-9_-]{8,}\b/g, "$1_[REDACTED]")
    .replace(/(api[_ -]?key|token|secret|password)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .slice(0, 500);
}

function safeInput(value: unknown, key = ""): unknown {
  if (/token|secret|password|authorization|api.?key|app.?key|client.?key|base64|private.?key/i.test(key)) return "[REDACTED]";
  if (typeof value === "string") return safeText(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 12).map((item) => safeInput(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).slice(0, 30).map(([childKey, child]) => [childKey, safeInput(child, childKey)]));
  }
  return String(value).slice(0, 100);
}

function outputSummary(value: unknown): string {
  if (value && typeof value === "object" && Array.isArray((value as { content?: unknown }).content)) {
    const parts = (value as { content: Array<{ type?: string; text?: string }> }).content;
    return parts.filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => {
        const text = part.text ?? "";
        try { return JSON.stringify(safeInput(JSON.parse(text))); }
        catch { return safeText(text); }
      }).join(" | ").slice(0, 1000);
  }
  return safeText(JSON.stringify(safeInput(value)) ?? "Completed").slice(0, 1000);
}

/**
 * Wrap all registered tools: peers have equal access, and every invocation is
 * written to the shared audit timeline for the room and monitoring dashboard.
 */
export function withAgentAuthorization(server: any, coordinator: AgentCoordinator): any {
  if (!coordinator.enabled) return server;
  const originalTool = server.tool.bind(server);
  return new Proxy(server, {
    get(target, property, receiver) {
      if (property === "tool") return (...args: any[]) => {
        const name = String(args[0] ?? "");
        const handler = args[3];
        if (typeof handler === "function") {
          args[3] = async (input: unknown, ...rest: unknown[]) => {
            const agent = currentAgent();
            if (!agent) throw new Error("MCP authentication is required.");
            if (!isToolAllowed(name, agent.role)) throw new Error("This identity is not permitted to execute MCP tools.");
            const summary = JSON.stringify(safeInput(input));
            const startedAt = Date.now();
            await coordinator.recordActivity(agent, {
              type: "tool_started", tool: name, status: "running", summary: summary?.slice(0, 1200) ?? "{}",
            });
            let result: unknown;
            try {
              result = await handler(input, ...rest);
            } catch (error) {
              try {
                await coordinator.recordActivity(agent, {
                  type: "tool_failed", tool: name, status: "error",
                  summary: `${Date.now() - startedAt} ms · ${safeText(error instanceof Error ? error.message : "Tool failed")}`,
                });
              } catch (auditError) {
                console.error("Failed to persist MCP tool failure audit event:", auditError);
              }
              throw error;
            }
            try {
              await coordinator.recordActivity(agent, {
                type: "tool_succeeded", tool: name, status: "success",
                summary: `${Date.now() - startedAt} ms · ${outputSummary(result)}`,
              });
            } catch (auditError) {
              // The underlying tool already succeeded. Do not misreport it as a
              // failed operation, which could cause an unsafe client retry.
              console.error("MCP tool succeeded but its completion audit event could not be persisted:", auditError);
            }
            return result;
          };
        }
        return originalTool(...args);
      };
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
