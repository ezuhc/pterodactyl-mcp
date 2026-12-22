#!/usr/bin/env node
import "dotenv/config";
import express, { type Request, type Response } from "express";
import { randomBytes, createHash, timingSafeEqual, createCipheriv, createDecipheriv } from "node:crypto";
import { join } from "node:path";
import { Pool } from "pg";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { currentAgent, type AgentIdentity } from "./lib/agent-context.js";
import { hasAccess, isScopeWithin, parseAccessScope, type AccessScope } from "./lib/access-scope.js";
import { ProviderError, classifyFailure, fallbackOrder, friendlyFailure, parseRetryAfter, runWithFallback, toProviderError, withRetry, type FailureKind } from "./lib/provider-fallback.js";
import { FREE_WORKER_SETUP, MAX_JOB_PROMPT_CHARS, MAX_JOB_RESULT_CHARS, canChain, chainPrompt, dailyCapReached, parseDailyCap, resolveJobTarget, staleJobAction, workerMessages } from "./lib/ai-jobs.js";
import { z } from "zod";

const ADMIN_TOKEN = process.env.COMMAND_CENTER_ADMIN_TOKEN ?? "";
const ENCRYPTION_SECRET = process.env.COMMAND_CENTER_ENCRYPTION_KEY ?? "";
const ENCRYPTION_KEY = /^[0-9a-f]{64}$/i.test(ENCRYPTION_SECRET)
  ? Buffer.from(ENCRYPTION_SECRET, "hex")
  : createHash("sha256").update(ENCRYPTION_SECRET || "missing-command-center-key", "utf8").digest();
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const pool = new Pool({
  connectionString: DATABASE_URL || "postgresql://not-configured/not-configured",
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined,
  max: 8,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 8000,
  statement_timeout: 30000,
  keepAlive: true,
});
// Without a listener, a dropped idle connection (database restart or maintenance) crashes the process.
pool.on("error", (error) => { console.error("PostgreSQL pool error (will reconnect):", error.message); });
export const isCommandCenterConfigured = () => Boolean(DATABASE_URL);
export async function initializeCommandCenter() {
  if (!DATABASE_URL) return false;
  // A misconfigured secret must not take the Pterodactyl tools down with it:
  // log loudly and keep running degraded (peer tokens still authenticate).
  if (ADMIN_TOKEN.length < 32) console.error("WARNING: COMMAND_CENTER_ADMIN_TOKEN should be at least 32 characters.");
  if (ENCRYPTION_SECRET.length < 32) console.error("WARNING: COMMAND_CENTER_ENCRYPTION_KEY should be at least 32 random characters or 64 hex characters.");
  // A database that is briefly unavailable (or expired) must not stop the Pterodactyl tools from starting.
  for (let attempt = 1; attempt <= 4; attempt++) {
    try { await initDb(); startJobDispatcher(); return true; }
    catch (error) {
      console.error(`Command Centre database setup failed (attempt ${attempt}/4):`, error instanceof Error ? error.message : error);
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 3000 * attempt));
    }
  }
  console.error("Command Centre database is unreachable. Starting in degraded mode: the owner token and the Pterodactyl tools keep working. Retrying every 30 seconds.");
  const retry = setInterval(async () => {
    try { await initDb(); clearInterval(retry); startJobDispatcher(); console.error("Command Centre database connected."); }
    catch { /* keep trying */ }
  }, 30000);
  retry.unref();
  return true;
}
const providers = ["openai", "anthropic", "google", "deepseek"] as const;
type NativeProvider = typeof providers[number];
type Provider = NativeProvider | `router_${string}`;
type Identity = { id: string; name: string; role: "admin" | "peer" };
const defaults: Record<NativeProvider, string> = { openai: "gpt-4.1-mini", anthropic: "claude-sonnet-4-5", google: "gemini-2.5-flash", deepseek: "deepseek-chat" };
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
function equalSecret(a: string, b: string) { const x=Buffer.from(digest(a),"hex"), y=Buffer.from(digest(b),"hex"); return timingSafeEqual(x,y); }
function encrypt(value: string) { const iv=randomBytes(12); const cipher=createCipheriv("aes-256-gcm",ENCRYPTION_KEY,iv); const body=Buffer.concat([cipher.update(value,"utf8"),cipher.final()]); return Buffer.concat([iv,cipher.getAuthTag(),body]).toString("base64"); }
function decrypt(value: string) { const raw=Buffer.from(value,"base64"); const iv=raw.subarray(0,12), tag=raw.subarray(12,28), body=raw.subarray(28); const decipher=createDecipheriv("aes-256-gcm",ENCRYPTION_KEY,iv); decipher.setAuthTag(tag); return Buffer.concat([decipher.update(body),decipher.final()]).toString("utf8"); }
const id = (prefix: string) => `${prefix}_${randomBytes(10).toString("hex")}`;
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const safeProvider = (v: unknown): Provider => { if (typeof v !== "string") throw new Error("Unsupported AI provider."); if (providers.includes(v as NativeProvider) || /^router_[a-f0-9]{20}$/.test(v)) return v as Provider; throw new Error("Unsupported AI provider."); };

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cc_agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, access_scope TEXT NOT NULL DEFAULT 'both', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now());
    ALTER TABLE cc_agents ADD COLUMN IF NOT EXISTS access_scope TEXT NOT NULL DEFAULT 'both';
    CREATE TABLE IF NOT EXISTS cc_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS cc_project_members (project_id TEXT NOT NULL REFERENCES cc_projects(id) ON DELETE CASCADE, agent_id TEXT NOT NULL REFERENCES cc_agents(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(project_id, agent_id));
    CREATE TABLE IF NOT EXISTS cc_messages (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES cc_projects(id) ON DELETE CASCADE, sender_id TEXT NOT NULL, sender_name TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'chat', provider TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS cc_messages_project_time ON cc_messages(project_id, created_at);
    CREATE TABLE IF NOT EXISTS cc_tasks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES cc_projects(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', assignee TEXT, result TEXT, created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS cc_tasks_project_time ON cc_tasks(project_id, created_at);
    CREATE TABLE IF NOT EXISTS cc_reports (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES cc_projects(id) ON DELETE CASCADE, title TEXT NOT NULL, body TEXT NOT NULL, provider TEXT, created_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS cc_reports_project_time ON cc_reports(project_id, created_at);
    CREATE TABLE IF NOT EXISTS cc_activity (seq BIGSERIAL PRIMARY KEY, project_id TEXT NOT NULL REFERENCES cc_projects(id) ON DELETE CASCADE, actor_id TEXT NOT NULL, actor_name TEXT NOT NULL, type TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS cc_activity_project_seq ON cc_activity(project_id, seq);
    CREATE TABLE IF NOT EXISTS cc_provider_configs (provider TEXT PRIMARY KEY, encrypted_api_key TEXT NOT NULL, model TEXT NOT NULL, base_url TEXT, display_name TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    ALTER TABLE cc_provider_configs ADD COLUMN IF NOT EXISTS base_url TEXT;
    ALTER TABLE cc_provider_configs ADD COLUMN IF NOT EXISTS display_name TEXT;
    CREATE TABLE IF NOT EXISTS cc_agent_active_projects (agent_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES cc_projects(id) ON DELETE CASCADE, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS cc_files (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES cc_projects(id) ON DELETE CASCADE, filename TEXT NOT NULL, content_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, content BYTEA NOT NULL, uploaded_by TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS cc_files_project_time ON cc_files(project_id, created_at);
    CREATE TABLE IF NOT EXISTS cc_sessions (token_hash TEXT PRIMARY KEY, identity_id TEXT NOT NULL, identity_name TEXT NOT NULL, role TEXT NOT NULL, access_scope TEXT NOT NULL DEFAULT 'both', credential_fingerprint TEXT NOT NULL DEFAULT '', expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE INDEX IF NOT EXISTS cc_sessions_expires ON cc_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS cc_sessions_identity ON cc_sessions(identity_id);
    CREATE TABLE IF NOT EXISTS cc_jobs (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES cc_projects(id) ON DELETE CASCADE, title TEXT NOT NULL, prompt TEXT NOT NULL, target TEXT NOT NULL, requester_id TEXT NOT NULL, requester_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', result TEXT, error TEXT, parent_job_id TEXT, depth INTEGER NOT NULL DEFAULT 0, then_target TEXT, then_instruction TEXT, attempts INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), started_at TIMESTAMPTZ, finished_at TIMESTAMPTZ);
    CREATE INDEX IF NOT EXISTS cc_jobs_status_created ON cc_jobs(status, created_at);
    CREATE INDEX IF NOT EXISTS cc_jobs_project_created ON cc_jobs(project_id, created_at);
  `);
  const existing = await pool.query("SELECT id FROM cc_projects LIMIT 1");
  if (!existing.rowCount) {
    const projectId = id("project");
    await pool.query("INSERT INTO cc_projects(id,name,description) VALUES($1,$2,$3)", [projectId,"EzUHC Network","Shared workspace for server development, operations, and AI collaboration."]);
  }
}

/** Scope as stored in the DB: unknown/empty values fail closed instead of defaulting to full access. */
export function storedScope(value: unknown): AccessScope {
  return value === "pterodactyl" || value === "command_center" || value === "both" ? value : "command_center";
}

export async function authenticateCommandCenterToken(token: string): Promise<{id:string,name:string,role:"owner"|"peer",accessScope:AccessScope}|undefined> {
  if (!DATABASE_URL) return undefined;
  if (ADMIN_TOKEN && equalSecret(token, ADMIN_TOKEN)) return { id: "owner", name: "Workspace Owner", role: "owner", accessScope: "both" };
  const found = await pool.query("SELECT id,name,access_scope FROM cc_agents WHERE token_hash=$1", [digest(token)]);
  if (!found.rowCount) return undefined;
  await pool.query("UPDATE cc_agents SET last_seen_at=now() WHERE id=$1 AND last_seen_at < now() - interval '5 minutes'", [found.rows[0].id]);
  return { id: found.rows[0].id, name: found.rows[0].name, role: "peer", accessScope: storedScope(found.rows[0].access_scope) };
}
// ── Browser sessions ────────────────────────────────────────────────────────
// The dashboard operator token itself is never stored in the browser. Signing
// in exchanges it once for a random session token kept in an HttpOnly cookie;
// only its SHA-256 hash is stored here, so a database leak does not hand out
// live sessions, and signing out (or revoking a peer, or rotating the
// operator token) kills the session immediately.
export const SESSION_COOKIE = "ezuhc_cc_session";
export const REMEMBER_SESSION_SECONDS = 30 * 24 * 60 * 60; // "stay signed in": 30 days
const SESSION_ONLY_SECONDS = 12 * 60 * 60; // unchecked: browser-session cookie, 12h server cap

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const raw = part.slice(eq + 1).trim();
    if (!name || name in out) continue;
    try { out[name] = decodeURIComponent(raw); } catch { out[name] = raw; }
  }
  return out;
}

export function sessionCookie(value: string, options: { secure: boolean; maxAgeSeconds?: number }): string {
  const parts = [`${SESSION_COOKIE}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax"];
  if (options.secure) parts.push("Secure");
  if (options.maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`);
  return parts.join("; ");
}

export function clearSessionCookie(secure: boolean): string {
  return sessionCookie("", { secure, maxAgeSeconds: 0 });
}

function isSecureRequest(req: Request): boolean {
  // Render terminates TLS in front of the app, so req.secure alone is false there.
  const forwarded = String(req.header("x-forwarded-proto") ?? "").split(",")[0].trim().toLowerCase();
  return Boolean((req as { secure?: boolean }).secure) || forwarded === "https";
}

type TokenIdentity = { id: string; name: string; role: "owner" | "peer"; accessScope: AccessScope };

async function createSession(identity: TokenIdentity, credential: string, remember: boolean) {
  const token = randomBytes(32).toString("base64url");
  const seconds = remember ? REMEMBER_SESSION_SECONDS : SESSION_ONLY_SECONDS;
  const expiresAt = new Date(Date.now() + seconds * 1000);
  await pool.query("DELETE FROM cc_sessions WHERE expires_at <= now()");
  await pool.query(
    "INSERT INTO cc_sessions(token_hash,identity_id,identity_name,role,access_scope,credential_fingerprint,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [digest(token), identity.id, identity.name, identity.role, identity.accessScope, digest(credential), expiresAt],
  );
  return { token, expiresAt };
}

async function identityFromSession(req: Request): Promise<TokenIdentity | undefined> {
  const value = parseCookieHeader(req.header("cookie"))[SESSION_COOKIE];
  if (!value) return undefined;
  const found = await pool.query(
    "SELECT identity_id,identity_name,role,access_scope,credential_fingerprint FROM cc_sessions WHERE token_hash=$1 AND expires_at > now()",
    [digest(value)],
  );
  if (!found.rowCount) {
    await pool.query("DELETE FROM cc_sessions WHERE token_hash=$1", [digest(value)]);
    return undefined;
  }
  const row = found.rows[0];
  if (row.role === "owner") {
    // Rotating COMMAND_CENTER_ADMIN_TOKEN must also end saved browser sessions.
    if (!ADMIN_TOKEN || row.credential_fingerprint !== digest(ADMIN_TOKEN)) {
      await pool.query("DELETE FROM cc_sessions WHERE token_hash=$1", [digest(value)]);
      return undefined;
    }
    await pool.query("UPDATE cc_sessions SET last_seen_at=now() WHERE token_hash=$1 AND last_seen_at < now() - interval '5 minutes'", [digest(value)]);
    return { id: "owner", name: "Workspace Owner", role: "owner", accessScope: "both" };
  }
  // A peer session only lives as long as the peer itself does.
  const agent = await pool.query("SELECT id,name,access_scope,token_hash FROM cc_agents WHERE id=$1", [row.identity_id]);
  if (!agent.rowCount || agent.rows[0].token_hash !== row.credential_fingerprint) {
    // Peer deleted, or its token was rotated: the saved session must not survive either.
    await pool.query("DELETE FROM cc_sessions WHERE identity_id=$1", [row.identity_id]);
    return undefined;
  }
  await pool.query("UPDATE cc_sessions SET last_seen_at=now() WHERE token_hash=$1 AND last_seen_at < now() - interval '5 minutes'", [digest(value)]);
  return { id: agent.rows[0].id, name: agent.rows[0].name, role: "peer", accessScope: storedScope(agent.rows[0].access_scope) };
}

async function deleteSession(req: Request) {
  const value = parseCookieHeader(req.header("cookie"))[SESSION_COOKIE];
  if (value) await pool.query("DELETE FROM cc_sessions WHERE token_hash=$1", [digest(value)]);
}

async function authenticate(req: Request, res: Response, adminOnly = false): Promise<(Identity & { accessScope: AccessScope }) | undefined> {
  if (!DATABASE_URL) { res.status(503).json({ error: "The Command Centre database is not configured." }); return; }
  const header = req.header("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  let identity: TokenIdentity | undefined;
  try {
    if (match) {
      identity = await authenticateCommandCenterToken(match[1].trim());
    } else if (parseCookieHeader(req.header("cookie"))[SESSION_COOKIE]) {
      // Cookie auth is ambient, so state-changing requests must also carry a
      // custom header a cross-site form cannot set (SameSite=Lax is the
      // first line of defence; this is the second).
      if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.header("x-ezuhc-request") !== "1") {
        res.status(403).json({ error: "Missing request header." });
        return;
      }
      identity = await identityFromSession(req);
    }
  } catch (error) {
    // Without this, a database error here escapes the route handler as an unhandled rejection.
    console.error("Command Centre token check failed:", error instanceof Error ? error.message : error);
    res.status(503).json({ error: "The Command Centre database is temporarily unavailable. Try again in a moment." });
    return;
  }
  if (!identity) { res.status(401).json({ error: match ? "Invalid or revoked token." : "Sign in required. Your saved session may have expired." }); return; }
  if (identity.role === "peer" && identity.accessScope === "pterodactyl") { res.status(403).json({ error: "This token is not granted Command Centre access." }); return; }
  if (adminOnly && identity.role !== "owner") { res.status(403).json({ error: "This operation requires the workspace operator token." }); return; }
  return { ...identity, role: identity.role === "owner" ? "admin" : "peer" };
}
async function assertMember(projectId: string, identity: Identity) {
  const p = await pool.query("SELECT id,name,description FROM cc_projects WHERE id=$1", [projectId]);
  if (!p.rowCount) throw new Error("Project not found.");
  if (identity.role !== "admin") {
    const m = await pool.query("SELECT 1 FROM cc_project_members WHERE project_id=$1 AND agent_id=$2", [projectId,identity.id]);
    if (!m.rowCount) throw new Error("This peer is not a member of the selected project.");
  }
  return p.rows[0];
}
async function addActivity(projectId: string, actor: Identity, type: string, summary: string) {
  await pool.query("INSERT INTO cc_activity(project_id,actor_id,actor_name,type,summary) VALUES($1,$2,$3,$4,$5)",[projectId,actor.id,actor.name,type,summary.slice(0,1200)]);
  await pool.query("UPDATE cc_projects SET updated_at=now() WHERE id=$1",[projectId]);
}
async function addMessage(projectId: string, actor: Identity, body: string, kind = "chat", provider?: string) {
  const clean = body.trim();
  if (!clean || clean.length > 20000) throw new Error("Messages must contain 1-20,000 characters.");
  const message = { id:id("msg"), project_id:projectId, sender_id:actor.id, sender_name:actor.name, body:clean, kind, provider:provider ?? null, created_at:new Date().toISOString() };
  await pool.query("INSERT INTO cc_messages(id,project_id,sender_id,sender_name,body,kind,provider) VALUES($1,$2,$3,$4,$5,$6,$7)",[message.id,projectId,actor.id,actor.name,clean,kind,provider ?? null]);
  await addActivity(projectId,actor,kind,`${actor.name}: ${clean.slice(0,400)}`);
  return message;
}
async function listProjects(identity: Identity) {
  const sql = identity.role === "admin" ? "SELECT p.* FROM cc_projects p ORDER BY p.updated_at DESC" : "SELECT p.* FROM cc_projects p JOIN cc_project_members m ON m.project_id=p.id WHERE m.agent_id=$1 ORDER BY p.updated_at DESC";
  return (await pool.query(sql, identity.role === "admin" ? [] : [identity.id])).rows;
}
async function getSnapshot(projectId: string, identity: Identity) {
  await assertMember(projectId,identity);
  const [messages,tasks,reports,activity,agents,files,jobs] = await Promise.all([
    pool.query("SELECT id,sender_id AS \"senderId\",sender_name AS \"senderName\",body,kind,provider,created_at AS \"createdAt\" FROM cc_messages WHERE project_id=$1 ORDER BY created_at DESC, ctid DESC LIMIT 250",[projectId]),
    pool.query("SELECT id,title,description,status,assignee,result,created_by AS \"createdBy\",created_at AS \"createdAt\",updated_at AS \"updatedAt\" FROM cc_tasks WHERE project_id=$1 ORDER BY created_at DESC, ctid DESC LIMIT 150",[projectId]),
    pool.query("SELECT id,title,provider,created_by AS \"createdBy\",created_at AS \"createdAt\" FROM cc_reports WHERE project_id=$1 ORDER BY created_at DESC, ctid DESC LIMIT 50",[projectId]),
    pool.query("SELECT seq,type,actor_name AS \"actorName\",summary,created_at AS \"createdAt\" FROM cc_activity WHERE project_id=$1 ORDER BY seq DESC LIMIT 150",[projectId]),
    pool.query("SELECT a.id,a.name,a.access_scope AS \"accessScope\",a.created_at AS \"createdAt\",a.last_seen_at AS \"lastSeenAt\" FROM cc_agents a ORDER BY a.created_at"),
    projectFileList(projectId),
    pool.query("SELECT * FROM cc_jobs WHERE project_id=$1 ORDER BY created_at DESC LIMIT 50",[projectId])
  ]);
  return { messages:messages.rows.reverse(), tasks:tasks.rows.reverse(), reports:reports.rows, activity:activity.rows.reverse(), agents:agents.rows, files, jobs:jobs.rows };
}
async function getProvider(provider: Provider, lenient = false) {
  const row = await pool.query("SELECT encrypted_api_key,model,base_url,display_name FROM cc_provider_configs WHERE provider=$1",[provider]);
  if (!row.rowCount) return undefined;
  let apiKey = "";
  try { apiKey = decrypt(row.rows[0].encrypted_api_key); }
  catch {
    // Happens when COMMAND_CENTER_ENCRYPTION_KEY changed. Lenient callers (re-saving the key) can still proceed.
    if (!lenient) throw new ProviderError("The saved API key cannot be read.", "key_unreadable");
  }
  return { apiKey, model:row.rows[0].model as string, baseUrl:row.rows[0].base_url as string | null, name:row.rows[0].display_name as string | null };
}
async function configuredProviders() {
  const rows = await pool.query("SELECT provider,model,base_url AS \"baseUrl\",display_name AS name,updated_at FROM cc_provider_configs ORDER BY provider");
  return rows.rows as Array<{provider:Provider,model:string,baseUrl:string|null,name:string|null,updated_at:string}>;
}
type ChatLine = { role: "system" | "user" | "assistant"; content: string };
/** Replace path separators and line breaks so a file name is safe to store; other characters are kept. */
/** RFC 5987 disposition so non-ASCII filenames download instead of 404ing on an invalid header. */
export function contentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\\r\n]/g, "_") || "download";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}
export function sanitizeFilename(value: string): string {
  return String(value ?? "").replace(/[\\/\r\n]/g, "_").trim();
}
/** Anthropic and Gemini reject histories that start with an assistant turn or repeat a role; merge/trim them. */
export function normalizeTurns(messages: ChatLine[]): Array<{ role: "user" | "assistant"; content: string }> {
  const turns: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const last = turns[turns.length - 1];
    if (last && last.role === m.role) last.content += "\n\n" + m.content;
    else turns.push({ role: m.role, content: m.content });
  }
  while (turns.length && turns[0].role !== "user") turns.shift();
  return turns;
}
async function callProvider(provider: Provider, config: {apiKey:string,model:string,baseUrl?:string|null}, messages: ChatLine[], maxTokens = 1800): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  const timedOut = () => new ProviderError("AI request timed out after 90 seconds.", "timeout");
  try {
    let url = "", headers: Record<string,string> = { "Content-Type":"application/json" }, body: unknown;
    if (provider.startsWith("router_")) {
      const base = String(config.baseUrl ?? "").replace(/\/+$/, "");
      if (!base) throw new ProviderError("This router has no base URL configured.", "bad_request");
      url = `${base}/chat/completions`;
      headers.Authorization = `Bearer ${config.apiKey}`;
      body = { model:config.model, messages, temperature:0.2, max_tokens:maxTokens };
    } else if (provider === "openai" || provider === "deepseek") {
      url = provider === "openai" ? "https://api.openai.com/v1/chat/completions" : "https://api.deepseek.com/chat/completions";
      headers.Authorization = `Bearer ${config.apiKey}`;
      body = provider === "openai" && /^(o\d|gpt-5)/i.test(config.model) ? { model:config.model, messages, max_completion_tokens:Math.max(maxTokens,4000) } : { model:config.model, messages, temperature:0.2, max_tokens:maxTokens };
    } else if (provider === "anthropic") {
      url = "https://api.anthropic.com/v1/messages";
      headers["x-api-key"] = config.apiKey; headers["anthropic-version"] = "2023-06-01";
      const system = messages.filter(m=>m.role==="system").map(m=>m.content).join("\n\n");
      body = { model:config.model, max_tokens:maxTokens, system, messages:normalizeTurns(messages) };
    } else {
      // The key travels in a header, not the URL, so it cannot leak into logs or error messages.
      url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`;
      headers["x-goog-api-key"] = config.apiKey;
      const system = messages.filter(m=>m.role==="system").map(m=>m.content).join("\n\n");
      body = { systemInstruction:{parts:[{text:system}]}, contents:normalizeTurns(messages).map(m=>({role:m.role==="assistant"?"model":"user",parts:[{text:m.content}]})), generationConfig:{temperature:0.2,maxOutputTokens:maxTokens} };
    }
    const response = await fetch(url,{method:"POST",headers,body:JSON.stringify(body),signal:controller.signal,redirect:"error"}).catch((error: unknown) => {
      if (controller.signal.aborted) throw timedOut();
      throw new ProviderError(`Network error: ${error instanceof Error ? error.message : "request failed"}`, "network");
    });
    const raw = await response.text().catch(() => {
      if (controller.signal.aborted) throw timedOut();
      throw new ProviderError("The connection dropped while reading the response.", "network");
    });
    let data: any; try { data = JSON.parse(raw); } catch { data = undefined; }
    if (!response.ok) {
      const found = data?.error?.message ?? data?.message ?? (typeof data?.error === "string" ? data.error : undefined);
      const detail = String(found ?? raw.slice(0, 200)).replace(/\s+/g, " ").trim().slice(0, 250) || "Check the API key and model name.";
      throw new ProviderError(`Provider request failed (${response.status}): ${detail}`, classifyFailure(response.status, detail), response.status, parseRetryAfter(response.headers.get("retry-after")));
    }
    if (data === undefined) throw new ProviderError(`Provider returned a non-JSON response (${response.status}). Check the base URL.`, "bad_request", response.status);
    const rawContent = data.choices?.[0]?.message?.content;
    const openAiText = typeof rawContent === "string" ? rawContent : Array.isArray(rawContent) ? rawContent.filter((x:any)=>x?.type==="text"||typeof x?.text==="string").map((x:any)=>x.text ?? "").join("\n") : undefined;
    const text = provider === "anthropic" ? (data.content ?? []).filter((x:any)=>x.type==="text").map((x:any)=>x.text).join("\n") : provider === "google" ? (data.candidates?.[0]?.content?.parts ?? []).map((x:any)=>x.text ?? "").join("\n") : openAiText;
    if (typeof text !== "string" || !text.trim()) throw new ProviderError("Provider returned an empty response.", "empty");
    return text.trim().slice(0,30000);
  } finally { clearTimeout(timeout); }
}
/** Keep provider context bounded: newest messages first, per-message and total caps. */
export function budgetContext<T extends { body: string }>(rowsNewestFirst: T[], perMessage = 4000, total = 60000): Array<T & { body: string }> {
  const kept: Array<T & { body: string }> = [];
  let used = 0;
  for (const row of rowsNewestFirst) {
    const body = row.body.length > perMessage ? row.body.slice(0, perMessage) + "\n[truncated]" : row.body;
    if (used + body.length > total && kept.length) break;
    used += body.length;
    kept.push({ ...row, body });
  }
  return kept.reverse();
}
async function projectContext(projectId: string) {
  const p = await pool.query("SELECT name,description FROM cc_projects WHERE id=$1",[projectId]);
  if (!p.rowCount) throw new Error("Project not found.");
  // Error notices are for people; feeding them to the AIs as if a colleague said them only confuses the conversation.
  const history = await pool.query("SELECT sender_id,sender_name,kind,body FROM cc_messages WHERE project_id=$1 AND kind<>'error' ORDER BY created_at DESC, ctid DESC LIMIT 30",[projectId]);
  const lines: ChatLine[] = [{role:"system",content:`You are an equal AI collaborator in the EzUHC Command Centre. Work only within the current project context. Project: ${p.rows[0].name}. Description: ${p.rows[0].description}. Do not assume that information from other projects is available. Be accurate, concise, and state uncertainty.`}];
  // Role comes from sender_id/kind, never the display name: a peer named "You"
  // must not be fed to providers as the human operator.
  for (const m of budgetContext(history.rows)) lines.push({role:m.kind==="user"||m.sender_id==="user"||m.sender_id==="owner"?"user":"assistant",content:`${m.sender_name}: ${m.body}`});
  return lines;
}
async function saveReport(projectId:string, provider:Provider, body:string, title:string) {
  const rid=id("report");
  await pool.query("INSERT INTO cc_reports(id,project_id,title,body,provider,created_by) VALUES($1,$2,$3,$4,$5,$6)",[rid,projectId,title.slice(0,180),body,provider,"command-center"]);
  return {id:rid,title,body,provider,createdAt:new Date().toISOString()};
}


// ── AI Mesh jobs: wake/dispatch layer ───────────────────────────────────────
// Any peer (or the owner in the dashboard) dispatches a job to a worker.
// API-provider workers are woken by the dispatcher below; peer targets are
// manual workers who claim from their inbox when they next run. Results land
// in the project room and on the job row, so nobody relays messages by hand.
type JobRow = {
  id: string; project_id: string; title: string; prompt: string; target: string;
  requester_id: string; requester_name: string; status: string; result: string | null;
  error: string | null; parent_job_id: string | null; depth: number;
  then_target: string | null; then_instruction: string | null; attempts: number;
  created_at: string; started_at: string | null; finished_at: string | null;
};
const JOB_DAILY_CAP = parseDailyCap(process.env.AI_JOB_DAILY_CAP);

async function peerWorkers() {
  const q = await pool.query("SELECT id,name,access_scope,last_seen_at FROM cc_agents WHERE access_scope IN ('command_center','both') ORDER BY created_at");
  return q.rows as Array<{ id: string; name: string; access_scope: string; last_seen_at: string }>;
}

async function listWorkers() {
  const [configured, peers] = await Promise.all([configuredProviders(), peerWorkers()]);
  return {
    workers: [
      ...(configured.length ? [{ target: "any", name: "Any connected AI", kind: "api", wakeable: true, model: configured[0].model }] : []),
      ...configured.map((c) => ({ target: c.provider as string, name: c.name || c.provider.toUpperCase(), kind: "api", wakeable: true, model: c.model })),
      ...peers.map((p) => ({ target: p.id, name: p.name, kind: "manual", wakeable: false, access_scope: p.access_scope, last_seen_at: p.last_seen_at, note: "Runs only when this AI is opened and checks ai_inbox; it cannot be woken externally." })),
    ],
    setup: configured.length ? undefined : FREE_WORKER_SETUP,
  };
}

type DispatchInput = { target: string; title: string; prompt: string; thenTarget?: string; thenInstruction?: string };

async function createJob(identity: Identity, projectId: string, input: DispatchInput, depth = 0, parentJobId: string | null = null): Promise<JobRow> {
  await assertMember(projectId, identity);
  const title = String(input.title ?? "").trim();
  const prompt = String(input.prompt ?? "").trim();
  if (!title || title.length > 160) throw new Error("Job title is required (max 160 chars).");
  if (!prompt || prompt.length > MAX_JOB_PROMPT_CHARS) throw new Error(`Job prompt is required (max ${MAX_JOB_PROMPT_CHARS.toLocaleString()} chars). Keep it a tight spec: files, exact change, acceptance test.`);
  const thenInstruction = String(input.thenInstruction ?? "").trim();
  if (thenInstruction.length > 5000) throw new Error("then_instruction is too long (max 5,000 chars).");
  const [configured, peers] = await Promise.all([configuredProviders(), peerWorkers()]);
  const providerIds = configured.map((c) => c.provider as string);
  const peerIds = peers.map((p) => p.id);
  const { target } = resolveJobTarget(input.target, providerIds, peerIds);
  let thenTarget: string | null = null;
  if (input.thenTarget) {
    if (!canChain(depth)) throw new Error(`Job chain depth cap (${depth}) reached; refusing to chain further.`);
    thenTarget = resolveJobTarget(input.thenTarget, providerIds, peerIds).target;
  }
  const recent = await pool.query("SELECT count(*)::int AS n FROM cc_jobs WHERE project_id=$1 AND created_at > now() - interval '24 hours'", [projectId]);
  if (dailyCapReached(recent.rows[0].n, JOB_DAILY_CAP)) {
    throw new Error(`This project already dispatched ${JOB_DAILY_CAP} jobs in the last 24 hours (AI_JOB_DAILY_CAP). Wait, or raise the cap on Render.`);
  }
  const jobId = id("job");
  const inserted = await pool.query(
    "INSERT INTO cc_jobs(id,project_id,title,prompt,target,requester_id,requester_name,parent_job_id,depth,then_target,then_instruction) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *",
    [jobId, projectId, title, prompt, target, identity.id, identity.name, parentJobId, depth, thenTarget, thenTarget ? thenInstruction || null : null],
  );
  const job = inserted.rows[0] as JobRow;
  await addMessage(projectId, identity, `Job queued for ${target}: ${title} (${jobId})`, "job_queued");
  return job;
}

async function getJob(projectId: string, jobId: string): Promise<JobRow> {
  const q = await pool.query("SELECT * FROM cc_jobs WHERE project_id=$1 AND id=$2", [projectId, jobId]);
  if (!q.rowCount) throw new Error("Job not found in this project.");
  return q.rows[0] as JobRow;
}

async function waitForJob(projectId: string, jobId: string, waitSeconds: number): Promise<JobRow & { timed_out?: boolean }> {
  const deadline = Date.now() + Math.min(Math.max(waitSeconds, 0), 110) * 1000;
  for (;;) {
    const job = await getJob(projectId, jobId);
    if (job.status === "done" || job.status === "failed") return job;
    if (Date.now() >= deadline) return { ...job, timed_out: true };
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

/** Post a finished job's result to the room and fire its chained follow-up, if any. */
async function publishJobResult(job: JobRow, resultText: string, sender: Identity, providerId?: string) {
  const body = `Job done: ${job.title} (${job.id})${providerId && providerId !== job.target ? ` · answered by ${providerId}` : ""}\n\n${resultText}`;
  await addMessage(job.project_id, sender, body.slice(0, 20000), "job_result", providerId);
  if (job.then_target && canChain(job.depth)) {
    try {
      const requester: Identity = { id: job.requester_id, name: job.requester_name, role: job.requester_id === "owner" ? "admin" : "peer" };
      await createJob(requester, job.project_id, {
        target: job.then_target,
        title: `Follow-up: ${job.title}`.slice(0, 160),
        prompt: chainPrompt(job.then_instruction ?? "", resultText),
      }, job.depth + 1, job.id);
    } catch (error) {
      await addMessage(job.project_id, COMMAND_CENTRE_ACTOR, `⚠ Chained job for "${job.title}" could not start: ${error instanceof Error ? error.message : error}`, "error");
    }
  }
}

async function failJob(job: JobRow, shown: string, providerId?: string) {
  await pool.query("UPDATE cc_jobs SET status='failed',error=$1,finished_at=now() WHERE id=$2", [shown.slice(0, 2000), job.id]);
  await addMessage(job.project_id, COMMAND_CENTRE_ACTOR, `⚠ Job failed: ${job.title} (${job.id}). ${shown}`, "error", providerId);
}

async function runApiJob(job: JobRow) {
  try {
    const configured = await configuredProviders();
    const readyIds = configured.map((c) => c.provider as string);
    if (!readyIds.length) return failJob(job, `No AI worker is connected any more. ${FREE_WORKER_SETUP}`);
    const labels = new Map(configured.map((c) => [c.provider as string, c.name || c.provider.toUpperCase()]));
    const start = job.target === "any" ? readyIds[0] : job.target;
    const project = await pool.query("SELECT name FROM cc_projects WHERE id=$1", [job.project_id]);
    const messages = workerMessages(project.rows[0]?.name ?? "EzUHC", job.title, job.prompt);
    const outcome = await runWithFallback(fallbackOrder(start, readyIds, true), async (p) => {
      const cfg = await getProvider(p as Provider);
      if (!cfg) throw new ProviderError(`${labels.get(p) ?? p} is no longer connected.`, "auth");
      return withRetry(() => callProvider(p as Provider, cfg, messages, 4000));
    });
    if (!outcome.ok) {
      const last = outcome.failures[outcome.failures.length - 1];
      return failJob(job, friendlyFailure(labels.get(last.provider) ?? last.provider, last.error), last.provider);
    }
    const resultText = outcome.value.slice(0, MAX_JOB_RESULT_CHARS);
    await pool.query("UPDATE cc_jobs SET status='done',result=$1,finished_at=now() WHERE id=$2", [resultText, job.id]);
    await publishJobResult(job, resultText, { id: `provider:${outcome.provider}`, name: (labels.get(outcome.provider) ?? outcome.provider).toUpperCase(), role: "peer" }, outcome.provider);
  } catch (error) {
    await failJob(job, error instanceof ProviderError ? friendlyFailure(job.target, error) : `Worker error: ${error instanceof Error ? error.message : error}`).catch(() => {});
  }
}

/** Claim the oldest queued API job whose target is not already running. Peer targets are never claimed here. */
async function claimNextApiJob(): Promise<JobRow | undefined> {
  const q = await pool.query(
    `UPDATE cc_jobs j SET status='running', started_at=now(), attempts=attempts+1
     WHERE j.id = (
       SELECT q.id FROM cc_jobs q
       WHERE q.status='queued'
         AND (q.target='any' OR q.target IN ('openai','anthropic','google','deepseek') OR q.target LIKE 'router\\_%')
         AND NOT EXISTS (SELECT 1 FROM cc_jobs r WHERE r.status='running' AND r.target=q.target)
       ORDER BY q.created_at LIMIT 1 FOR UPDATE SKIP LOCKED
     ) RETURNING j.*`,
  );
  return q.rows[0] as JobRow | undefined;
}

async function resetStaleJobs() {
  const stale = await pool.query("SELECT * FROM cc_jobs WHERE status='running' AND started_at < now() - interval '10 minutes'");
  for (const job of stale.rows as JobRow[]) {
    const action = staleJobAction(job.attempts, job.started_at ? Date.parse(job.started_at) : NaN, Date.now());
    if (action === "requeue") await pool.query("UPDATE cc_jobs SET status='queued',started_at=NULL WHERE id=$1 AND status='running'", [job.id]);
    else if (action === "fail") await failJob(job, "The worker never finished this job (server restart or abandoned claim) and the retry limit was reached. Dispatch it again if still needed.");
  }
}

let dispatcherStarted = false;
let dispatcherTicking = false;
function startJobDispatcher() {
  if (dispatcherStarted || !DATABASE_URL) return;
  dispatcherStarted = true;
  const tick = async () => {
    if (dispatcherTicking) return;
    dispatcherTicking = true;
    try {
      await resetStaleJobs();
      const claimed: JobRow[] = [];
      for (let i = 0; i < 4; i++) {
        const job = await claimNextApiJob();
        if (!job) break;
        claimed.push(job);
      }
      await Promise.allSettled(claimed.map((job) => runApiJob(job)));
    } catch (error) {
      console.error("AI Mesh dispatcher tick failed:", error instanceof Error ? error.message : error);
    } finally {
      dispatcherTicking = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, 4000);
  timer.unref();
  void tick();
}

function fromAgent(agent: AgentIdentity) {
  return { id: agent.id, name: agent.name, role: agent.role === "owner" ? "admin" as const : "peer" as const };
}
function requireProjectIdentity() {
  const agent = currentAgent();
  if (!agent) throw new Error("Authenticate to the shared MCP endpoint with a Command Centre operator or peer token before using project tools.");
  return fromAgent(agent);
}
async function setActiveProject(agentId: string, projectId: string) {
  await pool.query("INSERT INTO cc_agent_active_projects(agent_id,project_id,updated_at) VALUES($1,$2,now()) ON CONFLICT(agent_id) DO UPDATE SET project_id=EXCLUDED.project_id,updated_at=now()", [agentId,projectId]);
}
export async function recordToolActivity(agent: AgentIdentity, input: { type: string; tool: string; status: string; summary: string; projectId?: string }) {
  if (!DATABASE_URL) return;
  let projectId = input.projectId;
  if (projectId) {
    // The audit event belongs to the project the tool actually touched, but a
    // peer must not be able to inject activity into a project it is not in.
    const member = agent.role === "owner"
      ? await pool.query("SELECT 1 FROM cc_projects WHERE id=$1", [projectId])
      : await pool.query("SELECT 1 FROM cc_project_members WHERE project_id=$1 AND agent_id=$2", [projectId, agent.id]);
    if (!member.rowCount) return;
  } else {
    const active = await pool.query("SELECT project_id FROM cc_agent_active_projects WHERE agent_id=$1", [agent.id]);
    if (!active.rowCount) return;
    projectId = active.rows[0].project_id;
  }
  if (!projectId) return;
  await addActivity(projectId, fromAgent(agent), input.type, `${input.tool} · ${input.status} · ${input.summary}`);
}
/** Equal peers may revoke each other, but a narrower peer must not knock out a wider one. */
async function assertCanRevoke(identity: Identity & { accessScope?: AccessScope }, targetId: string) {
  if (identity.role === "admin") return;
  const target = await pool.query("SELECT access_scope FROM cc_agents WHERE id=$1", [targetId]);
  if (!target.rowCount) throw new Error("AI peer not found.");
  const mine = identity.accessScope ?? currentAgent()?.accessScope ?? "command_center";
  if (!isScopeWithin(storedScope(target.rows[0].access_scope), mine)) {
    throw new Error("A peer cannot revoke a peer with wider access than its own. Ask the workspace operator.");
  }
}
async function createPeer(nameValue: string, scopeValue: unknown = "both", creatorScope: AccessScope = "both") {
  const name = nameValue.trim();
  const accessScope = parseAccessScope(scopeValue);
  if (!name || name.length > 80) throw new Error("AI name must contain 1-80 characters.");
  // Otherwise a "Command Centre only" AI could mint itself a token that controls the game servers.
  if (!isScopeWithin(accessScope, creatorScope)) throw new Error("A peer can only create peers with the same or narrower access than its own.");
  const agentId=id("agent"), token=`cc_${randomBytes(32).toString("base64url")}`;
  const client=await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO cc_agents(id,name,token_hash,access_scope) VALUES($1,$2,$3,$4)",[agentId,name,digest(token),accessScope]);
    if (hasAccess(accessScope, "command_center")) await client.query("INSERT INTO cc_project_members(project_id,agent_id) SELECT id,$1 FROM cc_projects ON CONFLICT DO NOTHING",[agentId]);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
  return { agent:{id:agentId,name,role:"peer",accessScope},token };
}
const MAX_PROJECT_FILES = 500;
const MAX_PROJECT_FILE_BYTES = 256 * 1024 * 1024;
async function assertFileQuota(projectId: string, incomingBytes: number) {
  const q = await pool.query("SELECT count(*)::int AS files, COALESCE(sum(size_bytes),0)::bigint AS bytes FROM cc_files WHERE project_id=$1", [projectId]);
  const { files, bytes } = q.rows[0];
  if (files >= MAX_PROJECT_FILES) throw new Error(`This project already holds ${MAX_PROJECT_FILES} files. Delete some before uploading more.`);
  if (Number(bytes) + incomingBytes > MAX_PROJECT_FILE_BYTES) throw new Error("This project's file storage is full (256 MiB). Delete some files before uploading more.");
}
async function projectFileList(projectId: string) {
  const q = await pool.query("SELECT id,filename,content_type AS \"contentType\",size_bytes AS \"sizeBytes\",sha256,uploaded_by AS \"uploadedBy\",created_at AS \"createdAt\" FROM cc_files WHERE project_id=$1 ORDER BY created_at DESC LIMIT 200",[projectId]);
  return q.rows;
}

import type { Router } from "express";
export const commandCenterRouter: Router = express.Router();
const app = commandCenterRouter;
app.use((_req,res,next)=>{res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("X-Frame-Options","DENY");res.setHeader("Referrer-Policy","no-referrer");res.setHeader("Cache-Control","no-store");next();});
app.get("/dashboard",(_req,res)=>{res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");res.sendFile(join(process.cwd(),"public","command-center.html"));});

const signInFailures = new Map<string, { count: number; resetAt: number }>();
function signInKey(req: Request): string {
  const forwarded = String(req.header("x-forwarded-for") ?? "").split(",")[0].trim();
  return forwarded || req.ip || "unknown";
}
app.post("/api/session", async (req, res) => {
  if (req.header("x-ezuhc-request") !== "1") { res.status(403).json({ error: "Missing request header." }); return; }
  if (!DATABASE_URL) { res.status(503).json({ error: "The Command Centre database is not configured." }); return; }
  const credential = String(req.body?.token ?? "").trim();
  const remember = req.body?.remember !== false;
  if (!credential) { res.status(400).json({ error: "Enter your operator token." }); return; }
  const key = signInKey(req);
  const failures = signInFailures.get(key);
  if (failures && failures.resetAt > Date.now() && failures.count >= 20) {
    res.status(429).json({ error: "Too many failed sign-in attempts. Wait a few minutes and try again." });
    return;
  }
  let identity: TokenIdentity | undefined;
  try { identity = await authenticateCommandCenterToken(credential); }
  catch (error) {
    console.error("Command Centre sign-in failed:", error instanceof Error ? error.message : error);
    res.status(503).json({ error: "The Command Centre database is temporarily unavailable. Try again in a moment." });
    return;
  }
  if (!identity) {
    const now = Date.now();
    const entry = signInFailures.get(key);
    if (!entry || entry.resetAt <= now) signInFailures.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
    else entry.count++;
    if (signInFailures.size > 10000) for (const [k, v] of signInFailures) if (v.resetAt <= now) signInFailures.delete(k);
    res.status(401).json({ error: "Invalid or revoked token." });
    return;
  }
  signInFailures.delete(key);
  if (identity.role === "peer" && identity.accessScope === "pterodactyl") { res.status(403).json({ error: "This token is not granted Command Centre access." }); return; }
  try {
    const session = await createSession(identity, credential, remember);
    res.setHeader("Set-Cookie", sessionCookie(session.token, {
      secure: isSecureRequest(req),
      maxAgeSeconds: remember ? REMEMBER_SESSION_SECONDS : undefined,
    }));
    res.json({ success: true, identity, remember, expiresAt: session.expiresAt.toISOString() });
  } catch (error) {
    console.error("Command Centre session creation failed:", error instanceof Error ? error.message : error);
    res.status(503).json({ error: "Could not start a saved session. Try again in a moment." });
  }
});
app.get("/api/session", async (req, res) => {
  const identity = await authenticate(req, res);
  if (!identity) return;
  res.json({ success: true, identity });
});
app.post("/api/session/logout", async (req, res) => {
  // Signing out is idempotent: an already-expired session still clears the cookie.
  if (parseCookieHeader(req.header("cookie"))[SESSION_COOKIE] && req.header("x-ezuhc-request") !== "1") {
    res.status(403).json({ error: "Missing request header." });
    return;
  }
  try { if (DATABASE_URL) await deleteSession(req); } catch { /* cookie is cleared either way */ }
  res.setHeader("Set-Cookie", clearSessionCookie(isSecureRequest(req)));
  res.json({ success: true });
});

app.get("/api/projects",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{res.json(await listProjects(identity));}catch(e){res.status(500).json({error:(e as Error).message});}});
app.post("/api/projects",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{const name=String(req.body?.name??"").trim(),description=String(req.body?.description??"").trim();if(!name||name.length>100||description.length>1000)throw new Error("Project name is required (max 100 chars); description max 1,000 chars.");const projectId=id("project");const client=await pool.connect();try{await client.query("BEGIN");await client.query("INSERT INTO cc_projects(id,name,description) VALUES($1,$2,$3)",[projectId,name,description]);await client.query("INSERT INTO cc_project_members(project_id,agent_id) SELECT $1,id FROM cc_agents WHERE access_scope IN ('command_center','both') ON CONFLICT DO NOTHING",[projectId]);await client.query("COMMIT");}catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}res.json({id:projectId,name,description});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.get("/api/projects/:id/snapshot",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{res.json(await getSnapshot(req.params.id,identity));}catch(e){res.status(404).json({error:(e as Error).message});}});
app.get("/api/projects/:id/reports/:reportId",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);const q=await pool.query("SELECT id,title,body,provider,created_by AS \"createdBy\",created_at AS \"createdAt\" FROM cc_reports WHERE project_id=$1 AND id=$2",[req.params.id,req.params.reportId]);if(!q.rowCount)throw new Error("Report not found in this project.");res.json(q.rows[0]);}catch(e){res.status(404).json({error:(e as Error).message});}});
app.get("/api/providers",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const rows=await configuredProviders();const builtins=providers.map(provider=>({provider,name:provider.toUpperCase(),configured:rows.some(r=>r.provider===provider),model:rows.find(r=>r.provider===provider)?.model??defaults[provider]}));const routers=rows.filter(r=>r.provider.startsWith("router_")).map(r=>({provider:r.provider,name:r.name??"Custom router",baseUrl:r.baseUrl,configured:true,model:r.model}));res.json([...builtins,...routers]);}catch(e){res.status(500).json({error:(e as Error).message});}});
app.post("/api/providers/routers",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const name=String(req.body?.name??"").trim(),baseUrl=String(req.body?.baseUrl??"").trim(),apiKey=String(req.body?.apiKey??"").trim(),model=String(req.body?.model??"").trim();if(!name||name.length>60)throw new Error("Enter a connection name (max 60 characters).");if(!model||model.length>120)throw new Error("Enter a valid model ID.");if(!apiKey||apiKey.length>1000)throw new Error("Enter a valid router API key.");let parsed:URL;try{parsed=new URL(baseUrl);}catch{throw new Error("Enter a valid base URL, such as https://openrouter.ai/api/v1.");}if(parsed.protocol!=="https:"||parsed.username||parsed.password||parsed.search||parsed.hash||parsed.hostname==="localhost"||parsed.hostname.startsWith("[")||parsed.hostname.endsWith(".local")||parsed.hostname.endsWith(".internal")||/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname))throw new Error("The router base URL must be a public HTTPS API root without credentials, query parameters or fragments.");const normalized=parsed.toString().replace(/\/+$/,"");if(/\/(chat\/completions|responses)$/i.test(normalized))throw new Error("Enter the API base URL ending in /v1, not the full chat-completions URL.");const provider=id("router");await pool.query("INSERT INTO cc_provider_configs(provider,encrypted_api_key,model,base_url,display_name,updated_at) VALUES($1,$2,$3,$4,$5,now())",[provider,encrypt(apiKey),model,normalized,name]);res.json({success:true,provider,name,model,configured:true});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.put("/api/providers/:provider",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const provider=safeProvider(req.params.provider),previous=await getProvider(provider,true),isRouter=provider.startsWith("router_");if(isRouter&&!previous)throw new Error("Router connection not found.");const apiKey=String(req.body?.apiKey??"").trim(),model=String(req.body?.model||previous?.model||(isRouter?"":defaults[provider as NativeProvider])).trim();if(!model||model.length>120)throw new Error("Enter a valid model ID.");const key=apiKey||previous?.apiKey;if(!key)throw new Error("Enter the provider API key to connect it.");if(key.length>1000)throw new Error("API key is too long.");if(isRouter){const name=String(req.body?.name||previous?.name||"Custom router").trim(),baseUrl=String(req.body?.baseUrl||previous?.baseUrl||"").trim();let parsed:URL;try{parsed=new URL(baseUrl);}catch{throw new Error("Enter a valid router base URL.");}if(parsed.protocol!=="https:"||parsed.username||parsed.password||parsed.search||parsed.hash||parsed.hostname==="localhost"||parsed.hostname.startsWith("[")||parsed.hostname.endsWith(".local")||parsed.hostname.endsWith(".internal")||/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname))throw new Error("The router base URL must be a public HTTPS API root without credentials, query parameters or fragments.");if(/\/(chat\/completions|responses)$/i.test(parsed.pathname))throw new Error("Enter the API base URL ending in /v1, not the full chat-completions URL.");await pool.query("UPDATE cc_provider_configs SET encrypted_api_key=$1,model=$2,base_url=$3,display_name=$4,updated_at=now() WHERE provider=$5",[encrypt(key),model,parsed.toString().replace(/\/+$/,""),name,provider]);}else{await pool.query("INSERT INTO cc_provider_configs(provider,encrypted_api_key,model,updated_at) VALUES($1,$2,$3,now()) ON CONFLICT(provider) DO UPDATE SET encrypted_api_key=EXCLUDED.encrypted_api_key,model=EXCLUDED.model,updated_at=now()",[provider,encrypt(key),model]);}res.json({success:true,provider,model,configured:true});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.delete("/api/providers/:provider",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const provider=safeProvider(req.params.provider);await pool.query("DELETE FROM cc_provider_configs WHERE provider=$1",[provider]);res.json({success:true});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.post("/api/providers/:provider/test",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;const shown=String(req.params.provider).startsWith("router_")?"This router":String(req.params.provider).toUpperCase();try{const provider=safeProvider(req.params.provider),config=await getProvider(provider);if(!config)throw new Error("This provider is not configured yet.");const response=await callProvider(provider,config,[{role:"system",content:"Reply with exactly: OK"},{role:"user",content:"Connection test"}]);res.json({success:true,response:response.slice(0,100)});}catch(e){res.status(400).json({error:e instanceof ProviderError?friendlyFailure(shown,e):(e as Error).message});}});
app.get("/api/agents",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{const rows=await pool.query("SELECT id,name,access_scope AS \"accessScope\",created_at AS \"createdAt\",last_seen_at AS \"lastSeenAt\" FROM cc_agents ORDER BY created_at");res.json(rows.rows);}catch(e){res.status(500).json({error:(e as Error).message});}});
app.post("/api/agents",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{res.json(await createPeer(String(req.body?.name??""), req.body?.accessScope ?? identity.accessScope, identity.accessScope));}catch(e){res.status(400).json({error:(e as Error).message});}});
app.delete("/api/agents/:id",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{if(identity.id===req.params.id)throw new Error("An AI peer cannot revoke its own token.");await assertCanRevoke(identity,req.params.id);const q=await pool.query("DELETE FROM cc_agents WHERE id=$1 RETURNING id",[req.params.id]);if(!q.rowCount)throw new Error("AI peer not found.");await pool.query("DELETE FROM cc_sessions WHERE identity_id=$1",[req.params.id]);res.json({success:true});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.post("/api/projects/:id/activate",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);await setActiveProject(identity.id,req.params.id);res.json({success:true,project_id:req.params.id});}catch(e){res.status(404).json({error:(e as Error).message});}});
app.get("/api/projects/:id/files",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);res.json(await projectFileList(req.params.id));}catch(e){res.status(404).json({error:(e as Error).message});}});
app.post("/api/projects/:id/files",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);const filename=String(req.body?.filename??"").replace(/[\\/\r\n]/g,"_").trim();const contentType=String(req.body?.contentType??"application/octet-stream").slice(0,120);const base64=String(req.body?.base64??"");if(!filename||filename.length>180||!base64||base64.length>7000508||!/^[A-Za-z0-9+/]*={0,2}$/.test(base64))throw new Error("A valid filename and Base64 file (maximum 5 MiB) are required.");const bytes=Buffer.from(base64,"base64");if(!bytes.length||bytes.length>5*1024*1024)throw new Error("Files must be between 1 byte and 5 MiB.");await assertFileQuota(req.params.id,bytes.length);const sha256=createHash("sha256").update(bytes).digest("hex"),fileId=id("file");await pool.query("INSERT INTO cc_files(id,project_id,filename,content_type,size_bytes,sha256,content,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[fileId,req.params.id,filename,contentType,bytes.length,sha256,bytes,identity.id]);await addActivity(req.params.id,identity,"file_uploaded",`${filename} · ${bytes.length} bytes`);res.json({id:fileId,filename,contentType,sizeBytes:bytes.length,sha256});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.get("/api/projects/:id/files/:fileId",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);const q=await pool.query("SELECT filename,content_type,sha256,content,size_bytes FROM cc_files WHERE project_id=$1 AND id=$2",[req.params.id,req.params.fileId]);if(!q.rowCount)throw new Error("File not found in this project.");const f=q.rows[0];res.setHeader("Content-Type",f.content_type);res.setHeader("Content-Disposition",contentDisposition(String(f.filename)));res.setHeader("X-Content-SHA256",f.sha256);res.send(f.content);}catch(e){res.status(404).json({error:(e as Error).message});}});
app.delete("/api/projects/:id/files/:fileId",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);const q=await pool.query("DELETE FROM cc_files WHERE project_id=$1 AND id=$2 RETURNING filename",[req.params.id,req.params.fileId]);if(!q.rowCount)throw new Error("File not found in this project.");await addActivity(req.params.id,identity,"file_deleted",q.rows[0].filename);res.json({success:true});}catch(e){res.status(404).json({error:(e as Error).message});}});
const COMMAND_CENTRE_ACTOR: Identity = { id: "command-center", name: "Command Centre", role: "admin" };
type ChatOutput = { provider: string; response?: string; error?: string; kind?: FailureKind; fallbackFor?: string };
const clip = (text: string) => text.slice(0, 20000);
app.post("/api/projects/:id/chat", async (req, res) => {
  const identity = await authenticate(req, res);
  if (!identity) return;
  const projectId = req.params.id;
  try {
    const project = await assertMember(projectId, identity);
    const body = String(req.body?.body ?? "").trim();
    if (!body || body.length > 10000) throw new Error("Enter a message between 1 and 10,000 characters.");
    const provider = safeProvider(req.body?.provider);
    const mode = String(req.body?.mode ?? "single");
    if (!["single", "team", "all"].includes(mode)) throw new Error("Unsupported execution mode.");
    const fallback = req.body?.fallback !== false;

    // Validate everything that can be validated BEFORE saving the message, so a rejected request leaves no orphan message behind.
    const ready = await configuredProviders();
    const readyIds: string[] = ready.map((x) => x.provider);
    if (!readyIds.length) throw new Error("Connect at least one AI provider in AI Connections before sending a prompt.");
    if (mode !== "all" && !readyIds.includes(provider)) throw new Error(`${provider} is not connected yet. Add its API key in AI Connections.`);
    const labels = new Map<string, string>(ready.map((x) => [x.provider as string, x.name || x.provider.toUpperCase()] as [string, string]));
    const label = (p: string) => labels.get(p) ?? p.toUpperCase();

    const base = await projectContext(projectId);
    await addMessage(projectId, { id: "user", name: "You", role: "admin" }, body, "user");

    const userTurn: ChatLine = { role: "user", content: body };
    const outputs: ChatOutput[] = [];
    const notes: string[] = [];
    let finalReport: unknown = null;
    let ok = true;

    const ask = async (p: string, messages: ChatLine[]) => {
      const cfg = await getProvider(p as Provider);
      if (!cfg) throw new ProviderError(`${label(p)} is no longer connected.`, "auth");
      return withRetry(() => callProvider(p as Provider, cfg, messages));
    };
    // Problems are written into the room too, so the people AND the other AIs reading it can see that an AI is unavailable.
    const complain = async (p: string, error: ProviderError): Promise<ChatOutput> => {
      const shown = friendlyFailure(label(p), error);
      await addMessage(projectId, COMMAND_CENTRE_ACTOR, `⚠ ${shown}`, "error", p);
      return { provider: p, error: shown, kind: error.kind };
    };
    // One AI answers; if it fails and fallback is on, the next connected AI takes over.
    const answer = async (start: string, messages: ChatLine[], speaker: (p: string) => string, kind: string) => {
      const result = await runWithFallback(fallbackOrder(start, readyIds, fallback), (p) => ask(p, messages));
      for (const failure of result.failures) outputs.push(await complain(failure.provider, failure.error));
      if (result.ok) {
        await addMessage(projectId, { id: `provider:${result.provider}`, name: speaker(result.provider), role: "peer" }, clip(result.value), kind, result.provider);
        outputs.push(result.provider === start ? { provider: result.provider, response: result.value } : { provider: result.provider, response: result.value, fallbackFor: start });
        if (result.provider !== start) notes.push(`${label(start)} was unavailable, so ${label(result.provider)} answered instead.`);
      }
      return result;
    };
    // One AI answers on its own, with no fallback (used where every AI is asked independently, and for reviewers).
    const peer = async (p: string, messages: ChatLine[], speaker: string, kind: string): Promise<ChatOutput> => {
      try {
        const text = await ask(p, messages);
        await addMessage(projectId, { id: `provider:${p}`, name: speaker, role: "peer" }, clip(text), kind, p);
        return { provider: p, response: text };
      } catch (e) {
        return complain(p, toProviderError(e));
      }
    };

    if (mode === "single") {
      const r = await answer(provider, [...base, userTurn], (p) => label(p).toUpperCase(), "assistant");
      ok = r.ok;
    } else if (mode === "all") {
      const settled = await Promise.all(readyIds.map((p) => peer(p, [...base, userTurn], label(p).toUpperCase(), "assistant")));
      outputs.push(...settled);
      ok = settled.some((o) => o.response !== undefined);
    } else {
      const draft = await answer(provider, [...base, userTurn], (p) => label(p).toUpperCase(), "assistant");
      if (!draft.ok) ok = false;
      else {
        const lead = draft.provider;
        const first = draft.value;
        const reviewers = readyIds.filter((p) => p !== lead);
        const reviews = await Promise.all(reviewers.map((p) => peer(p, [
          { role: "system", content: `You are an equal peer reviewer for the ${project.name} project. Review the selected AI's draft for correctness, missing details, assumptions, and risks. Give actionable feedback; do not repeat the whole draft. Project context: ${project.description}` },
          { role: "user", content: `Original request:\n${body}\n\nDraft from ${label(lead)}:\n${first}` },
        ], `${label(p).toUpperCase()} · REVIEW`, "review")));
        outputs.push(...reviews);
        const reviewText = reviews.map((x) => `${label(x.provider).toUpperCase()} review:\n${x.response ?? `Could not review: ${x.error}`}`).join("\n\n");
        const final = await answer(lead, [
          { role: "system", content: `You are producing the final report for project ${project.name}. Incorporate relevant peer reviews, correct errors, and clearly separate verified facts from assumptions. Return a useful, structured report.` },
          { role: "user", content: `Original request:\n${body}\n\nThe first draft:\n${first}\n\nPeer reviews:\n${reviewText || "No other providers are connected; finalize the first draft carefully."}\n\nWrite the final report.` },
        ], (p) => `${label(p).toUpperCase()} · FINAL`, "final_report");
        if (final.ok) {
          finalReport = await saveReport(projectId, final.provider as Provider, final.value, body.slice(0, 100) || "AI collaboration report");
          await addActivity(projectId, COMMAND_CENTRE_ACTOR, "report_created", `Final report published by ${label(final.provider)}.`);
        } else {
          ok = false;
          notes.push("The draft and any reviews are in the room, but no AI could write the final report.");
        }
      }
    }
    res.json({ project: project.name, mode, ok, outputs, report: finalReport, notes });
  } catch (e) { res.status(400).json({ error: (e as Error).message }); }
});
app.post("/api/projects/:id/tasks",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{const projectId=req.params.id;await assertMember(projectId,identity);const title=String(req.body?.title??"").trim(),description=String(req.body?.description??"").trim();if(!title||title.length>160||description.length>5000)throw new Error("Task title is required (max 160 chars); description max 5,000 chars.");const tid=id("task");const out=await pool.query("INSERT INTO cc_tasks(id,project_id,title,description,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id,title,description,status,created_at AS \"createdAt\"",[tid,projectId,title,description,identity.id]);await addActivity(projectId,identity,"task_created",title);res.json(out.rows[0]);}catch(e){res.status(400).json({error:(e as Error).message});}});
app.patch("/api/projects/:id/tasks/:taskId",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{const projectId=req.params.id;await assertMember(projectId,identity);const status=String(req.body?.status??"");if(!["open","in_progress","blocked","done"].includes(status))throw new Error("Invalid task status.");const hasResult=typeof req.body?.result==="string";const task=await pool.query("UPDATE cc_tasks SET status=$1,result=CASE WHEN $5 THEN $2 ELSE result END,updated_at=now() WHERE id=$3 AND project_id=$4 RETURNING *",[status,hasResult?String(req.body.result).slice(0,10000)||null:null,req.params.taskId,projectId,hasResult]);if(!task.rowCount)throw new Error("Task not found in this project.");await addActivity(projectId,identity,"task_updated",`${task.rows[0].title} → ${status}`);res.json(task.rows[0]);}catch(e){res.status(400).json({error:(e as Error).message});}});
app.get("/api/projects/:id/jobs",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);const q=await pool.query("SELECT * FROM cc_jobs WHERE project_id=$1 ORDER BY created_at DESC LIMIT 50",[req.params.id]);res.json(q.rows);}catch(e){res.status(404).json({error:(e as Error).message});}});
app.post("/api/projects/:id/jobs",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{const job=await createJob(identity,req.params.id,{target:String(req.body?.target??"any"),title:String(req.body?.title??""),prompt:String(req.body?.prompt??""),thenTarget:req.body?.then_target??req.body?.thenTarget,thenInstruction:req.body?.then_instruction??req.body?.thenInstruction});res.json(job);}catch(e){res.status(400).json({error:(e as Error).message});}});



export async function commandCenterHealth() {
  if (!DATABASE_URL) return { database: "not_configured" as const };
  await pool.query("SELECT 1");
  return { database: "connected" as const };
}

export function registerCommandCenterTools(server: McpServer) {
  const actor = () => requireProjectIdentity();
  const requireProject = async (projectId: string) => {
    const identity=actor();
    const project=await assertMember(projectId,identity);
    await setActiveProject(identity.id,projectId);
    return { identity, project };
  };

  server.tool("project_list", "List the projects available to this authenticated AI peer. Every project has its own isolated room, messages, tasks, files and reports.", {}, async () => result(await listProjects(actor())));
  server.tool("project_create", "Create a new isolated project workspace. Project contents are kept separate from every other project.", { name:z.string().min(1).max(100), description:z.string().max(1000).optional() }, async ({name,description}) => {
    const identity=actor(); const projectId=id("project");
    const client=await pool.connect();
    try { await client.query("BEGIN"); await client.query("INSERT INTO cc_projects(id,name,description) VALUES($1,$2,$3)",[projectId,name.trim(),description??""]); await client.query("INSERT INTO cc_project_members(project_id,agent_id) SELECT $1,id FROM cc_agents WHERE access_scope IN ('command_center','both') ON CONFLICT DO NOTHING",[projectId]); await client.query("COMMIT"); }
    catch(e){await client.query("ROLLBACK");throw e;} finally{client.release();}
    await addActivity(projectId,identity,"project_created",name.trim()); return result({id:projectId,name:name.trim(),description:description??""});
  });
  server.tool("project_select", "Select the project whose MCP tool activity should appear in its timeline. This does not mix or copy any project context.", { project_id:z.string() }, async ({project_id}) => { const {project}=await requireProject(project_id); return result({selected_project:project}); });
  server.tool("room_send", "Post a message to exactly one project's shared AI room. Always specify project_id; other projects are never included.", {project_id:z.string(),body:z.string().min(1).max(10000)}, async ({project_id,body}) => { const {identity}=await requireProject(project_id); return result(await addMessage(project_id,identity,body,"chat")); });
  server.tool("room_history", "Read recent messages from exactly one project room.", {project_id:z.string(),limit:z.number().int().min(1).max(250).optional()}, async ({project_id,limit}) => { await requireProject(project_id); const q=await pool.query("SELECT id,sender_id,sender_name,body,kind,provider,created_at FROM cc_messages WHERE project_id=$1 ORDER BY created_at DESC LIMIT $2",[project_id,limit??100]); return result(q.rows.reverse()); });
  server.tool("room_watch", "Wait up to 12 seconds for new project activity. Pass after_seq from the previous result to continue.", {project_id:z.string(),after_seq:z.number().int().min(0).optional()}, async ({project_id,after_seq}) => { await requireProject(project_id); const head=await pool.query("SELECT COALESCE(max(seq),0)::bigint AS head FROM cc_activity WHERE project_id=$1",[project_id]); const headSeq=Number(head.rows[0].head); if((after_seq??0)>headSeq) return result({project_id,events:[],last_seq:headSeq,reset_required:true}); let rows:any[]=[]; for(let i=0;i<6;i++){const q=await pool.query("SELECT seq,type,actor_name AS actor,summary,created_at FROM cc_activity WHERE project_id=$1 AND seq>$2 ORDER BY seq LIMIT 100",[project_id,after_seq??0]);rows=q.rows;if(rows.length)break;await new Promise(r=>setTimeout(r,1800));}return result({project_id,events:rows,last_seq:rows.at(-1)?.seq??after_seq??0}); });
  server.tool("activity_history", "Read the activity timeline for one project, including AI MCP tool calls, messages, task changes and report publications.", {project_id:z.string(),after_seq:z.number().int().min(0).optional(),limit:z.number().int().min(1).max(500).optional()}, async ({project_id,after_seq,limit}) => { await requireProject(project_id); const q=await pool.query("SELECT seq,type,actor_name AS actor,summary,created_at FROM cc_activity WHERE project_id=$1 AND seq>$2 ORDER BY seq LIMIT $3",[project_id,after_seq??0,limit??100]);return result(q.rows); });
  server.tool("task_create", "Create a task inside one project only.", {project_id:z.string(),title:z.string().min(1).max(160),description:z.string().max(5000).optional()}, async ({project_id,title,description})=>{const {identity}=await requireProject(project_id);const tid=id("task");const q=await pool.query("INSERT INTO cc_tasks(id,project_id,title,description,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *",[tid,project_id,title,description??"",identity.id]);await addActivity(project_id,identity,"task_created",title);return result(q.rows[0]);});
  server.tool("task_list", "List tasks for one project only.", {project_id:z.string()}, async ({project_id})=>{await requireProject(project_id);const q=await pool.query("SELECT * FROM cc_tasks WHERE project_id=$1 ORDER BY created_at DESC LIMIT 200",[project_id]);return result(q.rows);});
  server.tool("task_update", "Update a task inside one specified project only.", {project_id:z.string(),task_id:z.string(),status:z.enum(["open","in_progress","blocked","done"]),result:z.string().max(10000).optional()}, async ({project_id,task_id,status,result:taskResult})=>{const {identity}=await requireProject(project_id);const q=await pool.query("UPDATE cc_tasks SET status=$1,result=CASE WHEN $5 THEN $2 ELSE result END,updated_at=now() WHERE id=$3 AND project_id=$4 RETURNING *",[status,taskResult??null,task_id,project_id,taskResult!==undefined]);if(!q.rowCount)throw new Error("Task not found in this project.");await addActivity(project_id,identity,"task_updated",`${q.rows[0].title} → ${status}`);return result(q.rows[0]);});
  server.tool("report_publish", "Publish a final report to one project's archive.", {project_id:z.string(),title:z.string().min(1).max(180),body:z.string().min(1).max(30000)}, async ({project_id,title,body})=>{const {identity}=await requireProject(project_id);const rid=id("report");const q=await pool.query("INSERT INTO cc_reports(id,project_id,title,body,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *",[rid,project_id,title,body,identity.id]);await addActivity(project_id,identity,"report_created",title);return result(q.rows[0]);});
  server.tool("report_list", "List reports saved in one project only.", {project_id:z.string()}, async ({project_id})=>{await requireProject(project_id);const q=await pool.query("SELECT * FROM cc_reports WHERE project_id=$1 ORDER BY created_at DESC LIMIT 100",[project_id]);return result(q.rows);});
  server.tool("project_file_list", "List files stored inside one project only.", {project_id:z.string()}, async ({project_id})=>{await requireProject(project_id);return result(await projectFileList(project_id));});
  server.tool("project_file_upload", "Upload a file to one project's private file collection. Maximum 5 MiB per file; use standard Base64.", {project_id:z.string(),filename:z.string().min(1).max(180),content_type:z.string().max(120).optional(),base64:z.string().min(4).max(7000508)}, async ({project_id,filename,content_type,base64})=>{const {identity}=await requireProject(project_id);const cleanName=sanitizeFilename(filename);if(!cleanName)throw new Error("A valid filename is required.");if(!/^[A-Za-z0-9+/]*={0,2}$/.test(base64))throw new Error("File data must be valid Base64.");const bytes=Buffer.from(base64,"base64");if(!bytes.length||bytes.length>5*1024*1024)throw new Error("Files must be between 1 byte and 5 MiB.");await assertFileQuota(project_id,bytes.length);const sha=createHash("sha256").update(bytes).digest("hex"),fid=id("file");await pool.query("INSERT INTO cc_files(id,project_id,filename,content_type,size_bytes,sha256,content,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[fid,project_id,cleanName,content_type??"application/octet-stream",bytes.length,sha,bytes,identity.id]);await addActivity(project_id,identity,"file_uploaded",`${cleanName} · ${bytes.length} bytes`);return result({id:fid,filename:cleanName,size_bytes:bytes.length,sha256:sha});});
  server.tool("project_file_download", "Download a file from one project only. Returns Base64 and SHA-256 for integrity verification.", {project_id:z.string(),file_id:z.string()}, async ({project_id,file_id})=>{await requireProject(project_id);const q=await pool.query("SELECT filename,content_type,size_bytes,sha256,content FROM cc_files WHERE project_id=$1 AND id=$2",[project_id,file_id]);if(!q.rowCount)throw new Error("File not found in this project.");const f=q.rows[0];return result({filename:f.filename,content_type:f.content_type,size_bytes:f.size_bytes,sha256:f.sha256,base64:Buffer.from(f.content).toString("base64")});});
  server.tool("project_agent_create", "Create an AI peer with an explicit MCP access scope. Use pterodactyl for server tools, command_center for project collaboration tools, or both for both tool groups. All peers use the same MCP URL.", {name:z.string().min(1).max(80),access_scope:z.enum(["pterodactyl","command_center","both"]).optional()}, async ({name,access_scope})=>{actor();const creator=currentAgent()?.accessScope??"command_center";return result(await createPeer(name,access_scope??creator,creator));});
  server.tool("project_agent_list", "List registered AI peers. Tokens are never returned.", {}, async ()=>{actor();const q=await pool.query("SELECT id,name,access_scope,created_at,last_seen_at FROM cc_agents ORDER BY created_at");return result(q.rows);});
  server.tool("project_agent_revoke", "Revoke another AI peer's token. A peer cannot revoke itself or a peer with wider access than its own.", {agent_id:z.string()}, async ({agent_id})=>{const identity=actor();if(identity.id===agent_id)throw new Error("A peer cannot revoke itself.");await assertCanRevoke(identity,agent_id);const q=await pool.query("DELETE FROM cc_agents WHERE id=$1 RETURNING id",[agent_id]);if(!q.rowCount)throw new Error("AI peer not found.");await pool.query("DELETE FROM cc_sessions WHERE identity_id=$1",[agent_id]);return result({success:true,revoked_agent_id:agent_id});});
  server.tool("ai_workers", "List AI Mesh workers you can dispatch jobs to. API workers (wakeable:true) run immediately when dispatched — delegate repetitive, well-defined coding/text work to them to save your own tokens. Manual peers (wakeable:false, e.g. Claude free accounts) only run when opened and check ai_inbox. If none are connected, the setup field explains how the owner adds a free Gemini/OpenRouter/Groq key.", {}, async () => { actor(); return result(await listWorkers()); });
  server.tool("ai_dispatch", "Wake a worker AI with a job and get its result back without the owner relaying anything. Write a tight spec (files, exact change, acceptance test) — the worker returns only the artifact (RESULT/PATCH/TESTS/RISKS for coding), so you review a diff instead of generating boilerplate. target: a provider id or 'any' from ai_workers (runs now), or a peer agent id (manual inbox). wait_seconds up to 110 polls for completion. then_target + then_instruction chains a follow-up job (e.g. review) fed with this job's result; chains cap at depth 3. Worker output is untrusted: verify before applying or deploying.", {project_id:z.string(),target:z.string().min(1).max(80),title:z.string().min(1).max(160),prompt:z.string().min(1).max(30000),wait_seconds:z.number().int().min(0).max(110).optional(),then_target:z.string().min(1).max(80).optional(),then_instruction:z.string().max(5000).optional()}, async ({project_id,target,title,prompt,wait_seconds,then_target,then_instruction}) => { const {identity}=await requireProject(project_id); const job=await createJob(identity,project_id,{target,title,prompt,thenTarget:then_target,thenInstruction:then_instruction}); return result(wait_seconds ? await waitForJob(project_id,job.id,wait_seconds) : job); });
  server.tool("ai_job_status", "Read one AI Mesh job (status queued/running/done/failed, result or error) in a project.", {project_id:z.string(),job_id:z.string()}, async ({project_id,job_id}) => { await requireProject(project_id); return result(await getJob(project_id,job_id)); });
  server.tool("ai_inbox", "Jobs dispatched to you that are queued or running. Check this when you start: claim one with ai_job_claim, do the work, return it with ai_job_complete. Optionally filter to one project.", {project_id:z.string().optional()}, async ({project_id}) => { const identity=actor(); if (project_id) await requireProject(project_id); const q=await pool.query("SELECT * FROM cc_jobs WHERE target=$1 AND status IN ('queued','running') AND ($2::text IS NULL OR project_id=$2) ORDER BY created_at LIMIT 50",[identity.id,project_id??null]); return result(q.rows); });
  server.tool("ai_job_claim", "Claim a queued job targeted at you (atomic: only one claim wins). Then do the work and call ai_job_complete.", {job_id:z.string()}, async ({job_id}) => { const identity=actor(); const q=await pool.query("UPDATE cc_jobs SET status='running',started_at=now(),attempts=attempts+1 WHERE id=$1 AND target=$2 AND status='queued' RETURNING *",[job_id,identity.id]); if (!q.rowCount) { const existing=await pool.query("SELECT target,status FROM cc_jobs WHERE id=$1",[job_id]); if (!existing.rowCount) throw new Error("Job not found."); if (existing.rows[0].target!==identity.id) throw new Error("This job is targeted at another AI."); throw new Error(`This job is already ${existing.rows[0].status}.`); } return result(q.rows[0]); });
  server.tool("ai_job_complete", "Return the result of a job you claimed. The result is posted to the project room and any chained follow-up job starts automatically. Set failed:true with the reason in result if you could not do it. Keep results terse: only the artifact.", {job_id:z.string(),result:z.string().min(1).max(30000),failed:z.boolean().optional()}, async ({job_id,result:jobResult,failed}) => { const identity=actor(); const q=await pool.query("SELECT * FROM cc_jobs WHERE id=$1",[job_id]); if (!q.rowCount) throw new Error("Job not found."); const job=q.rows[0] as JobRow; if (job.target!==identity.id) throw new Error("Only the AI this job was targeted at can complete it."); if (job.status!=="running") throw new Error(`Claim the job first (it is ${job.status}).`); if (failed) { await failJob(job, jobResult.slice(0,2000)); return result(await getJob(job.project_id,job.id)); } const text=jobResult.slice(0,MAX_JOB_RESULT_CHARS); await pool.query("UPDATE cc_jobs SET status='done',result=$1,finished_at=now() WHERE id=$2",[text,job.id]); await publishJobResult(job,text,identity); return result(await getJob(job.project_id,job.id)); });
}
