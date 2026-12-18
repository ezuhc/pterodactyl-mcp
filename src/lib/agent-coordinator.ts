import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentIdentity, AgentRole } from "./agent-context.js";

interface AgentRecord extends AgentIdentity { tokenHash: string; createdAt: string; lastSeenAt: string; }
interface AgentMessage { id: string; from: string; to: string | "*"; subject: string; body: string; createdAt: string; readBy: string[]; }
export interface SharedTask { id: string; title: string; description: string; createdBy: string; assignedTo?: string; claimedBy?: string; status: "open" | "claimed" | "blocked" | "review" | "done"; result?: string; createdAt: string; updatedAt: string; }
interface KnowledgeEntry { key: string; content: string; tags: string[]; updatedBy: string; updatedAt: string; }
interface Store { version: 1; agents: AgentRecord[]; messages: AgentMessage[]; tasks: SharedTask[]; knowledge: KnowledgeEntry[]; }

const ROLES: AgentRole[] = ["owner", "manager", "worker", "observer"];
const emptyStore = (): Store => ({ version: 1, agents: [], messages: [], tasks: [], knowledge: [] });
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const sameHash = (a: string, b: string) => {
  const left = Buffer.from(a, "hex"); const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
};

/** Single-instance JSON store. Point COORDINATOR_DATA_DIR at a persistent Render disk. */
export class AgentCoordinator {
  readonly enabled = Boolean(process.env.MCP_BOOTSTRAP_TOKEN?.trim());
  private readonly bootstrapToken = process.env.MCP_BOOTSTRAP_TOKEN?.trim() ?? "";
  private readonly file = join(process.env.COORDINATOR_DATA_DIR?.trim() || "./data", "agent-coordinator.json");
  private store: Store = emptyStore();
  private ready: Promise<void>;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor() {
    if (this.bootstrapToken && this.bootstrapToken.length < 32) {
      throw new Error("MCP_BOOTSTRAP_TOKEN must be at least 32 characters when multi-agent authentication is enabled.");
    }
    this.ready = this.load();
  }
  private async load() {
    await mkdir(dirname(this.file), { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Store;
      if (parsed.version !== 1 || !Array.isArray(parsed.agents) || !Array.isArray(parsed.messages) || !Array.isArray(parsed.tasks) || !Array.isArray(parsed.knowledge)) throw new Error("Unsupported coordinator data format");
      this.store = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.persist();
    }
  }
  private async persist() {
    const temporary = `${this.file}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(this.store, null, 2), { mode: 0o600 });
    await rename(temporary, this.file);
  }
  private async mutate<T>(fn: () => T): Promise<T> {
    await this.ready;
    let release!: () => void;
    const previous = this.writeQueue;
    this.writeQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try { const result = fn(); await this.persist(); return result; } finally { release(); }
  }
  async authenticate(token: string): Promise<AgentIdentity | undefined> {
    await this.ready;
    if (this.bootstrapToken && sameHash(hash(token), hash(this.bootstrapToken))) return { id: "owner", name: "EzUHC Owner", role: "owner" };
    const tokenHash = hash(token);
    const record = this.store.agents.find((agent) => sameHash(agent.tokenHash, tokenHash));
    if (!record) return undefined;
    await this.mutate(() => { const found = this.store.agents.find((agent) => agent.id === record.id); if (found) found.lastSeenAt = new Date().toISOString(); });
    return { id: record.id, name: record.name, role: record.role };
  }
  async createAgent(input: { name: string; role: AgentRole }): Promise<{ agent: AgentIdentity; token: string }> {
    if (!ROLES.includes(input.role) || input.role === "owner") throw new Error("New agents may be manager, worker, or observer; owner is reserved for the bootstrap credential.");
    const token = `ezm_${randomBytes(32).toString("base64url")}`;
    const agent: AgentRecord = { id: `agent_${randomBytes(8).toString("hex")}`, name: input.name.trim(), role: input.role, tokenHash: hash(token), createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() };
    if (!agent.name || agent.name.length > 80) throw new Error("Agent name must be 1-80 characters.");
    await this.mutate(() => { this.store.agents.push(agent); });
    return { agent: { id: agent.id, name: agent.name, role: agent.role }, token };
  }
  async listAgents() { await this.ready; return this.store.agents.map(({ id, name, role, createdAt, lastSeenAt }) => ({ id, name, role, createdAt, lastSeenAt })); }
  async revokeAgent(agentId: string) { return this.mutate(() => { const before = this.store.agents.length; this.store.agents = this.store.agents.filter((agent) => agent.id !== agentId); if (this.store.agents.length === before) throw new Error("Agent not found."); return { success: true, revoked_agent_id: agentId }; }); }
  async sendMessage(from: string, to: string, subject: string, body: string) {
    if (!body.trim() || body.length > 20000 || subject.length > 160) throw new Error("Message must contain 1-20,000 characters; subject is limited to 160.");
    const message: AgentMessage = { id: `msg_${randomBytes(8).toString("hex")}`, from, to, subject: subject.trim(), body, createdAt: new Date().toISOString(), readBy: [] };
    await this.mutate(() => { if (to !== "*" && to !== "owner" && !this.store.agents.some((agent) => agent.id === to)) throw new Error("Unknown message recipient."); this.store.messages.push(message); if (this.store.messages.length > 5000) this.store.messages.splice(0, this.store.messages.length - 5000); });
    return { id: message.id, createdAt: message.createdAt };
  }
  async inbox(agentId: string, limit = 50) { await this.ready; return this.store.messages.filter((m) => (m.to === "*" || m.to === agentId) && !m.readBy.includes(agentId)).slice(-Math.min(Math.max(limit, 1), 100)); }
  async markRead(agentId: string, messageId: string) { return this.mutate(() => { const message = this.store.messages.find((m) => m.id === messageId && (m.to === "*" || m.to === agentId)); if (!message) throw new Error("Message not found or not addressed to this agent."); if (!message.readBy.includes(agentId)) message.readBy.push(agentId); return { success: true }; }); }
  async createTask(input: { title: string; description: string; createdBy: string; assignedTo?: string }) {
    if (!input.title.trim() || input.title.length > 160 || input.description.length > 20000) throw new Error("Task title must be 1-160 characters and description at most 20,000.");
    const task: SharedTask = { id: `task_${randomBytes(8).toString("hex")}`, title: input.title.trim(), description: input.description, createdBy: input.createdBy, assignedTo: input.assignedTo, status: "open", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await this.mutate(() => { if (task.assignedTo && !this.store.agents.some((a) => a.id === task.assignedTo)) throw new Error("Unknown assigned agent ID."); this.store.tasks.push(task); });
    return task;
  }
  async listTasks(status?: SharedTask["status"]) { await this.ready; return this.store.tasks.filter((t) => !status || t.status === status).slice(-200); }
  async claimTask(agentId: string, taskId: string) { return this.mutate(() => { const task = this.store.tasks.find((t) => t.id === taskId); if (!task) throw new Error("Task not found."); if (task.status !== "open" || (task.assignedTo && task.assignedTo !== agentId)) throw new Error("Task is not available to this agent."); task.claimedBy = agentId; task.status = "claimed"; task.updatedAt = new Date().toISOString(); return task; }); }
  async updateTask(agent: AgentIdentity, taskId: string, status: SharedTask["status"], result?: string) { return this.mutate(() => { const task = this.store.tasks.find((t) => t.id === taskId); if (!task) throw new Error("Task not found."); if (agent.role !== "owner" && agent.role !== "manager" && task.claimedBy !== agent.id) throw new Error("Only the task claimant or a manager can update this task."); task.status = status; if (result !== undefined) task.result = result.slice(0, 30000); task.updatedAt = new Date().toISOString(); return task; }); }
  async putKnowledge(input: { key: string; content: string; tags: string[]; updatedBy: string }) { if (!input.key.trim() || input.key.length > 160 || input.content.length > 30000) throw new Error("Knowledge key must be 1-160 characters and content at most 30,000."); return this.mutate(() => { const now = new Date().toISOString(); const entry = { ...input, key: input.key.trim(), updatedAt: now }; const index = this.store.knowledge.findIndex((item) => item.key === entry.key); if (index >= 0) this.store.knowledge[index] = entry; else this.store.knowledge.push(entry); if (this.store.knowledge.length > 5000) this.store.knowledge.shift(); return { key: entry.key, updatedAt: now }; }); }
  async searchKnowledge(query: string) { await this.ready; const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean); return this.store.knowledge.filter((entry) => { const haystack = `${entry.key} ${entry.content} ${entry.tags.join(" ")}`.toLocaleLowerCase(); return terms.every((term) => haystack.includes(term)); }).slice(0, 50); }
}
