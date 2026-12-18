import type { AgentCoordinator } from "./agent-coordinator.js";
import { currentAgent } from "./agent-context.js";

const READ_PREFIXES = ["list_", "get_", "read_", "pterodactyl_"];
const READ_EXACT = new Set(["websocket_read", "websocket_status", "websocket_list"]);
const WORKER_WRITES = new Set(["write_file", "create_folder", "rename_files", "copy_file", "compress_files", "decompress_file"]);
const MANAGER_DENY = new Set(["delete_files", "delete_backup", "delete_database", "delete_schedule", "delete_schedule_task", "delete_subuser", "delete_api_key", "delete_server", "admin_create_user", "admin_update_user", "admin_delete_user", "admin_create_node", "admin_update_node", "admin_delete_node", "admin_create_allocation", "admin_delete_allocation", "admin_create_location", "admin_update_location", "admin_delete_location", "admin_create_server", "admin_delete_server", "admin_suspend_server", "admin_unsuspend_server", "admin_reinstall_server"]);

function allowed(name: string, role: string): boolean {
  if (role === "owner") return true;
  if (name.startsWith("agent_") || name.startsWith("task_") || name.startsWith("knowledge_")) return true;
  const readOnly = READ_EXACT.has(name) || READ_PREFIXES.some((prefix) => name.startsWith(prefix)) || (name.startsWith("admin_list_") || name.startsWith("admin_get_"));
  if (role === "observer") return readOnly;
  if (role === "worker") return readOnly || WORKER_WRITES.has(name);
  if (role === "manager") return !MANAGER_DENY.has(name) && !name.startsWith("admin_") || name.startsWith("admin_list_") || name.startsWith("admin_get_");
  return false;
}

/** Wraps every registered MCP tool so the authenticated agent's role is checked at execution time. */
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
            if (!allowed(name, agent.role)) throw new Error(`Agent '${agent.name}' (${agent.role}) is not permitted to execute '${name}'.`);
            return handler(input, ...rest);
          };
        }
        return originalTool(...args);
      };
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
