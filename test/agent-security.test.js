import test from "node:test";
import assert from "node:assert/strict";
import { isToolAllowed } from "../dist/lib/agent-authorization.js";

test("all enrolled peers and the bootstrap operator have identical access to every MCP tool", () => {
  const tools = ["get_server", "server_power", "server_command", "write_file", "delete_files", "admin_delete_server", "admin_create_user", "create_api_key", "restore_backup", "reinstall_server", "agent_create", "agent_revoke", "room_send", "activity_history", "unknown_future_tool"];
  for (const tool of tools) {
    assert.equal(isToolAllowed(tool, "peer"), true, `peer should have ${tool}`);
    assert.equal(isToolAllowed(tool, "owner"), true, `operator should have ${tool}`);
  }
  assert.equal(isToolAllowed("server_power", "manager"), false);
  assert.equal(isToolAllowed("server_power", "worker"), false);
  assert.equal(isToolAllowed("server_power", "observer"), false);
});
