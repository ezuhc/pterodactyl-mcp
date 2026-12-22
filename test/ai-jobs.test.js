import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_JOB_DEPTH,
  MAX_JOB_PROMPT_CHARS,
  STALE_JOB_MS,
  canChain,
  chainPrompt,
  dailyCapReached,
  isApiTarget,
  parseDailyCap,
  resolveJobTarget,
  staleJobAction,
  workerMessages,
} from "../dist/lib/ai-jobs.js";

test("api targets are providers and any; peer ids are manual", () => {
  assert.equal(isApiTarget("any"), true);
  assert.equal(isApiTarget("google"), true);
  assert.equal(isApiTarget("router_0123456789abcdef0123"), true);
  assert.equal(isApiTarget("agent_0123456789abcdef0123"), false);
  assert.equal(isApiTarget("owner"), false);
});

test("dispatch fails fast when no worker is connected, with setup instructions", () => {
  assert.throws(() => resolveJobTarget("any", [], ["agent_x"]), /No AI worker is connected.*AI Connections/s);
  assert.throws(() => resolveJobTarget("google", [], []), /not connected.*openrouter\/free/s);
  assert.throws(() => resolveJobTarget("nope", ["google"], ["agent_x"]), /Unknown job target "nope".*google, agent_x, any/s);
});

test("valid targets resolve to provider, any or peer", () => {
  assert.deepEqual(resolveJobTarget("any", ["google"], []), { kind: "any", target: "any" });
  assert.deepEqual(resolveJobTarget("google", ["google"], []), { kind: "provider", target: "google" });
  assert.deepEqual(resolveJobTarget("agent_x", [], ["agent_x"]), { kind: "peer", target: "agent_x" });
});

test("chaining stops at the depth cap", () => {
  assert.equal(canChain(0), true);
  assert.equal(canChain(MAX_JOB_DEPTH - 1), true);
  assert.equal(canChain(MAX_JOB_DEPTH), false);
  assert.equal(canChain(MAX_JOB_DEPTH + 5), false);
});

test("daily cap parses env and blocks at the limit", () => {
  assert.equal(parseDailyCap(undefined), 60);
  assert.equal(parseDailyCap("0"), 60);
  assert.equal(parseDailyCap("junk"), 60);
  assert.equal(parseDailyCap("25"), 25);
  assert.equal(dailyCapReached(59, 60), false);
  assert.equal(dailyCapReached(60, 60), true);
});

test("stale running jobs requeue until attempts run out, then fail", () => {
  const now = 1_000_000_000;
  assert.equal(staleJobAction(1, now - STALE_JOB_MS + 1, now), "keep");
  assert.equal(staleJobAction(1, now - STALE_JOB_MS, now), "requeue");
  assert.equal(staleJobAction(2, now - STALE_JOB_MS - 1, now), "requeue");
  assert.equal(staleJobAction(3, now - STALE_JOB_MS - 1, now), "fail");
  assert.equal(staleJobAction(1, NaN, now), "keep");
});

test("worker prompt demands only the artifact, in coding sections", () => {
  const [system, user] = workerMessages("EzPvP", "Add cooldown", "Spec here");
  assert.match(system.content, /only the requested artifact/);
  assert.match(system.content, /RESULT.*PATCH.*TESTS.*RISKS/s);
  assert.match(system.content, /BLOCKED:/);
  assert.equal(user.content, "Job: Add cooldown\n\nSpec here");
});

test("chain prompt carries instruction plus previous result within the cap", () => {
  assert.equal(chainPrompt("Review it", "PATCH x"), "Review it\n\nPrevious worker result:\nPATCH x");
  assert.match(chainPrompt("", "r"), /Review the previous worker result/);
  assert.equal(chainPrompt("x", "y".repeat(MAX_JOB_PROMPT_CHARS * 2)).length, MAX_JOB_PROMPT_CHARS);
});
