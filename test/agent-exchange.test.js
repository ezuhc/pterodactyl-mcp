import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCoordinator } from "../dist/lib/agent-coordinator.js";

const OWNER_TOKEN = "owner-test-secret-0123456789abcdef0123456789";
async function withCoordinator(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ezuhc-exchange-"));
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

async function createTeam(coordinator) {
  const manager = await coordinator.createAgent({ name: "Master AI", role: "manager" });
  const workerA = await coordinator.createAgent({ name: "Build Worker", role: "worker" });
  const workerB = await coordinator.createAgent({ name: "Review Worker", role: "worker" });
  const observer = await coordinator.createAgent({ name: "Audit Observer", role: "observer" });
  return { manager: manager.agent, workerA: workerA.agent, workerB: workerB.agent, observer: observer.agent };
}

const identity = (agent) => agent;

test("persistent file exchange enforces routing, role permissions, and end-to-end integrity", async () => {
  await withCoordinator(async (coordinator, dir) => {
    const team = await createTeam(coordinator);
    const bytes = Buffer.from(Array.from({ length: 256 * 1024 }, (_, i) => (i * 31 + 17) & 255));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const uploaded = await coordinator.uploadFile(identity(team.workerA), {
      filename: "build-artifact.zip", contentType: "application/zip", base64: bytes.toString("base64"), recipient: team.manager.id,
    });
    assert.equal(uploaded.sizeBytes, bytes.length);
    assert.equal(uploaded.sha256, digest);
    assert.equal((await coordinator.listFiles(team.workerA)).length, 1);
    assert.equal((await coordinator.listFiles(team.manager)).length, 1);
    assert.equal((await coordinator.listFiles(team.workerB)).length, 0);
    assert.equal((await coordinator.listFiles(team.observer)).length, 0);
    await assert.rejects(() => coordinator.downloadFile(team.workerB, uploaded.id), /access denied/);

    const managerInbox = await coordinator.inbox(team.manager.id);
    assert.ok(managerInbox.some((message) => message.body.includes(uploaded.id)));
    await coordinator.shareFile(team.manager, uploaded.id, team.workerB.id);
    const downloaded = await coordinator.downloadFile(team.workerB, uploaded.id);
    assert.equal(downloaded.sha256, digest);
    assert.deepEqual(Buffer.from(downloaded.base64, "base64"), bytes);
    await assert.rejects(() => coordinator.shareFile(team.workerA, uploaded.id, "*"), /Only the owner or a manager/);
    await assert.rejects(() => coordinator.uploadFile(team.workerA, { filename: "x.txt", base64: Buffer.from("x").toString("base64"), recipient: team.workerB.id }), /only to the owner or a manager/);
    await assert.rejects(() => coordinator.uploadFile(team.workerA, { filename: "x.txt", base64: Buffer.from("x").toString("base64"), recipient: "*" }), /cannot broadcast files/);
    await assert.rejects(() => coordinator.uploadFile(team.observer, { filename: "x.txt", base64: Buffer.from("x").toString("base64"), recipient: team.manager.id }), /Only owners, managers, and workers/);
    await assert.rejects(() => coordinator.uploadFile(team.workerA, { filename: "../escape.txt", base64: Buffer.from("x").toString("base64"), recipient: team.manager.id }), /Filename/);
    await assert.rejects(() => coordinator.uploadFile(team.workerA, { filename: "bad.txt", base64: "not base64", recipient: team.manager.id }), /valid standard Base64/);
    await assert.rejects(() => coordinator.sendMessage(team.workerA, "*", "Noise", "No broadcast"), /Only the owner and managers/);
    await assert.rejects(() => coordinator.sendMessage(team.observer, team.manager.id, "Nope", "Observer is read-only"), /Observers are read-only/);

    const owner = { id: "owner", name: "EzUHC Owner", role: "owner" };
    const broadcast = await coordinator.uploadFile(team.manager, {
      filename: "team-notes.txt", base64: Buffer.from("shared context").toString("base64"), recipient: "*",
    });
    assert.ok((await coordinator.downloadFile(team.observer, broadcast.id)).base64);
    assert.ok((await coordinator.downloadFile(owner, uploaded.id)).base64);
    const maximumFile = Buffer.alloc(5 * 1024 * 1024, 0xa5);
    const maximumUpload = await coordinator.uploadFile(team.manager, { filename: "max-size.bin", base64: maximumFile.toString("base64"), recipient: team.workerB.id });
    assert.equal(maximumUpload.sizeBytes, 5 * 1024 * 1024);
    await assert.rejects(() => coordinator.uploadFile(team.manager, { filename: "over-limit.bin", base64: Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64"), recipient: team.workerB.id }), /5 MiB/);
    const observerBroadcast = (await coordinator.inbox(team.observer.id)).find((message) => message.body.includes(broadcast.id));
    assert.ok(observerBroadcast);
    await coordinator.markRead(team.observer.id, observerBroadcast.id);
    const lateWorker = await coordinator.createAgent({ name: "Late Joiner", role: "worker" });
    assert.equal((await coordinator.inbox(lateWorker.agent.id)).some((message) => message.body.includes(broadcast.id)), false);
    assert.equal((await coordinator.listFiles(lateWorker.agent)).some((file) => file.id === broadcast.id), false);
    await assert.rejects(() => coordinator.downloadFile(lateWorker.agent, broadcast.id), /access denied/);

    const tampered = await coordinator.uploadFile(team.manager, { filename: "tamper.bin", base64: Buffer.from("original").toString("base64"), recipient: team.workerB.id });
    await writeFile(join(dir, "agent-files", `${tampered.id}.bin`), Buffer.from("modified"));
    await assert.rejects(() => coordinator.downloadFile(team.workerB, tampered.id), /integrity check failed/);

    const restart = new AgentCoordinator();
    const afterRestart = await restart.downloadFile(team.workerB, uploaded.id);
    assert.equal(afterRestart.sha256, digest);
    assert.deepEqual(Buffer.from(afterRestart.base64, "base64"), bytes);
    assert.equal((await readFile(join(dir, "agent-files", `${uploaded.id}.bin`))).length, bytes.length);

    await restart.deleteFile(team.manager, uploaded.id);
    await assert.rejects(() => restart.downloadFile(team.workerB, uploaded.id), /not found or access denied/);
    await restart.revokeAgent(team.workerB.id, team.manager);
    assert.equal((await restart.listFiles(team.workerB)).length, 0);
  });
});

test("task delegation and acknowledgements keep manager-worker communication closed-loop", async () => {
  await withCoordinator(async (coordinator) => {
    const team = await createTeam(coordinator);
    const task = await coordinator.createTask({ title: "Compile plugin", description: "Build and report", createdBy: team.manager.id, assignedTo: team.workerA.id });
    assert.ok((await coordinator.inbox(team.workerA.id)).some((message) => message.subject.startsWith("Task assigned:")));
    await coordinator.claimTask(team.workerA.id, task.id);
    assert.ok((await coordinator.inbox(team.manager.id)).some((message) => message.subject.startsWith("Task claimed:")));
    await coordinator.updateTask(team.workerA, task.id, "review", "Build passed; needs review.");
    const managerMessages = await coordinator.inbox(team.manager.id);
    const reviewNotice = managerMessages.find((message) => message.subject.startsWith("Task review:"));
    assert.ok(reviewNotice);
    await coordinator.markRead(team.manager.id, reviewNotice.id);
    assert.equal((await coordinator.inbox(team.manager.id)).some((message) => message.id === reviewNotice.id), false);
    await assert.rejects(() => coordinator.assignTask(team.workerA, task.id, team.workerB.id), /Only the owner or a manager/);
    await coordinator.assignTask(team.manager, task.id, team.workerB.id);
    assert.equal((await coordinator.listTasks()).find((item) => item.id === task.id).claimedBy, undefined);
    assert.ok((await coordinator.inbox(team.workerB.id)).some((message) => message.subject.startsWith("Task assigned:")));

    const raceTask = await coordinator.createTask({ title: "Single claimant", description: "Only one worker may claim this task", createdBy: team.manager.id });
    const claimAttempts = await Promise.allSettled([
      coordinator.claimTask(team.workerA.id, raceTask.id),
      coordinator.claimTask(team.workerB.id, raceTask.id),
    ]);
    assert.equal(claimAttempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
    assert.equal(claimAttempts.filter((attempt) => attempt.status === "rejected").length, 1);

    const managerOnly = await coordinator.createAgent({ name: "Second Manager", role: "manager" });
    await assert.rejects(() => coordinator.revokeAgent(managerOnly.agent.id, team.manager), /Managers may revoke workers and observers only/);
    const extraWorker = await coordinator.createAgent({ name: "Extra Worker", role: "worker" });
    assert.deepEqual(await coordinator.revokeAgent(extraWorker.agent.id, team.manager), { success: true, revoked_agent_id: extraWorker.agent.id });
  });
});

test("coordinator survives concurrent task, message, and file traffic without losing records", async () => {
  await withCoordinator(async (coordinator) => {
    const team = await createTeam(coordinator);
    const tasks = await Promise.all(Array.from({ length: 120 }, (_, i) => coordinator.createTask({
      title: `Stress task ${i}`, description: `Task payload ${i}`, createdBy: team.manager.id,
    })));
    assert.equal(new Set(tasks.map((task) => task.id)).size, 120);
    assert.equal((await coordinator.listTasks()).length, 120);

    const messages = await Promise.all(Array.from({ length: 160 }, (_, i) => coordinator.sendMessage(team.manager, team.workerA.id, `Stress ${i}`, `Message payload ${i}`)));
    assert.equal(messages.length, 160);
    const inbox = await coordinator.inbox(team.workerA.id, 100);
    assert.equal(inbox.length, 100);
    assert.equal(new Set(inbox.map((message) => message.id)).size, 100);
    for (const message of inbox) await coordinator.markRead(team.workerA.id, message.id);
    assert.equal((await coordinator.inbox(team.workerA.id, 100)).length, 60);

    const fileUploads = await Promise.all(Array.from({ length: 24 }, (_, i) => {
      const body = Buffer.alloc(48 * 1024, i + 1);
      return coordinator.uploadFile(team.manager, { filename: `stress-${i}.bin`, base64: body.toString("base64"), recipient: team.workerA.id });
    }));
    assert.equal(new Set(fileUploads.map((file) => file.id)).size, 24);
    assert.equal((await coordinator.listFiles(team.workerA)).length, 24);
    for (const item of fileUploads) {
      const received = await coordinator.downloadFile(team.workerA, item.id);
      assert.equal(createHash("sha256").update(Buffer.from(received.base64, "base64")).digest("hex"), item.sha256);
    }
  });
});

test("version-one coordinator data migrates without discarding existing records", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ezuhc-migrate-"));
  const oldDir = process.env.COORDINATOR_DATA_DIR;
  const oldToken = process.env.MCP_BOOTSTRAP_TOKEN;
  process.env.COORDINATOR_DATA_DIR = dir;
  process.env.MCP_BOOTSTRAP_TOKEN = OWNER_TOKEN;
  try {
    await writeFile(join(dir, "agent-coordinator.json"), JSON.stringify({ version: 1, agents: [], messages: [], tasks: [], knowledge: [] }));
    const coordinator = new AgentCoordinator();
    assert.deepEqual(await coordinator.listFiles({ id: "owner", name: "owner", role: "owner" }), []);
    const persisted = JSON.parse(await readFile(join(dir, "agent-coordinator.json"), "utf8"));
    assert.equal(persisted.version, 2);
    assert.deepEqual(persisted.files, []);
  } finally {
    if (oldDir === undefined) delete process.env.COORDINATOR_DATA_DIR; else process.env.COORDINATOR_DATA_DIR = oldDir;
    if (oldToken === undefined) delete process.env.MCP_BOOTSTRAP_TOKEN; else process.env.MCP_BOOTSTRAP_TOKEN = oldToken;
    await rm(dir, { recursive: true, force: true });
  }
});
