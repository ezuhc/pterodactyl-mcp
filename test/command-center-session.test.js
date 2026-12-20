import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  SESSION_COOKIE,
  REMEMBER_SESSION_SECONDS,
  parseCookieHeader,
  sessionCookie,
  clearSessionCookie,
} from "../dist/command-center.js";

test("saved session lasts 30 days when staying signed in", () => {
  assert.equal(REMEMBER_SESSION_SECONDS, 30 * 24 * 60 * 60);
});

test("session cookie is HttpOnly, SameSite=Lax and Secure on HTTPS", () => {
  const cookie = sessionCookie("abc123", { secure: true, maxAgeSeconds: REMEMBER_SESSION_SECONDS });
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=abc123;`));
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, new RegExp(`Max-Age=${REMEMBER_SESSION_SECONDS}`));
});

test("browser-session cookie has no Max-Age, so closing the browser forgets it", () => {
  const cookie = sessionCookie("abc123", { secure: false });
  assert.doesNotMatch(cookie, /Max-Age/);
  assert.doesNotMatch(cookie, /Secure/);
  assert.match(cookie, /HttpOnly/);
});

test("signing out clears the session cookie", () => {
  const cookie = clearSessionCookie(true);
  assert.match(cookie, new RegExp(`^${SESSION_COOKIE}=;`));
  assert.match(cookie, /Max-Age=0/);
  assert.match(cookie, /HttpOnly/);
});

test("cookie header parsing finds the session among other cookies", () => {
  const parsed = parseCookieHeader(`theme=dark; ${SESSION_COOKIE}=tok%20en; other=1`);
  assert.equal(parsed[SESSION_COOKIE], "tok en");
  assert.equal(parsed.theme, "dark");
  assert.deepEqual(parseCookieHeader(undefined), {});
  assert.deepEqual(parseCookieHeader(""), {});
  assert.deepEqual(parseCookieHeader("not-a-cookie"), {});
});

test("dashboard restores a saved session and never stores the operator token", async () => {
  const html = await readFile(new URL("../public/command-center.html", import.meta.url), "utf8");
  assert.match(html, /\/api\/session/);
  assert.match(html, /rememberMe/);
  assert.match(html, /Stay signed in on this device/);
  assert.match(html, /Restoring session/);
  assert.doesNotMatch(html, /localStorage\.setItem\([^)]*token/i);
  assert.doesNotMatch(html, /held in page memory only/);
});
