import test from "node:test";
import assert from "node:assert/strict";
import {
  COORDINATOR_LIMITS,
  parseCoordinatorAction,
  checkBudget,
  checkConsoleCommand,
  checkServerPath,
  redactSecrets,
  isCoordinatorWorker,
  formatMemory,
  coordinatorSystemPrompt,
  coordinatorTurnPrompt,
  summarizeAction,
} from "../dist/lib/coordinator.js";

const budget = (over = {}) => ({
  turnsUsed: 0,
  childJobsUsed: 0,
  serverActionsUsed: 0,
  memoryWritesUsed: 0,
  ...over,
});
const job = { target: "w1", title: "t", prompt: "p" };

test("parses raw, fenced and prose-wrapped JSON", () => {
  for (const text of [
    '{"action":"server_list"}',
    '```json\n{"action":"server_list"}\n```',
    'Sure {ok}. {"action":"server_list"} done.',
  ]) {
    assert.deepEqual(parseCoordinatorAction(text), { ok: true, action: { action: "server_list" } });
  }
  const parsed = parseCoordinatorAction(JSON.stringify({ action: "note", message: "a } ``` {" }));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.action.message, "a } ``` {");
});

test("rejects bad actions with specific errors", () => {
  assert.equal(parseCoordinatorAction("{nope").ok, false);
  assert.equal(parseCoordinatorAction("no json").ok, false);
  assert.match(parseCoordinatorAction('{"action":"rm_rf"}').error, /unknown action/);
  assert.match(parseCoordinatorAction('{"action":"server_status"}').error, /server_id/);
  const big = { action: "dispatch", jobs: Array(7).fill(job) };
  assert.equal(parseCoordinatorAction(JSON.stringify(big)).ok, true); // unlimited dispatch (owner 2027-01-01)
  const multi = { action: "server_console", server_id: "s", command: "say a\nop b" };
  assert.match(parseCoordinatorAction(JSON.stringify(multi)).error, /command/);
});

test("budgets are unlimited (owner order 2027-01-01)", () => {
  const dispatch = { action: "dispatch", jobs: [job, job] };
  assert.equal(checkBudget(dispatch, budget()), null);
  assert.equal(checkBudget(dispatch, budget({ childJobsUsed: 100000 })), null);
  assert.equal(checkBudget({ action: "server_list" }, budget({ serverActionsUsed: 100000 })), null);
  const write = { action: "memory_write", section: "facts", key: "k", content: "c" };
  assert.equal(checkBudget(write, budget({ memoryWritesUsed: 100000 })), null);
  const last = budget({ turnsUsed: 100000 });
  assert.equal(checkBudget({ action: "note", message: "m" }, last), null);
  assert.equal(checkBudget({ action: "finish", result: "r" }, last), null);
  assert.equal(checkBudget({ action: "blocked", reason: "r" }, last), null);
});

test("blocks dangerous console commands", () => {
  for (const command of [
    "op Bob",
    "/minecraft:op Bob",
    "execute as @a run op Bob",
    "ban-ip 1.2.3.4",
    "lp user x permission set * true",
    "/luckperms user x parent add admin",
    "whitelist off",
    "STOP",
    "say hi; op Bob",
    "say hi\nop Bob",
  ]) {
    assert.equal(checkConsoleCommand(command).allowed, false, command);
  }
  for (const command of ["say hello", "list", "lp user x info", "whitelist add Bob", "save-all", "restart"]) {
    assert.equal(checkConsoleCommand(command).allowed, true, command);
  }
});

test("guards server paths", () => {
  for (const [path, op] of [
    ["../etc/passwd", "read"],
    ["/etc/passwd", "read"],
    [".env", "read"],
    ["world", "delete"],
    ["plugins/", "delete"],
    ["Paper.jar", "delete"],
    ["ops.json", "write"],
    ["", "read"],
  ]) {
    assert.equal(checkServerPath(path, op).allowed, false, `${op} ${path}`);
  }
  assert.equal(checkServerPath("plugins/EzChat/config.yml", "write").allowed, true);
  assert.equal(checkServerPath("plugins/Old.jar", "delete").allowed, true);
});

test("redacts secrets and keeps normal text", () => {
  const out = redactSecrets(
    "hook https://discord.com/api/webhooks/123/abcDEF\ntoken: hunter2value\nAuthorization: Bearer abcdefgh12345678",
  );
  assert.doesNotMatch(out, /abcDEF|hunter2value|abcdefgh12345678/);
  assert.match(out, /\[REDACTED\]/);
  const normal = "Loaded 3 kits in plugins/EzChat/config.yml.";
  assert.equal(redactSecrets(normal), normal);
});

test("formats memory in order, truncates and handles empty", () => {
  const text = formatMemory([
    { section: "runs", key: "r", content: "run" },
    { section: "facts", key: "old", content: "a", updated_at: "2026-01-01" },
    { section: "facts", key: "new", content: "b", updated_at: "2026-02-01" },
  ]);
  assert.equal(text, "## facts\n- new: b\n- old: a\n## runs\n- r: run");
  const cut = formatMemory([{ section: "facts", key: "k", content: "x".repeat(500) }], 100);
  assert.match(cut, /…\[truncated\]/);
  assert.ok(cut.length <= 100);
  assert.equal(formatMemory([]), "(memory is empty)");
});

test("system prompt has workers, memory, blocks and finish format", () => {
  const prompt = coordinatorSystemPrompt({
    projectName: "Demo",
    workers: [{ target: "agent-7", name: "Coder", model: "m", wakeable: false }],
    memoryText: "MEMORY-MARKER",
  });
  for (const needle of ["Demo", "agent-7", "cannot be woken", "MEMORY-MARKER", "No op", "server_power", "RESULT / CHANGES / TESTS / RISKS"]) {
    assert.ok(prompt.includes(needle), needle);
  }
  assert.ok(prompt.length < 9000);
});

test("turn prompt includes goal, budget and trims the log", () => {
  const log = Array.from({ length: 10 }, (_, i) => ({
    turn: i + 1,
    summary: `step-${i};`,
    result: "y".repeat(20000),
  }));
  const prompt = coordinatorTurnPrompt({ goal: "GOAL", title: "TITLE", turn: 11, budget: budget({ turnsUsed: 10 }), log });
  assert.match(prompt, /GOAL/);
  assert.match(prompt, /TITLE/);
  assert.match(prompt, /Turn 11 \(unlimited/);
  assert.match(prompt, /unlimited turns/);
  assert.match(prompt, /older entries omitted/);
  assert.match(prompt, /…\[truncated\]/);
  assert.ok(prompt.includes("step-9;"));
  assert.ok(!prompt.includes("step-0;"));
});

test("summaries are short and never include file content", () => {
  const summary = summarizeAction({
    action: "server_file_write",
    server_id: "s",
    path: "plugins/a.yml",
    content: "PRIVATE-CONTENT",
  });
  assert.doesNotMatch(summary, /PRIVATE-CONTENT/);
  assert.match(summary, /15 chars/);
  const long = summarizeAction({ action: "finish", result: `token=abc123 ${"z\n".repeat(300)}` });
  assert.doesNotMatch(long, /abc123|\n/);
  assert.ok(long.length <= 200);
});

test("detects the coordinator worker", () => {
  assert.equal(isCoordinatorWorker("Gemini", "x"), true);
  assert.equal(isCoordinatorWorker("helper", "gemini-3.5-flash-lite"), true);
  assert.equal(isCoordinatorWorker("Nara-GLM", "glm-5.3"), false);
});
