import type { AgentCoordinator } from "./agent-coordinator.js";
import { currentAgent } from "./agent-context.js";

// Explicit allowlists are deliberate: a new MCP tool is denied to non-owners
// until its risk and role access have been reviewed.
const READ_ONLY_TOOLS = new Set([
  "pterodactyl_list_panels", "pterodactyl_search_servers",
  "list_servers", "get_server", "get_resource_usage", "get_server_activity",
  "list_files", "read_file", "list_databases", "list_schedules", "get_schedule",
  "list_network_allocations", "list_subusers", "list_backups", "get_backup",
  "get_backup_download_url", "list_startup_variables", "get_account",
  "websocket_read", "websocket_list", "websocket_status",
  "admin_list_users", "admin_get_user", "admin_list_nodes", "admin_get_node",
  "admin_list_allocations", "admin_list_locations",
  "admin_get_location", "admin_list_servers", "admin_get_server",
  "admin_list_server_databases", "admin_list_nests", "admin_get_nest",
  "admin_list_eggs", "admin_get_egg",
]);

const COORDINATOR_TOOLS = new Set([
  "agent_create", "agent_list", "agent_revoke", "agent_message_send", "agent_inbox",
  "agent_team_inbox", "agent_message_mark_read", "task_create", "task_list",
  "task_assign", "task_claim", "task_update", "knowledge_put", "knowledge_search",
  "agent_file_upload", "agent_file_list", "agent_file_download",
  "agent_file_share", "agent_file_delete",
]);

const WORKER_WRITE_TOOLS = new Set([
  "write_file", "create_folder", "rename_files", "copy_file",
  "compress_files", "decompress_file",
]);

// Managers are trusted operational leads. They can run the server, issue
// console commands, edit ordinary server files/configuration, manage schedules,
// and create backups. High-impact deletion, credential, restore, reinstall,
// panel-administration and remote-download operations remain owner-only.
const MANAGER_WRITE_TOOLS = new Set([
  "server_power", "server_command", "write_file", "create_folder", "rename_files",
  "copy_file", "compress_files", "decompress_file",
  "create_backup", "toggle_backup_lock", "create_schedule", "update_schedule",
  "execute_schedule", "create_schedule_task", "update_subuser",
  "set_primary_allocation", "create_subuser", "update_startup_variable", "rename_server",
  "websocket_connect", "websocket_disconnect", "websocket_send",
  "websocket_clear_history",
]);

export function isToolAllowed(name: string, role: string): boolean {
  if (role === "owner") return true;
  // Coordinator tools enforce their own per-operation role and ownership rules.
  if (COORDINATOR_TOOLS.has(name)) return true;
  if (READ_ONLY_TOOLS.has(name)) return true;
  if (role === "observer") return false;
  if (role === "worker") return WORKER_WRITE_TOOLS.has(name);
  if (role === "manager") return MANAGER_WRITE_TOOLS.has(name);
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
            if (!isToolAllowed(name, agent.role)) {
              throw new Error(`Agent '${agent.name}' (${agent.role}) is not permitted to execute '${name}'.`);
            }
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
