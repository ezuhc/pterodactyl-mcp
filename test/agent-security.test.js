import test from "node:test";
import assert from "node:assert/strict";
import { isToolAllowed } from "../dist/lib/agent-authorization.js";

test("explicit role allowlists give managers control without silently granting new tools", () => {
  assert.equal(isToolAllowed("server_power", "manager"), true);
  assert.equal(isToolAllowed("server_command", "manager"), true);
  assert.equal(isToolAllowed("write_file", "manager"), true);
  assert.equal(isToolAllowed("create_backup", "manager"), true);
  assert.equal(isToolAllowed("admin_get_server", "manager"), true);
  assert.equal(isToolAllowed("admin_get_node_config", "manager"), false);
  assert.equal(isToolAllowed("get_backup_download_url", "manager"), false);
  assert.equal(isToolAllowed("list_startup_variables", "manager"), false);
  assert.equal(isToolAllowed("admin_delete_server", "manager"), false);
  assert.equal(isToolAllowed("delete_files", "manager"), false);
  assert.equal(isToolAllowed("delete_database", "manager"), false);
  assert.equal(isToolAllowed("restore_backup", "manager"), false);
  assert.equal(isToolAllowed("reinstall_server", "manager"), false);
  assert.equal(isToolAllowed("create_api_key", "manager"), false);
  assert.equal(isToolAllowed("unknown_future_mutating_tool", "manager"), false);
});

test("workers and observers receive only their intended operational permissions", () => {
  assert.equal(isToolAllowed("get_server", "worker"), true);
  assert.equal(isToolAllowed("read_file", "worker"), true);
  assert.equal(isToolAllowed("write_file", "worker"), true);
  assert.equal(isToolAllowed("create_folder", "worker"), true);
  assert.equal(isToolAllowed("server_power", "worker"), false);
  assert.equal(isToolAllowed("server_command", "worker"), false);
  assert.equal(isToolAllowed("delete_files", "worker"), false);
  assert.equal(isToolAllowed("admin_create_server", "worker"), false);

  assert.equal(isToolAllowed("get_server", "observer"), true);
  assert.equal(isToolAllowed("read_file", "observer"), true);
  assert.equal(isToolAllowed("write_file", "observer"), false);
  assert.equal(isToolAllowed("agent_message_send", "observer"), true); // handler applies its stricter role check
  assert.equal(isToolAllowed("unknown_tool", "observer"), false);
  assert.equal(isToolAllowed("unknown_future_tool", "owner"), true);
});
