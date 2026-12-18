import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}
async function startServer(env) {
  const port = await unusedPort();
  const child = spawn(process.execPath, ["dist/index.js", "--port", String(port)], { env: { ...process.env, ...env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  let logs = ""; child.stdout.on("data", (c) => logs += c.toString()); child.stderr.on("data", (c) => logs += c.toString());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error(`server exited: ${logs}`);
    try { if ((await fetch(`${base}/health`)).ok) return { child, base }; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill("SIGKILL"); throw new Error(`server not ready: ${logs}`);
}
async function post(base, id, method, params = {}, token) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${base}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const body = await response.text();
  if (response.status !== 200) return { status: response.status, body };
  const line = body.split(/\r?\n/).find((x) => x.startsWith("data: "));
  assert.ok(line, body); return JSON.parse(line.slice(6));
}
async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM"); await Promise.race([new Promise((resolve) => child.once("exit", resolve)), new Promise((resolve) => setTimeout(resolve, 2000))]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

test("bearer-authenticated agents share tasks and messages while worker permissions are enforced", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ezuhc-mcp-auth-"));
  const app = await startServer({
    MCP_BOOTSTRAP_TOKEN: "owner-test-secret-0123456789abcdef0123456789", COORDINATOR_DATA_DIR: dir,
    PTERODACTYL_PANELS: JSON.stringify([{ id: "main", url: "https://panel.invalid", clientKey: "ptlc_test", appKey: "ptla_test" }]),
    PTERODACTYL_URL: "", PTERODACTYL_APP_KEY: "", PTERODACTYL_CLIENT_KEY: "",
  });
  try {
    assert.equal((await post(app.base, 1, "tools/list")).status, 401);
    assert.equal((await post(app.base, 2, "tools/list", {}, "bad-token")).status, 401);
    const listed = await post(app.base, 3, "tools/list", {}, "owner-test-secret-0123456789abcdef0123456789");
    assert.ok(listed.result.tools.some((tool) => tool.name === "agent_create"));
    const created = await post(app.base, 4, "tools/call", { name: "agent_create", arguments: { name: "Code Worker", role: "worker" } }, "owner-test-secret-0123456789abcdef0123456789");
    assert.equal(created.result.isError, undefined);
    const payload = JSON.parse(created.result.content[0].text);
    const worker = payload.agent; const token = payload.token;
    assert.ok(token.startsWith("ezm_"));

    const agentList = await post(app.base, 41, "tools/call", { name: "agent_list", arguments: {} }, "owner-test-secret-0123456789abcdef0123456789");
    assert.match(agentList.result.content[0].text, /Code Worker/);
    assert.doesNotMatch(agentList.result.content[0].text, /ezm_/);

    const taskResult = await post(app.base, 5, "tools/call", { name: "task_create", arguments: { title: "Review plugin", description: "Inspect code", assigned_to: worker.id } }, "owner-test-secret-0123456789abcdef0123456789");
    const task = JSON.parse(taskResult.result.content[0].text);
    const messageResult = await post(app.base, 6, "tools/call", { name: "agent_message_send", arguments: { recipient: worker.id, subject: "Start", body: "Please claim the review task." } }, "owner-test-secret-0123456789abcdef0123456789");
    assert.equal(messageResult.result.isError, undefined);

    const inbox = await post(app.base, 7, "tools/call", { name: "agent_inbox", arguments: {} }, token);
    assert.match(inbox.result.content[0].text, /claim the review task/);
    const claim = await post(app.base, 8, "tools/call", { name: "task_claim", arguments: { task_id: task.id } }, token);
    assert.match(claim.result.content[0].text, /claimed/);

    const forbidden = await post(app.base, 9, "tools/call", { name: "admin_delete_server", arguments: { server_id: "test" } }, token);
    assert.equal(forbidden.result.isError, true);
    const forbiddenEnrollment = await post(app.base, 10, "tools/call", { name: "agent_create", arguments: { name: "Extra", role: "worker" } }, token);
    assert.equal(forbiddenEnrollment.result.isError, true);

    const revoked = await post(app.base, 11, "tools/call", { name: "agent_revoke", arguments: { agent_id: worker.id } }, "owner-test-secret-0123456789abcdef0123456789");
    assert.equal(revoked.result.isError, undefined);
    assert.equal((await post(app.base, 12, "tools/list", {}, token)).status, 401);
  } finally {
    await stop(app.child); await rm(dir, { recursive: true, force: true });
  }
});
