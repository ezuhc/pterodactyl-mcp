import test from "node:test";
import assert from "node:assert/strict";
import {
  ProviderError, classifyFailure, fallbackOrder, friendlyFailure, isRetryable,
  parseRetryAfter, runWithFallback, toProviderError, withRetry,
} from "../dist/lib/provider-fallback.js";
import { isScopeWithin } from "../dist/lib/access-scope.js";

test("failures are classified the way each provider actually reports them", () => {
  assert.equal(classifyFailure(429, "You exceeded your current quota, please check your plan and billing details."), "quota");
  assert.equal(classifyFailure(429, "insufficient_quota"), "quota");
  assert.equal(classifyFailure(400, "Your credit balance is too low to access the Anthropic API."), "quota");
  assert.equal(classifyFailure(402, ""), "quota");
  assert.equal(classifyFailure(429, "Rate limit reached for requests per minute"), "rate_limit");
  assert.equal(classifyFailure(401, "Incorrect API key provided"), "auth");
  assert.equal(classifyFailure(403, "forbidden"), "auth");
  assert.equal(classifyFailure(408, ""), "timeout");
  assert.equal(classifyFailure(503, "unavailable"), "server");
  assert.equal(classifyFailure(529, "Overloaded"), "server");
  assert.equal(classifyFailure(404, "model not found"), "bad_request");
  assert.equal(classifyFailure(undefined, "weird"), "unknown");
});

test("only transient failures are retryable", () => {
  for (const kind of ["rate_limit", "server", "network"]) assert.equal(isRetryable(kind), true, kind);
  for (const kind of ["quota", "auth", "timeout", "empty", "bad_request", "key_unreadable", "unknown"]) assert.equal(isRetryable(kind), false, kind);
});

test("Retry-After is parsed and capped", () => {
  assert.equal(parseRetryAfter("2"), 2000);
  assert.equal(parseRetryAfter("0"), 0);
  assert.equal(parseRetryAfter("99999"), 60000);
  assert.equal(parseRetryAfter(""), undefined);
  assert.equal(parseRetryAfter(null), undefined);
  assert.equal(parseRetryAfter("not a date"), undefined);
  const soon = parseRetryAfter(new Date(Date.now() + 5000).toUTCString());
  assert.ok(soon !== undefined && soon >= 3000 && soon <= 6000, String(soon));
});

test("fallback order puts the selected AI first, dedupes, and can be switched off", () => {
  assert.deepEqual(fallbackOrder("openai", ["anthropic", "openai", "google", "anthropic"], true), ["openai", "anthropic", "google"]);
  assert.deepEqual(fallbackOrder("openai", ["anthropic", "openai"], false), ["openai"]);
  assert.deepEqual(fallbackOrder("gone", ["a", "b"], true), ["gone", "a", "b"]);
});

test("runWithFallback stops at the first success and reports every failure", async () => {
  const calls = [];
  const result = await runWithFallback(["a", "b", "c"], async (provider) => {
    calls.push(provider);
    if (provider === "a") throw new ProviderError("no credit", "quota", 429);
    return `answer from ${provider}`;
  });
  assert.equal(result.ok, true);
  assert.equal(result.provider, "b");
  assert.equal(result.value, "answer from b");
  assert.deepEqual(calls, ["a", "b"], "c must not be called after b succeeds");
  assert.deepEqual(result.failures.map((f) => [f.provider, f.error.kind]), [["a", "quota"]]);
});

test("runWithFallback reports ok=false when every provider fails, wrapping unexpected errors", async () => {
  const result = await runWithFallback(["a", "b"], async (provider) => {
    if (provider === "a") throw new ProviderError("down", "server", 503);
    throw new TypeError("boom");
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.failures.map((f) => [f.provider, f.error.kind]), [["a", "server"], ["b", "unknown"]]);
  assert.equal(toProviderError("plain string").kind, "unknown");
});

test("withRetry retries a transient failure exactly once and never retries quota or auth", async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };

  let attempts = 0;
  const value = await withRetry(async () => { attempts += 1; if (attempts === 1) throw new ProviderError("slow down", "rate_limit", 429, 2000); return "ok"; }, sleep);
  assert.equal(value, "ok"); assert.equal(attempts, 2); assert.deepEqual(waits, [2000]);

  attempts = 0;
  await assert.rejects(withRetry(async () => { attempts += 1; throw new ProviderError("still down", "server", 503); }, sleep), /still down/);
  assert.equal(attempts, 2, "one retry only");

  attempts = 0;
  await assert.rejects(withRetry(async () => { attempts += 1; throw new ProviderError("no credit", "quota", 429); }, sleep), /no credit/);
  assert.equal(attempts, 1);

  attempts = 0;
  await assert.rejects(withRetry(async () => { attempts += 1; throw new ProviderError("bad key", "auth", 401); }, sleep), /bad key/);
  assert.equal(attempts, 1);

  attempts = 0;
  await assert.rejects(withRetry(async () => { attempts += 1; throw new ProviderError("wait a long time", "rate_limit", 429, 30000); }, sleep), /wait a long time/);
  assert.equal(attempts, 1, "a long Retry-After is not worth waiting for; fall back instead");
});

test("friendly messages name the AI and say what to do", () => {
  assert.match(friendlyFailure("OPENAI", new ProviderError("x", "quota")), /OPENAI has run out of credit or quota/);
  assert.match(friendlyFailure("OPENAI", new ProviderError("x", "auth")), /re-enter it/i);
  assert.match(friendlyFailure("DEEPSEEK", new ProviderError("x", "server", 503)), /DEEPSEEK is having an outage \(HTTP 503\)/);
  assert.match(friendlyFailure("GEMINI", new ProviderError("x", "key_unreadable")), /COMMAND_CENTER_ENCRYPTION_KEY/);
  assert.match(friendlyFailure("X", new ProviderError("model gone", "bad_request")), /model gone/);
  assert.match(friendlyFailure("X", new ProviderError("odd", "unknown")), /X failed: odd/);
});

test("a peer can never create a peer with more access than its own", () => {
  assert.equal(isScopeWithin("both", "both"), true);
  assert.equal(isScopeWithin("pterodactyl", "both"), true);
  assert.equal(isScopeWithin("command_center", "both"), true);
  assert.equal(isScopeWithin("command_center", "command_center"), true);
  assert.equal(isScopeWithin("both", "command_center"), false);
  assert.equal(isScopeWithin("pterodactyl", "command_center"), false);
  assert.equal(isScopeWithin("both", "pterodactyl"), false);
  assert.equal(isScopeWithin("command_center", "pterodactyl"), false);
});
