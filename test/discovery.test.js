import test from "node:test";
import assert from "node:assert/strict";
import { searchServersAcrossPanels } from "../dist/tools/discovery.js";

function server(identifier, name, extra = {}) {
  return {
    identifier,
    name,
    uuid: `uuid-${identifier}`,
    node: "node-a",
    description: "",
    status: "offline",
    ...extra,
  };
}

function registry(definitions) {
  return {
    listSafe: () => definitions.map(({ id, name, enabled = true }) => ({
      id, name, client_api_enabled: enabled,
    })),
    get: (id) => {
      const item = definitions.find((entry) => entry.id === id);
      if (!item) throw new Error(`unknown panel ${id}`);
      return { client: item.enabled === false ? undefined : { client: { listServers: item.listServers } } };
    },
  };
}

function fractal(rows, currentPage, totalPages) {
  return {
    object: "list",
    data: rows.map((attributes) => ({ object: "server", attributes })),
    meta: { pagination: { current_page: currentPage, total_pages: totalPages } },
  };
}

test("cross-panel discovery keeps panel/server pairs distinct and tolerates partial failures", async () => {
  const calls = [];
  const reg = registry([
    { id: "alpha", name: "Alpha", listServers: async ({ page, per_page }) => {
      calls.push(["alpha", page, per_page]);
      return fractal([server("same01", "EzUHC Survival")], page, 1);
    } },
    { id: "beta", name: "Beta", listServers: async ({ page, per_page }) => {
      calls.push(["beta", page, per_page]);
      return fractal([server("same01", "EzUHC Lobby", { description: "public lobby" })], page, 1);
    } },
    { id: "admin-only", name: "Admin Only", enabled: false },
    { id: "broken", name: "Broken", listServers: async () => {
      throw new Error("Request failed with key ptlc_SUPERSECRET123 and Bearer hidden-token");
    } },
  ]);

  const result = await searchServersAcrossPanels(reg, { query: "ezuhc" });
  assert.equal(result.results.length, 2);
  assert.deepEqual(result.results.map(({ panel_id, server_id }) => [panel_id, server_id]), [
    ["alpha", "same01"], ["beta", "same01"],
  ]);
  assert.equal(result.results[1].name, "EzUHC Lobby");
  assert.equal(result.skipped_panels[0].panel_id, "admin-only");
  assert.equal(result.failed_panels.length, 1);
  assert.equal(result.failed_panels[0].panel_id, "broken");
  assert.equal(result.failed_panels[0].error.includes("SUPERSECRET"), false);
  assert.equal(result.failed_panels[0].error.includes("hidden-token"), false);
  assert.equal(JSON.stringify(result).includes("ptlc_"), false);
  assert.equal(calls.length, 2);
  assert.ok(result.instructions.includes("same result"));
});

test("discovery follows pages up to its configured cap and reports truncation", async () => {
  const pages = [];
  const reg = registry([{
    id: "large", name: "Large Panel", listServers: async ({ page, per_page }) => {
      pages.push(page);
      assert.equal(per_page, 100);
      const rows = Array.from({ length: 100 }, (_, index) => server(`id-${page}-${index}`, `Server ${page}-${index}`));
      return fractal(rows, page, 30);
    },
  }]);
  const result = await searchServersAcrossPanels(reg, { max_pages: 2 });
  assert.deepEqual(pages, [1, 2]);
  assert.equal(result.results.length, 200);
  assert.deepEqual(result.pagination_truncated, [{
    panel_id: "large", panel_name: "Large Panel", pages_scanned: 2, total_pages: 30,
  }]);
});

test("discovery clamps direct helper options to the hard 20-page maximum", async () => {
  const pages = [];
  const reg = registry([{
    id: "large", name: "Large", listServers: async ({ page }) => {
      pages.push(page);
      const rows = Array.from({ length: 100 }, (_, index) => server(`id-${page}-${index}`, `Server ${page}-${index}`));
      return fractal(rows, page, 50);
    },
  }]);
  const result = await searchServersAcrossPanels(reg, { max_pages: 999 });
  assert.equal(pages.length, 20);
  assert.deepEqual(pages, Array.from({ length: 20 }, (_, index) => index + 1));
  assert.equal(result.pagination_truncated[0].total_pages, 50);
});
