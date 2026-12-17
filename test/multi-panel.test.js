import test from "node:test";
import assert from "node:assert/strict";
import {
  PanelRegistry,
  createRoutedClient,
  createRoutedWebSocketManager,
} from "../dist/lib/multi-panel.js";
import { registerTools } from "../dist/tools/index.js";

test("multi-panel routing is isolated and legacy single-panel mode remains compatible", async () => {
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
      { id: "alpha", name: "Alpha", url: "https://alpha.example.test", clientKey: "ptlc_alpha" },
      { id: "beta", name: "Beta", url: "https://beta.example.test", clientKey: "ptlc_beta", appKey: "ptla_beta" },
    ]);

    const registry = PanelRegistry.fromEnvironment();
    assert.equal(registry.panelCount, 2);
    assert.equal(registry.defaultPanelId, undefined);
    assert.notEqual(registry.get("alpha").wsManager, registry.get("beta").wsManager);

    const listed = registry.listSafe();
    assert.deepEqual(listed.map((panel) => panel.id), ["alpha", "beta"]);
    assert.equal(JSON.stringify(listed).includes("ptlc_"), false);
    assert.equal(JSON.stringify(listed).includes("ptla_"), false);

    const tools = new Map();
    const server = {
      tool(name, description, schema, handler) {
        tools.set(name, { description, schema, handler });
      },
    };
    registerTools(server, registry);

    assert.ok(tools.has("pterodactyl_list_panels"));
    assert.ok(tools.has("pterodactyl_search_servers"));
    assert.ok(tools.size > 50, "existing admin/client/WebSocket tools should remain registered");
    for (const [name, tool] of tools) {
      if (!["pterodactyl_list_panels", "pterodactyl_search_servers"].includes(name)) {
        assert.ok(tool.schema.panel_id, `panel_id missing from ${name}`);
        assert.equal(tool.schema.panel_id.isOptional(), false, `panel_id should be required for ${name}`);
      }
    }

    let requestUrl = "";
    let authorization = "";
    globalThis.fetch = async (url, options) => {
      requestUrl = String(url);
      authorization = options.headers.Authorization;
      return new Response(JSON.stringify({ object: "list", data: [], meta: { pagination: {} } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const listServers = tools.get("list_servers");
    assert.ok(listServers, "list_servers tool must be preserved");
    await listServers.handler({ panel_id: "alpha" });
    assert.ok(requestUrl.startsWith("https://alpha.example.test/"), requestUrl);
    assert.equal(authorization, "Bearer ptlc_alpha");

    await listServers.handler({ panel_id: "beta" });
    assert.ok(requestUrl.startsWith("https://beta.example.test/"), requestUrl);
    assert.equal(authorization, "Bearer ptlc_beta");

    assert.throws(() => listServers.handler({}), /panel_id is required/);
    const unknownPanelResult = await listServers.handler({ panel_id: "not-configured" });
    assert.match(JSON.stringify(unknownPanelResult), /Unknown panel_id/);

    const adminClient = createRoutedClient(registry, "admin");
    assert.throws(
      () => registry.runInPanel("alpha", () => adminClient.application.listUsers()),
      /no admin API key configured/,
    );
    await registry.runInPanel("beta", () => adminClient.application.listUsers());
    assert.ok(requestUrl.startsWith("https://beta.example.test/"));
    assert.equal(authorization, "Bearer ptla_beta");

    // Each hosting panel has a separate WebSocket manager and routing context.
    const wsRouter = createRoutedWebSocketManager(registry);
    const wsCalls = [];
    registry.get("alpha").wsManager.connect = async () => { wsCalls.push("alpha"); };
    registry.get("beta").wsManager.connect = async () => { wsCalls.push("beta"); };
    await registry.runInPanel("alpha", () => wsRouter.connect("same-server-id"));
    await registry.runInPanel("beta", () => wsRouter.connect("same-server-id"));
    assert.deepEqual(wsCalls, ["alpha", "beta"]);

    delete process.env.PTERODACTYL_PANELS;
    process.env.PTERODACTYL_URL = "https://legacy.example.test";
    process.env.PTERODACTYL_CLIENT_KEY = "ptlc_legacy";
    delete process.env.PTERODACTYL_APP_KEY;
    const legacy = PanelRegistry.fromEnvironment();
    assert.equal(legacy.panelCount, 1);
    assert.equal(legacy.defaultPanelId, "default");
    assert.equal(legacy.get().definition.url, "https://legacy.example.test");
  } finally {
    for (const [key, value] of Object.entries({
      PTERODACTYL_PANELS: previous.panels,
      PTERODACTYL_URL: previous.url,
      PTERODACTYL_APP_KEY: previous.app,
      PTERODACTYL_CLIENT_KEY: previous.client,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    globalThis.fetch = previous.fetch;
  }
});
