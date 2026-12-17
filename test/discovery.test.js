import test from "node:test";
import assert from "node:assert/strict";
import { PanelRegistry } from "../dist/lib/multi-panel.js";
import { registerTools } from "../dist/tools/index.js";

test("global server discovery preserves panel/server pairs and reports partial scans safely", async () => {
  const previous = {
    panels: process.env.PTERODACTYL_PANELS,
    url: process.env.PTERODACTYL_URL,
    app: process.env.PTERODACTYL_APP_KEY,
    client: process.env.PTERODACTYL_CLIENT_KEY,
    fetch: globalThis.fetch,
  };
  try {
    delete process.env.PTERODACTYL_URL;
    delete process.env.PTERODACTYL_APP_KEY;
    delete process.env.PTERODACTYL_CLIENT_KEY;
    process.env.PTERODACTYL_PANELS = JSON.stringify([
      { id: "alpha", url: "https://alpha.example.test", clientKey: "ptlc_alpha" },
      { id: "beta", url: "https://beta.example.test", clientKey: "ptlc_beta" },
      { id: "gamma", url: "https://gamma.example.test", clientKey: "ptlc_gamma" },
      { id: "admin-only", url: "https://admin.example.test", appKey: "ptla_admin" },
    ]);
    const registry = PanelRegistry.fromEnvironment();
    const tools = new Map();
    registerTools({ tool(name, description, schema, handler) { tools.set(name, { description, schema, handler }); } }, registry);
    const authByHost = new Map();
    globalThis.fetch = async (url, options) => {
      const host = new URL(String(url)).host;
      authByHost.set(host, options.headers.Authorization);
      if (host === "gamma.example.test") return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({
        object: "list",
        data: [{ object: "server", attributes: {
          identifier: "same-id", uuid: `${host}-uuid`, name: "EzUHC", description: "battle royale", node: "node-1", status: "offline",
        } }],
        meta: { pagination: { total_pages: 2 } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const result = await tools.get("pterodactyl_search_servers").handler({ query: "ezuhc", max_pages: 1 });
    const data = JSON.parse(result.content[0].text);
    assert.equal(data.results.length, 2);
    assert.deepEqual(data.results.map((server) => [server.panel_id, server.server_id]), [["alpha", "same-id"], ["beta", "same-id"]]);
    assert.equal(data.panels_scanned.find((panel) => panel.panel_id === "alpha").truncated, true);
    assert.match(data.panels_scanned.find((panel) => panel.panel_id === "gamma").error, /503/);
    assert.equal(data.skipped_panels[0].panel_id, "admin-only");
    assert.equal(authByHost.get("alpha.example.test"), "Bearer ptlc_alpha");
    assert.equal(authByHost.get("beta.example.test"), "Bearer ptlc_beta");
    assert.equal(authByHost.get("gamma.example.test"), "Bearer ptlc_gamma");
    assert.equal(JSON.stringify(data).includes("ptlc_"), false);
    assert.equal(JSON.stringify(data).includes("ptla_"), false);
  } finally {
    for (const [key, value] of Object.entries({
      PTERODACTYL_PANELS: previous.panels,
      PTERODACTYL_URL: previous.url,
      PTERODACTYL_APP_KEY: previous.app,
      PTERODACTYL_CLIENT_KEY: previous.client,
    })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    globalThis.fetch = previous.fetch;
  }
});
