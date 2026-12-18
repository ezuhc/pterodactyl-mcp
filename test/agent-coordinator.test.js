import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentCoordinator } from "../dist/lib/agent-coordinator.js";

test("agent coordinator persists identities, private messages, tasks and shared knowledge", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ezuhc-coordinator-"));
  const oldDir = process.env.COORDINATOR_DATA_DIR;
  const oldToken = process.env.MCP_BOOTSTRAP_TOKEN;
  process.env.COORDINATOR_DATA_DIR = dir;
  process.env.MCP_BOOTSTRAP_TOKEN = "owner-test-secret-0123456789abcdef0123456789";
  try {
    const first = new AgentCoordinator();
    const worker = await first.createAgent({ name: "Build Worker", role: "worker" });
    const manager = await first.createAgent({ name: "Project Manager", role: "manager" });
    assert.equal((await first.authenticate(worker.token))?.id, worker.agent.id);
    assert.equal((await first.authenticate("wrong-token")), undefined);
    await first.sendMessage(manager.agent.id, worker.agent.id, "Compile task", "Please inspect the plugin build.");
    const task = await first.createTask({ title: "Compile plugin", description: "Build and report errors", createdBy: manager.agent.id, assignedTo: worker.agent.id });
    await first.putKnowledge({ key: "java-version", content: "Use the repository's configured Java target.", tags: ["build"], updatedBy: manager.agent.id });

    const restarted = new AgentCoordinator();
    assert.equal((await restarted.authenticate(worker.token))?.id, worker.agent.id);
    const workerInbox = await restarted.inbox(worker.agent.id);
    assert.equal(workerInbox.length, 2);
    assert.ok(workerInbox.some((message) => message.subject === "Compile task"));
    assert.ok(workerInbox.some((message) => message.subject.startsWith("Task assigned:")));
    const claimed = await restarted.claimTask(worker.agent.id, task.id);
    assert.equal(claimed.status, "claimed");
    await restarted.updateTask(worker.agent, task.id, "review", "Build completed; manager review requested.");
    assert.equal((await restarted.listTasks("review")).length, 1);
    assert.equal((await restarted.searchKnowledge("java build"))[0].key, "java-version");
    const bulk = await Promise.all(Array.from({ length: 40 }, (_, i) => restarted.createTask({ title: `Parallel task ${i}`, description: "Concurrency check", createdBy: manager.agent.id })));
    assert.equal(new Set(bulk.map((item) => item.id)).size, 40);
    assert.equal((await restarted.listTasks()).length, 41);
    await restarted.revokeAgent(worker.agent.id, { id: "owner", name: "Owner", role: "owner" });
    assert.equal(await restarted.authenticate(worker.token), undefined);
  } finally {
    if (oldDir === undefined) delete process.env.COORDINATOR_DATA_DIR; else process.env.COORDINATOR_DATA_DIR = oldDir;
    if (oldToken === undefined) delete process.env.MCP_BOOTSTRAP_TOKEN; else process.env.MCP_BOOTSTRAP_TOKEN = oldToken;
    await rm(dir, { recursive: true, force: true });
  }
});
