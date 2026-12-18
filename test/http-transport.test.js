import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForHealth(url, child) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`MCP process exited: ${child.exitCode}`);
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return response.json();
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("MCP server did not become healthy in time");
}

test("host-specific stateless MCP endpoints work independently", async (t) => {
  const port = await freePort();
  const child = spawn(process.execPath, [new URL("../dist/index.js", import.meta.url).pathname], {
    env: {
      ...process.env,
      PORT: String(port),
      PTERODACTYL_URL: "https://host-one.invalid",
      PTERODACTYL_CLIENT_KEY: "ptlc_host_one_test",
      PTERODACTYL_URL_2: "https://host-two.invalid",
      PTERODACTYL_CLIENT_KEY_2: "ptlc_host_two_test",
    },
    stdio: "ignore",
  });
  t.after(() => child.kill());

  const base = `http://127.0.0.1:${port}`;
  const health = await waitForHealth(base, child);
  assert.deepEqual(health, { status: "ok", host1: true, host2: true });

  for (const [route, host] of [["/mcp", "host1"], ["/mcp2", "host2"]]) {
    const response = await fetch(`${base}${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "recovery-test", version: "1.0" },
        },
      }),
    });
    assert.equal(response.status, 200, `${route} should initialize`);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.equal(response.headers.get("mcp-session-id"), null, `${route} must remain stateless`);
    const body = await response.text();
    assert.match(body, new RegExp(`pterodactyl-mcp-${host}`));
  }
});
