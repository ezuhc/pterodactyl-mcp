import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.cwd();
const html = await readFile(join(root, "public/command-center.html"), "utf8");
const source = await readFile(join(root, "src/command-center.ts"), "utf8");
const script = html.slice(html.indexOf("<script>") + 8, html.indexOf("</script>"));

test("composer offers MCP peers, room broadcast, and direct model targets", () => {
  assert.match(html, /<label for="chatProvider">SEND TO<\/label>/);
  assert.match(script, /AI PEERS · MCP INBOX/);
  assert.match(script, /DIRECT MODEL API/);
  assert.match(script, /room\.textContent="Shared room · everyone"/);
  assert.match(script, /opt\.value="peer:"\+a\.id/);
  assert.match(script, /opt\.value="provider:"\+p\.provider/);
});

test("chat target selection survives dashboard refreshes", () => {
  assert.match(script, /const select=\$\("chatProvider"\),selectedTarget=select\.value/);
  assert.match(script, /if\(valid\)select\.value=selectedTarget/);
  assert.match(script, /refreshInFlight=false/);
  assert.match(script, /if\(refreshInFlight\|\|!token\)return/);
});

test("direct peer messages are queued for the selected project member", () => {
  assert.match(script, /target\.startsWith\("peer:"\)/);
  assert.match(script, /recipientAgentId:peerId/);
  assert.match(source, /app\.post\("\/api\/projects\/:id\/messages"/);
  assert.match(source, /delivery_status\) VALUES\(\$1,\$2,\$3,\$4,\$5,'direct_message',\$6,'queued'\)/);
  assert.match(source, /JOIN cc_project_members m ON m\.agent_id=a\.id WHERE a\.id=\$1 AND m\.project_id=\$2/);
});

test("queued peer messages have authenticated inbox read and reply tools", () => {
  assert.match(source, /server\.tool\("peer_inbox_list"/);
  assert.match(source, /server\.tool\("peer_inbox_update"/);
  assert.match(source, /recipient_agent_id=\$1/);
  assert.match(source, /recipient_agent_id=\$3/);
  assert.match(source, /if\(identity\.role!=="peer"\)/);
});

test("private messages are recipient-filtered in dashboard and MCP history", () => {
  assert.match(source, /recipient_agent_id IS NULL OR \$2::boolean OR recipient_agent_id=\$3 OR sender_id=\$3/);
  assert.match(source, /recipient_agent_id IS NULL OR recipient_agent_id=\$3 OR sender_id=\$3/);
  assert.match(source, /ALTER TABLE cc_messages ADD COLUMN IF NOT EXISTS recipient_agent_id/);
});

test("the dashboard exposes live feedback and responsive layout rules", () => {
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /@media\(max-width:980px\)/);
  assert.match(html, /@media\(max-width:600px\)/);
  assert.match(html, /delivery-status/);
});
