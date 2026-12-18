#!/usr/bin/env node
import "dotenv/config";
import express, { type Request, type Response } from "express";
import { randomBytes, createHash, timingSafeEqual, createCipheriv, createDecipheriv } from "node:crypto";
import { join } from "node:path";
import { Pool } from "pg";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = Number.parseInt(process.env.PORT ?? "3000", 10);
const ADMIN_TOKEN = process.env.COMMAND_CENTER_ADMIN_TOKEN ?? "";
const ENCRYPTION_SECRET = process.env.COMMAND_CENTER_ENCRYPTION_KEY ?? "";
const ENCRYPTION_KEY = /^[0-9a-f]{64}$/i.test(ENCRYPTION_SECRET)
  ? Buffer.from(ENCRYPTION_SECRET, "hex")
  : createHash("sha256").update(ENCRYPTION_SECRET, "utf8").digest();
const DATABASE_URL = process.env.DATABASE_URL ?? "";
if (ADMIN_TOKEN.length < 32) throw new Error("COMMAND_CENTER_ADMIN_TOKEN must be at least 32 characters.");
if (ENCRYPTION_SECRET.length < 32) throw new Error("COMMAND_CENTER_ENCRYPTION_KEY must be at least 32 random characters or 64 hex characters.");
if (!DATABASE_URL) throw new Error("DATABASE_URL is required for durable command-centre storage.");

const pool = new Pool({ connectionString: DATABASE_URL, ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined, max: 8, idleTimeoutMillis: 30000 });
const providers = ["openai", "anthropic", "google", "deepseek"] as const;
type Provider = typeof providers[number];
type Identity = { id: string; name: string; role: "admin" | "peer" };
const defaults: Record<Provider, string> = { openai: "gpt-4.1-mini", anthropic: "claude-sonnet-4-5", google: "gemini-2.5-flash", deepseek: "deepseek-chat" };
const digest = (v: string) => createHash("sha256").update(v).digest("hex");
function equalSecret(a: string, b: string) { const x=Buffer.from(digest(a),"hex"), y=Buffer.from(digest(b),"hex"); return timingSafeEqual(x,y); }
function encrypt(value: string) { const iv=randomBytes(12); const cipher=createCipheriv("aes-256-gcm",ENCRYPTION_KEY,iv); const body=Buffer.concat([cipher.update(value,"utf8"),cipher.final()]); return Buffer.concat([iv,cipher.getAuthTag(),body]).toString("base64"); }
function decrypt(value: string) { const raw=Buffer.from(value,"base64"); const iv=raw.subarray(0,12), tag=raw.subarray(12,28), body=raw.subarray(28); const decipher=createDecipheriv("aes-256-gcm",ENCRYPTION_KEY,iv); decipher.setAuthTag(tag); return Buffer.concat([decipher.update(body),decipher.final()]).toString("utf8"); }
const id = (prefix: string) => `${prefix}_${randomBytes(10).toString("hex")}`;
const result = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const safeProvider = (v: unknown): Provider => { if (typeof v !== "string" || !providers.includes(v as Provider)) throw new Error("Unsupported AI provider."); return v as Provider; };

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cc_agents (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now());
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
    CREATE TABLE IF NOT EXISTS cc_provider_configs (provider TEXT PRIMARY KEY, encrypted_api_key TEXT NOT NULL, model TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
  `);
  const existing = await pool.query("SELECT id FROM cc_projects LIMIT 1");
  if (!existing.rowCount) {
    const projectId = id("project");
    await pool.query("INSERT INTO cc_projects(id,name,description) VALUES($1,$2,$3)", [projectId,"EzUHC Network","Shared workspace for server development, operations, and AI collaboration."]);
  }
}

async function authenticate(req: Request, res: Response, adminOnly = false): Promise<Identity | undefined> {
  const header = req.header("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) { res.status(401).json({ error: "Bearer token required." }); return; }
  const token = match[1].trim();
  if (equalSecret(token, ADMIN_TOKEN)) return { id: "admin", name: "Workspace Owner", role: "admin" };
  if (adminOnly) { res.status(403).json({ error: "This operation requires the dashboard operator token." }); return; }
  const found = await pool.query("SELECT id,name FROM cc_agents WHERE token_hash=$1", [digest(token)]);
  if (!found.rowCount) { res.status(401).json({ error: "Invalid or revoked token." }); return; }
  await pool.query("UPDATE cc_agents SET last_seen_at=now() WHERE id=$1", [found.rows[0].id]);
  return { id: found.rows[0].id, name: found.rows[0].name, role: "peer" };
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
  const [messages,tasks,reports,activity,agents] = await Promise.all([
    pool.query("SELECT id,sender_id AS \"senderId\",sender_name AS \"senderName\",body,kind,provider,created_at AS \"createdAt\" FROM cc_messages WHERE project_id=$1 ORDER BY created_at DESC LIMIT 250",[projectId]),
    pool.query("SELECT id,title,description,status,assignee,result,created_by AS \"createdBy\",created_at AS \"createdAt\",updated_at AS \"updatedAt\" FROM cc_tasks WHERE project_id=$1 ORDER BY created_at DESC LIMIT 150",[projectId]),
    pool.query("SELECT id,title,body,provider,created_by AS \"createdBy\",created_at AS \"createdAt\" FROM cc_reports WHERE project_id=$1 ORDER BY created_at DESC LIMIT 50",[projectId]),
    pool.query("SELECT seq,type,actor_name AS \"actorName\",summary,created_at AS \"createdAt\" FROM cc_activity WHERE project_id=$1 ORDER BY seq DESC LIMIT 150",[projectId]),
    pool.query("SELECT a.id,a.name,a.created_at AS \"createdAt\",a.last_seen_at AS \"lastSeenAt\" FROM cc_agents a JOIN cc_project_members m ON m.agent_id=a.id WHERE m.project_id=$1 ORDER BY a.created_at",[projectId])
  ]);
  return { messages:messages.rows.reverse(), tasks:tasks.rows.reverse(), reports:reports.rows, activity:activity.rows.reverse(), agents:agents.rows };
}
async function getProvider(provider: Provider) {
  const row = await pool.query("SELECT encrypted_api_key,model FROM cc_provider_configs WHERE provider=$1",[provider]);
  if (!row.rowCount) return undefined;
  return { apiKey:decrypt(row.rows[0].encrypted_api_key), model:row.rows[0].model as string };
}
async function configuredProviders() {
  const rows = await pool.query("SELECT provider,model,updated_at FROM cc_provider_configs ORDER BY provider");
  return rows.rows as Array<{provider:Provider,model:string,updated_at:string}>;
}
type ChatLine = { role: "system" | "user" | "assistant"; content: string };
async function callProvider(provider: Provider, config: {apiKey:string,model:string}, messages: ChatLine[]): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  try {
    let url = "", headers: Record<string,string> = { "Content-Type":"application/json" }, body: unknown;
    if (provider === "openai" || provider === "deepseek") {
      url = provider === "openai" ? "https://api.openai.com/v1/chat/completions" : "https://api.deepseek.com/chat/completions";
      headers.Authorization = `Bearer ${config.apiKey}`;
      body = { model:config.model, messages, temperature:0.2, max_tokens:1800 };
    } else if (provider === "anthropic") {
      url = "https://api.anthropic.com/v1/messages";
      headers["x-api-key"] = config.apiKey; headers["anthropic-version"] = "2023-06-01";
      const system = messages.filter(m=>m.role==="system").map(m=>m.content).join("\n\n");
      body = { model:config.model, max_tokens:1800, system, messages:messages.filter(m=>m.role!=="system").map(m=>({role:m.role,content:m.content})) };
    } else {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
      const system = messages.filter(m=>m.role==="system").map(m=>m.content).join("\n\n");
      body = { systemInstruction:{parts:[{text:system}]}, contents:messages.filter(m=>m.role!=="system").map(m=>({role:m.role==="assistant"?"model":"user",parts:[{text:m.content}]})), generationConfig:{temperature:0.2,maxOutputTokens:1800} };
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

const app = express();
app.disable("x-powered-by");
app.use(express.json({limit:"2mb"}));
app.use((_req,res,next)=>{res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("X-Frame-Options","DENY");res.setHeader("Referrer-Policy","no-referrer");res.setHeader("Cache-Control","no-store");next();});
app.get("/",(_req,res)=>res.redirect("/dashboard"));
app.get("/dashboard",(_req,res)=>{res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");res.sendFile(join(process.cwd(),"public","command-center.html"));});
app.get("/health",async(_req,res)=>{try{await pool.query("SELECT 1");res.json({status:"ok",database:"connected",mcp:"/mcp",dashboard:"/dashboard"});}catch{res.status(503).json({status:"error",database:"unavailable"});}});

app.get("/api/projects",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{res.json(await listProjects(identity));}catch(e){res.status(500).json({error:(e as Error).message});}});
app.post("/api/projects",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const name=String(req.body?.name??"").trim(),description=String(req.body?.description??"").trim();if(!name||name.length>100||description.length>1000)throw new Error("Project name is required (max 100 chars); description max 1,000 chars.");const projectId=id("project");const client=await pool.connect();try{await client.query("BEGIN");await client.query("INSERT INTO cc_projects(id,name,description) VALUES($1,$2,$3)",[projectId,name,description]);await client.query("INSERT INTO cc_project_members(project_id,agent_id) SELECT $1,id FROM cc_agents ON CONFLICT DO NOTHING",[projectId]);await client.query("COMMIT");}catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}res.json({id:projectId,name,description});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.get("/api/projects/:id/snapshot",async(req,res)=>{const identity=await authenticate(req,res);if(!identity)return;try{res.json(await getSnapshot(req.params.id,identity));}catch(e){res.status(404).json({error:(e as Error).message});}});
app.get("/api/providers",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const rows=await configuredProviders();res.json(providers.map(provider=>({provider,configured:rows.some(r=>r.provider===provider),model:rows.find(r=>r.provider===provider)?.model??defaults[provider]})));}catch(e){res.status(500).json({error:(e as Error).message});}});
app.put("/api/providers/:provider",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const provider=safeProvider(req.params.provider),apiKey=String(req.body?.apiKey??"").trim();const previous=await getProvider(provider);const model=String(req.body?.model||previous?.model||defaults[provider]).trim();if(!model||model.length>120)throw new Error("Enter a valid model ID.");const key=apiKey||previous?.apiKey;if(!key)throw new Error("Enter the provider API key to connect it.");if(key.length>1000)throw new Error("API key is too long.");await pool.query("INSERT INTO cc_provider_configs(provider,encrypted_api_key,model,updated_at) VALUES($1,$2,$3,now()) ON CONFLICT(provider) DO UPDATE SET encrypted_api_key=EXCLUDED.encrypted_api_key,model=EXCLUDED.model,updated_at=now()",[provider,encrypt(key),model]);res.json({success:true,provider,model,configured:true});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.post("/api/providers/:provider/test",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const provider=safeProvider(req.params.provider),config=await getProvider(provider);if(!config)throw new Error("This provider is not configured yet.");const response=await callProvider(provider,config,[{role:"system",content:"Reply with exactly: OK"},{role:"user",content:"Connection test"}]);res.json({success:true,response:response.slice(0,100)});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.get("/api/agents",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const rows=await pool.query("SELECT id,name,created_at AS \"createdAt\",last_seen_at AS \"lastSeenAt\" FROM cc_agents ORDER BY created_at");res.json(rows.rows);}catch(e){res.status(500).json({error:(e as Error).message});}});
app.post("/api/agents",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const name=String(req.body?.name??"").trim();if(!name||name.length>80)throw new Error("AI name must contain 1-80 characters.");const agentId=id("agent"),token=`cc_${randomBytes(32).toString("base64url")}`;const client=await pool.connect();try{await client.query("BEGIN");await client.query("INSERT INTO cc_agents(id,name,token_hash) VALUES($1,$2,$3)",[agentId,name,digest(token)]);await client.query("INSERT INTO cc_project_members(project_id,agent_id) SELECT id,$1 FROM cc_projects ON CONFLICT DO NOTHING",[agentId]);await client.query("COMMIT");}catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}res.json({agent:{id:agentId,name,role:"peer"},token});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.delete("/api/agents/:id",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{await pool.query("DELETE FROM cc_agents WHERE id=$1",[req.params.id]);res.json({success:true});}catch(e){res.status(400).json({error:(e as Error).message});}});
app.post("/api/projects/:id/chat",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;const projectId=req.params.id;try{const project=await assertMember(projectId,identity);const body=String(req.body?.body??"").trim();if(!body||body.length>10000)throw new Error("Enter a message between 1 and 10,000 characters.");const provider=safeProvider(req.body?.provider),mode=String(req.body?.mode??"single");if(!["single","team","all"].includes(mode))throw new Error("Unsupported execution mode.");const base=await projectContext(projectId);await addMessage(projectId,{id:"user",name:"You",role:"admin"},body,"user");const ready=await configuredProviders();const targets=mode==="all"?ready.map(x=>x.provider):[provider];if(!targets.length)throw new Error("Connect at least one AI provider in AI Connections before sending a prompt.");if(mode!=="all"&&!ready.some(x=>x.provider===provider))throw new Error(`${provider} is not connected yet. Add its API key in AI Connections.`);const outputs:Array<{provider:string,response?:string,error?:string}> = [];let finalReport:any=null;
  if(mode==="single"){const cfg=await getProvider(provider);const answer=await callProvider(provider,cfg!,[...base,{role:"user",content:body}]);await addMessage(projectId,{id:`provider:${provider}`,name:provider.toUpperCase(),role:"peer"},answer,"assistant",provider);outputs.push({provider,response:answer});}
  else if(mode==="all"){const settled=await Promise.all(targets.map(async p=>{try{const cfg=await getProvider(p);const answer=await callProvider(p,cfg!,[...base,{role:"user",content:body}]);await addMessage(projectId,{id:`provider:${p}`,name:p.toUpperCase(),role:"peer"},answer,"assistant",p);return {provider:p,response:answer};}catch(e){await addActivity(projectId,{id:"command-center",name:"Command Centre",role:"admin"},"provider_error",`${p}: ${(e as Error).message}`);return {provider:p,error:(e as Error).message};}}));outputs.push(...settled);}
  else {const cfg=await getProvider(provider);const first=await callProvider(provider,cfg!,[...base,{role:"user",content:body}]);await addMessage(projectId,{id:`provider:${provider}`,name:provider.toUpperCase(),role:"peer"},first,"assistant",provider);outputs.push({provider,response:first});const reviewers=ready.map(x=>x.provider).filter(p=>p!==provider);const reviews=await Promise.all(reviewers.map(async p=>{try{const pc=await getProvider(p);const review=await callProvider(p,pc!,[{role:"system",content:`You are an equal peer reviewer for the ${project.name} project. Review the selected AI's draft for correctness, missing details, assumptions, and risks. Give actionable feedback; do not repeat the whole draft. Project context: ${project.description}`},{role:"user",content:`Original request:\n${body}\n\nDraft from ${provider}:\n${first}`}]);await addMessage(projectId,{id:`provider:${p}`,name:`${p.toUpperCase()} · REVIEW`,role:"peer"},review,"review",p);return {provider:p,response:review};}catch(e){return {provider:p,error:(e as Error).message};}}));outputs.push(...reviews);const reviewText=reviews.map(x=>`${x.provider.toUpperCase()} review:\n${x.response??`Could not review: ${x.error}`}`).join("\n\n");const final=await callProvider(provider,cfg!,[{role:"system",content:`You are producing the final report for project ${project.name}. Incorporate relevant peer reviews, correct errors, and clearly separate verified facts from assumptions. Return a useful, structured report.`},{role:"user",content:`Original request:\n${body}\n\nYour first draft:\n${first}\n\nPeer reviews:\n${reviewText||"No other providers are connected; finalize your first draft carefully."}\n\nWrite the final report.`}]);await addMessage(projectId,{id:`provider:${provider}`,name:`${provider.toUpperCase()} · FINAL`,role:"peer"},final,"final_report",provider);finalReport=await saveReport(projectId,provider,final,body.slice(0,100)||"AI collaboration report");await addActivity(projectId,{id:"command-center",name:"Command Centre",role:"admin"},"report_created",`Final report published by ${provider}.`);}
  res.json({project:project.name,mode,outputs,report:finalReport});
 }catch(e){res.status(400).json({error:(e as Error).message});}});
app.post("/api/projects/:id/tasks",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const projectId=req.params.id;await assertMember(projectId,identity);const title=String(req.body?.title??"").trim(),description=String(req.body?.description??"").trim();if(!title||title.length>160||description.length>5000)throw new Error("Task title is required (max 160 chars); description max 5,000 chars.");const tid=id("task");const out=await pool.query("INSERT INTO cc_tasks(id,project_id,title,description,created_by) VALUES($1,$2,$3,$4,$5) RETURNING id,title,description,status,created_at AS \"createdAt\"",[tid,projectId,title,description,"admin"]);await addActivity(projectId,identity,"task_created",title);res.json(out.rows[0]);}catch(e){res.status(400).json({error:(e as Error).message});}});
app.patch("/api/projects/:id/tasks/:taskId",async(req,res)=>{const identity=await authenticate(req,res,true);if(!identity)return;try{const projectId=req.params.id;await assertMember(projectId,identity);const status=String(req.body?.status??"");if(!["open","in_progress","blocked","done"].includes(status))throw new Error("Invalid task status.");const task=await pool.query("UPDATE cc_tasks SET status=$1,result=$2,updated_at=now() WHERE id=$3 AND project_id=$4 RETURNING *",[status,String(req.body?.result??"").slice(0,10000)||null,req.params.taskId,projectId]);if(!task.rowCount)throw new Error("Task not found in this project.");await addActivity(projectId,identity,"task_updated",`${task.rows[0].title} → ${status}`);res.json(task.rows[0]);}catch(e){res.status(400).json({error:(e as Error).message});}});

async function createMcp(identity: Identity) {
  const server=new McpServer({name:"ezuhc-command-center",version:"1.0.0"});
  server.tool("project_list","List only projects this AI peer is enrolled in. Project conversations and context are isolated by project ID.",{},async()=>result(await listProjects(identity)));
  server.tool("room_send","Post a message to one project's shared AI room. Always specify project_id; messages never cross project boundaries.",{project_id:z.string(),body:z.string().min(1).max(10000)},async({project_id,body})=>{await assertMember(project_id,identity);return result(await addMessage(project_id,identity,body,"chat"));});
  server.tool("room_history","Read recent messages from exactly one project room.",{project_id:z.string(),limit:z.number().int().min(1).max(250).optional()},async({project_id,limit})=>{await assertMember(project_id,identity);const rows=await pool.query("SELECT id,sender_id,sender_name,body,kind,provider,created_at FROM cc_messages WHERE project_id=$1 ORDER BY created_at DESC LIMIT $2",[project_id,limit??100]);return result(rows.rows.reverse());});
  server.tool("room_watch","Wait up to 12 seconds for new messages in one project room. Pass after_time from the previous result to continue.",{project_id:z.string(),after_time:z.string().optional()},async({project_id,after_time})=>{await assertMember(project_id,identity);const after=after_time??new Date(Date.now()-12000).toISOString();let rows:any[]=[];for(let i=0;i<6;i++){const q=await pool.query("SELECT id,sender_id,sender_name,body,kind,created_at FROM cc_messages WHERE project_id=$1 AND created_at>$2 ORDER BY created_at LIMIT 100",[project_id,after]);rows=q.rows;if(rows.length)break;await new Promise(r=>setTimeout(r,1800));}return result({project_id,messages:rows,last_time:rows.at(-1)?.created_at??after});});
  server.tool("task_create","Create a task inside one project; other project rooms cannot see it.",{project_id:z.string(),title:z.string().min(1).max(160),description:z.string().max(5000).optional()},async({project_id,title,description})=>{await assertMember(project_id,identity);const tid=id("task");const q=await pool.query("INSERT INTO cc_tasks(id,project_id,title,description,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *",[tid,project_id,title,description??"",identity.id]);await addActivity(project_id,identity,"task_created",title);return result(q.rows[0]);});
  server.tool("task_list","List tasks for one project only.",{project_id:z.string()},async({project_id})=>{await assertMember(project_id,identity);const q=await pool.query("SELECT * FROM cc_tasks WHERE project_id=$1 ORDER BY created_at DESC LIMIT 200",[project_id]);return result(q.rows);});
  server.tool("task_update","Update a task only inside the specified project.",{project_id:z.string(),task_id:z.string(),status:z.enum(["open","in_progress","blocked","done"]),result:z.string().max(10000).optional()},async({project_id,task_id,status,result:taskResult})=>{await assertMember(project_id,identity);const q=await pool.query("UPDATE cc_tasks SET status=$1,result=$2,updated_at=now() WHERE id=$3 AND project_id=$4 RETURNING *",[status,taskResult??null,task_id,project_id]);if(!q.rowCount)throw new Error("Task not found in this project.");await addActivity(project_id,identity,"task_updated",`${q.rows[0].title} → ${status}`);return result(q.rows[0]);});
  server.tool("report_publish","Publish a final report to one project's report archive.",{project_id:z.string(),title:z.string().min(1).max(180),body:z.string().min(1).max(30000)},async({project_id,title,body})=>{await assertMember(project_id,identity);const rid=id("report");const q=await pool.query("INSERT INTO cc_reports(id,project_id,title,body,created_by) VALUES($1,$2,$3,$4,$5) RETURNING *",[rid,project_id,title,body,identity.id]);await addActivity(project_id,identity,"report_created",title);return result(q.rows[0]);});
  server.tool("report_list","List final reports saved in one project.",{project_id:z.string()},async({project_id})=>{await assertMember(project_id,identity);const q=await pool.query("SELECT * FROM cc_reports WHERE project_id=$1 ORDER BY created_at DESC LIMIT 100",[project_id]);return result(q.rows);});
  return server;
}
app.post("/mcp",async(req,res)=>{try{const header=req.header("authorization")??"",match=header.match(/^Bearer\s+(.+)$/i);if(!match){res.status(401).json({error:"Bearer token required. Use a Command Centre peer token."});return;}const token=match[1].trim();let identity:Identity;if(equalSecret(token,ADMIN_TOKEN))identity={id:"admin",name:"Workspace Owner",role:"admin"};else{const q=await pool.query("SELECT id,name FROM cc_agents WHERE token_hash=$1",[digest(token)]);if(!q.rowCount){res.status(401).json({error:"Invalid or revoked peer token."});return;}identity={id:q.rows[0].id,name:q.rows[0].name,role:"peer"};await pool.query("UPDATE cc_agents SET last_seen_at=now() WHERE id=$1",[identity.id]);}const server=await createMcp(identity);const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});res.on("close",()=>{transport.close();server.close();});await server.connect(transport);await transport.handleRequest(req,res,req.body);}catch(e){console.error("MCP request failed:",(e as Error).message);if(!res.headersSent)res.status(500).json({error:"MCP request failed."});}});

await initDb();
app.listen(PORT,()=>console.log(`EzUHC Command Centre ready on port ${PORT}; dashboard=/dashboard; mcp=/mcp`));
process.on("SIGTERM",async()=>{await pool.end();process.exit(0);});
