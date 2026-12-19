import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeFilename, normalizeTurns } from "../dist/command-center.js";

test("file names keep letters like r and n and only lose path separators", () => {
  assert.equal(sanitizeFilename("server.properties"), "server.properties");
  assert.equal(sanitizeFilename("run server.properties"), "run server.properties");
  assert.equal(sanitizeFilename("plugins/Hunger.jar"), "plugins_Hunger.jar");
  assert.equal(sanitizeFilename("a\\b\r\nc.txt"), "a_b__c.txt");
  assert.equal(sanitizeFilename("   "), "");
});

test("AI provider history is trimmed and merged so Anthropic and Gemini accept it", () => {
  const turns = normalizeTurns([
    { role: "system", content: "ctx" },
    { role: "assistant", content: "stale reply" },
    { role: "user", content: "hello" },
    { role: "assistant", content: "A" },
    { role: "assistant", content: "B" },
    { role: "user", content: "next" },
  ]);
  assert.deepEqual(turns, [
    { role: "user", content: "hello" },
    { role: "assistant", content: "A\n\nB" },
    { role: "user", content: "next" },
  ]);
});
