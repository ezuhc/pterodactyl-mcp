import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const OWNER = "owner-test-secret-0123456789abcdef0123456789";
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
  for (let i = 0; i < 80; i++) {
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
async function callTool(base, id, name, args, token) {
  const response = await post(base, id, "tools/call", { name, arguments: args }, token);
  assert.equal(response.status, undefined, response.body);
  assert.notEqual(response.result?.isError, true, response.result?.content?.[0]?.text);
  return JSON.parse(response.result.content[0].text);
}
async function stop(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => child.once("exit", resolve)), new Promise((resolve) => setTimeout(resolve, 2000))]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

test("equal AI peers share one group chat, identical MCP tools, dashboard and live activity stream", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ezuhc-room-http-"));
  const app = await startServer({
    MCP_BOOTSTRAP_TOKEN: OWNER, COORDINATOR_DATA_DIR: dir,
    PTERODACTYL_PANELS: JSON.stringify([{ id: "main", url: "https://panel.invalid", clientKey: "ptlc_test", appKey: "ptla_test" }]),
    PTERODACTYL_URL: "", PTERODACTYL_APP_KEY: "", PTERODACTYL_CLIENT_KEY: "",
  });
  try {
    assert.equal((await post(app.base, 1, "tools/list")).status, 401);
    assert.equal((await fetch(`${app.base}/api/dashboard/snapshot`)).status, 401);
    const page = await fetch(`${app.base}/dashboard`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /EZUHC AI ROOM/);

    const ownerTools = await post(app.base, 2, "tools/list", {}, OWNER);
    const first = await callTool(app.base, 3, "agent_create", { name: "Model Alpha" }, OWNER);
    const tokenA = first.token;
    const second = await callTool(app.base, 4, "agent_create", { name: "Model Beta" }, tokenA);
    const tokenB = second.token;
    assert.equal(first.agent.role, "peer");
    assert.equal(second.agent.role, "peer");

    const toolsA = await post(app.base, 5, "tools/list", {}, tokenA);
    const toolsB = await post(app.base, 6, "tools/list", {}, tokenB);
    const names = (value) => value.result.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names(toolsA), names(ownerTools));
    assert.deepEqual(names(toolsB), names(ownerTools));
    assert.ok(names(toolsA).includes("admin_delete_server"));
    assert.ok(names(toolsA).includes("room_send"));
    assert.ok(names(toolsA).includes("activity_history"));
    assert.ok(names(toolsA).includes("room_watch"));
    assert.equal(names(toolsA).includes("agent_inbox"), false);
    assert.equal(names(toolsA).includes("agent_message_send"), false);

    const msgA = await callTool(app.base, 7, "room_send", { body: "Alpha: I found the config issue. Can Beta verify it?" }, tokenA);
    const msgB = await callTool(app.base, 8, "room_send", { body: `Beta: Confirmed. I am checking it. Replying to ${msgA.id}.` }, tokenB);
    const historyFromA = await callTool(app.base, 9, "room_history", { limit: 50 }, tokenA);
    const historyFromB = await callTool(app.base, 10, "room_history", { limit: 50 }, tokenB);
    assert.deepEqual(historyFromA.map((m) => m.id), historyFromB.map((m) => m.id));
    assert.match(historyFromB[0].body, /config issue/);
    assert.match(historyFromA[1].body, /Confirmed/);

    const task = await callTool(app.base, 11, "task_create", { title: "Fix config", description: "Propose and verify a safe correction." }, tokenA);
    await callTool(app.base, 12, "task_assign", { task_id: task.id, assigned_to: second.agent.id }, tokenB);
    await callTool(app.base, 13, "task_claim", { task_id: task.id }, tokenB);
    await callTool(app.base, 14, "task_update", { task_id: task.id, status: "review", result: "Verified by Beta; ready for Alpha review." }, tokenA);
    const activity = await callTool(app.base, 15, "activity_history", { limit: 200 }, tokenB);
    assert.ok(activity.some((event) => event.tool === "room_send" && event.status === "success"));
    assert.doesNotMatch(JSON.stringify(activity), new RegExp(tokenA));
    assert.ok(activity.some((event) => event.tool === "task_update" && event.status === "success"));

    const snapshotResponse = await fetch(`${app.base}/api/dashboard/snapshot`, { headers: { authorization: `Bearer ${OWNER}` } });
    assert.equal(snapshotResponse.status, 200);
    const snapshot = await snapshotResponse.json();
    assert.equal(snapshot.currentAgent.id, "owner");
    assert.ok(snapshot.agents.every((agent) => agent.role === "peer"));
    assert.ok(snapshot.chat.some((message) => message.id === msgB.id));
    assert.ok(snapshot.activity.some((event) => event.tool === "task_update"));

    const panelMessage = await fetch(`${app.base}/api/dashboard/chat`, { method: "POST", headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: JSON.stringify({ body: "Dashboard operator: I can see the shared conversation." }) });
    assert.equal(panelMessage.status, 200);
    const panelPost = await panelMessage.json();
    assert.ok((await callTool(app.base, 16, "room_history", { limit: 50 }, tokenB)).some((message) => message.id === panelPost.id));

    const invalidMessage = await post(app.base, 161, "tools/call", { name: "room_send", arguments: { body: "   " } }, tokenA);
    assert.equal(invalidMessage.result.isError, true);
    const failureAudit = await callTool(app.base, 162, "activity_history", { limit: 200 }, tokenB);
    assert.ok(failureAudit.some((event) => event.tool === "room_send" && event.status === "error"));

    const panelPeer = await fetch(`${app.base}/api/dashboard/agents`, { method: "POST", headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: JSON.stringify({ name: "Dashboard Created Peer" }) });
    assert.equal(panelPeer.status, 200);
    const panelPeerData = await panelPeer.json();
    assert.ok(panelPeerData.token.startsWith("ezm_"));

    const dashboardBytes = Buffer.alloc(128 * 1024, 0x3c);
    const panelUpload = await fetch(`${app.base}/api/dashboard/files`, { method: "POST", headers: { authorization: `Bearer ${OWNER}`, "content-type": "application/json" }, body: JSON.stringify({ filename: "dashboard-upload.bin", contentType: "application/octet-stream", base64: dashboardBytes.toString("base64") }) });
    assert.equal(panelUpload.status, 200);
    const panelFile = await panelUpload.json();
    const panelDownload = await fetch(`${app.base}/api/dashboard/files/${panelFile.id}`, { headers: { authorization: `Bearer ${tokenB}` } });
    assert.equal(panelDownload.status, 200);
    assert.deepEqual(Buffer.from(await panelDownload.arrayBuffer()), dashboardBytes);
    assert.equal(panelDownload.headers.get("x-content-sha256"), panelFile.sha256);

    // Attach an SSE listener, then publish a message from a separate AI token.
    const controller = new AbortController();
    const eventResponse = await fetch(`${app.base}/api/dashboard/events?after=${snapshot.lastEventSeq}`, { headers: { authorization: `Bearer ${OWNER}` }, signal: controller.signal });
    assert.equal(eventResponse.status, 200);
    assert.match(eventResponse.headers.get("content-type"), /text\/event-stream/);
    const reader = eventResponse.body.getReader();
    const incoming = (async () => {
      let buffer = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) return buffer;
        buffer += new TextDecoder().decode(value);
        if (buffer.includes("event: activity") && buffer.includes("SSE real-time verification")) return buffer;
      }
    })();
    await callTool(app.base, 17, "room_send", { body: "SSE real-time verification from Model Beta." }, tokenB);
    const liveText = await Promise.race([incoming, new Promise((_, reject) => setTimeout(() => reject(new Error("SSE event was not delivered")), 3000))]);
    assert.match(liveText, /SSE real-time verification/);
    await reader.cancel(); controller.abort();

    const latestSnapshot = await (await fetch(`${app.base}/api/dashboard/snapshot`, { headers: { authorization: `Bearer ${OWNER}` } })).json();
    const watcherStart = latestSnapshot.lastEventSeq;
    const peerWatch = callTool(app.base, 26, "room_watch", { after_seq: watcherStart, timeout_ms: 5000, limit: 20 }, tokenA);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await callTool(app.base, 27, "room_send", { body: "Long-poll verification from Beta." }, tokenB);
    const watchedEvents = await peerWatch;
    assert.ok(watchedEvents.events.some((event) => event.actorId === second.agent.id && event.type === "tool_started"));
    assert.equal(watchedEvents.events.some((event) => event.actorId === first.agent.id), false);

    const fileBytes = Buffer.alloc(256 * 1024, 0x5a);
    const uploaded = await callTool(app.base, 18, "agent_file_upload", { filename: "room-artifact.bin", content_type: "application/octet-stream", base64: fileBytes.toString("base64") }, tokenA);
    const downloaded = await callTool(app.base, 19, "agent_file_download", { file_id: uploaded.id }, tokenB);
    assert.deepEqual(Buffer.from(downloaded.base64, "base64"), fileBytes);
    const postTransferAudit = await callTool(app.base, 25, "activity_history", { limit: 200 }, tokenB);
    assert.equal(JSON.stringify(postTransferAudit).includes(fileBytes.toString("base64")), false);

    // Every peer can revoke another peer; there is no manager-only path.
    const revoked = await callTool(app.base, 20, "agent_revoke", { agent_id: first.agent.id }, tokenB);
    assert.equal(revoked.success, true);
    assert.equal((await post(app.base, 21, "tools/list", {}, tokenA)).status, 401);
  } finally {
    await stop(app.child);
    await rm(dir, { recursive: true, force: true });
  }
});
