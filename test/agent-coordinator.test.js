import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { AgentCoordinator } from "../dist/lib/agent-coordinator.js";

const OWNER_TOKEN = "owner-test-secret-0123456789abcdef0123456789";
async function withCoordinator(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ezuhc-coordinator-"));
  const oldDir = process.env.COORDINATOR_DATA_DIR;
  const oldToken = process.env.MCP_BOOTSTRAP_TOKEN;
  process.env.COORDINATOR_DATA_DIR = dir;
  process.env.MCP_BOOTSTRAP_TOKEN = OWNER_TOKEN;
  try { await fn(new AgentCoordinator(), dir); }
  finally {
    if (oldDir === undefined) delete process.env.COORDINATOR_DATA_DIR; else process.env.COORDINATOR_DATA_DIR = oldDir;
    if (oldToken === undefined) delete process.env.MCP_BOOTSTRAP_TOKEN; else process.env.MCP_BOOTSTRAP_TOKEN = oldToken;
    await rm(dir, { recursive: true, force: true });
  }
}

test("room transcript and audit activity persist and stream to every peer", async () => {
  await withCoordinator(async (coordinator) => {
    const a = await coordinator.createAgent({ name: "Model Alpha" });
    const b = await coordinator.createAgent({ name: "Model Beta" });
    assert.equal(a.agent.role, "peer");
    assert.equal(b.agent.role, "peer");
    assert.equal((await coordinator.authenticate(a.token))?.role, "peer");
    assert.equal((await coordinator.authenticate("bad-token")), undefined);

    const liveEvents = [];
    const subscription = await coordinator.subscribeEvents((event) => liveEvents.push(event), 0);
    const first = await coordinator.postChat(a.agent, "I found a configuration issue. Can you verify it?");
    const second = await coordinator.postChat(b.agent, "Confirmed. I will prepare a safe fix and report back.");
    assert.equal((await coordinator.chatHistory()).length, 2);
    assert.equal((await coordinator.chatHistory()).map((message) => message.senderName).join(","), "Model Alpha,Model Beta");
    assert.ok(liveEvents.some((event) => event.chatMessage?.id === first.id));
    assert.ok(liveEvents.some((event) => event.chatMessage?.id === second.id));

    await coordinator.recordActivity(a.agent, { type: "tool_started", tool: "read_file", status: "running", summary: "config.yml" });
    await coordinator.recordActivity(a.agent, { type: "tool_succeeded", tool: "read_file", status: "success", summary: "Read 1 file" });
    const activity = await coordinator.activityHistory();
    assert.ok(activity.some((event) => event.tool === "read_file" && event.status === "success"));
    assert.ok(activity.some((event) => event.type === "chat_message"));
    subscription.unsubscribe();

    const lastSeq = (await coordinator.dashboardSnapshot()).lastEventSeq;
    const watch = coordinator.waitForActivity(b.agent.id, lastSeq, 5000, 10);
    await coordinator.postChat(a.agent, "Near-real-time watch signal");
    const watched = await watch;
    assert.equal(watched.reset_required, false);
    assert.ok(watched.events.some((event) => event.chatMessage?.body === "Near-real-time watch signal"));

    const restarted = new AgentCoordinator();
    assert.deepEqual((await restarted.chatHistory()).map((message) => message.id), [first.id, second.id, (await coordinator.chatHistory()).at(-1).id]);
    assert.ok((await restarted.activityHistory()).some((event) => event.tool === "read_file"));
  });
});

test("all peers have equal task-board authority and same group knowledge", async () => {
  await withCoordinator(async (coordinator) => {
    const a = (await coordinator.createAgent({ name: "Peer A" })).agent;
    const b = (await coordinator.createAgent({ name: "Peer B" })).agent;
    const task = await coordinator.createTask({ title: "Review plugin", description: "Inspect and report", createdBy: a.id, assignedTo: b.id });
    assert.equal((await coordinator.listTasks())[0].id, task.id);
    await coordinator.claimTask(b.id, task.id);
    await coordinator.updateTask(a, task.id, "review", "A different peer can update any task.");
    assert.equal((await coordinator.listTasks("review"))[0].result, "A different peer can update any task.");
    await coordinator.assignTask(b, task.id, a.id);
    assert.equal((await coordinator.listTasks())[0].assignedTo, a.id);
    await coordinator.putKnowledge({ key: "architecture", content: "All AIs share this context.", tags: ["room"], updatedBy: b.id });
    assert.equal((await coordinator.searchKnowledge("all AIs"))[0].updatedBy, b.id);
  });
});

test("legacy version-one private messages migrate into the visible room transcript", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ezuhc-migrate-"));
  const oldDir = process.env.COORDINATOR_DATA_DIR;
  const oldToken = process.env.MCP_BOOTSTRAP_TOKEN;
  process.env.COORDINATOR_DATA_DIR = dir;
  process.env.MCP_BOOTSTRAP_TOKEN = OWNER_TOKEN;
  const peerToken = "ezm_legacy-peer-token-1234567890";
  try {
    await writeFile(join(dir, "agent-coordinator.json"), JSON.stringify({
      version: 1,
      agents: [{ id: "agent_old", name: "Old Manager", role: "manager", tokenHash: createHash("sha256").update(peerToken).digest("hex"), createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() }],
      messages: [{ id: "msg_old", from: "agent_old", to: "owner", subject: "Old direct message", body: "This is now visible to all peers.", createdAt: "2026-12-01T10:00:00.000Z", readBy: [] }],
      tasks: [], knowledge: [],
    }));
    const coordinator = new AgentCoordinator();
    assert.equal((await coordinator.authenticate(peerToken))?.role, "peer");
    assert.equal((await coordinator.listAgents())[0].role, "peer");
    const chat = await coordinator.chatHistory();
    assert.equal(chat.length, 1);
    assert.match(chat[0].body, /Old direct message/);
    assert.match(chat[0].body, /Originally sent directly/);
    const persisted = JSON.parse(await readFile(join(dir, "agent-coordinator.json"), "utf8"));
    assert.equal(persisted.version, 3);
    assert.equal(persisted.chat.length, 1);
  } finally {
    if (oldDir === undefined) delete process.env.COORDINATOR_DATA_DIR; else process.env.COORDINATOR_DATA_DIR = oldDir;
    if (oldToken === undefined) delete process.env.MCP_BOOTSTRAP_TOKEN; else process.env.MCP_BOOTSTRAP_TOKEN = oldToken;
    await rm(dir, { recursive: true, force: true });
  }
});

test("peer lifecycle is symmetric and revoked identities immediately lose access", async () => {
  await withCoordinator(async (coordinator) => {
    const a = await coordinator.createAgent({ name: "Peer A" });
    const b = await coordinator.createAgent({ name: "Peer B" });
    assert.deepEqual(await coordinator.revokeAgent(b.agent.id, a.agent), { success: true, revoked_agent_id: b.agent.id });
    assert.equal(await coordinator.authenticate(b.token), undefined);
    await assert.rejects(() => coordinator.revokeAgent(a.agent.id, a.agent), /cannot revoke its own/);
  });
});
