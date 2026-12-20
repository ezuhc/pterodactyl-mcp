import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function startServer(env) {
  const port = await unusedPort();
  const child = spawn(process.execPath, ["dist/index.js", "--port", String(port)], {
    env: { ...process.env, DATABASE_URL: "", MCP_BOOTSTRAP_TOKEN: "", MCP_ALLOW_UNAUTHENTICATED: "true", ...env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk.toString(); });
  child.stderr.on("data", (chunk) => { logs += chunk.toString(); });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 60; i++) {
      if (child.exitCode !== null) throw new Error(`server exited early: ${logs}`);
      try {
        const response = await fetch(`${base}/health`);
        if (response.ok) { ready = true; break; }
      } catch { /* wait for startup */ }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(ready, `HTTP server did not become ready: ${logs}`);
    return { child, base, logs: () => logs };
  } catch (error) {
    child.kill("SIGTERM");
    throw error;
  }
}

async function post(base, message) {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(message),
  });
  const body = await response.text();
  assert.equal(response.status, 200, `MCP HTTP request failed: ${body}`);
  const dataLine = body.split(/\r?\n/).find((line) => line.startsWith("data: "));
  assert.ok(dataLine, `MCP response did not contain an SSE data event: ${body}`);
  return JSON.parse(dataLine.slice(6));
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

test("actual Streamable HTTP endpoint exposes multi-panel and legacy modes on /mcp", async () => {
  const multi = await startServer({
    PTERODACTYL_PANELS: JSON.stringify([
      { id: "alpha", name: "Alpha", url: "https://alpha.example.test", clientKey: "ptlc_alpha", appKey: "ptla_alpha" },
      { id: "beta", name: "Beta", url: "https://beta.example.test", clientKey: "ptlc_beta" },
    ]),
    PTERODACTYL_URL: "",
    PTERODACTYL_APP_KEY: "",
    PTERODACTYL_CLIENT_KEY: "",
  });

  try {
    const health = await fetch(`${multi.base}/health`).then((response) => response.json());
    assert.deepEqual(health, { status: "ok", configured_panels: 2 });

    const init = await post(multi.base, {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "http-test", version: "1" } },
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");

    const listed = await post(multi.base, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const tools = listed.result.tools;
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    assert.ok(byName.has("pterodactyl_list_panels"));
    assert.ok(byName.has("pterodactyl_search_servers"));
    assert.equal(byName.get("pterodactyl_search_servers").inputSchema.properties.panel_id, undefined);
    assert.ok(byName.has("list_servers"));
    assert.ok(byName.has("admin_list_users"));
    assert.ok(byName.has("websocket_connect"));
    assert.ok(byName.get("list_servers").inputSchema.required.includes("panel_id"));
    assert.ok(!byName.get("pterodactyl_list_panels").inputSchema.properties.panel_id);

    const panels = await post(multi.base, {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "pterodactyl_list_panels", arguments: {} },
    });
    const panelText = panels.result.content.find((item) => item.type === "text").text;
    assert.match(panelText, /alpha/);
    assert.match(panelText, /beta/);
    assert.doesNotMatch(panelText, /ptla_|ptlc_/);

    const missingPanel = await post(multi.base, {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "list_servers", arguments: {} },
    });
    assert.ok(missingPanel.error || missingPanel.result?.isError, "missing panel ID should be rejected");
  } finally {
    await stopServer(multi.child);
  }

  const legacy = await startServer({
    PTERODACTYL_PANELS: "",
    PTERODACTYL_URL: "https://legacy.example.test",
    PTERODACTYL_CLIENT_KEY: "ptlc_legacy",
    PTERODACTYL_APP_KEY: "",
  });
  try {
    const health = await fetch(`${legacy.base}/health`).then((response) => response.json());
    assert.deepEqual(health, { status: "ok", configured_panels: 1 });
    const listed = await post(legacy.base, { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} });
    const listServers = listed.result.tools.find((tool) => tool.name === "list_servers");
    assert.ok(listServers);
    assert.ok(!listServers.inputSchema.required?.includes("panel_id"), "legacy one-panel mode should keep panel_id optional");
  } finally {
    await stopServer(legacy.child);
  }
});
