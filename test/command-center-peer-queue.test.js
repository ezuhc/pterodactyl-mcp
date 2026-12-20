import test from "node:test";
import assert from "node:assert/strict";
import { registerCommandCenterTools } from "../dist/command-center.js";

test("Command Centre registers project-scoped MCP request and reply tools", () => {
  const tools = new Map();
  const server = {
    tool(name, description, inputSchema, handler) {
      tools.set(name, { description, inputSchema, handler });
    },
  };

  registerCommandCenterTools(server);

  assert.ok(tools.has("room_next_request"), "peer inbox polling tool must be exposed");
  assert.ok(tools.has("room_reply"), "peer reply tool must be exposed");
  assert.match(tools.get("room_next_request").description, /pull-based/i);
  assert.match(tools.get("room_reply").description, /claim_token/i);

  const replySchema = tools.get("room_reply").inputSchema;
  assert.equal(replySchema.request_id.safeParse("request_" + "a".repeat(20)).success, true);
  assert.equal(replySchema.request_id.safeParse("request_short").success, false);
  assert.equal(replySchema.claim_token.safeParse("x".repeat(31)).success, false);
  assert.equal(replySchema.claim_token.safeParse("x".repeat(32)).success, true);
  assert.equal(replySchema.body.safeParse("A valid reply").success, true);
  assert.equal(replySchema.body.safeParse("").success, false);
});
