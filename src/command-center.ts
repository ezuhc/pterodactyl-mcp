#!/usr/bin/env node
import "dotenv/config";
import express, { type Request, type Response } from "express";
import { randomBytes, createHash, timingSafeEqual, createCipheriv, createDecipheriv } from "node:crypto";
import { join } from "node:path";
import { Pool } from "pg";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { currentAgent, type AgentIdentity } from "./lib/agent-context.js";
import { hasAccess, parseAccessScope, type AccessScope } from "./lib/access-scope.js";
import { z } from "zod";

const ADMIN_TOKEN = process.env.COMMAND_CENTER_ADMIN_TOKEN ?? "";
const ENCRYPTION_SECRET = process.env.COMMAND_CENTER_ENCRYPTION_KEY ?? "";
const ENCRYPTION_KEY = /^[0-9a-f]{64}$/i.test(ENCRYPTION_SECRET)
  ? Buffer.from(ENCRYPTION_SECRET, "hex")
  : createHash("sha256").update(ENCRYPTION_SECRET || "missing-command-center-key", "utf8").digest();
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const pool = new Pool({ connectionString: DATABASE_URL || "postgresql://not-configured/not-configured", ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined, max: 8, idleTimeoutMillis: 30000 });
export const isCommandCenterConfigured = () => Boolean(DATABASE_URL);
export async function initializeCommandCenter() {
  if (!DATABASE_URL) return false;
  if (ADMIN_TOKEN.length < 32) throw new Error("COMMAND_CENTER_ADMIN_TOKEN must be at least 32 characters.");
  if (ENCRYPTION_SECRET.length < 32) throw new Error("COMMAND_CENTER_ENCRYPTION_KEY must be at least 32 random characters or 64 hex characters.");
  await initDb();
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
    ALTER TABLE cc_messages ADD COLUMN IF NOT EXISTS recipient_agent_id TEXT REFERENCES cc_agents(id) ON DELETE SET NULL;
    ALTER TABLE cc_messages ADD COLUMN IF NOT EXISTS delivery_status TEXT NOT NULL DEFAULT 'room';
    CREATE INDEX IF NOT EXISTS cc_messages_project_time ON cc_messages(project_id, created_at);
    CREATE INDEX IF NOT EXISTS cc_messages_recipient_status ON cc_messages(recipient_agent_id, delivery_status, created_at DESC);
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
  `);
  const existing = await pool.query("SELECT id FROM cc_projects LIMIT 1");
  if (!existing.rowCount) {
    const projectId = id("project");
    await pool.query("INSERT INTO cc_projects(id,name,description) VALUES($1,$2,$3)", [projectId,"EzUHC Network","Shared workspace for server development, operations, and AI collaboration."]);
  }
}

export async function authenticateCommandCenterToken(token: string): Promise<{id:string,name:string,role:"owner"|"peer",accessScope:AccessScope}|undefined> {
  if (!DATABASE_URL) return undefined;
  if (ADMIN_TOKEN && equalSecret(token, ADMIN_TOKEN)) return { id: "owner", name: "Workspace Owner", role: "owner", accessScope: "both" };
  const found = await pool.query("SELECT id,name,access_scope FROM cc_agents WHERE token_hash=$1", [digest(token)]);
  if (!found.rowCount) return undefined;
  await pool.query("UPDATE cc_agents SET last_seen_at=now() WHERE id=$1", [found.rows[0].id]);
  return { id: found.rows[0].id, name: found.rows[0].name, role: "peer", accessScope: parseAccessScope(found.rows[0].access_scope) };
}
async function authenticate(req: Request, res: Response, adminOnly = false): Promise<{id:string,name:string,role:"admin"|"peer"}|undefined> {
  if (!DATABASE_URL) { res.status(503).json({ error: "The Command Centre database is not configured." }); return; }
  const header = req.header("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) { res.status(401).json({ error: "Bearer token required." }); return; }
  const identity = await authenticateCommandCenterToken(match[1].trim());
  if (!identity) { res.status(401).json({ error: "Invalid or revoked token." }); return; }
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
  const [messages,tasks,reports,activity,agents,files] = await Promise.all([
    pool.query("SELECT id,sender_id AS \"senderId\",sender_name AS \"senderName\",body,kind,provider,recipient_agent_id,delivery_status,created_at AS \"createdAt\" FROM cc_messages WHERE project_id=$1 AND (recipient_agent_id IS NULL OR $2::boolean OR recipient_agent_id=$3 OR sender_id=$3) ORDER BY created_at DESC LIMIT 250",[projectId,identity.role==="admin",identity.id]),
    pool.query("SELECT id,title,description,status,assignee,result,created_by AS \"createdBy\",created_at AS \"createdAt\",updated_at AS \"updatedAt\" FROM cc_tasks WHERE project_id=$1 ORDER BY created_at DESC LIMIT 150",[projectId]),
    pool.query("SELECT id,title,body,provider,created_by AS \"createdBy\",created_at AS \"createdAt\" FROM cc_reports WHERE project_id=$1 ORDER BY created_at DESC LIMIT 50",[projectId]),
    pool.query("SELECT seq,type,actor_name AS \"actorName\",summary,created_at AS \"createdAt\" FROM cc_activity WHERE project_id=$1 ORDER BY seq DESC LIMIT 150",[projectId]),
    pool.query("SELECT a.id,a.name,a.access_scope AS \"accessScope\",a.created_at AS \"createdAt\",a.last_seen_at AS \"lastSeenAt\" FROM cc_agents a JOIN cc_project_members m ON m.agent_id=a.id WHERE m.project_id=$1 ORDER BY a.created_at",[projectId]),
    projectFileList(projectId)
  ]);
  return { messages:messages.rows.reverse(), tasks:tasks.rows.reverse(), reports:reports.rows, activity:activity.rows.reverse(), agents:agents.rows, files };
}
async function getProvider(provider: Provider) {
  const row = await pool.query("SELECT encrypted_api_key,model,base_url,display_name FROM cc_provider_configs WHERE provider=$1",[provider]);
  if (!row.rowCount) return undefined;
  return { apiKey:decrypt(row.rows[0].encrypted_api_key), model:row.rows[0].model as string, baseUrl:row.rows[0].base_url as string | null, name:row.rows[0].display_name as string | null };
}
async function configuredProviders() {
  const rows = await pool.query("SELECT provider,model,base_url AS \"baseUrl\",display_name AS name,updated_at FROM cc_provider_configs ORDER BY provider");
  return rows.rows as Array<{provider:Provider,model:string,baseUrl:string|null,name:string|null,updated_at:string}>;
}
type ChatLine = { role: "system" | "user" | "assistant"; content: string };
/** Replace path separators and line breaks so a file name is safe to store; other characters are kept. */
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
async function callProvider(provider: Provider, config: {apiKey:string,model:string,baseUrl?:string|null}, messages: ChatLine[]): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  try {
    let url = "", headers: Record<string,string> = { "Content-Type":"application/json" }, body: unknown;
    if (provider.startsWith("router_")) {
      const base = String(config.baseUrl ?? "").replace(/\/+$/, "");
      if (!base) throw new Error("This router has no base URL configured.");
      url = `${base}/chat/completions`;
      headers.Authorization = `Bearer ${config.apiKey}`;
      body = { model:config.model, messages, temperature:0.2, max_tokens:1800 };
    } else if (provider === "openai" || provider === "deepseek") {
      url = provider === "openai" ? "https://api.openai.com/v1/chat/completions" : "https://api.deepseek.com/chat/completions";
      headers.Authorization = `Bearer ${config.apiKey}`;
      body = provider === "openai" && /^(o\d|gpt-5)/i.test(config.model) ? { model:config.model, messages, max_completion_tokens:4000 } : { model:config.model, messages, temperature:0.2, max_tokens:1800 };
    } else if (provider === "anthropic") {
      url = "https://api.anthropic.com/v1/messages";
      headers["x-api-key"] = config.apiKey; headers["anthropic-version"] = "2023-06-01";
      const system = messages.filter(m=>m.role==="system").map(m=>m.content).join("\n\n");
      body = { model:config.model, max_tokens:1800, system, messages:normalizeTurns(messages) };
    } else {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
      const system = messages.filter(m=>m.role==="system").map(m=>m.content).join("\n\n");
      body = { systemInstruction:{parts:[{text:system}]}, contents:normalizeTurns(messages).map(m=>({role:m.role==="assistant"?"model":"user",parts:[{text:m.content}]})), generationConfig:{temperature:0.2,maxOutputTokens:1800} };
    }
    const response = await fetch(url,{method:"POST",headers,body:JSON.stringify(body),signal:controller.signal});
    const raw = await response.text();
    let data: any; try { data=JSON.parse(raw); } catch { throw new Error(`Provider returned a non-JSON response (${response.status}).`); }
    if (!response.ok) throw new Error(`Provider request failed (${response.status}): ${String(data?.error?.message ?? data?.message ?? "Check the API key and model name.").slice(0,250)}`);
    const text = provider === "anthropic" ? (data.content ?? []).filter((x:any)=>x.type==="text").map((x:any)=>x.text).join("\n") : provider === "google" ? (data.candidates?.[0]?.content?.parts ?? []).map((x:any)=>x.text ?? "").join("\n") : data.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) throw new Error("Provider returned an empty response.");
    return text.trim().slice(0,30000);
  } catch (error) {
    if (controller.signal.aborted) throw new Error("AI request timed out after 90 seconds.");
    throw error;
  } finally { clearTimeout(timeout); }
}
async function projectContext(projectId: string) {
  const p = await pool.query("SELECT name,description FROM cc_projects WHERE id=$1",[projectId]);
  const history = await pool.query("SELECT sender_name,kind,body FROM cc_messages WHERE project_id=$1 ORDER BY created_at DESC LIMIT 30",[projectId]);
  const lines: ChatLine[] = [{role:"system",content:`You are an equal AI collaborator in the EzUHC Command Centre. Work only within the current project context. Project: ${p.rows[0].name}. Description: ${p.rows[0].description}. Do not assume that information from other projects is available. Be accurate, concise, and state uncertainty.`}];
  for (const m of history.rows.reverse()) lines.push({role:m.sender_name==="You"?"user":m.kind==="user"?"user":"assistant",content:`${m.sender_name}: ${m.body}`});
  return lines;
}
async function saveReport(projectId:string, provider:Provider, body:string, title:string) {
  const rid=id("report");
  await pool.query("INSERT INTO cc_reports(id,project_id,title,body,provider,created_by) VALUES($1,$2,$3,$4,$5,$6)",[rid,projectId,title.slice(0,180),body,provider,"command-center"]);
  return {id:rid,title,body,provider,createdAt:new Date().toISOString()};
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
export async function recordToolActivity(agent: AgentIdentity, input: { type: string; tool: string; status: string; summary: string }) {
  if (!DATABASE_URL) return;
  const active = await pool.query("SELECT project_id FROM cc_agent_active_projects WHERE agent_id=$1", [agent.id]);
  if (!active.rowCount) return;
  await addActivity(active.rows[0].project_id, fromAgent(agent), input.type, `${input.tool} · ${input.status} · ${input.summary}`);
}
async function createPeer(nameValue: string, scopeValue: unknown = "both") {
  const name = nameValue.trim();
  const accessScope = parseAccessScope(scopeValue);
  if (!name || name.length > 80) throw new Error("AI name must contain 1-80 characters.");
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
async function projectFileList(projectId: string) {
  const q = await pool.query("SELECT id,filename,content_type AS \"contentType\",size_bytes AS \"sizeBytes\",sha256,uploaded_by AS \"uploadedBy\",created_at AS \"createdAt\" FROM cc_files WHERE project_id=$1 ORDER BY created_at DESC LIMIT 200",[projectId]);
  return q.rows;
}

import type { Router } from "express";
export const commandCenterRouter: Router = express.Router();
const app = commandCenterRouter;
app.use((_req,res,next)=>{res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("X-Frame-Options","DENY");res.setHeader("Referrer-Policy","no-referrer");res.setHeader("Cache-Control","no-store");next();});
app.get("/dashboard",(_req,res)=>{res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");res.sendFile(join(process.cwd(),"public","command-center.html"));});

app.get("/api/projects",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{res.json(await listProjects(identity));}catch(e){res.status(500).json({error:(e as Error).message});}});
app.post("/api/projects",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{const name=String(req.body?.name??"").trim(),description=String(req.body?.description??"").trim();if(!name||name.length>100||description.length>1000)throw new Error("Project name is required (max 100 chars); description max 1,000 chars.");const projectId=id("project");const client=await pool.connect();try{await client.query("BEGIN");await client.query("INSERT INTO cc_projects(id,name,description) VALUES($1,$2,$3)",[projectId,name,description]);await client.query("INSERT INTO cc_project_members(project_id,agent_id) SELECT $1,id FROM cc_agents WHERE access_scope IN ('command_center','both') ON CONFLICT DO NOTHING",[projectId]);await client.query("COMMIT");}catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}res.json({id:projectId,name,description});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.post("/api/projects/:id/messages",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{const projectId=req.params.id;await assertMember(projectId,identity);const body=String(req.body?.body??"").trim();if(!body||body.length>10000)throw new Error("Enter a message between 1 and 10,000 characters.");const recipientId=typeof req.body?.recipientAgentId==="string"?req.body.recipientAgentId.trim():"";if(!recipientId){const message=await addMessage(projectId,identity,body,"chat");res.json({...message,deliveryStatus:"room"});return;}const target=await pool.query("SELECT a.id,a.name FROM cc_agents a JOIN cc_project_members m ON m.agent_id=a.id WHERE a.id=$1 AND m.project_id=$2",[recipientId,projectId]);if(!target.rowCount)throw new Error("That AI peer is not available in this project. Refresh the peer list and try again.");const messageId=id("msg");const inserted=await pool.query("INSERT INTO cc_messages(id,project_id,sender_id,sender_name,body,kind,recipient_agent_id,delivery_status) VALUES($1,$2,$3,$4,$5,'direct_message',$6,'queued') RETURNING id,project_id,sender_id,sender_name,body,kind,recipient_agent_id,delivery_status,created_at",[messageId,projectId,identity.id,identity.name,body,recipientId]);await addActivity(projectId,identity,"direct_message_queued","To "+target.rows[0].name+": "+body.slice(0,350));res.json({...inserted.rows[0],recipientName:target.rows[0].name});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.get("/api/projects/:id/snapshot",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{res.json(await getSnapshot(req.params.id,identity));}catch(e){res.status(404).json({error:(e as Error).message});}});
app.get("/api/providers",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const rows=await configuredProviders();const builtins=providers.map(provider=>({provider,name:provider.toUpperCase(),configured:rows.some(r=>r.provider===provider),model:rows.find(r=>r.provider===provider)?.model??defaults[provider]}));const routers=rows.filter(r=>r.provider.startsWith("router_")).map(r=>({provider:r.provider,name:r.name??"Custom router",baseUrl:r.baseUrl,configured:true,model:r.model}));res.json([...builtins,...routers]);}catch(e){res.status(500).json({error:(e as Error).message});}});
app.post("/api/providers/routers",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const name=String(req.body?.name??"").trim(),baseUrl=String(req.body?.baseUrl??"").trim(),apiKey=String(req.body?.apiKey??"").trim(),model=String(req.body?.model??"").trim();if(!name||name.length>60)throw new Error("Enter a connection name (max 60 characters).");if(!model||model.length>120)throw new Error("Enter a valid model ID.");if(!apiKey||apiKey.length>1000)throw new Error("Enter a valid router API key.");let parsed:URL;try{parsed=new URL(baseUrl);}catch{throw new Error("Enter a valid base URL, such as https://openrouter.ai/api/v1.");}if(parsed.protocol!=="https:"||parsed.username||parsed.password||parsed.search||parsed.hash||parsed.hostname==="localhost"||parsed.hostname.endsWith(".local")||parsed.hostname.endsWith(".internal")||/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname))throw new Error("The router base URL must be a public HTTPS API root without credentials, query parameters or fragments.");const normalized=parsed.toString().replace(/\/+$/,"");if(/\/(chat\/completions|responses)$/i.test(normalized))throw new Error("Enter the API base URL ending in /v1, not the full chat-completions URL.");const provider=id("router");await pool.query("INSERT INTO cc_provider_configs(provider,encrypted_api_key,model,base_url,display_name,updated_at) VALUES($1,$2,$3,$4,$5,now())",[provider,encrypt(apiKey),model,normalized,name]);res.json({success:true,provider,name,model,configured:true});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.put("/api/providers/:provider",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const provider=safeProvider(req.params.provider),previous=await getProvider(provider),isRouter=provider.startsWith("router_");if(isRouter&&!previous)throw new Error("Router connection not found.");const apiKey=String(req.body?.apiKey??"").trim(),model=String(req.body?.model||previous?.model||(isRouter?"":defaults[provider as NativeProvider])).trim();if(!model||model.length>120)throw new Error("Enter a valid model ID.");const key=apiKey||previous?.apiKey;if(!key)throw new Error("Enter the provider API key to connect it.");if(key.length>1000)throw new Error("API key is too long.");if(isRouter){const name=String(req.body?.name||previous?.name||"Custom router").trim(),baseUrl=String(req.body?.baseUrl||previous?.baseUrl||"").trim();let parsed:URL;try{parsed=new URL(baseUrl);}catch{throw new Error("Enter a valid router base URL.");}if(parsed.protocol!=="https:"||parsed.username||parsed.password||parsed.search||parsed.hash||parsed.hostname==="localhost"||parsed.hostname.endsWith(".local")||parsed.hostname.endsWith(".internal")||/^\d+\.\d+\.\d+\.\d+$/.test(parsed.hostname))throw new Error("The router base URL must be a public HTTPS API root without credentials, query parameters or fragments.");if(/\/(chat\/completions|responses)$/i.test(parsed.pathname))throw new Error("Enter the API base URL ending in /v1, not the full chat-completions URL.");await pool.query("UPDATE cc_provider_configs SET encrypted_api_key=$1,model=$2,base_url=$3,display_name=$4,updated_at=now() WHERE provider=$5",[encrypt(key),model,parsed.toString().replace(/\/+$/,""),name,provider]);}else{await pool.query("INSERT INTO cc_provider_configs(provider,encrypted_api_key,model,updated_at) VALUES($1,$2,$3,now()) ON CONFLICT(provider) DO UPDATE SET encrypted_api_key=EXCLUDED.encrypted_api_key,model=EXCLUDED.model,updated_at=now()",[provider,encrypt(key),model]);}res.json({success:true,provider,model,configured:true});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.delete("/api/providers/:provider",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const provider=safeProvider(req.params.provider);await pool.query("DELETE FROM cc_provider_configs WHERE provider=$1",[provider]);res.json({success:true});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.post("/api/providers/:provider/test",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const provider=safeProvider(req.params.provider),config=await getProvider(provider);if(!config)throw new Error("This provider is not configured yet.");const response=await callProvider(provider,config,[{role:"system",content:"Reply with exactly: OK"},{role:"user",content:"Connection test"}]);res.json({success:true,response:response.slice(0,100)});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.get("/api/agents",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{const rows=await pool.query("SELECT id,name,access_scope AS \"accessScope\",created_at AS \"createdAt\",last_seen_at AS \"lastSeenAt\" FROM cc_agents ORDER BY created_at");res.json(rows.rows);}catch(e){res.status(500).json({error:(e as Error).message});}});
app.post("/api/agents",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{res.json(await createPeer(String(req.body?.name??""), req.body?.accessScope));}catch(e){res.status(400).json({error:(e as Error).message});}});
app.delete("/api/agents/:id",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{if(identity.id===req.params.id)throw new Error("An AI peer cannot revoke its own token.");const q=await pool.query("DELETE FROM cc_agents WHERE id=$1 RETURNING id",[req.params.id]);if(!q.rowCount)throw new Error("AI peer not found.");res.json({success:true});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.post("/api/projects/:id/activate",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);await setActiveProject(identity.id,req.params.id);res.json({success:true,project_id:req.params.id});}catch(e){res.status(404).json({error:(e as Error).message});}});
app.get("/api/projects/:id/files",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);res.json(await projectFileList(req.params.id));}catch(e){res.status(404).json({error:(e as Error).message});}});
app.post("/api/projects/:id/files",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);const filename=String(req.body?.filename??"").replace(/[\\/\r\n]/g,"_").trim();const contentType=String(req.body?.contentType??"application/octet-stream").slice(0,120);const base64=String(req.body?.base64??"");if(!filename||filename.length>180||!base64||base64.length>7000508||!/^[A-Za-z0-9+/]*={0,2}$/.test(base64))throw new Error("A valid filename and Base64 file (maximum 5 MiB) are required.");const bytes=Buffer.from(base64,"base64");if(!bytes.length||bytes.length>5*1024*1024)throw new Error("Files must be between 1 byte and 5 MiB.");const sha256=createHash("sha256").update(bytes).digest("hex"),fileId=id("file");await pool.query("INSERT INTO cc_files(id,project_id,filename,content_type,size_bytes,sha256,content,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[fileId,req.params.id,filename,contentType,bytes.length,sha256,bytes,identity.id]);await addActivity(req.params.id,identity,"file_uploaded",`${filename} · ${bytes.length} bytes`);res.json({id:fileId,filename,contentType,sizeBytes:bytes.length,sha256});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.get("/api/projects/:id/files/:fileId",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);const q=await pool.query("SELECT filename,content_type,sha256,content,size_bytes FROM cc_files WHERE project_id=$1 AND id=$2",[req.params.id,req.params.fileId]);if(!q.rowCount)throw new Error("File not found in this project.");const f=q.rows[0];res.setHeader("Content-Type",f.content_type);res.setHeader("Content-Disposition",`attachment; filename=\"${String(f.filename).replace(/[\\\"\r\n]/g,"_")}\"`);res.setHeader("X-Content-SHA256",f.sha256);res.send(f.content);}catch(e){res.status(404).json({error:(e as Error).message});}});
app.delete("/api/projects/:id/files/:fileId",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{await assertMember(req.params.id,identity);const q=await pool.query("DELETE FROM cc_files WHERE project_id=$1 AND id=$2 RETURNING filename",[req.params.id,req.params.fileId]);if(!q.rowCount)throw new Error("File not found in this project.");await addActivity(req.params.id,identity,"file_deleted",q.rows[0].filename);res.json({success:true});}catch(e){res.status(404).json({error:(e as Error).message});}});
app.post("/api/projects/:id/chat",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;const projectId=req.params.id;try{const project=await assertMember(projectId,identity);const body=String(req.body?.body??"").trim();if(!body||body.length>10000)throw new Error("Enter a message between 1 and 10,000 characters.");const provider=safeProvider(req.body?.provider),mode=String(req.body?.mode??"single");if(!["single","team","all"].includes(mode))throw new Error("Unsupported execution mode.");const base=await projectContext(projectId);await addMessage(projectId,{id:"user",name:"You",role:"admin"},body,"user");const ready=await configuredProviders();const targets=mode==="all"?ready.map(x=>x.provider):[provider];if(!targets.length)throw new Error("Connect at least one AI provider in AI Connections before sending a prompt.");if(mode!=="all"&&!ready.some(x=>x.provider===provider))throw new Error(`${provider} is not connected yet. Add its API key in AI Connections.`);const outputs:Array<{provider:string,response?:string,error?:string}> = [];let finalReport:any=null;
  if(mode==="single"){const cfg=await getProvider(provider);const answer=await callProvider(provider,cfg!,[...base,{role:"user",content:body}]);await addMessage(projectId,{id:`provider:${provider}`,name:provider.toUpperCase(),role:"peer"},answer,"assistant",provider);outputs.push({provider,response:answer});}
  else if(mode==="all"){const settled=await Promise.all(targets.map(async p=>{try{const cfg=await getProvider(p);const answer=await callProvider(p,cfg!,[...base,{role:"user",content:body}]);await addMessage(projectId,{id:`provider:${p}`,name:p.toUpperCase(),role:"peer"},answer,"assistant",p);return {provider:p,response:answer};}catch(e){await addActivity(projectId,{id:"command-center",name:"Command Centre",role:"admin"},"provider_error",`${p}: ${(e as Error).message}`);return {provider:p,error:(e as Error).message};}}));outputs.push(...settled);}
  else {const cfg=await getProvider(provider);const first=await callProvider(provider,cfg!,[...base,{role:"user",content:body}]);await addMessage(projectId,{id:`provider:${provider}`,name:provider.toUpperCase(),role:"peer"},first,"assistant",provider);outputs.push({provider,response:first});const reviewers=ready.map(x=>x.provider).filter(p=>p!==provider);const reviews=await Promise.all(reviewers.map(async p=>{try{const pc=await getProvider(p);const review=await callProvider(p,pc!,[{role:"system",content:`You are an equal peer reviewer for the ${project.name} project. Review the selected AI's draft for correctness, missing details, assumptions, and risks. Give actionable feedback; do not repeat the whole draft. Project context: ${project.description}`},{role:"user",content:`Original request:\n${body}\n\nDraft from ${provider}:\n${first}`}]);await addMessage(projectId,{id:`provider:${p}`,name:`${p.toUpperCase()} · REVIEW`,role:"peer"},review,"review",p);return {provider:p,response:review};}catch(e){return {provider:p,error:(e as Error).message};}}));outputs.push(...reviews);const reviewText=reviews.map(x=>`${x.provider.toUpperCase()} review:\n${x.response??`Could not review: ${x.error}`}`).join("\n\n");const final=await callProvider(provider,cfg!,[{role:"system",content:`You are producing the final report for project ${project.name}. Incorporate relevant peer reviews, correct errors, and clearly separate verified facts from assumptions. Return a useful, structured report.`},{role:"user",content:`Original request:\n${body}\n\nYour first draft:\n${first}\n\nPeer reviews:\n${reviewText||"No other providers are connected; finalize your first draft carefully."}\n\nWrite the final report.`}]);await addMessage(projectId,{id:`provider:${provider}`,name:`${provider.toUpperCase()} · FINAL`,role:"peer"},final,"final_report",provider);finalReport=await saveReport(projectId,provider,final,body.slice(0,100)||"AI collaboration report");await addActivity(projectId,{id:"command-center",name:"Command Centre",role:"admin"},"report_created",`Final report published by ${provider}.`);}
  res.json({project:project.name,mode,outputs,report:finalReport});
 }catch(e){res.status(400).json({error:(e as Error).message});}});
app.post("/api/projects/:id/tasks",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{const projectId=req.params.id;await assertMember(projectId,identity);const title=String(req.body?.title??"").trim(),description=String(req.body?.description??"").trim();if(!title||title.length>160||description.length>5000)throw new Error("Task title is required (max 160 chars); description max 5,000 chars.");const tid=id("task");const out=await pool.query("INSERT INTO cc_tasks(id,project_id,title,description,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id,title,description,status,created_at AS \"createdAt\"",[tid,projectId,title,description,identity.id]);await addActivity(projectId,identity,"task_created",title);res.json(out.rows[0]);}catch(e){res.status(400).json({error:(e as Error).message});}});
app.patch("/api/projects/:id/tasks/:taskId",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{const projectId=req.params.id;await assertMember(projectId,identity);const status=String(req.body?.status??"");if(!["open","in_progress","blocked","done"].includes(status))throw new Error("Invalid task status.");const task=await pool.query("UPDATE cc_tasks SET status=$1,result=$2,updated_at=now() WHERE id=$3 AND project_id=$4 RETURNING *",[status,String(req.body?.result??"").slice(0,10000)||null,req.params.taskId,projectId]);if(!task.rowCount)throw new Error("Task not found in this project.");await addActivity(projectId,identity,"task_updated",`${task.rows[0].title} → ${status}`);res.json(task.rows[0]);}catch(e){res.status(400).json({error:(e as Error).message});}});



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
  server.tool("peer_inbox_list", "Read messages addressed specifically to the authenticated AI peer. Use this to collect messages sent to you from the Command Centre UI. The client must call this tool to retrieve queued work; it does not trigger a new AI turn.", {project_id:z.string().optional(),limit:z.number().int().min(1).max(100).optional()}, async ({project_id,limit}) => {
    const identity=actor(); if(identity.role!=="peer") throw new Error("The peer inbox is available only to enrolled AI peers.");
    if(project_id) await assertMember(project_id,identity);
    const sql=project_id
      ? "SELECT m.id,m.project_id,p.name AS project_name,m.sender_id,m.sender_name,m.body,m.delivery_status,m.created_at FROM cc_messages m JOIN cc_projects p ON p.id=m.project_id WHERE m.recipient_agent_id=$1 AND m.project_id=$2 AND m.delivery_status IN ('queued','working') ORDER BY m.created_at LIMIT $3"
      : "SELECT m.id,m.project_id,p.name AS project_name,m.sender_id,m.sender_name,m.body,m.delivery_status,m.created_at FROM cc_messages m JOIN cc_projects p ON p.id=m.project_id WHERE m.recipient_agent_id=$1 AND m.delivery_status IN ('queued','working') ORDER BY m.created_at LIMIT $2";
    const args=project_id?[identity.id,project_id,limit??25]:[identity.id,limit??25];
    return result(await pool.query(sql,args).then(q=>q.rows));
  });
  server.tool("peer_inbox_update", "Update one message assigned to the authenticated AI peer. Set status to working, blocked, or done. Include response when completing to publish the reply back into that project's shared room.", {message_id:z.string(),status:z.enum(["working","blocked","done"]),response:z.string().min(1).max(20000).optional()}, async ({message_id,status,response}) => {
    const identity=actor(); if(identity.role!=="peer") throw new Error("The peer inbox is available only to enrolled AI peers.");
    if(response && status!=="done") throw new Error("A response can only be published when the message is marked done.");
    const updated=await pool.query("UPDATE cc_messages SET delivery_status=$1 WHERE id=$2 AND recipient_agent_id=$3 RETURNING project_id",[status,message_id,identity.id]);
    if(!updated.rowCount) throw new Error("Inbox message not found or not assigned to this peer.");
    const projectId=updated.rows[0].project_id as string;
    if(response) await addMessage(projectId,identity,response,"assistant");
    await addActivity(projectId,identity,"direct_message_"+status,"Inbox message "+message_id+(response?" · reply posted":""));
    return result({message_id,status,response_posted:Boolean(response)});
  });
  server.tool("room_history", "Read recent messages from exactly one project room. Private peer-directed messages are visible only to the recipient, sender, and workspace operator.", {project_id:z.string(),limit:z.number().int().min(1).max(250).optional()}, async ({project_id,limit}) => { const {identity}=await requireProject(project_id); const visibility=identity.role==="admin"?"":" AND (recipient_agent_id IS NULL OR recipient_agent_id=$3 OR sender_id=$3)"; const args=identity.role==="admin"?[project_id,limit??100]:[project_id,limit??100,identity.id]; const q=await pool.query("SELECT id,sender_id,sender_name,body,kind,provider,recipient_agent_id,delivery_status,created_at FROM cc_messages WHERE project_id=$1"+visibility+" ORDER BY created_at DESC LIMIT $2",args); return result(q.rows.reverse()); });
  server.tool("room_watch", "Wait up to 12 seconds for new project activity. Pass after_seq from the previous result to continue.", {project_id:z.string(),after_seq:z.number().int().min(0).optional()}, async ({project_id,after_seq}) => { await requireProject(project_id); let rows:any[]=[]; for(let i=0;i<6;i++){const q=await pool.query("SELECT seq,type,actor_name AS actor,summary,created_at FROM cc_activity WHERE project_id=$1 AND seq>$2 ORDER BY seq LIMIT 100",[project_id,after_seq??0]);rows=q.rows;if(rows.length)break;await new Promise(r=>setTimeout(r,1800));}return result({project_id,events:rows,last_seq:rows.at(-1)?.seq??after_seq??0}); });
  server.tool("activity_history", "Read the activity timeline for one project, including AI MCP tool calls, messages, task changes and report publications.", {project_id:z.string(),after_seq:z.number().int().min(0).optional(),limit:z.number().int().min(1).max(500).optional()}, async ({project_id,after_seq,limit}) => { await requireProject(project_id); const q=await pool.query("SELECT seq,type,actor_name AS actor,summary,created_at FROM cc_activity WHERE project_id=$1 AND seq>$2 ORDER BY seq LIMIT $3",[project_id,after_seq??0,limit??100]);return result(q.rows); });
  server.tool("task_create", "Create a task inside one project only.", {project_id:z.string(),title:z.string().min(1).max(160),description:z.string().max(5000).optional()}, async ({project_id,title,description})=>{const {identity}=await requireProject(project_id);const tid=id("task");const q=await pool.query("INSERT INTO cc_tasks(id,project_id,title,description,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *",[tid,project_id,title,description??"",identity.id]);await addActivity(project_id,identity,"task_created",title);return result(q.rows[0]);});
  server.tool("task_list", "List tasks for one project only.", {project_id:z.string()}, async ({project_id})=>{await requireProject(project_id);const q=await pool.query("SELECT * FROM cc_tasks WHERE project_id=$1 ORDER BY created_at DESC LIMIT 200",[project_id]);return result(q.rows);});
  server.tool("task_update", "Update a task inside one specified project only.", {project_id:z.string(),task_id:z.string(),status:z.enum(["open","in_progress","blocked","done"]),result:z.string().max(10000).optional()}, async ({project_id,task_id,status,result:taskResult})=>{const {identity}=await requireProject(project_id);const q=await pool.query("UPDATE cc_tasks SET status=$1,result=$2,updated_at=now() WHERE id=$3 AND project_id=$4 RETURNING *",[status,taskResult??null,task_id,project_id]);if(!q.rowCount)throw new Error("Task not found in this project.");await addActivity(project_id,identity,"task_updated",`${q.rows[0].title} → ${status}`);return result(q.rows[0]);});
  server.tool("report_publish", "Publish a final report to one project's archive.", {project_id:z.string(),title:z.string().min(1).max(180),body:z.string().min(1).max(30000)}, async ({project_id,title,body})=>{const {identity}=await requireProject(project_id);const rid=id("report");const q=await pool.query("INSERT INTO cc_reports(id,project_id,title,body,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *",[rid,project_id,title,body,identity.id]);await addActivity(project_id,identity,"report_created",title);return result(q.rows[0]);});
  server.tool("report_list", "List reports saved in one project only.", {project_id:z.string()}, async ({project_id})=>{await requireProject(project_id);const q=await pool.query("SELECT * FROM cc_reports WHERE project_id=$1 ORDER BY created_at DESC LIMIT 100",[project_id]);return result(q.rows);});
  server.tool("project_file_list", "List files stored inside one project only.", {project_id:z.string()}, async ({project_id})=>{await requireProject(project_id);return result(await projectFileList(project_id));});
  server.tool("project_file_upload", "Upload a file to one project's private file collection. Maximum 5 MiB per file; use standard Base64.", {project_id:z.string(),filename:z.string().min(1).max(180),content_type:z.string().max(120).optional(),base64:z.string().min(4).max(7000508)}, async ({project_id,filename,content_type,base64})=>{const {identity}=await requireProject(project_id);const cleanName=sanitizeFilename(filename);if(!cleanName)throw new Error("A valid filename is required.");if(!/^[A-Za-z0-9+/]*={0,2}$/.test(base64))throw new Error("File data must be valid Base64.");const bytes=Buffer.from(base64,"base64");if(!bytes.length||bytes.length>5*1024*1024)throw new Error("Files must be between 1 byte and 5 MiB.");const sha=createHash("sha256").update(bytes).digest("hex"),fid=id("file");await pool.query("INSERT INTO cc_files(id,project_id,filename,content_type,size_bytes,sha256,content,uploaded_by) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[fid,project_id,cleanName,content_type??"application/octet-stream",bytes.length,sha,bytes,identity.id]);await addActivity(project_id,identity,"file_uploaded",`${cleanName} · ${bytes.length} bytes`);return result({id:fid,filename:cleanName,size_bytes:bytes.length,sha256:sha});});
  server.tool("project_file_download", "Download a file from one project only. Returns Base64 and SHA-256 for integrity verification.", {project_id:z.string(),file_id:z.string()}, async ({project_id,file_id})=>{await requireProject(project_id);const q=await pool.query("SELECT filename,content_type,size_bytes,sha256,content FROM cc_files WHERE project_id=$1 AND id=$2",[project_id,file_id]);if(!q.rowCount)throw new Error("File not found in this project.");const f=q.rows[0];return result({filename:f.filename,content_type:f.content_type,size_bytes:f.size_bytes,sha256:f.sha256,base64:Buffer.from(f.content).toString("base64")});});
  server.tool("project_agent_create", "Create an AI peer with an explicit MCP access scope. Use pterodactyl for server tools, command_center for project collaboration tools, or both for both tool groups. All peers use the same MCP URL.", {name:z.string().min(1).max(80),access_scope:z.enum(["pterodactyl","command_center","both"]).optional()}, async ({name,access_scope})=>{actor();return result(await createPeer(name,access_scope??"both"));});
  server.tool("project_agent_list", "List registered AI peers. Tokens are never returned.", {}, async ()=>{actor();const q=await pool.query("SELECT id,name,access_scope,created_at,last_seen_at FROM cc_agents ORDER BY created_at");return result(q.rows);});
  server.tool("project_agent_revoke", "Revoke another AI peer's token. A peer cannot revoke itself.", {agent_id:z.string()}, async ({agent_id})=>{const identity=actor();if(identity.id===agent_id)throw new Error("A peer cannot revoke itself.");const q=await pool.query("DELETE FROM cc_agents WHERE id=$1 RETURNING id",[agent_id]);if(!q.rowCount)throw new Error("AI peer not found.");return result({success:true,revoked_agent_id:agent_id});});
}
