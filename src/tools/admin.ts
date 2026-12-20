import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PterodactylClient } from "../lib/pterodactyl.js";
import { attrs, attrsList, json, error } from "./helpers.js";

export function registerAdminTools(
  server: McpServer,
  ptero: PterodactylClient,
) {
  // ─── Users ─────────────────────────────────────────────────────────

  server.tool(
    "admin_list_users",
    "List all panel users (admin)",
    { page: z.number().int().min(1).max(1000).optional(), per_page: z.number().int().min(1).max(1000).optional() },
    async (params) => {
      try {
        return json(attrsList(await ptero.application.listUsers(params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_get_user",
    "Get a panel user by ID (admin)",
    { id: z.number().int().describe("User ID") },
    async ({ id }) => {
      try {
        return json(attrs(await ptero.application.getUser(id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_create_user",
    "Create a new panel user (admin)",
    {
      email: z.string(),
      username: z.string(),
      first_name: z.string(),
      last_name: z.string(),
      password: z.string().optional(),
      root_admin: z.boolean().optional(),
      language: z.string().optional(),
      external_id: z.string().optional(),
    },
    async (params) => {
      try {
        return json(attrs(await ptero.application.createUser(params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_update_user",
    "Update an existing panel user (admin)",
    {
      id: z.number().int().describe("User ID"),
      email: z.string().optional(),
      username: z.string().optional(),
      first_name: z.string().optional(),
      last_name: z.string().optional(),
      password: z.string().optional(),
      root_admin: z.boolean().optional(),
      language: z.string().optional(),
      external_id: z.string().optional(),
    },
    async ({ id, ...params }) => {
      try {
        return json(attrs(await ptero.application.updateUser(id, params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_delete_user",
    "Delete a panel user (admin)",
    { id: z.number().int().describe("User ID") },
    async ({ id }) => {
      try {
        await ptero.application.deleteUser(id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Nodes ─────────────────────────────────────────────────────────

  server.tool(
    "admin_list_nodes",
    "List all nodes (admin)",
    { page: z.number().int().min(1).max(1000).optional(), per_page: z.number().int().min(1).max(1000).optional() },
    async (params) => {
      try {
        return json(attrsList(await ptero.application.listNodes(params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_get_node",
    "Get a node by ID (admin)",
    { id: z.number().int().describe("Node ID") },
    async ({ id }) => {
      try {
        return json(attrs(await ptero.application.getNode(id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_create_node",
    "Create a new node (admin)",
    {
      name: z.string(),
      location_id: z.number().int(),
      fqdn: z.string(),
      scheme: z.enum(["http", "https"]),
      memory: z.number().int().describe("Total memory in MB"),
      memory_overallocate: z.number().int(),
      disk: z.number().int().describe("Total disk in MB"),
      disk_overallocate: z.number().int(),
      upload_size: z.number().int().describe("Max upload size in MB"),
      daemon_sftp: z.number().int().describe("SFTP port"),
      daemon_listen: z.number().int().describe("Daemon port"),
      daemon_base: z.string().optional(),
      description: z.string().optional(),
      public: z.boolean().optional(),
      behind_proxy: z.boolean().optional(),
      maintenance_mode: z.boolean().optional(),
    },
    async (params) => {
      try {
        return json(attrs(await ptero.application.createNode(params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_update_node",
    "Update a node (admin)",
    {
      id: z.number().int().describe("Node ID"),
      name: z.string().optional(),
      location_id: z.number().int().optional(),
      fqdn: z.string().optional(),
      scheme: z.enum(["http", "https"]).optional(),
      memory: z.number().int().optional(),
      memory_overallocate: z.number().int().optional(),
      disk: z.number().int().optional(),
      disk_overallocate: z.number().int().optional(),
      upload_size: z.number().int().optional(),
      daemon_sftp: z.number().int().optional(),
      daemon_listen: z.number().int().optional(),
      description: z.string().optional(),
      public: z.boolean().optional(),
      behind_proxy: z.boolean().optional(),
      maintenance_mode: z.boolean().optional(),
    },
    async ({ id, ...params }) => {
      try {
        return json(attrs(await ptero.application.updateNode(id, params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_delete_node",
    "Delete a node (admin)",
    { id: z.number().int().describe("Node ID") },
    async ({ id }) => {
      try {
        await ptero.application.deleteNode(id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_get_node_config",
    "Get Wings configuration for a node (admin). The node token is redacted; it impersonates the node to the panel.",
    { id: z.number().int().describe("Node ID") },
    async ({ id }) => {
      try {
        const config = await ptero.application.getNodeConfiguration(id) as unknown as Record<string, unknown>;
        const redact = (value: unknown): unknown => {
          if (Array.isArray(value)) return value.map(redact);
          if (value && typeof value === "object") {
            return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) =>
              [k, /^(token|token_id|secret|password)$/i.test(k) ? "[REDACTED]" : redact(v)]));
          }
          return value;
        };
        return json(redact(config));
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Node Allocations ─────────────────────────────────────────────

  server.tool(
    "admin_list_allocations",
    "List allocations for a node (admin)",
    {
      node_id: z.number().int().describe("Node ID"),
      page: z.number().int().min(1).max(1000).optional(),
      per_page: z.number().int().min(1).max(1000).optional(),
    },
    async ({ node_id, ...query }) => {
      try {
        return json(
          attrsList(await ptero.application.listAllocations(node_id, query)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_create_allocation",
    "Create allocation(s) on a node (admin)",
    {
      node_id: z.number().int().describe("Node ID"),
      ip: z.string().describe("IP address to bind"),
      ports: z.array(z.string()).describe('Port ranges, e.g. ["25565", "25570-25580"]'),
      alias: z.string().optional(),
    },
    async ({ node_id, ...params }) => {
      try {
        await ptero.application.createAllocation(node_id, params);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_delete_allocation",
    "Delete an allocation from a node (admin)",
    {
      node_id: z.number().int().describe("Node ID"),
      allocation_id: z.number().int().describe("Allocation ID"),
    },
    async ({ node_id, allocation_id }) => {
      try {
        await ptero.application.deleteAllocation(node_id, allocation_id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Locations ─────────────────────────────────────────────────────

  server.tool(
    "admin_list_locations",
    "List all locations (admin)",
    { page: z.number().int().min(1).max(1000).optional(), per_page: z.number().int().min(1).max(1000).optional() },
    async (params) => {
      try {
        return json(attrsList(await ptero.application.listLocations(params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_get_location",
    "Get a location by ID (admin)",
    { id: z.number().int().describe("Location ID") },
    async ({ id }) => {
      try {
        return json(attrs(await ptero.application.getLocation(id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_create_location",
    "Create a new location (admin)",
    {
      short: z.string().describe("Short identifier"),
      long: z.string().optional().describe("Long description"),
    },
    async (params) => {
      try {
        return json(attrs(await ptero.application.createLocation(params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_update_location",
    "Update a location (admin)",
    {
      id: z.number().int().describe("Location ID"),
      short: z.string().optional(),
      long: z.string().optional(),
    },
    async ({ id, ...params }) => {
      try {
        return json(attrs(await ptero.application.updateLocation(id, params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_delete_location",
    "Delete a location (admin)",
    { id: z.number().int().describe("Location ID") },
    async ({ id }) => {
      try {
        await ptero.application.deleteLocation(id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Servers (admin) ───────────────────────────────────────────────

  server.tool(
    "admin_list_servers",
    "List all servers across the panel (admin)",
    { page: z.number().int().min(1).max(1000).optional(), per_page: z.number().int().min(1).max(1000).optional() },
    async (params) => {
      try {
        return json(attrsList(await ptero.application.listServers(params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_get_server",
    "Get full server details by internal ID (admin)",
    { id: z.number().int().describe("Server internal ID") },
    async ({ id }) => {
      try {
        return json(attrs(await ptero.application.getServer(id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_create_server",
    "Create a new game server (admin)",
    {
      name: z.string(),
      user: z.number().int().describe("Owner user ID"),
      egg: z.number().int().describe("Egg ID"),
      docker_image: z.string(),
      startup: z.string().describe("Startup command"),
      environment: z
        .record(z.string(), z.string())
        .describe("Environment variables required by the egg"),
      limits: z.object({
        memory: z.number().int().describe("MB"),
        swap: z.number().int().describe("MB, -1 for unlimited"),
        disk: z.number().int().describe("MB"),
        io: z.number().int().describe("IO weight 10-1000"),
        cpu: z.number().int().describe("Percentage, 0 for unlimited"),
      }),
      feature_limits: z.object({
        databases: z.number().int(),
        allocations: z.number().int(),
        backups: z.number().int(),
      }),
      allocation: z.object({
        default: z.number().int().describe("Default allocation ID"),
        additional: z.array(z.number().int()).optional(),
      }),
      description: z.string().optional(),
      external_id: z.string().optional(),
      start_on_completion: z.boolean().optional(),
      skip_scripts: z.boolean().optional(),
      oom_disabled: z.boolean().optional(),
    },
    async (params) => {
      try {
        return json(attrs(await ptero.application.createServer(params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_update_server_details",
    "Update server name/owner/description (admin)",
    {
      id: z.number().int().describe("Server internal ID"),
      name: z.string().optional(),
      user: z.number().int().optional().describe("New owner user ID"),
      external_id: z.string().optional(),
      description: z.string().optional(),
    },
    async ({ id, ...params }) => {
      try {
        return json(
          attrs(await ptero.application.updateServerDetails(id, params)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_update_server_build",
    "Update server resource limits and allocation (admin)",
    {
      id: z.number().int().describe("Server internal ID"),
      allocation: z.number().int().optional().describe("Default allocation ID"),
      memory: z.number().int().optional().describe("MB"),
      swap: z.number().int().optional().describe("MB"),
      disk: z.number().int().optional().describe("MB"),
      io: z.number().int().optional(),
      cpu: z.number().int().optional(),
      threads: z.string().nullable().optional().describe("CPU threads pinning"),
      feature_limits: z
        .object({
          databases: z.number().int().optional(),
          allocations: z.number().int().optional(),
          backups: z.number().int().optional(),
        })
        .optional(),
      oom_disabled: z.boolean().optional(),
    },
    async ({ id, ...params }) => {
      try {
        return json(
          attrs(await ptero.application.updateServerBuild(id, params)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_update_server_startup",
    "Update server startup command, egg, or image (admin)",
    {
      id: z.number().int().describe("Server internal ID"),
      startup: z.string().optional(),
      environment: z.record(z.string(), z.string()).optional(),
      egg: z.number().int().optional(),
      image: z.string().optional(),
      skip_scripts: z.boolean().optional(),
    },
    async ({ id, ...params }) => {
      try {
        return json(
          attrs(await ptero.application.updateServerStartup(id, params)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_suspend_server",
    "Suspend a server (admin)",
    { id: z.number().int().describe("Server internal ID") },
    async ({ id }) => {
      try {
        await ptero.application.suspendServer(id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_unsuspend_server",
    "Unsuspend a server (admin)",
    { id: z.number().int().describe("Server internal ID") },
    async ({ id }) => {
      try {
        await ptero.application.unsuspendServer(id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_reinstall_server",
    "Reinstall a server (admin)",
    { id: z.number().int().describe("Server internal ID") },
    async ({ id }) => {
      try {
        await ptero.application.reinstallServer(id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_delete_server",
    "Delete a server (admin). Use force=true to skip Wings confirmation.",
    {
      id: z.number().int().describe("Server internal ID"),
      force: z.boolean().optional().describe("Force delete"),
    },
    async ({ id, force }) => {
      try {
        await ptero.application.deleteServer(id, force ?? false);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Server Databases (admin) ──────────────────────────────────────

  server.tool(
    "admin_list_server_databases",
    "List databases for a server (admin)",
    { server_id: z.number().int().describe("Server internal ID") },
    async ({ server_id }) => {
      try {
        return json(
          attrsList(await ptero.application.listServerDatabases(server_id)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_create_server_database",
    "Create a database for a server (admin)",
    {
      server_id: z.number().int().describe("Server internal ID"),
      database: z.string().describe("Database name"),
      remote: z.string().describe("Remote connection string, e.g. %"),
      host: z.number().int().describe("Database host ID"),
    },
    async ({ server_id, ...params }) => {
      try {
        return json(
          attrs(await ptero.application.createServerDatabase(server_id, params)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_delete_server_database",
    "Delete a database from a server (admin)",
    {
      server_id: z.number().int().describe("Server internal ID"),
      database_id: z.number().int().describe("Database ID"),
    },
    async ({ server_id, database_id }) => {
      try {
        await ptero.application.deleteServerDatabase(server_id, database_id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Nests & Eggs ──────────────────────────────────────────────────

  server.tool(
    "admin_list_nests",
    "List all nests (server type categories) (admin)",
    { page: z.number().int().min(1).max(1000).optional(), per_page: z.number().int().min(1).max(1000).optional() },
    async (params) => {
      try {
        return json(attrsList(await ptero.application.listNests(params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_get_nest",
    "Get a nest by ID (admin)",
    { id: z.number().int().describe("Nest ID") },
    async ({ id }) => {
      try {
        return json(attrs(await ptero.application.getNest(id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_list_eggs",
    "List eggs in a nest (admin)",
    {
      nest_id: z.number().int().describe("Nest ID"),
      page: z.number().int().min(1).max(1000).optional(),
      per_page: z.number().int().min(1).max(1000).optional(),
    },
    async ({ nest_id, ...query }) => {
      try {
        return json(attrsList(await ptero.application.listEggs(nest_id, query)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "admin_get_egg",
    "Get an egg by ID (admin)",
    {
      nest_id: z.number().int().describe("Nest ID"),
      egg_id: z.number().int().describe("Egg ID"),
    },
    async ({ nest_id, egg_id }) => {
      try {
        return json(attrs(await ptero.application.getEgg(nest_id, egg_id)));
      } catch (e) {
        return error(e);
      }
    },
  );
}
