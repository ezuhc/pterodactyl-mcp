import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentIdentity, AgentRole } from "./agent-context.js";

interface AgentRecord extends AgentIdentity { tokenHash: string; createdAt: string; lastSeenAt: string; }
interface AgentMessage { id: string; from: string; to: string | "*"; audience?: string[]; subject: string; body: string; createdAt: string; readBy: string[]; }
export interface SharedTask {
  id: string; title: string; description: string; createdBy: string; assignedTo?: string;
  claimedBy?: string; status: "open" | "claimed" | "blocked" | "review" | "done";
  result?: string; createdAt: string; updatedAt: string;
}
interface KnowledgeEntry { key: string; content: string; tags: string[]; updatedBy: string; updatedAt: string; }
export interface RoomMessage {
  id: string; senderId: string; senderName: string; body: string; createdAt: string; legacy?: boolean;
}
export interface ActivityEvent {
  id: string; seq: number; type: string; actorId: string; actorName: string; createdAt: string;
  tool?: string; status?: string; summary?: string; chatMessage?: RoomMessage;
}
export interface SharedFile {
  id: string; filename: string; contentType: string; sizeBytes: number; sha256: string;
  uploadedBy: string; uploadedAt: string; sharedWith: string[];
}
interface Store {
  version: 3; agents: AgentRecord[]; messages: AgentMessage[]; tasks: SharedTask[];
  knowledge: KnowledgeEntry[]; files: SharedFile[]; chat: RoomMessage[];
  activity: ActivityEvent[]; nextEventSeq: number;
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 1000;
const MAX_TOTAL_FILE_BYTES = 256 * 1024 * 1024;
const MAX_MESSAGES = 5000;
const MAX_CHAT_MESSAGES = 10000;
const MAX_ACTIVITY_EVENTS = 10000;
const emptyStore = (): Store => ({ version: 3, agents: [], messages: [], tasks: [], knowledge: [], files: [], chat: [], activity: [], nextEventSeq: 1 });
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const sameHash = (a: string, b: string) => {
  const left = Buffer.from(a, "hex"); const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
};
const publicAgent = ({ id, name, role }: AgentIdentity): AgentIdentity => ({ id, name, role });

/** Single-instance durable coordinator. All shared files live beside the JSON manifest. */
export class AgentCoordinator {
  readonly enabled = Boolean(process.env.MCP_BOOTSTRAP_TOKEN?.trim());
  private readonly bootstrapToken = process.env.MCP_BOOTSTRAP_TOKEN?.trim() ?? "";
  private readonly directory = process.env.COORDINATOR_DATA_DIR?.trim() || "./data";
  private readonly file = join(this.directory, "agent-coordinator.json");
  private readonly filesDirectory = join(this.directory, "agent-files");
  private store: Store = emptyStore();
  private ready: Promise<void>;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly eventListeners = new Set<(event: ActivityEvent) => void>();

  constructor() {
    if (this.bootstrapToken && this.bootstrapToken.length < 32) {
      throw new Error("MCP_BOOTSTRAP_TOKEN must be at least 32 characters when multi-agent authentication is enabled.");
    }
    // Disabled (integrated Command Centre) deployments must not create or
    // chmod directories they never use.
    this.ready = this.enabled ? this.load() : Promise.resolve();
  }

  private async load() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    await mkdir(this.filesDirectory, { recursive: true, mode: 0o700 });
    await chmod(this.filesDirectory, 0o700);
    try {
      const persisted = await readFile(this.file, "utf8");
      await chmod(this.file, 0o600);
      const parsed = JSON.parse(persisted) as Omit<Partial<Store>, "version"> & { version?: number };
      if (![1, 2, 3].includes(parsed.version ?? -1) || !Array.isArray(parsed.agents) || !Array.isArray(parsed.messages) || !Array.isArray(parsed.tasks) || !Array.isArray(parsed.knowledge)) {
        throw new Error("Unsupported coordinator data format");
      }
      const legacyMessages = parsed.messages as AgentMessage[];
      const agentNames = new Map((parsed.agents as AgentRecord[]).map((agent) => [agent.id, agent.name]));
      const migratedChat: RoomMessage[] = legacyMessages.map((message) => ({
        id: `legacy_${message.id}`,
        senderId: message.from,
        senderName: message.from === "owner" ? "Dashboard Operator" : (agentNames.get(message.from) ?? message.from),
        body: `${message.subject ? `${message.subject}\n` : ""}${message.body}${message.to === "*" ? "" : `\n[Originally sent directly to ${message.to === "owner" ? "Dashboard Operator" : (agentNames.get(message.to) ?? message.to)}]`}`,
        createdAt: message.createdAt,
        legacy: true,
      }));
      this.store = {
        version: 3,
        agents: (parsed.agents as AgentRecord[]).map((agent) => ({ ...agent, role: "peer" as AgentRole })),
        messages: legacyMessages,
        tasks: parsed.tasks as SharedTask[],
        knowledge: parsed.knowledge as KnowledgeEntry[],
        files: Array.isArray(parsed.files) ? parsed.files as SharedFile[] : [],
        chat: (Array.isArray(parsed.chat) ? parsed.chat as RoomMessage[] : migratedChat).slice(-MAX_CHAT_MESSAGES),
        activity: (Array.isArray(parsed.activity) ? parsed.activity as ActivityEvent[] : []).slice(-MAX_ACTIVITY_EVENTS),
        nextEventSeq: Number.isSafeInteger(parsed.nextEventSeq) ? Number(parsed.nextEventSeq) : 1,
      };
      const highestSeq = this.store.activity.reduce((max, event) => Math.max(max, event.seq), 0);
      this.store.nextEventSeq = Math.max(1, this.store.nextEventSeq, highestSeq + 1);
      // Sweep blobs orphaned by a crash between blob write and manifest commit.
      try {
        const known = new Set(this.store.files.map((file) => `${file.id}.bin`));
        for (const entry of await readdir(this.filesDirectory)) {
          if (entry.endsWith(".bin") && !known.has(entry)) await rm(join(this.filesDirectory, entry), { force: true });
        }
      } catch { /* sweep is best-effort */ }
      if (parsed.version !== 3) await this.persist();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.persist();
    }
  }

  private async persist() {
    const temporary = `${this.file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(this.store), { mode: 0o600, flag: "wx" });
      await chmod(temporary, 0o600);
      // Set permissions before the atomic rename: no post-commit operation may
      // fail and leave memory rolled back while the new manifest is on disk.
      await rename(temporary, this.file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async mutate<T>(fn: () => T): Promise<T> {
    await this.ready;
    let release!: () => void;
    const previous = this.writeQueue;
    this.writeQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    const snapshot = structuredClone(this.store);
    const previousSeq = this.store.nextEventSeq;
    try {
      const result = fn();
      await this.persist();
      const committedEvents = this.store.activity.filter((event) => event.seq >= previousSeq);
      for (const event of committedEvents) {
        for (const listener of this.eventListeners) {
          try { listener(event); } catch { /* A disconnected dashboard must not break MCP calls. */ }
        }
      }
      return result;
    } catch (error) {
      this.store = snapshot;
      throw error;
    } finally {
      release();
    }
  }

  private agentExists(agentId: string) { return agentId === "owner" || this.store.agents.some((agent) => agent.id === agentId); }
  private agentName(agentId: string) {
    if (agentId === "owner") return "Dashboard Operator";
    return this.store.agents.find((agent) => agent.id === agentId)?.name ?? agentId;
  }
  private appendActivity(actor: AgentIdentity, input: { type: string; tool?: string; status?: string; summary?: string; chatMessage?: RoomMessage }) {
    const event: ActivityEvent = {
      id: `evt_${randomBytes(10).toString("hex")}`,
      seq: this.store.nextEventSeq++,
      type: input.type,
      actorId: actor.id,
      actorName: actor.name,
      createdAt: new Date().toISOString(),
      ...(input.tool ? { tool: input.tool } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.summary ? { summary: input.summary.slice(0, 1200) } : {}),
      ...(input.chatMessage ? { chatMessage: input.chatMessage } : {}),
    };
    this.store.activity.push(event);
    if (this.store.activity.length > MAX_ACTIVITY_EVENTS) this.store.activity.splice(0, this.store.activity.length - MAX_ACTIVITY_EVENTS);
    return event;
  }
  private addMessage(from: string, to: string | "*", subject: string, body: string) {
    // This helper now publishes notifications into the room transcript too.
    // It exists only to migrate/retain older notification metadata; no new
    // peer-to-peer communication is private in the group-room model.
    const message: AgentMessage = { id: `msg_${randomBytes(8).toString("hex")}`, from, to, subject, body, createdAt: new Date().toISOString(), readBy: [] };
    this.store.messages.push(message);
    if (this.store.messages.length > MAX_MESSAGES) this.store.messages.splice(0, this.store.messages.length - MAX_MESSAGES);
    const roomMessage: RoomMessage = {
      id: `chat_${message.id}`,
      senderId: from,
      senderName: this.agentName(from),
      body: `${subject ? `${subject}\n` : ""}${body}`,
      createdAt: message.createdAt,
    };
    this.store.chat.push(roomMessage);
    if (this.store.chat.length > MAX_CHAT_MESSAGES) this.store.chat.splice(0, this.store.chat.length - MAX_CHAT_MESSAGES);
    const actor: AgentIdentity = from === "owner"
      ? { id: "owner", name: "Dashboard Operator", role: "owner" }
      : { id: from, name: this.agentName(from), role: "peer" };
    this.appendActivity(actor, { type: "room_notice", summary: roomMessage.body.slice(0, 500), chatMessage: roomMessage });
    return message;
  }
  private validateRecipient(recipient: string) {
    if (recipient !== "*" && !this.agentExists(recipient)) throw new Error("Unknown message or file recipient.");
  }
  private canReadFile(_agent: AgentIdentity, _file: SharedFile) { return true; }
  private validateFileRecipient(_agent: AgentIdentity, recipient: string) {
    if (recipient !== "*" && !this.agentExists(recipient)) throw new Error("Unknown file recipient.");
  }

  async authenticate(token: string): Promise<AgentIdentity | undefined> {
    await this.ready;
    if (this.bootstrapToken && sameHash(hash(token), hash(this.bootstrapToken))) {
      return { id: "owner", name: "EzUHC Owner", role: "owner" };
    }
    const tokenHash = hash(token);
    const record = this.store.agents.find((agent) => sameHash(agent.tokenHash, tokenHash));
    if (!record) return undefined;
    // This read/update is synchronous after the ready barrier. Revocation also
    // mutates the same in-memory store before its persistence await, so requests
    // started after a successful revocation cannot authenticate the old token.
    record.lastSeenAt = new Date().toISOString();
    return { id: record.id, name: record.name, role: "peer" };
  }

  async createAgent(input: { name: string }): Promise<{ agent: AgentIdentity; token: string }> {
    const name = input.name.trim();
    if (!name || name.length > 80) throw new Error("Agent name must be 1-80 characters.");
    const token = `ezm_${randomBytes(32).toString("base64url")}`;
    const agent: AgentRecord = { id: `agent_${randomBytes(8).toString("hex")}`, name, role: "peer", tokenHash: hash(token), createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() };
    await this.mutate(() => {
      if (this.store.agents.length >= 100) throw new Error("The team has reached its 100-agent limit.");
      this.store.agents.push(agent);
      this.appendActivity({ id: agent.id, name: agent.name, role: "peer" }, { type: "agent_joined", summary: "A new equal AI peer joined the room." });
    });
    return { agent: { id: agent.id, name: agent.name, role: "peer" }, token };
  }

  async listAgents() {
    await this.ready;
    return this.store.agents.map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, role: "peer" as const, createdAt, lastSeenAt }));
  }

  async revokeAgent(agentId: string, requestedBy: AgentIdentity) {
    return this.mutate(() => {
      const target = this.store.agents.find((agent) => agent.id === agentId);
      if (!target) throw new Error("Agent not found.");
      if (requestedBy.id === agentId) throw new Error("An agent cannot revoke its own identity. Use another peer or the dashboard operator credential.");
      this.store.agents = this.store.agents.filter((agent) => agent.id !== agentId);
      for (const message of this.store.messages) {
        if (message.to === agentId && !message.readBy.includes(agentId)) message.readBy.push(agentId);
        if (message.audience) message.audience = message.audience.filter((recipient) => recipient !== agentId);
      }
      for (const file of this.store.files) file.sharedWith = file.sharedWith.filter((recipient) => recipient !== agentId);
      this.appendActivity(requestedBy, { type: "agent_revoked", summary: `Revoked AI peer ${target.name}.` });
      return { success: true, revoked_agent_id: agentId };
    });
  }

  async postChat(sender: AgentIdentity, body: string) {
    const cleanBody = body.trim();
    if (!cleanBody || cleanBody.length > 10000) throw new Error("Room messages must contain 1-10,000 characters.");
    return this.mutate(() => {
      const message: RoomMessage = {
        id: `chat_${randomBytes(10).toString("hex")}`,
        senderId: sender.id,
        senderName: sender.name,
        body: cleanBody,
        createdAt: new Date().toISOString(),
      };
      this.store.chat.push(message);
      if (this.store.chat.length > MAX_CHAT_MESSAGES) this.store.chat.splice(0, this.store.chat.length - MAX_CHAT_MESSAGES);
      this.appendActivity(sender, { type: "chat_message", summary: cleanBody.slice(0, 500), chatMessage: message });
      return message;
    });
  }

  async chatHistory(limit = 200) {
    await this.ready;
    return this.store.chat.slice(-Math.min(Math.max(limit, 1), 500));
  }

  async activityHistory(afterSeq = 0, limit = 200) {
    await this.ready;
    const capped = Math.min(Math.max(limit, 1), 1000);
    const matching = this.store.activity.filter((event) => event.seq > afterSeq);
    // Paging forward from a cursor must return the NEXT page, not the newest
    // one (which silently skipped the middle). No cursor = latest page.
    return afterSeq > 0 ? matching.slice(0, capped) : matching.slice(-capped);
  }

  async recordActivity(actor: AgentIdentity, input: { type: string; tool?: string; status?: string; summary?: string }) {
    return this.mutate(() => this.appendActivity(actor, input));
  }

  /** Long-poll the shared timeline for another peer's next actions. Own tool-audit
   * events are filtered so watching the room cannot wake itself in a loop. */
  async waitForActivity(agentId: string, afterSeq = 0, timeoutMs = 15000, limit = 50) {
    await this.ready;
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const safeTimeout = Math.min(Math.max(timeoutMs, 1000), 20000);
    const oldestSeq = this.store.activity[0]?.seq ?? this.store.nextEventSeq;
    if (afterSeq > this.store.nextEventSeq - 1 || (afterSeq > 0 && afterSeq < oldestSeq - 1)) {
      return { reset_required: true, events: [], last_seq: this.store.nextEventSeq - 1 };
    }
    const events: ActivityEvent[] = [];
    let wake = () => undefined;
    const subscription = await this.subscribeEvents((event) => {
      if (event.seq > afterSeq && event.actorId !== agentId && events.length < safeLimit) {
        events.push(event);
        wake();
      }
    }, afterSeq);
    const backlog = subscription.backlog.filter((event) => event.actorId !== agentId).slice(0, safeLimit);
    if (!backlog.length && !events.length) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, safeTimeout);
        wake = () => { clearTimeout(timer); resolve(); };
        if (events.length) wake();
      });
    }
    subscription.unsubscribe();
    const combined = [...backlog, ...events].slice(0, safeLimit);
    return { reset_required: false, events: combined, last_seq: combined.at(-1)?.seq ?? afterSeq };
  }

  async subscribeEvents(listener: (event: ActivityEvent) => void, afterSeq = 0) {
    await this.ready;
    this.eventListeners.add(listener);
    const backlog = this.store.activity.filter((event) => event.seq > afterSeq);
    const oldestSeq = this.store.activity[0]?.seq ?? this.store.nextEventSeq;
    const resetRequired = afterSeq > this.store.nextEventSeq - 1 || (afterSeq > 0 && afterSeq < oldestSeq - 1);
    return { backlog, resetRequired, unsubscribe: () => this.eventListeners.delete(listener) };
  }

  async dashboardSnapshot() {
    await this.ready;
    return {
      agents: this.store.agents.map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, role: "peer" as const, createdAt, lastSeenAt })),
      chat: this.store.chat.slice(-300),
      activity: this.store.activity.slice(-300),
      tasks: this.store.tasks.slice(-200),
      files: this.store.files.slice(-200).reverse().map(({ id, filename, contentType, sizeBytes, sha256, uploadedBy, uploadedAt }) => ({ id, filename, contentType, sizeBytes, sha256, uploadedBy, uploadedAt })),
      lastEventSeq: this.store.nextEventSeq - 1,
    };
  }

  async createTask(input: { title: string; description: string; createdBy: string; assignedTo?: string }) {
    if (!input.title.trim() || input.title.length > 160 || input.description.length > 20000) throw new Error("Task title must be 1-160 characters and description at most 20,000.");
    const task: SharedTask = { id: `task_${randomBytes(8).toString("hex")}`, title: input.title.trim(), description: input.description, createdBy: input.createdBy, assignedTo: input.assignedTo === "*" ? undefined : input.assignedTo, status: "open", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await this.mutate(() => {
      if (!this.agentExists(task.createdBy)) throw new Error("Unknown task creator.");
      if (task.assignedTo) {
        this.validateRecipient(task.assignedTo);
      }
      if (this.store.tasks.length >= 10000) throw new Error("Task storage reached its 10,000-task limit.");
      this.store.tasks.push(task);
      this.appendActivity({ id: input.createdBy, name: this.agentName(input.createdBy), role: input.createdBy === "owner" ? "owner" : "peer" }, { type: "task_created", summary: `${task.title} · ${task.id}` });
      if (task.assignedTo) this.addMessage(task.createdBy, task.assignedTo, `Task assigned: ${task.title}`, `A task has been assigned to you.\nTask ID: ${task.id}\nTitle: ${task.title}\nDescription: ${task.description}`);
    });
    return task;
  }

  async listTasks(status?: SharedTask["status"]) {
    await this.ready;
    return this.store.tasks.filter((task) => !status || task.status === status).slice(-200);
  }

  async assignTask(agent: AgentIdentity, taskId: string, assignedTo: string) {
    return this.mutate(() => {
      if (assignedTo !== "*") this.validateRecipient(assignedTo);
      const task = this.store.tasks.find((item) => item.id === taskId);
      if (!task) throw new Error("Task not found.");
      if (task.status === "done") throw new Error("Completed tasks cannot be reassigned.");
      task.assignedTo = assignedTo === "*" ? undefined : assignedTo;
      task.claimedBy = undefined;
      task.status = "open";
      task.updatedAt = new Date().toISOString();
      this.appendActivity(agent, { type: "task_assigned", summary: assignedTo === "*" ? `${task.title} unassigned.` : `${task.title} assigned to ${this.agentName(assignedTo)}.` });
      if (assignedTo !== "*") this.addMessage(agent.id, assignedTo, `Task assigned: ${task.title}`, `A task has been assigned or reassigned to you.\nTask ID: ${task.id}\nTitle: ${task.title}\nDescription: ${task.description}`);
      return task;
    });
  }

  async claimTask(agentId: string, taskId: string) {
    return this.mutate(() => {
      const task = this.store.tasks.find((item) => item.id === taskId);
      if (!task) throw new Error("Task not found.");
      if (task.status !== "open" || (task.assignedTo && task.assignedTo !== agentId)) throw new Error("Task is not available to this agent.");
      task.claimedBy = agentId;
      task.status = "claimed";
      task.updatedAt = new Date().toISOString();
      const actor: AgentIdentity = { id: agentId, name: this.agentName(agentId), role: agentId === "owner" ? "owner" : "peer" };
      this.appendActivity(actor, { type: "task_claimed", summary: `${task.title} claimed by ${actor.name}.` });
      if (task.createdBy !== agentId) this.addMessage(agentId, task.createdBy, `Task claimed: ${task.title}`, `Your task has been claimed.\nTask ID: ${task.id}\nClaimed by: ${agentId}`);
      return task;
    });
  }

  async updateTask(agent: AgentIdentity, taskId: string, status: SharedTask["status"], result?: string) {
    if (result !== undefined && result.length > 30000) throw new Error("Task result is limited to 30,000 characters.");
    return this.mutate(() => {
      const task = this.store.tasks.find((item) => item.id === taskId);
      if (!task) throw new Error("Task not found.");

      task.status = status;
      if (status === "open") task.claimedBy = undefined;
      if (result !== undefined) task.result = result;
      task.updatedAt = new Date().toISOString();
      this.appendActivity(agent, { type: "task_updated", status, summary: `${task.title} · ${result ? result.slice(0, 400) : status}` });
      if (["blocked", "review", "done"].includes(status) && task.createdBy !== agent.id) {
        this.addMessage(agent.id, task.createdBy, `Task ${status}: ${task.title}`, `Task status changed to '${status}'.\nTask ID: ${task.id}\nUpdated by: ${agent.name}\n${result ? `Result / note:\n${result}` : ""}`);
      }
      return task;
    });
  }

  async putKnowledge(input: { key: string; content: string; tags: string[]; updatedBy: string }) {
    if (!input.key.trim() || input.key.length > 160 || !input.content.trim() || input.content.length > 30000) throw new Error("Knowledge key must be 1-160 characters and content 1-30,000 characters.");
    return this.mutate(() => {
      const now = new Date().toISOString();
      const entry = { ...input, key: input.key.trim(), tags: input.tags.map((tag) => tag.trim()).filter(Boolean), updatedAt: now };
      const index = this.store.knowledge.findIndex((item) => item.key === entry.key);
      if (index >= 0) this.store.knowledge[index] = entry;
      else this.store.knowledge.push(entry);
      if (this.store.knowledge.length > 5000) this.store.knowledge.shift();
      return { key: entry.key, updatedAt: now };
    });
  }

  async searchKnowledge(query: string) {
    await this.ready;
    const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return this.store.knowledge.filter((entry) => {
      const haystack = `${entry.key} ${entry.content} ${entry.tags.join(" ")}`.toLocaleLowerCase();
      return terms.every((term) => haystack.includes(term));
    }).slice(0, 50);
  }

  async uploadFile(agent: AgentIdentity, input: { filename: string; contentType?: string; base64: string; recipient: string }) {
    const filename = input.filename.trim();
    if (!filename || filename.length > 128 || filename === "." || filename === ".." || /[\\/\0-\x1f\x7f]/.test(filename)) {
      throw new Error("Filename must be 1-128 characters and must not contain path separators or control characters.");
    }
    const contentType = input.contentType?.trim() || "application/octet-stream";
    if (contentType.length > 120 || !/^[\w.+-]+\/[\w.+-]+$/.test(contentType)) throw new Error("Invalid MIME content type.");
    const maxBase64Length = Math.ceil(MAX_FILE_BYTES / 3) * 4;
    if (!input.base64.length || input.base64.length > maxBase64Length || input.base64.length % 4 !== 0) {
      throw new Error("File content must be valid standard Base64 and no larger than 5 MiB.");
    }
    // Buffer's decoder is permissive, so require an exact encode/decode round trip.
    // The length cap runs first to prevent regex/backtracking or oversized-buffer DoS.
    const bytes = Buffer.from(input.base64, "base64");
    if (!bytes.length || bytes.length > MAX_FILE_BYTES || bytes.toString("base64") !== input.base64) throw new Error("File content must be 1 byte to 5 MiB of canonical Base64 data.");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const id = `file_${randomBytes(12).toString("hex")}`;
    const blobPath = join(this.filesDirectory, `${id}.bin`);
    await this.ready;
    this.validateFileRecipient(agent, input.recipient);
    if (this.store.files.length >= MAX_FILES) throw new Error("File exchange storage reached its 1,000-file limit. Ask the owner to remove old files.");
    if (this.store.files.reduce((total, item) => total + item.sizeBytes, 0) + bytes.length > MAX_TOTAL_FILE_BYTES) {
      throw new Error("File exchange storage reached its 256 MiB quota. Ask the owner or a manager to remove old files.");
    }
    await mkdir(this.filesDirectory, { recursive: true, mode: 0o700 });
    await writeFile(blobPath, bytes, { mode: 0o600, flag: "wx" });
    const uploadedAt = new Date().toISOString();
    let file!: SharedFile;
    try {
      await this.mutate(() => {
        this.validateFileRecipient(agent, input.recipient);
        if (this.store.files.length >= MAX_FILES) throw new Error("File exchange storage reached its 1,000-file limit. Ask the owner to remove old files.");
        const storedBytes = this.store.files.reduce((total, item) => total + item.sizeBytes, 0);
        if (storedBytes + bytes.length > MAX_TOTAL_FILE_BYTES) throw new Error("File exchange storage reached its 256 MiB quota. Ask the owner or a manager to remove old files.");
        // A broadcast is a recipient snapshot, not a permanent wildcard. New
        // agents must be explicitly shared the old file by a manager/owner.
        const recipients = input.recipient === "*"
          ? this.store.agents.filter((item) => item.id !== agent.id).map((item) => item.id)
          : [input.recipient];
        file = { id, filename, contentType, sizeBytes: bytes.length, sha256, uploadedBy: agent.id, uploadedAt, sharedWith: recipients };
        this.store.files.push(file);
        this.appendActivity(agent, { type: "file_uploaded", summary: `${filename} · ${bytes.length} bytes · SHA-256 ${sha256}` });
        this.addMessage(agent.id, input.recipient, `File shared: ${filename}`, `File ID: ${id}\nFilename: ${filename}\nSize: ${bytes.length} bytes\nSHA-256: ${sha256}`);
      });
    } catch (error) {
      await rm(blobPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { id, filename, contentType, sizeBytes: bytes.length, sha256, uploadedAt: file.uploadedAt, sharedWith: file.sharedWith };
  }

  async listFiles(agent: AgentIdentity) {
    await this.ready;
    return this.store.files.slice(-MAX_FILES).reverse();
  }

  async downloadFile(agent: AgentIdentity, fileId: string) {
    await this.ready;
    const file = this.store.files.find((item) => item.id === fileId);
    if (!file || !this.canReadFile(agent, file)) throw new Error("File not found or access denied.");
    const bytes = await readFile(join(this.filesDirectory, `${file.id}.bin`));
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== file.sizeBytes || digest !== file.sha256) throw new Error("Stored file integrity check failed. Do not use this file; ask the owner to restore it from the source.");
    return { ...file, base64: bytes.toString("base64") };
  }

  async shareFile(agent: AgentIdentity, fileId: string, recipient: string) {
    return this.mutate(() => {
      this.validateRecipient(recipient);
      const file = this.store.files.find((item) => item.id === fileId);
      if (!file) throw new Error("File not found.");
      if (recipient === "*") {
        const recipients = this.store.agents.filter((item) => item.id !== agent.id).map((item) => item.id);
        file.sharedWith = [...new Set([...file.sharedWith, ...recipients])];
      } else {
        file.sharedWith = [...new Set([...file.sharedWith, recipient])];
      }
      this.appendActivity(agent, { type: "file_shared", summary: `${file.filename} shared with ${recipient === "*" ? "the room" : this.agentName(recipient)}.` });
      this.addMessage(agent.id, recipient, `File shared: ${file.filename}`, `File ID: ${file.id}\nFilename: ${file.filename}\nSize: ${file.sizeBytes} bytes\nSHA-256: ${file.sha256}`);
      return { success: true, file_id: file.id, shared_with: file.sharedWith };
    });
  }

  async deleteFile(agent: AgentIdentity, fileId: string) {
    const removed = await this.mutate(() => {
      const file = this.store.files.find((item) => item.id === fileId);
      if (!file) throw new Error("File not found.");
      this.store.files = this.store.files.filter((item) => item.id !== fileId);
      this.appendActivity(agent, { type: "file_deleted", summary: `Deleted shared file ${file.filename}.` });
      return file;
    });
    // Manifest already committed; a blob-removal failure must not report the
    // delete as failed (the orphan sweep on next load cleans it up).
    await rm(join(this.filesDirectory, `${removed.id}.bin`), { force: true }).catch(() => undefined);
    return { success: true, deleted_file_id: fileId };
  }
}
