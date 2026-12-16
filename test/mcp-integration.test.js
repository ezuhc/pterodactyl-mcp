import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PanelRegistry } from "../dist/lib/multi-panel.js";
import { registerTools } from "../dist/tools/index.js";

test("real MCP SDK integration: discovery, schemas, concurrent panel routing, admin scope and WebSockets", async () => {
  const previousEnv = {
    panels: process.env.PTERODACTYL_PANELS,
    url: process.env.PTERODACTYL_URL,
    app: process.env.PTERODACTYL_APP_KEY,
    client: process.env.PTERODACTYL_CLIENT_KEY,
  };
  const previousFetch = globalThis.fetch;
  const calls = [];
  const wsCalls = [];
  let server;
  let client;

  try {
    delete process.env.PTERODACTYL_URL;
    delete process.env.PTERODACTYL_APP_KEY;
    delete process.env.PTERODACTYL_CLIENT_KEY;
    process.env.PTERODACTYL_PANELS = JSON.stringify([
      { id: "alpha", name: "Alpha", url: "https://alpha.example.test", clientKey: "ptlc_alpha_secret" },
      { id: "beta", name: "Beta", url: "https://beta.example.test", clientKey: "ptlc_beta_secret", appKey: "ptla_beta_secret" },
      { id: "gamma", name: "Gamma", url: "https://gamma.example.test", clientKey: "ptlc_gamma_secret" },
    ]);

    const registry = PanelRegistry.fromEnvironment();
    server = new McpServer({ name: "multi-panel-integration-test", version: "1.0.0" });
    registerTools(server, registry);
    const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "integration-test-client", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const discoveredTools = (await client.listTools()).tools;
    const byName = new Map(discoveredTools.map((tool) => [tool.name, tool]));
    assert.ok(discoveredTools.length >= 90, `expected all original tool registrations, found ${discoveredTools.length}`);
    for (const expectedName of ["pterodactyl_list_panels", "pterodactyl_search_servers", "list_servers", "admin_list_users", "websocket_connect", "websocket_disconnect_all"]) {
      assert.ok(byName.has(expectedName), `missing MCP tool ${expectedName}`);
    }
    for (const tool of discoveredTools) {
      if (["pterodactyl_list_panels", "pterodactyl_search_servers"].includes(tool.name)) {
        assert.equal(tool.inputSchema.properties?.panel_id, undefined);
      } else {
        assert.ok(tool.inputSchema.properties?.panel_id, `panel_id missing in schema for ${tool.name}`);
        assert.ok(tool.inputSchema.required?.includes("panel_id"), `panel_id is not required for ${tool.name}`);
      }
    }

    const discovery = await client.callTool({ name: "pterodactyl_list_panels", arguments: {} });
    const discoveryText = discovery.content?.find((item) => item.type === "text")?.text ?? "";
    const panelList = JSON.parse(discoveryText);
    assert.deepEqual(panelList.panels.map((panel) => panel.id), ["alpha", "beta", "gamma"]);
    assert.equal(discoveryText.includes("ptlc_"), false);
    assert.equal(discoveryText.includes("ptla_"), false);

    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const authorization = new Headers(init?.headers).get("authorization");
      calls.push({ host: url.hostname, path: url.pathname, query: url.searchParams.toString(), authorization });
      // Vary latency to force overlapping calls and exercise request-scoped context.
      const delay = url.hostname === "alpha.example.test" ? 9 : url.hostname === "beta.example.test" ? 3 : 6;
      await new Promise((resolve) => setTimeout(resolve, delay));
      const discoveryRows = url.searchParams.get("per_page") === "100" ? [{
        object: "server",
        attributes: {
          server_owner: true,
          identifier: "shared01",
          internal_id: 7,
          uuid: `uuid-${url.hostname}`,
          name: `Cross Host ${url.hostname}`,
          node: "node-a",
          is_node_under_maintenance: false,
          sftp_details: { ip: "127.0.0.1", port: 2022 },
          description: "cross-host search target",
          limits: {},
          invocation: "java -jar server.jar",
          docker_image: "java:latest",
          egg_features: [],
          feature_limits: {},
          status: null,
          is_suspended: false,
          is_installing: false,
          is_transferring: false,
        },
      }] : [];
      return new Response(JSON.stringify({ object: "list", data: discoveryRows, meta: { pagination: { current_page: 1, total_pages: 1 } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const expected = new Map([
      ["alpha.example.test", "Bearer ptlc_alpha_secret"],
      ["beta.example.test", "Bearer ptlc_beta_secret"],
      ["gamma.example.test", "Bearer ptlc_gamma_secret"],
    ]);
    const crossPanelSearch = await client.callTool({
      name: "pterodactyl_search_servers",
      arguments: { query: "cross-host" },
    });
    assert.notEqual(crossPanelSearch.isError, true);
    const crossPanelText = crossPanelSearch.content?.find((item) => item.type === "text")?.text ?? "";
    const crossPanelData = JSON.parse(crossPanelText);
    assert.deepEqual(crossPanelData.results.map(({ panel_id, server_id }) => [panel_id, server_id]), [
      ["alpha", "shared01"], ["beta", "shared01"], ["gamma", "shared01"],
    ]);
    assert.equal(crossPanelText.includes("ptlc_"), false);
    assert.equal(calls.length, 3, "global discovery should call each client-enabled panel once");
    for (const call of calls) {
      assert.equal(call.authorization, expected.get(call.host), `discovery used the wrong credential for ${call.host}`);
      assert.equal(new URLSearchParams(call.query).get("panel_id"), null);
    }
    calls.length = 0;

    const batch = Array.from({ length: 120 }, (_, index) => {
      const panelId = ["alpha", "beta", "gamma"][index % 3];
      return client.callTool({
        name: "list_servers",
        arguments: { panel_id: panelId, page: (index % 10) + 1, per_page: 5 },
      }).then((result) => ({ panelId, result }));
    });
    const results = await Promise.all(batch);
    assert.equal(results.length, 120);
    for (const { result } of results) assert.notEqual(result.isError, true);
    assert.equal(calls.length, 120);
    for (const call of calls) {
      assert.ok(expected.has(call.host), `unexpected target host ${call.host}`);
      assert.equal(call.authorization, expected.get(call.host), `wrong credential used for ${call.host}`);
      assert.equal(new URLSearchParams(call.query).has("panel_id"), false, "routing selector leaked into remote API query");
      assert.equal(call.path, "/api/client");
    }
    assert.equal(new Set(calls.map((call) => call.host)).size, 3);

    // App API calls are directed only to the selected panel's own application key.
    const adminResult = await client.callTool({
      name: "admin_list_users",
      arguments: { panel_id: "beta", page: 2, per_page: 4 },
    });
    assert.notEqual(adminResult.isError, true);
    const adminCall = calls.at(-1);
    assert.equal(adminCall.host, "beta.example.test");
    assert.equal(adminCall.path, "/api/application/users");
    assert.equal(adminCall.authorization, "Bearer ptla_beta_secret");
    assert.equal(new URLSearchParams(adminCall.query).has("panel_id"), false);

    // A panel without an app key must fail locally; it must never borrow beta's key.
    const beforeNoAdmin = calls.length;
    const noAdminResult = await client.callTool({
      name: "admin_list_users",
      arguments: { panel_id: "alpha" },
    });
    assert.equal(noAdminResult.isError, true);
    assert.equal(calls.length, beforeNoAdmin);

    // Identical server IDs on two panels remain independent WebSocket sessions.
    registry.get("alpha").wsManager.connect = async (serverId) => { wsCalls.push(`alpha:${serverId}`); };
    registry.get("beta").wsManager.connect = async (serverId) => { wsCalls.push(`beta:${serverId}`); };
    const alphaWs = await client.callTool({
      name: "websocket_connect",
      arguments: { panel_id: "alpha", server_id: "same-server-id" },
    });
    const betaWs = await client.callTool({
      name: "websocket_connect",
      arguments: { panel_id: "beta", server_id: "same-server-id" },
    });
    assert.notEqual(alphaWs.isError, true);
    assert.notEqual(betaWs.isError, true);
    assert.deepEqual(wsCalls, ["alpha:same-server-id", "beta:same-server-id"]);
  } finally {
    if (client) await client.close();
    if (server) await server.close();
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries({
      PTERODACTYL_PANELS: previousEnv.panels,
      PTERODACTYL_URL: previousEnv.url,
      PTERODACTYL_APP_KEY: previousEnv.app,
      PTERODACTYL_CLIENT_KEY: previousEnv.client,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("invalid multi-panel environment configuration is rejected instead of silently falling back", () => {
  const previousEnv = {
    panels: process.env.PTERODACTYL_PANELS,
    url: process.env.PTERODACTYL_URL,
    app: process.env.PTERODACTYL_APP_KEY,
    client: process.env.PTERODACTYL_CLIENT_KEY,
  };
  const configure = (value) => {
    process.env.PTERODACTYL_PANELS = value;
    delete process.env.PTERODACTYL_URL;
    delete process.env.PTERODACTYL_APP_KEY;
    delete process.env.PTERODACTYL_CLIENT_KEY;
  };

  try {
    configure("{not-json");
    assert.throws(() => PanelRegistry.fromEnvironment(), /valid JSON/);

    configure(JSON.stringify([]));
    assert.throws(() => PanelRegistry.fromEnvironment(), /non-empty JSON array/);

    configure(JSON.stringify([
      { id: "duplicate", url: "https://one.example.test", clientKey: "ptlc_one" },
      { id: "duplicate", url: "https://two.example.test", clientKey: "ptlc_two" },
    ]));
    assert.throws(() => PanelRegistry.fromEnvironment(), /Duplicate Pterodactyl panel id/);

    configure(JSON.stringify([{ id: "bad id", url: "https://panel.example.test", clientKey: "ptlc_one" }]));
    assert.throws(() => PanelRegistry.fromEnvironment(), /Invalid panel id/);

    configure(JSON.stringify([{ id: "alpha", url: "ftp://panel.example.test", clientKey: "ptlc_one" }]));
    assert.throws(() => PanelRegistry.fromEnvironment(), /HTTP\(S\) URL/);

    configure(JSON.stringify([{ id: "alpha", url: "https://user:pass@panel.example.test", clientKey: "ptlc_one" }]));
    assert.throws(() => PanelRegistry.fromEnvironment(), /without embedded credentials/);

    configure(JSON.stringify([{ id: "alpha", url: "https://panel.example.test" }]));
    assert.throws(() => PanelRegistry.fromEnvironment(), /must have appKey and\/or clientKey/);

    configure(JSON.stringify([{ id: "alpha", url: "https://panel.example.test", clientKey: "not-a-client-key" }]));
    assert.throws(() => PanelRegistry.fromEnvironment(), /Client API key/);

    configure(JSON.stringify([{ id: "alpha", url: "https://panel.example.test", appKey: "ptlc_wrong-prefix" }]));
    assert.throws(() => PanelRegistry.fromEnvironment(), /Application API key/);

    configure(JSON.stringify([{ id: "alpha", url: "https://panel.example.test", clientKey: "ptlc_one" }]));
    process.env.PTERODACTYL_URL = "https://legacy.example.test";
    assert.throws(() => PanelRegistry.fromEnvironment(), /not both/);
  } finally {
    for (const [key, value] of Object.entries({
      PTERODACTYL_PANELS: previousEnv.panels,
      PTERODACTYL_URL: previousEnv.url,
      PTERODACTYL_APP_KEY: previousEnv.app,
      PTERODACTYL_CLIENT_KEY: previousEnv.client,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
