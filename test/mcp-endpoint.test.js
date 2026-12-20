import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function withServer(env, run) {
  const port = await unusedPort();
  const child = spawn(process.execPath, ["dist/index.js", "--port", String(port)], {
    env: {
      ...process.env,
      DATABASE_URL: "",
      PTERODACTYL_PANELS: JSON.stringify([{ id: "p", name: "P", url: "http://127.0.0.1:9", appKey: "ptla_aaaaaaaaaaaa" }]),
      COORDINATOR_DATA_DIR: mkdtempSync(join(tmpdir(), "mcp-endpoint-")),
      MCP_BOOTSTRAP_TOKEN: "",
      MCP_ALLOW_UNAUTHENTICATED: "true",
      ...env,
      PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      try { ready = (await fetch(`${base}/health`)).ok; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    assert.ok(ready, "server did not start");
    await run(base);
  } finally {
    child.kill("SIGTERM");
  }
}

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
const post = (url, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(initialize) });

test("GET and DELETE on the stateless /mcp endpoint return a JSON 405", async () => {
  await withServer({}, async (base) => {
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(`${base}/mcp`, { method });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "POST");
      assert.equal((await response.json()).error.code, -32000);
    }
  });
});

test("URL tokens are rejected unless MCP_ALLOW_URL_TOKEN=true", async () => {
  const token = "t".repeat(40);
  await withServer({ MCP_BOOTSTRAP_TOKEN: token }, async (base) => {
    assert.equal((await post(`${base}/mcp/${token}`)).status, 404);
    assert.equal((await post(`${base}/mcp`)).status, 401);
    assert.equal((await post(`${base}/mcp`, { authorization: `Bearer ${token}` })).status, 200);
  });
});

test("with MCP_ALLOW_URL_TOKEN=true a valid token in the path works and a wrong one is refused", async () => {
  const token = "t".repeat(40);
  await withServer({ MCP_BOOTSTRAP_TOKEN: token, MCP_ALLOW_URL_TOKEN: "true" }, async (base) => {
    assert.equal((await post(`${base}/mcp/${token}`)).status, 200);
    assert.equal((await post(`${base}/mcp/${"x".repeat(40)}`)).status, 401);
    assert.equal((await post(`${base}/mcp`)).status, 401);
  });
});
