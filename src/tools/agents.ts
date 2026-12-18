import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentCoordinator } from "../lib/agent-coordinator.js";
import { currentAgent, type AgentRole } from "../lib/agent-context.js";

function requireRole(roles: AgentRole[]) {
  const agent = currentAgent();
  if (!agent || !roles.includes(agent.role)) throw new Error(`This operation requires one of these roles: ${roles.join(", ")}.`);
  return agent;
}
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

export function registerAgentTools(server: McpServer, coordinator: AgentCoordinator) {
  server.tool("agent_create", "Owner or manager. Create a named AI agent and issue its unique bearer token. Managers may create workers and observers only; only the owner may create another manager. The token is shown once; save it as a secret in that AI client's MCP connection.", {
    name: z.string().min(1).max(80), role: z.enum(["manager", "worker", "observer"]),
  }, async ({ name, role }) => {
    const actor = requireRole(["owner", "manager"]);
    if (actor.role === "manager" && role === "manager") throw new Error("Managers may create workers and observers only. Only the owner can create another manager.");
    const created = await coordinator.createAgent({ name, role });
    return result({ ...created, warning: "Save this token now. It cannot be retrieved later; revoke and recreate the agent if lost." });
  });

  server.tool("agent_list", "List registered AI agents, roles and last-seen times. Tokens are never returned.", {}, async () => {
    requireRole(["owner", "manager"]);
    return result(await coordinator.listAgents());
  });

  server.tool("agent_revoke", "Owner or manager. Revoke an AI agent immediately. Managers can revoke workers and observers only; only the owner can revoke another manager.", { agent_id: z.string() }, async ({ agent_id }) => {
    const actor = requireRole(["owner", "manager"]);
    return result(await coordinator.revokeAgent(agent_id, actor));
  });

  server.tool("agent_message_send", "Send a direct message to any registered AI agent, or broadcast with recipient='*'. Workers may send direct messages but only owners and managers may broadcast. Messages remain queued until each recipient marks them read. The tool returns the message ID for tracking.", {
    recipient: z.string().min(1), subject: z.string().max(160).default(""), body: z.string().min(1).max(20000),
  }, async ({ recipient, subject, body }) => {
    const agent = requireRole(["owner", "manager", "worker"]);
    return result({ success: true, ...await coordinator.sendMessage(agent, recipient, subject, body) });
  });

  server.tool("agent_inbox", "Read unread messages addressed to this AI agent, including broadcasts. Messages are delivered at least once until explicitly acknowledged with agent_message_mark_read.", {
    limit: z.number().int().min(1).max(100).optional(),
  }, async ({ limit }) => {
    const agent = requireRole(["owner", "manager", "worker", "observer"]);
    return result(await coordinator.inbox(agent.id, limit));
  });

  server.tool("agent_team_inbox", "Manager and owner only. Audit recent team messages across agents, including direct messages, task notifications and file-transfer notices.", {
    limit: z.number().int().min(1).max(200).optional(),
  }, async ({ limit }) => {
    requireRole(["owner", "manager"]);
    return result(await coordinator.teamInbox(limit));
  });

  server.tool("agent_message_mark_read", "Acknowledge a message addressed to this agent so it is removed from the unread inbox. This acknowledgement does not delete the shared message history.", { message_id: z.string() }, async ({ message_id }) => {
    const agent = requireRole(["owner", "manager", "worker", "observer"]);
    return result(await coordinator.markRead(agent.id, message_id));
  });

  server.tool("task_create", "Owner or manager. Create a shared AI task and optionally assign it to a specific agent ID. Assignment automatically notifies the recipient.", {
    title: z.string().min(1).max(160), description: z.string().max(20000), assigned_to: z.string().optional(),
  }, async ({ title, description, assigned_to }) => {
    const agent = requireRole(["owner", "manager"]);
    return result(await coordinator.createTask({ title, description, createdBy: agent.id, assignedTo: assigned_to }));
  });

  server.tool("task_list", "List shared AI tasks, optionally filtered by status. Visible to every agent, including observers.", {
    status: z.enum(["open", "claimed", "blocked", "review", "done"]).optional(),
  }, async ({ status }) => result(await coordinator.listTasks(status)));

  server.tool("task_assign", "Owner or manager. Assign or reassign an unfinished task to an agent. Reassignment clears the old claim and automatically notifies the new assignee.", {
    task_id: z.string(), assigned_to: z.string().min(1),
  }, async ({ task_id, assigned_to }) => {
    const agent = requireRole(["owner", "manager"]);
    return result(await coordinator.assignTask(agent, task_id, assigned_to));
  });

  server.tool("task_claim", "Claim an open task. A task assigned to another agent cannot be claimed. The task creator is automatically notified when it is claimed.", { task_id: z.string() }, async ({ task_id }) => {
    const agent = requireRole(["owner", "manager", "worker"]);
    return result(await coordinator.claimTask(agent.id, task_id));
  });

  server.tool("task_update", "Update a claimed task status and publish progress or a result. Workers may update only tasks they claimed. Blocked, review and done updates automatically notify the task creator.", {
    task_id: z.string(), status: z.enum(["claimed", "blocked", "review", "done"]), result: z.string().max(30000).optional(),
  }, async ({ task_id, status, result: taskResult }) => {
    const agent = requireRole(["owner", "manager", "worker"]);
    return result(await coordinator.updateTask(agent, task_id, status, taskResult));
  });

  server.tool("knowledge_put", "Add or update shared project knowledge by stable key. Use for architecture decisions, plugin conventions, environment notes and verified server facts; never store credentials.", {
    key: z.string().min(1).max(160), content: z.string().min(1).max(30000), tags: z.array(z.string().max(40)).max(20).optional(),
  }, async ({ key, content, tags }) => {
    const agent = requireRole(["owner", "manager"]);
    return result(await coordinator.putKnowledge({ key, content, tags: tags ?? [], updatedBy: agent.id }));
  });

  server.tool("knowledge_search", "Search the shared EzUHC project knowledge base using all query terms. Visible to every agent, including observers.", { query: z.string().min(1).max(300) }, async ({ query }) => result(await coordinator.searchKnowledge(query)));

  server.tool("agent_file_upload", "Upload a file into the shared, persistent agent exchange. Supply standard Base64 file bytes and a recipient agent ID, 'owner', or '*' (broadcast). Maximum 5 MiB per file. Workers can send only to the owner or a manager; managers can forward files to any agent or broadcast. The recipient receives an inbox notification.", {
    filename: z.string().min(1).max(128), content_type: z.string().max(120).optional(), base64: z.string().min(4).max(7000508), recipient: z.string().min(1),
  }, async ({ filename, content_type, base64, recipient }) => {
    const agent = requireRole(["owner", "manager", "worker"]);
    return result(await coordinator.uploadFile(agent, { filename, contentType: content_type, base64, recipient }));
  });

  server.tool("agent_file_list", "List files this agent can access. Owners and managers can see all exchanged files; workers and observers see files they uploaded or that were explicitly shared with them.", {}, async () => {
    const agent = requireRole(["owner", "manager", "worker", "observer"]);
    return result(await coordinator.listFiles(agent));
  });

  server.tool("agent_file_download", "Download a shared file by file ID. Returns standard Base64 plus SHA-256 metadata so the receiving AI client can reconstruct and verify the exact bytes. Access is checked for every download.", { file_id: z.string().min(1) }, async ({ file_id }) => {
    const agent = requireRole(["owner", "manager", "worker", "observer"]);
    return result(await coordinator.downloadFile(agent, file_id));
  });

  server.tool("agent_file_share", "Manager or owner only. Forward an existing file to another agent by ID or broadcast it with recipient='*'. Sharing triggers a notification and does not duplicate the stored bytes.", {
    file_id: z.string().min(1), recipient: z.string().min(1),
  }, async ({ file_id, recipient }) => {
    const agent = requireRole(["owner", "manager"]);
    return result(await coordinator.shareFile(agent, file_id, recipient));
  });

  server.tool("agent_file_delete", "Manager or owner only. Delete an exchanged file from shared storage. This does not affect files already downloaded by an AI client.", { file_id: z.string().min(1) }, async ({ file_id }) => {
    const agent = requireRole(["owner", "manager"]);
    return result(await coordinator.deleteFile(agent, file_id));
  });
}
