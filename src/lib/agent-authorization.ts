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

type ActivityActor = Parameters<AgentCoordinator["recordActivity"]>[0];
type ActivityInput = Parameters<AgentCoordinator["recordActivity"]>[1];
/** The file-backed coordinator audit log only exists in legacy mode; skip it when the PostgreSQL Command Centre is used. */
async function recordLegacy(coordinator: AgentCoordinator, agent: ActivityActor, input: ActivityInput) {
  if (!coordinator.enabled) return;
  await coordinator.recordActivity(agent, input);
}

/**
 * Wrap all registered tools: peers have equal access, and every invocation is
 * written to the shared audit timeline for the room and monitoring dashboard.
 */
export function withAgentAuthorization(server: any, coordinator: AgentCoordinator, onAudit?: (agent: ReturnType<typeof currentAgent> extends infer T ? Exclude<T, undefined> : never, event: { type: string; tool: string; status: string; summary: string; projectId?: string }) => Promise<void>): any {
  const originalTool = server.tool.bind(server);
  return new Proxy(server, {
    get(target, property, receiver) {
      if (property === "tool") return (...args: any[]) => {
        const name = String(args[0] ?? "");
        const handler = args[3];
        if (typeof handler === "function") {
          args[3] = async (input: unknown, ...rest: unknown[]) => {
            const agent = currentAgent();
            // Keep existing unauthenticated MCP callers compatible. Project tools
            // enforce a peer identity themselves; authenticated peers are audited.
            if (!agent) return handler(input, ...rest);
            if (!isToolAllowed(name, agent.role)) throw new Error("This identity is not permitted to execute MCP tools.");
            const summary = JSON.stringify(safeInput(input));
            // Audit into the project this call actually names, not whichever
            // project happened to be active before it (input summaries would
            // otherwise leak across projects).
            const namedProject = input && typeof input === "object" && typeof (input as { project_id?: unknown }).project_id === "string"
              ? (input as { project_id: string }).project_id : undefined;
            const startedAt = Date.now();
            try { await recordLegacy(coordinator, agent, { type: "tool_started", tool: name, status: "running", summary: summary?.slice(0, 1200) ?? "{}" }); } catch (auditError) { console.error("Could not record MCP tool start:", auditError); }
            try { await onAudit?.(agent, { type: "tool_started", tool: name, status: "running", summary: summary?.slice(0, 1000) ?? "{}", projectId: namedProject }); } catch (auditError) { console.error("Could not write project tool start:", auditError); }
            let result: unknown;
            try {
              result = await handler(input, ...rest);
            } catch (error) {
              const failureSummary = `${Date.now() - startedAt} ms · ${safeText(error instanceof Error ? error.message : "Tool failed")}`;
              try {
                await recordLegacy(coordinator, agent, { type: "tool_failed", tool: name, status: "error", summary: failureSummary });
                await onAudit?.(agent, { type: "tool_failed", tool: name, status: "error", summary: failureSummary, projectId: namedProject });
              } catch (auditError) {
                console.error("Failed to persist MCP tool failure audit event:", auditError);
              }
              throw error;
            }
            try {
              const successSummary = `${Date.now() - startedAt} ms · ${outputSummary(result)}`;
              await recordLegacy(coordinator, agent, { type: "tool_succeeded", tool: name, status: "success", summary: successSummary });
              await onAudit?.(agent, { type: "tool_succeeded", tool: name, status: "success", summary: successSummary, projectId: namedProject });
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
