import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PterodactylClient } from "../lib/pterodactyl.js";
import { attrs, attrsList, json, error } from "./helpers.js";

const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;
const MAX_UPLOAD_BASE64 = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4;

/** Normalise an absolute server directory, rejecting traversal. */
function cleanUploadDirectory(directory: string): string {
  const value = directory.trim();
  if (!value.startsWith("/") || value.includes("\0") || value.includes("\\")) {
    throw new Error("Directory must be an absolute server path such as /plugins.");
  }
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") throw new Error("Directory must not contain .. traversal.");
    parts.push(part);
  }
  return parts.length ? `/${parts.join("/")}` : "/";
}

/** A single file name only: no separators, no traversal, no NUL. */
function cleanUploadFilename(filename: string): string {
  const value = filename.trim();
  if (
    !value ||
    value.length > 255 ||
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    throw new Error("Filename must be a single file name without path separators.");
  }
  return value;
}

export function registerClientTools(
  server: McpServer,
  ptero: PterodactylClient,
) {
  // ─── Servers ───────────────────────────────────────────────────────

  server.tool(
    "list_servers",
    "List game servers on the selected panel. For cross-host discovery, call pterodactyl_search_servers first and keep its panel_id and server_id paired.",
    { page: z.number().int().min(1).max(1000).optional(), per_page: z.number().int().min(1).max(1000).optional() },
    async (params) => {
      try {
        return json(attrsList(await ptero.client.listServers(params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "get_server",
    "Get details of a game server by its short identifier",
    { server_id: z.string().describe("Server identifier (short ID, e.g. 'abc123')") },
    async ({ server_id }) => {
      try {
        return json(attrs(await ptero.client.getServer(server_id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "get_resource_usage",
    "Get live resource usage (CPU, memory, disk, network) for a server",
    { server_id: z.string().describe("Server identifier") },
    async ({ server_id }) => {
      try {
        return json(attrs(await ptero.client.getResourceUsage(server_id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "server_power",
    "Send a power action to a game server (start, stop, restart, kill)",
    {
      server_id: z.string().describe("Server identifier"),
      action: z.enum(["start", "stop", "restart", "kill"]),
    },
    async ({ server_id, action }) => {
      try {
        await ptero.client.sendPowerAction(server_id, action);
        return json({ success: true, action });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "server_command",
    "Send a console command to a running game server",
    {
      server_id: z.string().describe("Server identifier"),
      command: z.string().describe("Console command to execute"),
    },
    async ({ server_id, command }) => {
      try {
        await ptero.client.sendCommand(server_id, command);
        return json({ success: true, command });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "get_server_activity",
    "Get the activity log for a server",
    {
      server_id: z.string().describe("Server identifier"),
      page: z.number().int().min(1).max(1000).optional(),
      per_page: z.number().int().min(1).max(1000).optional(),
    },
    async ({ server_id, ...query }) => {
      try {
        return json(attrsList(await ptero.client.getActivity(server_id, query)));
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Files ─────────────────────────────────────────────────────────

  server.tool(
    "list_files",
    "List files and directories in a server's filesystem",
    {
      server_id: z.string().describe("Server identifier"),
      directory: z.string().optional().describe("Path to list, defaults to /"),
    },
    async ({ server_id, directory }) => {
      try {
        return json(
          attrsList(await ptero.client.listFiles(server_id, directory ?? "/")),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "read_file",
    "Read the contents of a file on the server",
    {
      server_id: z.string().describe("Server identifier"),
      file: z.string().describe("File path, e.g. /server.properties"),
    },
    async ({ server_id, file }) => {
      try {
        const content = await ptero.client.getFileContents(server_id, file);
        if (content.includes("\0")) {
          return json({ file, binary: true, bytes: content.length, error: "This looks like a binary file; its contents are not returned as text." });
        }
        const MAX = 2_000_000;
        return json(content.length > MAX
          ? { file, truncated: true, total_chars: content.length, content: content.slice(0, MAX) }
          : { file, content });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "write_file",
    "Write content to a file on the server (creates or overwrites)",
    {
      server_id: z.string().describe("Server identifier"),
      file: z.string().describe("File path"),
      content: z.string().describe("File content to write"),
    },
    async ({ server_id, file, content }) => {
      try {
        await ptero.client.writeFile(server_id, file, content);
        return json({ success: true, file });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "upload_file",
    "Upload a binary file (for example a plugin jar) to a directory on the server. Supply standard Base64 bytes; maximum 16 MiB. The panel's signed upload URL stays server-side and is never returned. Overwrites a file with the same name in that directory.",
    {
      server_id: z.string().describe("Server identifier"),
      directory: z.string().describe("Target directory on server, e.g. /plugins"),
      filename: z.string().min(1).max(255).describe("File name only, no path separators"),
      base64: z.string().min(4).max(MAX_UPLOAD_BASE64).describe("Standard Base64 file bytes"),
      content_type: z.string().max(120).optional().describe("MIME type, defaults to application/octet-stream"),
      expected_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Optional lowercase hex SHA-256; upload is refused if the bytes do not match"),
    },
    async ({ server_id, directory, filename, base64, content_type, expected_sha256 }) => {
      try {
        const cleanDirectory = cleanUploadDirectory(directory);
        const cleanFilename = cleanUploadFilename(filename);
        if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
          throw new Error("File data must be valid standard Base64.");
        }
        const bytes = Buffer.from(base64, "base64");
        if (!bytes.length || bytes.length > MAX_UPLOAD_BYTES || bytes.toString("base64") !== base64) {
          throw new Error("File data must be canonical Base64 between 1 byte and 16 MiB.");
        }
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        if (expected_sha256 && expected_sha256 !== sha256) {
          throw new Error("SHA-256 mismatch: the supplied bytes do not match expected_sha256, so nothing was uploaded.");
        }
        await ptero.client.uploadFile(
          server_id,
          cleanDirectory,
          cleanFilename,
          bytes,
          content_type ?? "application/octet-stream",
        );
        return json({
          success: true,
          directory: cleanDirectory,
          filename: cleanFilename,
          path: cleanDirectory === "/" ? `/${cleanFilename}` : `${cleanDirectory}/${cleanFilename}`,
          size_bytes: bytes.length,
          sha256,
        });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "rename_files",
    "Rename or move files on the server",
    {
      server_id: z.string().describe("Server identifier"),
      root: z.string().describe("Root directory, e.g. /"),
      files: z
        .array(z.object({ from: z.string(), to: z.string() }))
        .describe("Array of {from, to} rename pairs"),
    },
    async ({ server_id, root, files }) => {
      try {
        await ptero.client.renameFile(server_id, root, files);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "copy_file",
    "Copy a file on the server",
    {
      server_id: z.string().describe("Server identifier"),
      location: z.string().describe("Path of the file to copy"),
    },
    async ({ server_id, location }) => {
      try {
        await ptero.client.copyFile(server_id, location);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "compress_files",
    "Compress files into a tar.gz archive on the server",
    {
      server_id: z.string().describe("Server identifier"),
      root: z.string().describe("Root directory"),
      files: z.array(z.string()).describe("File/folder names to compress"),
    },
    async ({ server_id, root, files }) => {
      try {
        const result = await ptero.client.compressFiles(server_id, root, files);
        return json(result);
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "decompress_file",
    "Decompress an archive on the server",
    {
      server_id: z.string().describe("Server identifier"),
      root: z.string().describe("Root directory"),
      file: z.string().describe("Archive file name"),
    },
    async ({ server_id, root, file }) => {
      try {
        await ptero.client.decompressFile(server_id, root, file);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "delete_files",
    "Delete files or directories on the server",
    {
      server_id: z.string().describe("Server identifier"),
      root: z.string().describe("Root directory"),
      files: z.array(z.string()).describe("File/folder names to delete"),
    },
    async ({ server_id, root, files }) => {
      try {
        await ptero.client.deleteFiles(server_id, root, files);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "create_folder",
    "Create a new directory on the server",
    {
      server_id: z.string().describe("Server identifier"),
      root: z.string().describe("Parent directory"),
      name: z.string().describe("New folder name"),
    },
    async ({ server_id, root, name }) => {
      try {
        await ptero.client.createFolder(server_id, root, name);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "pull_file",
    "Download a file from a URL onto the server. Waits for the download to finish by default, so failures are reported.",
    {
      server_id: z.string().describe("Server identifier"),
      url: z.string().describe("URL to download from"),
      directory: z.string().describe("Target directory on server"),
      filename: z.string().optional().describe("Save as this filename instead of deriving it from the URL"),
      use_header: z.boolean().optional().describe("Derive the filename from the response Content-Disposition header"),
      foreground: z.boolean().optional().describe("Wait for completion (default true); false returns immediately"),
    },
    async ({ server_id, url, directory, filename, use_header, foreground }) => {
      try {
        await ptero.client.pullFile(server_id, url, directory, { filename, useHeader: use_header, foreground });
        return json({ success: true, completed: foreground !== false });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Databases ─────────────────────────────────────────────────────

  server.tool(
    "list_databases",
    "List databases for a game server",
    { server_id: z.string().describe("Server identifier") },
    async ({ server_id }) => {
      try {
        return json(attrsList(await ptero.client.listDatabases(server_id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "create_database",
    "Create a new database for a game server",
    {
      server_id: z.string().describe("Server identifier"),
      database: z.string().describe("Database name"),
      remote: z.string().describe("Allowed remote host, e.g. %"),
    },
    async ({ server_id, ...params }) => {
      try {
        return json(
          attrs(await ptero.client.createDatabase(server_id, params)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "rotate_database_password",
    "Rotate the password for a server database",
    {
      server_id: z.string().describe("Server identifier"),
      database_id: z.string().describe("Database ID"),
    },
    async ({ server_id, database_id }) => {
      try {
        return json(
          attrs(
            await ptero.client.rotateDatabasePassword(server_id, database_id),
          ),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "delete_database",
    "Delete a database from a game server",
    {
      server_id: z.string().describe("Server identifier"),
      database_id: z.string().describe("Database ID"),
    },
    async ({ server_id, database_id }) => {
      try {
        await ptero.client.deleteDatabase(server_id, database_id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Schedules ─────────────────────────────────────────────────────

  server.tool(
    "list_schedules",
    "List schedules for a game server",
    { server_id: z.string().describe("Server identifier") },
    async ({ server_id }) => {
      try {
        return json(attrsList(await ptero.client.listSchedules(server_id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "get_schedule",
    "Get a schedule by ID",
    {
      server_id: z.string().describe("Server identifier"),
      schedule_id: z.number().int().min(1).describe("Schedule ID"),
    },
    async ({ server_id, schedule_id }) => {
      try {
        return json(
          attrs(await ptero.client.getSchedule(server_id, schedule_id)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "create_schedule",
    "Create a cron schedule for a game server",
    {
      server_id: z.string().describe("Server identifier"),
      name: z.string(),
      minute: z.string().describe("Cron minute field"),
      hour: z.string().describe("Cron hour field"),
      day_of_week: z.string().describe("Cron day of week"),
      day_of_month: z.string().describe("Cron day of month"),
      month: z.string().describe("Cron month"),
      is_active: z.boolean().optional(),
      only_when_online: z.boolean().optional(),
    },
    async ({ server_id, ...params }) => {
      try {
        return json(
          attrs(await ptero.client.createSchedule(server_id, params)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "update_schedule",
    "Update an existing schedule",
    {
      server_id: z.string().describe("Server identifier"),
      schedule_id: z.number().int().min(1).describe("Schedule ID"),
      name: z.string().optional(),
      minute: z.string().optional(),
      hour: z.string().optional(),
      day_of_week: z.string().optional(),
      day_of_month: z.string().optional(),
      month: z.string().optional(),
      is_active: z.boolean().optional(),
      only_when_online: z.boolean().optional(),
    },
    async ({ server_id, schedule_id, ...params }) => {
      try {
        return json(
          attrs(
            await ptero.client.updateSchedule(server_id, schedule_id, params),
          ),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "execute_schedule",
    "Execute a schedule immediately",
    {
      server_id: z.string().describe("Server identifier"),
      schedule_id: z.number().int().min(1).describe("Schedule ID"),
    },
    async ({ server_id, schedule_id }) => {
      try {
        await ptero.client.executeSchedule(server_id, schedule_id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "delete_schedule",
    "Delete a schedule",
    {
      server_id: z.string().describe("Server identifier"),
      schedule_id: z.number().int().min(1).describe("Schedule ID"),
    },
    async ({ server_id, schedule_id }) => {
      try {
        await ptero.client.deleteSchedule(server_id, schedule_id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "create_schedule_task",
    "Add a task to a schedule",
    {
      server_id: z.string().describe("Server identifier"),
      schedule_id: z.number().int().min(1).describe("Schedule ID"),
      action: z.enum(["command", "power", "backup"]),
      payload: z.string().describe("Command text, power signal, or empty for backup"),
      time_offset: z.number().int().min(0).max(86400).describe("Seconds after schedule trigger"),
      continue_on_failure: z.boolean().optional(),
    },
    async ({ server_id, schedule_id, ...params }) => {
      try {
        return json(
          attrs(
            await ptero.client.createScheduleTask(
              server_id,
              schedule_id,
              params,
            ),
          ),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "delete_schedule_task",
    "Remove a task from a schedule",
    {
      server_id: z.string().describe("Server identifier"),
      schedule_id: z.number().int().min(1).describe("Schedule ID"),
      task_id: z.number().int().min(1).describe("Task ID"),
    },
    async ({ server_id, schedule_id, task_id }) => {
      try {
        await ptero.client.deleteScheduleTask(
          server_id,
          schedule_id,
          task_id,
        );
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Network ───────────────────────────────────────────────────────

  server.tool(
    "list_network_allocations",
    "List network allocations (ports) for a server",
    { server_id: z.string().describe("Server identifier") },
    async ({ server_id }) => {
      try {
        return json(attrsList(await ptero.client.listAllocations(server_id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "set_primary_allocation",
    "Set the primary allocation (port) for a server",
    {
      server_id: z.string().describe("Server identifier"),
      allocation_id: z.number().int().min(1).describe("Allocation ID"),
    },
    async ({ server_id, allocation_id }) => {
      try {
        return json(
          attrs(
            await ptero.client.setPrimaryAllocation(server_id, allocation_id),
          ),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Subusers ──────────────────────────────────────────────────────

  server.tool(
    "list_subusers",
    "List subusers (additional accounts) for a server",
    { server_id: z.string().describe("Server identifier") },
    async ({ server_id }) => {
      try {
        return json(attrsList(await ptero.client.listSubusers(server_id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "create_subuser",
    "Add a subuser to a server",
    {
      server_id: z.string().describe("Server identifier"),
      email: z.string().describe("User email"),
      permissions: z
        .array(z.string())
        .describe("Permissions list, e.g. ['control.console', 'control.start']"),
    },
    async ({ server_id, ...params }) => {
      try {
        return json(attrs(await ptero.client.createSubuser(server_id, params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "update_subuser",
    "Update a subuser's permissions",
    {
      server_id: z.string().describe("Server identifier"),
      user_id: z.string().describe("Subuser UUID"),
      permissions: z.array(z.string()),
    },
    async ({ server_id, user_id, permissions }) => {
      try {
        return json(
          attrs(
            await ptero.client.updateSubuser(server_id, user_id, permissions),
          ),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "delete_subuser",
    "Remove a subuser from a server",
    {
      server_id: z.string().describe("Server identifier"),
      user_id: z.string().describe("Subuser UUID"),
    },
    async ({ server_id, user_id }) => {
      try {
        await ptero.client.deleteSubuser(server_id, user_id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Backups ───────────────────────────────────────────────────────

  server.tool(
    "list_backups",
    "List backups for a game server",
    {
      server_id: z.string().describe("Server identifier"),
      page: z.number().int().min(1).max(1000).optional(),
      per_page: z.number().int().min(1).max(1000).optional(),
    },
    async ({ server_id, ...query }) => {
      try {
        return json(
          attrsList(await ptero.client.listBackups(server_id, query)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "create_backup",
    "Create a new backup of a game server",
    {
      server_id: z.string().describe("Server identifier"),
      name: z.string().optional().describe("Backup name"),
      ignored: z.string().optional().describe("Newline-separated ignore patterns"),
      is_locked: z.boolean().optional(),
    },
    async ({ server_id, ...params }) => {
      try {
        return json(attrs(await ptero.client.createBackup(server_id, params)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "get_backup",
    "Get details of a specific backup",
    {
      server_id: z.string().describe("Server identifier"),
      backup_id: z.string().describe("Backup UUID"),
    },
    async ({ server_id, backup_id }) => {
      try {
        return json(attrs(await ptero.client.getBackup(server_id, backup_id)));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "get_backup_download_url",
    "Get a download URL for a backup",
    {
      server_id: z.string().describe("Server identifier"),
      backup_id: z.string().describe("Backup UUID"),
    },
    async ({ server_id, backup_id }) => {
      try {
        const result = await ptero.client.getBackupDownloadUrl(
          server_id,
          backup_id,
        );
        return json({ url: result.attributes.url });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "toggle_backup_lock",
    "Toggle the lock state of a backup (prevents/allows deletion)",
    {
      server_id: z.string().describe("Server identifier"),
      backup_id: z.string().describe("Backup UUID"),
    },
    async ({ server_id, backup_id }) => {
      try {
        return json(
          attrs(await ptero.client.toggleBackupLock(server_id, backup_id)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "restore_backup",
    "Restore a server from a backup",
    {
      server_id: z.string().describe("Server identifier"),
      backup_id: z.string().describe("Backup UUID"),
      truncate: z
        .boolean()
        .optional()
        .describe("Delete all files before restoring"),
    },
    async ({ server_id, backup_id, truncate }) => {
      try {
        await ptero.client.restoreBackup(
          server_id,
          backup_id,
          truncate ?? false,
        );
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "delete_backup",
    "Delete a backup",
    {
      server_id: z.string().describe("Server identifier"),
      backup_id: z.string().describe("Backup UUID"),
    },
    async ({ server_id, backup_id }) => {
      try {
        await ptero.client.deleteBackup(server_id, backup_id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Startup Variables ─────────────────────────────────────────────

  server.tool(
    "list_startup_variables",
    "List startup variables for a game server",
    { server_id: z.string().describe("Server identifier") },
    async ({ server_id }) => {
      try {
        return json(
          attrsList(await ptero.client.listStartupVariables(server_id)),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "update_startup_variable",
    "Update a startup variable value",
    {
      server_id: z.string().describe("Server identifier"),
      key: z.string().describe("Variable environment key, e.g. SERVER_JARFILE"),
      value: z.string().describe("New value"),
    },
    async ({ server_id, key, value }) => {
      try {
        return json(
          attrs(
            await ptero.client.updateStartupVariable(server_id, key, value),
          ),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Settings ──────────────────────────────────────────────────────

  server.tool(
    "rename_server",
    "Rename a game server",
    {
      server_id: z.string().describe("Server identifier"),
      name: z.string().describe("New server name"),
      description: z.string().optional(),
    },
    async ({ server_id, name, description }) => {
      try {
        await ptero.client.renameServer(server_id, name, description);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "reinstall_server",
    "Reinstall a game server (resets to egg defaults)",
    { server_id: z.string().describe("Server identifier") },
    async ({ server_id }) => {
      try {
        await ptero.client.reinstallServer(server_id);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "set_docker_image",
    "Change the Docker image for a game server",
    {
      server_id: z.string().describe("Server identifier"),
      docker_image: z.string().describe("Docker image, e.g. ghcr.io/pterodactyl/yolks:java_17"),
    },
    async ({ server_id, docker_image }) => {
      try {
        await ptero.client.setDockerImage(server_id, docker_image);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );

  // ─── Account ───────────────────────────────────────────────────────

  server.tool(
    "get_account",
    "Get the authenticated user's account info",
    {},
    async () => {
      try {
        return json(attrs(await ptero.client.getAccount()));
      } catch (e) {
        return error(e);
      }
    },
  );

  // Account API keys outlive MCP peer revocation and can delete the key this
  // MCP itself uses, so they are operator opt-in only.
  if (process.env.MCP_ALLOW_ACCOUNT_API_KEYS === "true") {
  server.tool(
    "list_api_keys",
    "List API keys for the authenticated account",
    {},
    async () => {
      try {
        return json(attrsList(await ptero.client.listApiKeys()));
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "create_api_key",
    "Create a new client API key",
    {
      description: z.string(),
      allowed_ips: z.array(z.string()).optional(),
    },
    async ({ description, allowed_ips }) => {
      try {
        return json(
          await ptero.client.createApiKey(description, allowed_ips),
        );
      } catch (e) {
        return error(e);
      }
    },
  );

  server.tool(
    "delete_api_key",
    "Delete a client API key",
    { identifier: z.string().describe("API key identifier") },
    async ({ identifier }) => {
      try {
        await ptero.client.deleteApiKey(identifier);
        return json({ success: true });
      } catch (e) {
        return error(e);
      }
    },
  );
  }
}
