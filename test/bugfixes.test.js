import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seg } from "../dist/lib/pterodactyl.js";
import { budgetContext, contentDisposition, storedScope } from "../dist/command-center.js";
import { AgentCoordinator } from "../dist/lib/agent-coordinator.js";

test("panel path segments are encoded so IDs cannot traverse endpoints", () => {
  assert.equal(seg("../../account/api-keys/x"), "..%2F..%2Faccount%2Fapi-keys%2Fx");
  assert.equal(seg("abc123"), "abc123");
  assert.equal(seg(42), "42");
});

test("unknown stored access scope fails closed, never to full access", () => {
  assert.equal(storedScope("both"), "both");
  assert.equal(storedScope("pterodactyl"), "pterodactyl");
  assert.equal(storedScope(""), "command_center");
  assert.equal(storedScope(null), "command_center");
  assert.equal(storedScope("admin"), "command_center");
});

test("unicode filenames get an RFC 5987 content disposition", () => {
  const header = contentDisposition("प्लगइन रिपोर्ट.pdf");
  assert.match(header, /^attachment; filename="[^"]*"; filename\*=UTF-8''/);
  assert.ok(!/[^\x20-\x7e]/.test(header), "header must be pure ASCII");
});

test("provider context is budgeted newest-first with per-message caps", () => {
  const rows = [
    { body: "newest " + "x".repeat(5000) },
    { body: "middle" },
    { body: "oldest " + "y".repeat(5000) },
  ];
  const kept = budgetContext(rows, 100, 250);
  assert.ok(kept.length >= 2);
  assert.equal(kept.at(-1).body.startsWith("newest"), true);
  assert.ok(kept.every((row) => row.body.length <= 120));
  assert.ok(kept.reduce((sum, row) => sum + row.body.length, 0) <= 370);
});

test("dashboard is the clean AI-chat layout", async () => {
  const html = await readFile(new URL("../public/command-center.html", import.meta.url), "utf8");
  // AI chat + worker jobs are the main feed; settings are collapsed
  assert.match(html, /id="feed"/);
  assert.match(html, /snapshot\.jobs/);
  assert.match(html, /Wake an AI/);
  assert.match(html, /<details class="settings">/);
  // dropped panels stay dropped
  assert.doesNotMatch(html, /id="(taskList|reportList|fileList|activityList)"/);
  // rendered content is escaped via textContent, never innerHTML
  assert.doesNotMatch(html, /\.innerHTML\s*=/);
  // feed is job cards only: no raw message cards rendered
  assert.doesNotMatch(html, /snapshot\.messages/);
  assert.doesNotMatch(html, /"msg( |")/);
  assert.match(html, /Prompt & result/);
});

async function withCoordinator(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ezuhc-bugfix-"));
  const oldDir = process.env.COORDINATOR_DATA_DIR;
  const oldToken = process.env.MCP_BOOTSTRAP_TOKEN;
  process.env.COORDINATOR_DATA_DIR = dir;
  process.env.MCP_BOOTSTRAP_TOKEN = "owner-test-secret-0123456789abcdef0123456789";
  try {
    await fn(new AgentCoordinator());
  } finally {
    if (oldDir === undefined) delete process.env.COORDINATOR_DATA_DIR; else process.env.COORDINATOR_DATA_DIR = oldDir;
    if (oldToken === undefined) delete process.env.MCP_BOOTSTRAP_TOKEN; else process.env.MCP_BOOTSTRAP_TOKEN = oldToken;
    await rm(dir, { recursive: true, force: true });
  }
}

test("activity paging returns the next page, not the newest", async () => {
  await withCoordinator(async (coordinator) => {
    const owner = { id: "owner", name: "Owner", role: "owner" };
    for (let i = 0; i < 5; i++) await coordinator.postChat(owner, `message ${i}`);
    const all = await coordinator.activityHistory(0, 100);
    const firstSeq = all[0].seq;
    const page = await coordinator.activityHistory(firstSeq, 2);
    assert.equal(page.length, 2);
    assert.equal(page[0].seq, firstSeq + 1);
    assert.equal(page[1].seq, firstSeq + 2);
  });
});

test("room_watch with a future sequence asks for a reset instead of hanging", async () => {
  await withCoordinator(async (coordinator) => {
    const result = await coordinator.waitForActivity("owner", 999999, 1000, 10);
    assert.equal(result.reset_required, true);
    assert.ok(result.last_seq < 999999);
  });
});

test("assigning a task to * leaves it unassigned and claimable", async () => {
  await withCoordinator(async (coordinator) => {
    const created = await coordinator.createAgent({ name: "Peer One" });
    const task = await coordinator.createTask({
      title: "Do the thing",
      description: "",
      createdBy: "owner",
      assignedTo: "*",
    });
    assert.equal(task.assignedTo, undefined);
    const claimed = await coordinator.claimTask(created.agent.id, task.id);
    assert.equal(claimed.claimedBy, created.agent.id);
  });
});
