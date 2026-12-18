import test from "node:test";
import assert from "node:assert/strict";
import { hasAccess, parseAccessScope } from "../dist/lib/access-scope.js";

test("accepts only the three supported MCP access scopes", () => {
  assert.equal(parseAccessScope("pterodactyl"), "pterodactyl");
  assert.equal(parseAccessScope("command_center"), "command_center");
  assert.equal(parseAccessScope("both"), "both");
  assert.equal(parseAccessScope(undefined), "both");
  assert.throws(() => parseAccessScope("admin"), /Access scope/);
});

test("tool capability membership is isolated by scope", () => {
  assert.equal(hasAccess("pterodactyl", "pterodactyl"), true);
  assert.equal(hasAccess("pterodactyl", "command_center"), false);
  assert.equal(hasAccess("command_center", "pterodactyl"), false);
  assert.equal(hasAccess("command_center", "command_center"), true);
  assert.equal(hasAccess("both", "pterodactyl"), true);
  assert.equal(hasAccess("both", "command_center"), true);
});
