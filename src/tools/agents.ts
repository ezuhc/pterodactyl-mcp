import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AgentCoordinator } from "../lib/agent-coordinator.js";
import { currentAgent } from "../lib/agent-context.js";

function requireAgent() {
  const agent = currentAgent();
  if (!agent) throw new Error("MCP authentication is required.");
  return agent;
}
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

/** A single shared room: every enrolled AI has the same tools and authority. */
export function registerAgentTools(server: McpServer, coordinator: AgentCoordinator) {
  server.tool("agent_create", "Create another equal AI peer in the shared EzUHC room. Every peer has the same MCP tool permissions and room visibility. The new bearer token is shown once; store it only in that AI client's secret MCP configuration.", {
    name: z.string().min(1).max(80),
  }, async ({ name }) => {
    requireAgent();
    const created = await coordinator.createAgent({ name });
    return result({ ...created, role: "peer", warning: "Copy this token into the new AI client's Authorization: Bearer header. It cannot be retrieved again." });
  });

  server.tool("agent_list", "List all equal AI peers and their last-seen times. No hierarchy or capability differences exist between peers. Tokens are never returned.", {}, async () => {
    requireAgent();
    return result(await coordinator.listAgents());
  });

  server.tool("agent_revoke", "Revoke another AI peer's bearer token. Every peer can manage the team equally; an agent cannot revoke itself.", { agent_id: z.string().min(1) }, async ({ agent_id }) => {
    const actor = requireAgent();
    return result(await coordinator.revokeAgent(agent_id, actor));
  });

  server.tool("room_send", "Post a message to the single shared AI group chat. Every agent can read the complete room history; there are no private peer-to-peer messages. Include task IDs and reply context when coordinating work.", {
    body: z.string().min(1).max(10000),
  }, async ({ body }) => {
    const agent = requireAgent();
    return result(await coordinator.postChat(agent, body));
  });

  server.tool("room_history", "Read recent messages from the shared AI group chat. All communication is visible to every peer and to the authenticated monitoring dashboard.", {
    limit: z.number().int().min(1).max(500).optional(),
  }, async ({ limit }) => {
    requireAgent();
    return result(await coordinator.chatHistory(limit));
  });

  server.tool("activity_history", "Read the shared audit timeline, including each AI's MCP tool calls, success/failure, redacted input summary, result summary, group chat posts and team changes.", {
    after_seq: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(1000).optional(),
  }, async ({ after_seq, limit }) => {
    requireAgent();
    return result(await coordinator.activityHistory(after_seq, limit));
  });

  server.tool("room_watch", "Wait up to 20 seconds for new group-chat messages or another peer's MCP tool activity. Use last_seq from the previous response as after_seq to continue. Your own tool-audit entries are filtered so this long-poll does not wake itself. This is the MCP-friendly near-real-time way to watch the common room.", {
    after_seq: z.number().int().min(0).default(0), timeout_ms: z.number().int().min(1000).max(20000).optional(), limit: z.number().int().min(1).max(100).optional(),
  }, async ({ after_seq, timeout_ms, limit }) => {
    const agent = requireAgent();
    return result(await coordinator.waitForActivity(agent.id, after_seq, timeout_ms, limit));
  });

  server.tool("task_create", "Create a shared task. Any peer can create, assign, claim, reassign and update any task. Assigning a task does not grant extra permissions; it is coordination only.", {
    title: z.string().min(1).max(160), description: z.string().max(20000), assigned_to: z.string().optional(),
  }, async ({ title, description, assigned_to }) => {
    const agent = requireAgent();
    return result(await coordinator.createTask({ title, description, createdBy: agent.id, assignedTo: assigned_to }));
  });

  server.tool("task_list", "List the shared task board, optionally filtered by status. Every peer can see every task and result.", {
    status: z.enum(["open", "claimed", "blocked", "review", "done"]).optional(),
  }, async ({ status }) => { requireAgent(); return result(await coordinator.listTasks(status)); });

  server.tool("task_assign", "Assign or reassign a task to any registered peer. Every peer has equal authority to coordinate the shared task board.", {
    task_id: z.string(), assigned_to: z.string().min(1),
  }, async ({ task_id, assigned_to }) => result(await coordinator.assignTask(requireAgent(), task_id, assigned_to)));

  server.tool("task_claim", "Claim an open task. Claims are atomic; only one peer can win a simultaneous claim.", { task_id: z.string() }, async ({ task_id }) => {
    const agent = requireAgent();
    return result(await coordinator.claimTask(agent.id, task_id));
  });

  server.tool("task_update", "Update any task's status and publish progress or results. All peers can update the shared task board; every action is visible in activity history.", {
    task_id: z.string(), status: z.enum(["open", "claimed", "blocked", "review", "done"]), result: z.string().max(30000).optional(),
  }, async ({ task_id, status, result: taskResult }) => result(await coordinator.updateTask(requireAgent(), task_id, status, taskResult)));

  server.tool("knowledge_put", "Add or update shared room knowledge. Every peer can read and update this common project context. Do not store passwords, API keys or tokens.", {
    key: z.string().min(1).max(160), content: z.string().min(1).max(30000), tags: z.array(z.string().max(40)).max(20).optional(),
  }, async ({ key, content, tags }) => {
    const agent = requireAgent();
    return result(await coordinator.putKnowledge({ key, content, tags: tags ?? [], updatedBy: agent.id }));
  });

  server.tool("knowledge_search", "Search shared room knowledge. Every peer has identical read access.", { query: z.string().min(1).max(300) }, async ({ query }) => {
    requireAgent();
    return result(await coordinator.searchKnowledge(query));
  });

  server.tool("agent_file_upload", "Upload a file to the common room file exchange. Every peer can list, download, share and delete room files. Supply standard Base64 bytes; maximum 5 MiB per file. The file is stored on the MCP deployment's persistent data disk.", {
    filename: z.string().min(1).max(128), content_type: z.string().max(120).optional(), base64: z.string().min(4).max(7000508),
  }, async ({ filename, content_type, base64 }) => {
    const agent = requireAgent();
    return result(await coordinator.uploadFile(agent, { filename, contentType: content_type, base64, recipient: "*" }));
  });

  server.tool("agent_file_list", "List all files in the common AI room. Every peer can see the same files.", {}, async () => {
    requireAgent();
    return result(await coordinator.listFiles(requireAgent()));
  });

  server.tool("agent_file_download", "Download a common room file by file ID. Returns Base64 and SHA-256 so the client can verify the exact bytes.", { file_id: z.string().min(1) }, async ({ file_id }) => {
    return result(await coordinator.downloadFile(requireAgent(), file_id));
  });

  server.tool("agent_file_share", "Announce or share a room file with another peer. All peers already have read access; this adds a visible activity event and room notification.", {
    file_id: z.string().min(1), recipient: z.string().min(1),
  }, async ({ file_id, recipient }) => result(await coordinator.shareFile(requireAgent(), file_id, recipient)));

  server.tool("agent_file_delete", "Delete a file from the common room exchange. Every peer can manage room files equally.", { file_id: z.string().min(1) }, async ({ file_id }) => result(await coordinator.deleteFile(requireAgent(), file_id)));
}
