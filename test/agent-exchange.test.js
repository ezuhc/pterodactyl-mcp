import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCoordinator } from "../dist/lib/agent-coordinator.js";

const OWNER_TOKEN = "owner-test-secret-0123456789abcdef0123456789";
async function withCoordinator(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ezuhc-room-"));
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
async function peers(coordinator) {
  return Promise.all(["AI Alpha", "AI Beta", "AI Gamma"].map(async (name) => (await coordinator.createAgent({ name })).agent));
}

test("room file exchange is equally visible and integrity-checked for every peer", async () => {
  await withCoordinator(async (coordinator, dir) => {
    const [a,b,c] = await peers(coordinator);
    const bytes = Buffer.from(Array.from({ length: 256 * 1024 }, (_, i) => (i * 31 + 17) & 255));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const uploaded = await coordinator.uploadFile(a, { filename: "build-artifact.zip", contentType: "application/zip", base64: bytes.toString("base64"), recipient: "*" });
    for (const peer of [a,b,c]) {
      const listed = await coordinator.listFiles(peer);
      assert.ok(listed.some((file) => file.id === uploaded.id));
      const received = await coordinator.downloadFile(peer, uploaded.id);
      assert.equal(received.sha256, digest);
      assert.deepEqual(Buffer.from(received.base64, "base64"), bytes);
    }
    await coordinator.shareFile(b, uploaded.id, c.id);
    const maxFile = Buffer.alloc(5 * 1024 * 1024, 0xa5);
    const maximum = await coordinator.uploadFile(c, { filename: "max.bin", base64: maxFile.toString("base64"), recipient: "*" });
    assert.equal(maximum.sizeBytes, 5 * 1024 * 1024);
    await assert.rejects(() => coordinator.uploadFile(a, { filename: "too-large.bin", base64: Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64"), recipient: "*" }), /5 MiB/);
    await assert.rejects(() => coordinator.uploadFile(a, { filename: "../escape.txt", base64: Buffer.from("x").toString("base64"), recipient: "*" }), /Filename/);
    await assert.rejects(() => coordinator.uploadFile(a, { filename: "invalid.txt", base64: "not base64", recipient: "*" }), /valid standard Base64/);

    const tampered = await coordinator.uploadFile(b, { filename: "tamper.bin", base64: Buffer.from("original").toString("base64"), recipient: "*" });
    await writeFile(join(dir, "agent-files", `${tampered.id}.bin`), Buffer.from("modified"));
    await assert.rejects(() => coordinator.downloadFile(c, tampered.id), /integrity check failed/);

    const restarted = new AgentCoordinator();
    assert.equal((await restarted.downloadFile(c, uploaded.id)).sha256, digest);
    assert.equal((await readFile(join(dir, "agent-files", `${uploaded.id}.bin`))).length, bytes.length);
    await restarted.deleteFile(c, uploaded.id);
    await assert.rejects(() => restarted.downloadFile(a, uploaded.id), /not found or access denied/);
  });
});

test("single-room workload stays consistent under concurrent chat, tasks, tool events and transfers", async () => {
  await withCoordinator(async (coordinator) => {
    const [a,b,c] = await peers(coordinator);
    const live = [];
    const subscription = await coordinator.subscribeEvents((event) => live.push(event), 0);
    const chats = await Promise.all(Array.from({ length: 200 }, (_, i) => coordinator.postChat(i % 2 ? a : b, `Message ${i} from peer ${i % 2 ? "A" : "B"}`)));
    assert.equal(new Set(chats.map((m) => m.id)).size, 200);
    const room = await coordinator.chatHistory(500);
    assert.equal(room.length, 200);
    assert.equal(room.filter((m) => m.senderId === a.id).length, 100);
    assert.equal(room.filter((m) => m.senderId === b.id).length, 100);
    assert.ok(live.some((event) => event.chatMessage?.body === "Message 199 from peer A"));

    const tasks = await Promise.all(Array.from({ length: 120 }, (_, i) => coordinator.createTask({ title: `Shared task ${i}`, description: `Details ${i}`, createdBy: a.id })));
    assert.equal(new Set(tasks.map((task) => task.id)).size, 120);
    assert.equal((await coordinator.listTasks()).length, 120);

    const race = await coordinator.createTask({ title: "One winner", description: "Atomic claim", createdBy: c.id });
    const claims = await Promise.allSettled([coordinator.claimTask(a.id, race.id), coordinator.claimTask(b.id, race.id)]);
    assert.equal(claims.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(claims.filter((x) => x.status === "rejected").length, 1);

    await Promise.all(Array.from({ length: 150 }, (_, i) => coordinator.recordActivity(i % 2 ? a : b, { type: "tool_succeeded", tool: "get_server", status: "success", summary: `Result ${i}` })));
    assert.ok((await coordinator.activityHistory(0, 1000)).length >= 370);

    const transfers = await Promise.all(Array.from({ length: 24 }, (_, i) => {
      const content = Buffer.alloc(48 * 1024, i + 1);
      return coordinator.uploadFile(c, { filename: `parallel-${i}.bin`, base64: content.toString("base64"), recipient: "*" });
    }));
    assert.equal(new Set(transfers.map((file) => file.id)).size, 24);
    assert.equal((await coordinator.listFiles(a)).length, 24);
    for (const file of transfers) assert.equal((await coordinator.downloadFile(b, file.id)).sha256, file.sha256);
    subscription.unsubscribe();
  });
});

test("version-one data upgrades to the room schema without losing old messages or agent identities", async () => {
  await withCoordinator(async (coordinator, dir) => {
    const legacyToken = "ezm_old-role-agent-token-123456789";
    const agent = await coordinator.createAgent({ name: "Temporary" });
    await coordinator.revokeAgent(agent.agent.id, { id: "owner", name: "Dashboard Operator", role: "owner" });
    await writeFile(join(dir, "agent-coordinator.json"), JSON.stringify({
      version: 1,
      agents: [{ id: "agent_legacy", name: "Legacy Manager", role: "manager", tokenHash: createHash("sha256").update(legacyToken).digest("hex"), createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() }],
      messages: [{ id: "old_msg", from: "agent_legacy", to: "owner", subject: "Old DM", body: "now a room message", createdAt: "2026-12-01T10:00:00.000Z", readBy: [] }],
      tasks: [], knowledge: [], files: [],
    }));
    const migrated = new AgentCoordinator();
    assert.equal((await migrated.authenticate(legacyToken)).role, "peer");
    assert.equal((await migrated.listAgents())[0].role, "peer");
    assert.match((await migrated.chatHistory())[0].body, /now a room message/);
    assert.equal(JSON.parse(await readFile(join(dir, "agent-coordinator.json"), "utf8")).version, 3);
  });
});
