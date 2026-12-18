import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentCoordinator } from "../lib/agent-coordinator.js";
import { currentAgent, type AgentRole } from "../lib/agent-context.js";

function requireRole(roles: AgentRole[]) {
  const agent = currentAgent();
  if (!agent || !roles.includes(agent.role)) throw new Error(`This operation requires one of these roles: ${roles.join(", ")}.`);
  return agent;
}

export function registerAgentTools(server: McpServer, coordinator: AgentCoordinator) {
  server.tool("agent_create", "Owner only. Create a named AI agent and issue its unique bearer token. The token is shown only once; store it as a secret in that AI client's MCP connection.", {
    name: z.string().min(1).max(80), role: z.enum(["manager", "worker", "observer"]),
  }, async ({ name, role }) => {
    requireRole(["owner"]);
    const created = await coordinator.createAgent({ name, role });
    return { content: [{ type: "text" as const, text: JSON.stringify({ ...created, warning: "Save this token now. It cannot be retrieved later; revoke and recreate the agent if lost." }, null, 2) }] };
  });

  server.tool("agent_list", "List registered AI agents, roles and last-seen times. Tokens are never returned.", {}, async () => {
    requireRole(["owner", "manager"]);
    return { content: [{ type: "text" as const, text: JSON.stringify(await coordinator.listAgents(), null, 2) }] };
  });

  server.tool("agent_revoke", "Owner only. Revoke an AI agent's token immediately. The agent will no longer authenticate.", { agent_id: z.string() }, async ({ agent_id }) => {
    requireRole(["owner"]);
    return { content: [{ type: "text" as const, text: JSON.stringify(await coordinator.revokeAgent(agent_id)) }] };
  });

  server.tool("agent_message_send", "Send a message to another registered AI agent or broadcast to all agents using recipient='*'.", {
    recipient: z.string().min(1), subject: z.string().max(160).default(""), body: z.string().min(1).max(20000),
  }, async ({ recipient, subject, body }) => {
    const agent = currentAgent(); if (!agent) throw new Error("Agent identity is missing.");
    const result = await coordinator.sendMessage(agent.id, recipient, subject, body);
    return { content: [{ type: "text" as const, text: JSON.stringify({ success: true, ...result }) }] };
  });

  server.tool("agent_inbox", "Read unread messages addressed to this AI agent, including broadcasts.", {
    limit: z.number().int().min(1).max(100).optional(),
  }, async ({ limit }) => {
    const agent = currentAgent(); if (!agent) throw new Error("Agent identity is missing.");
    return { content: [{ type: "text" as const, text: JSON.stringify(await coordinator.inbox(agent.id, limit), null, 2) }] };
  });

  server.tool("agent_message_mark_read", "Mark a message addressed to this agent as read.", { message_id: z.string() }, async ({ message_id }) => {
    const agent = currentAgent(); if (!agent) throw new Error("Agent identity is missing.");
    return { content: [{ type: "text" as const, text: JSON.stringify(await coordinator.markRead(agent.id, message_id)) }] };
  });

  server.tool("task_create", "Create a shared task for the AI team. Optionally assign it to a specific agent ID.", {
    title: z.string().min(1).max(160), description: z.string().max(20000), assigned_to: z.string().optional(),
  }, async ({ title, description, assigned_to }) => {
    const agent = requireRole(["owner", "manager"]);
    return { content: [{ type: "text" as const, text: JSON.stringify(await coordinator.createTask({ title, description, createdBy: agent.id, assignedTo: assigned_to }), null, 2) }] };
  });

  server.tool("task_list", "List shared AI tasks, optionally filtered by status.", {
    status: z.enum(["open", "claimed", "blocked", "review", "done"]).optional(),
  }, async ({ status }) => ({ content: [{ type: "text" as const, text: JSON.stringify(await coordinator.listTasks(status), null, 2) }] }));

  server.tool("task_claim", "Claim an open task. A task assigned to another agent cannot be claimed.", { task_id: z.string() }, async ({ task_id }) => {
    const agent = requireRole(["owner", "manager", "worker"]);
    return { content: [{ type: "text" as const, text: JSON.stringify(await coordinator.claimTask(agent.id, task_id), null, 2) }] };
  });

  server.tool("task_update", "Update a claimed task status and publish progress or a result. Workers may update only tasks they claimed.", {
    task_id: z.string(), status: z.enum(["claimed", "blocked", "review", "done"]), result: z.string().max(30000).optional(),
  }, async ({ task_id, status, result }) => {
    const agent = requireRole(["owner", "manager", "worker"]);
    return { content: [{ type: "text" as const, text: JSON.stringify(await coordinator.updateTask(agent, task_id, status, result), null, 2) }] };
  });

  server.tool("knowledge_put", "Add or update shared project knowledge by stable key. Use for architecture decisions, plugin conventions, environment notes and verified server facts; never store credentials.", {
    key: z.string().min(1).max(160), content: z.string().min(1).max(30000), tags: z.array(z.string().max(40)).max(20).optional(),
  }, async ({ key, content, tags }) => {
    const agent = requireRole(["owner", "manager", "worker"]);
    return { content: [{ type: "text" as const, text: JSON.stringify(await coordinator.putKnowledge({ key, content, tags: tags ?? [], updatedBy: agent.id })) }] };
  });

  server.tool("knowledge_search", "Search the shared EzUHC project knowledge base using all query terms.", { query: z.string().min(1).max(300) }, async ({ query }) => ({ content: [{ type: "text" as const, text: JSON.stringify(await coordinator.searchKnowledge(query), null, 2) }] }));
}
