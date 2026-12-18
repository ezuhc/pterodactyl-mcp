import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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
export interface SharedFile {
  id: string; filename: string; contentType: string; sizeBytes: number; sha256: string;
  uploadedBy: string; uploadedAt: string; sharedWith: string[];
}
interface Store { version: 2; agents: AgentRecord[]; messages: AgentMessage[]; tasks: SharedTask[]; knowledge: KnowledgeEntry[]; files: SharedFile[]; }

const ROLES: AgentRole[] = ["owner", "manager", "worker", "observer"];
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 1000;
const MAX_TOTAL_FILE_BYTES = 256 * 1024 * 1024;
const MAX_MESSAGES = 5000;
const emptyStore = (): Store => ({ version: 2, agents: [], messages: [], tasks: [], knowledge: [], files: [] });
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

  constructor() {
    if (this.bootstrapToken && this.bootstrapToken.length < 32) {
      throw new Error("MCP_BOOTSTRAP_TOKEN must be at least 32 characters when multi-agent authentication is enabled.");
    }
    this.ready = this.load();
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
      if (![1, 2].includes(parsed.version ?? -1) || !Array.isArray(parsed.agents) || !Array.isArray(parsed.messages) || !Array.isArray(parsed.tasks) || !Array.isArray(parsed.knowledge)) {
        throw new Error("Unsupported coordinator data format");
      }
      this.store = {
        version: 2,
        agents: parsed.agents as AgentRecord[],
        messages: parsed.messages as AgentMessage[],
        tasks: parsed.tasks as SharedTask[],
        knowledge: parsed.knowledge as KnowledgeEntry[],
        files: Array.isArray(parsed.files) ? parsed.files as SharedFile[] : [],
      };
      if (parsed.version === 1) await this.persist();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.persist();
    }
  }

  private async persist() {
    const temporary = `${this.file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(this.store, null, 2), { mode: 0o600, flag: "wx" });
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
    try {
      const result = fn();
      await this.persist();
      return result;
    } catch (error) {
      this.store = snapshot;
      throw error;
    } finally {
      release();
    }
  }

  private agentExists(agentId: string) { return agentId === "owner" || this.store.agents.some((agent) => agent.id === agentId); }
  private agentRole(agentId: string): AgentRole | undefined {
    if (agentId === "owner") return "owner";
    return this.store.agents.find((agent) => agent.id === agentId)?.role;
  }
  private addMessage(from: string, to: string | "*", subject: string, body: string) {
    if (this.store.messages.length >= MAX_MESSAGES) {
      const completedIndex = this.store.messages.findIndex((message) => {
        const recipients = message.to === "*"
          ? (message.audience ?? ["owner", ...this.store.agents.map((agent) => agent.id)])
          : [message.to];
        return recipients.every((recipient) => message.readBy.includes(recipient));
      });
      if (completedIndex < 0) throw new Error("The 5,000-message queue is full of unacknowledged messages. Recipients must mark messages read before more can be queued; no unread messages were discarded.");
      this.store.messages.splice(completedIndex, 1);
    }
    const audience = to === "*" ? ["owner", ...this.store.agents.map((agent) => agent.id)].filter((id) => id !== from) : undefined;
    const message: AgentMessage = { id: `msg_${randomBytes(8).toString("hex")}`, from, to, audience, subject, body, createdAt: new Date().toISOString(), readBy: [] };
    this.store.messages.push(message);
    return message;
  }
  private validateRecipient(recipient: string) {
    if (recipient !== "*" && !this.agentExists(recipient)) throw new Error("Unknown message or file recipient.");
  }
  private canReadFile(agent: AgentIdentity, file: SharedFile) {
    return agent.role === "owner" || agent.role === "manager" || file.uploadedBy === agent.id || file.sharedWith.includes(agent.id);
  }
  private validateFileRecipient(agent: AgentIdentity, recipient: string) {
    this.validateRecipient(recipient);
    if (agent.role === "owner" || agent.role === "manager") return;
    if (agent.role !== "worker") throw new Error("Only owners, managers, and workers can upload shared files.");
    if (recipient === "*") throw new Error("Workers cannot broadcast files; send them to the owner or a manager for review and forwarding.");
    if (recipient !== "owner" && this.agentRole(recipient) !== "manager") {
      throw new Error("Workers may upload files only to the owner or a manager.");
    }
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
    return publicAgent(record);
  }

  async createAgent(input: { name: string; role: AgentRole }): Promise<{ agent: AgentIdentity; token: string }> {
    if (!ROLES.includes(input.role) || input.role === "owner") throw new Error("New agents may be manager, worker, or observer; owner is reserved for the bootstrap credential.");
    const name = input.name.trim();
    if (!name || name.length > 80) throw new Error("Agent name must be 1-80 characters.");
    const token = `ezm_${randomBytes(32).toString("base64url")}`;
    const agent: AgentRecord = { id: `agent_${randomBytes(8).toString("hex")}`, name, role: input.role, tokenHash: hash(token), createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() };
    await this.mutate(() => {
      if (this.store.agents.length >= 100) throw new Error("The team has reached its 100-agent limit.");
      this.store.agents.push(agent);
    });
    return { agent: publicAgent(agent), token };
  }

  async listAgents() {
    await this.ready;
    return this.store.agents.map(({ id, name, role, createdAt, lastSeenAt }) => ({ id, name, role, createdAt, lastSeenAt }));
  }

  async revokeAgent(agentId: string, requestedBy: AgentIdentity) {
    return this.mutate(() => {
      const target = this.store.agents.find((agent) => agent.id === agentId);
      if (!target) throw new Error("Agent not found.");
      if (requestedBy.role !== "owner" && (requestedBy.role !== "manager" || target.role === "manager")) {
        throw new Error("Managers may revoke workers and observers only; owner approval is required to revoke a manager.");
      }
      this.store.agents = this.store.agents.filter((agent) => agent.id !== agentId);
      for (const message of this.store.messages) {
        if (message.to === agentId && !message.readBy.includes(agentId)) message.readBy.push(agentId);
        if (message.audience) message.audience = message.audience.filter((recipient) => recipient !== agentId);
      }
      for (const file of this.store.files) file.sharedWith = file.sharedWith.filter((recipient) => recipient !== agentId);
      return { success: true, revoked_agent_id: agentId };
    });
  }

  async sendMessage(sender: AgentIdentity, recipient: string, subject: string, body: string) {
    const cleanSubject = subject.trim();
    if (!body.trim() || body.length > 20000 || cleanSubject.length > 160) throw new Error("Message must contain 1-20,000 characters; subject is limited to 160.");
    if (sender.role === "observer") throw new Error("Observers are read-only and cannot send messages.");
    if (recipient === "*" && sender.role !== "owner" && sender.role !== "manager") throw new Error("Only the owner and managers may broadcast messages.");
    const message = await this.mutate(() => {
      this.validateRecipient(recipient);
      return this.addMessage(sender.id, recipient, cleanSubject, body);
    });
    return { id: message.id, createdAt: message.createdAt };
  }

  async inbox(agentId: string, limit = 50) {
    await this.ready;
    return this.store.messages
      .filter((message) => (message.to === agentId || (message.to === "*" && (message.audience?.includes(agentId) ?? true))) && !message.readBy.includes(agentId))
      .slice(0, Math.min(Math.max(limit, 1), 100));
  }

  async teamInbox(limit = 100) {
    await this.ready;
    return this.store.messages.slice(-Math.min(Math.max(limit, 1), 200));
  }

  async markRead(agentId: string, messageId: string) {
    return this.mutate(() => {
      const message = this.store.messages.find((item) => item.id === messageId && (item.to === agentId || (item.to === "*" && (item.audience?.includes(agentId) ?? true))));
      if (!message) throw new Error("Message not found or not addressed to this agent.");
      if (!message.readBy.includes(agentId)) message.readBy.push(agentId);
      return { success: true };
    });
  }

  async createTask(input: { title: string; description: string; createdBy: string; assignedTo?: string }) {
    if (!input.title.trim() || input.title.length > 160 || input.description.length > 20000) throw new Error("Task title must be 1-160 characters and description at most 20,000.");
    const task: SharedTask = { id: `task_${randomBytes(8).toString("hex")}`, title: input.title.trim(), description: input.description, createdBy: input.createdBy, assignedTo: input.assignedTo, status: "open", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await this.mutate(() => {
      if (!this.agentExists(task.createdBy)) throw new Error("Unknown task creator.");
      if (task.assignedTo) {
        this.validateRecipient(task.assignedTo);
        const assignedRole = this.agentRole(task.assignedTo);
        if (assignedRole !== "worker" && assignedRole !== "manager") throw new Error("Tasks may be assigned only to workers or managers.");
      }
      if (this.store.tasks.length >= 10000) throw new Error("Task storage reached its 10,000-task limit.");
      this.store.tasks.push(task);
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
      if (agent.role !== "owner" && agent.role !== "manager") throw new Error("Only the owner or a manager can assign or reassign tasks.");
      this.validateRecipient(assignedTo);
      const assignedRole = this.agentRole(assignedTo);
      if (assignedRole !== "worker" && assignedRole !== "manager") throw new Error("Tasks may be assigned only to workers or managers.");
      const task = this.store.tasks.find((item) => item.id === taskId);
      if (!task) throw new Error("Task not found.");
      if (task.status === "done") throw new Error("Completed tasks cannot be reassigned.");
      task.assignedTo = assignedTo;
      task.claimedBy = undefined;
      task.status = "open";
      task.updatedAt = new Date().toISOString();
      this.addMessage(agent.id, assignedTo, `Task assigned: ${task.title}`, `A task has been assigned or reassigned to you.\nTask ID: ${task.id}\nTitle: ${task.title}\nDescription: ${task.description}`);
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
      if (task.createdBy !== agentId) this.addMessage(agentId, task.createdBy, `Task claimed: ${task.title}`, `Your task has been claimed.\nTask ID: ${task.id}\nClaimed by: ${agentId}`);
      return task;
    });
  }

  async updateTask(agent: AgentIdentity, taskId: string, status: SharedTask["status"], result?: string) {
    if (result !== undefined && result.length > 30000) throw new Error("Task result is limited to 30,000 characters.");
    return this.mutate(() => {
      const task = this.store.tasks.find((item) => item.id === taskId);
      if (!task) throw new Error("Task not found.");
      if (agent.role !== "owner" && agent.role !== "manager" && task.claimedBy !== agent.id) throw new Error("Only the task claimant or a manager can update this task.");
      task.status = status;
      if (result !== undefined) task.result = result;
      task.updatedAt = new Date().toISOString();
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
        this.addMessage(agent.id, input.recipient, `File shared: ${filename}`, `A file was shared with you.\nFile ID: ${id}\nFilename: ${filename}\nSize: ${bytes.length} bytes\nSHA-256: ${sha256}`);
      });
    } catch (error) {
      await rm(blobPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { id, filename, contentType, sizeBytes: bytes.length, sha256, uploadedAt: file.uploadedAt, sharedWith: file.sharedWith };
  }

  async listFiles(agent: AgentIdentity) {
    await this.ready;
    return this.store.files.filter((file) => this.canReadFile(agent, file)).slice(-MAX_FILES).reverse();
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
      if (agent.role !== "owner" && agent.role !== "manager") throw new Error("Only the owner or a manager can forward or broadcast files.");
      this.validateRecipient(recipient);
      if (recipient === "owner") throw new Error("The owner already has administrative access to all files.");
      const file = this.store.files.find((item) => item.id === fileId);
      if (!file) throw new Error("File not found.");
      if (recipient === "*") {
        const recipients = this.store.agents.filter((item) => item.id !== agent.id).map((item) => item.id);
        file.sharedWith = [...new Set([...file.sharedWith, ...recipients])];
      } else {
        file.sharedWith = [...new Set([...file.sharedWith, recipient])];
      }
      this.addMessage(agent.id, recipient, `File shared: ${file.filename}`, `A file was shared with you.\nFile ID: ${file.id}\nFilename: ${file.filename}\nSize: ${file.sizeBytes} bytes\nSHA-256: ${file.sha256}`);
      return { success: true, file_id: file.id, shared_with: file.sharedWith };
    });
  }

  async deleteFile(agent: AgentIdentity, fileId: string) {
    if (agent.role !== "owner" && agent.role !== "manager") throw new Error("Only the owner or a manager can delete shared files.");
    const removed = await this.mutate(() => {
      const file = this.store.files.find((item) => item.id === fileId);
      if (!file) throw new Error("File not found.");
      this.store.files = this.store.files.filter((item) => item.id !== fileId);
      return file;
    });
    await rm(join(this.filesDirectory, `${removed.id}.bin`), { force: true });
    return { success: true, deleted_file_id: fileId };
  }
}
