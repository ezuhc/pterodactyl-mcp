import type {
  FractalItem,
  FractalList,
  PaginationQuery,
  // Application
  User,
  CreateUserParams,
  UpdateUserParams,
  Node,
  CreateNodeParams,
  UpdateNodeParams,
  NodeConfiguration,
  Location,
  CreateLocationParams,
  Allocation,
  CreateAllocationParams,
  AppServer,
  CreateServerParams,
  UpdateServerDetailsParams,
  UpdateServerBuildParams,
  UpdateServerStartupParams,
  AppDatabase,
  CreateDatabaseParams,
  Nest,
  Egg,
  // Client
  ClientServer,
  ResourceUsage,
  WebSocketCredentials,
  PowerAction,
  FileObject,
  Backup,
  CreateBackupParams,
  Schedule,
  CreateScheduleParams,
  ScheduleTask,
  CreateScheduleTaskParams,
  ClientDatabase,
  CreateClientDatabaseParams,
  NetworkAllocation,
  Subuser,
  CreateSubuserParams,
  StartupVariable,
  AccountInfo,
  ApiKey,
  SshKey,
  ActivityLogEntry,
} from "./types.js";

// ── Error ────────────────────────────────────────────────────────────

export class PterodactylError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string,
  ) {
    let detail: string;
    try {
      const parsed = JSON.parse(body);
      const errors = parsed.errors;
      detail = Array.isArray(errors)
        ? errors.map((e: { detail?: string }) => e.detail).join("; ")
        : body;
    } catch {
      detail = body;
    }
    super(`Pterodactyl API ${status}: ${String(detail).replace(/\s+/g, " ").slice(0, 1000)}`);
    this.name = "PterodactylError";
  }
}

/** Encode one URL path segment so an ID can never traverse into another endpoint. */
export const seg = (value: string | number): string => encodeURIComponent(String(value));

// ── Config ───────────────────────────────────────────────────────────

export interface PterodactylConfig {
  /** Panel base URL, e.g. "https://panel.example.com" (no trailing slash) */
  baseUrl: string;
  /** API key – ptla_* for Application API, ptlc_* for Client API */
  apiKey: string;
}

// ── Base HTTP client ─────────────────────────────────────────────────

// A panel that accepts the connection but never answers would otherwise hang the MCP call forever.
const MAX_PANEL_RESPONSE_BYTES = 16 * 1024 * 1024;
const PANEL_TIMEOUT_MS = Math.max(1000, Number(process.env.PTERODACTYL_TIMEOUT_MS) || 30000);
async function timedFetch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(PANEL_TIMEOUT_MS) });
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error(`The Pterodactyl panel did not respond within ${Math.round(PANEL_TIMEOUT_MS / 1000)} seconds.`);
    }
    throw error;
  }
}

type QueryParams = Record<string, string | number | boolean | undefined>;

class HttpClient {
  private baseUrl: string;
  private apiKey: string;

  constructor(config: PterodactylConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.apiKey = config.apiKey;
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    query?: QueryParams,
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "Application/vnd.pterodactyl.v1+json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const res = await timedFetch(url.toString(), {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_PANEL_RESPONSE_BYTES) {
      throw new Error(`The panel response is too large (${Math.round(declared / 1024 / 1024)} MiB). Narrow the request or read a smaller file.`);
    }
    if (!res.ok) {
      const text = (await res.text()).slice(0, 4000);
      throw new PterodactylError(res.status, text);
    }

    if (res.status === 204 || res.headers.get("content-length") === "0") {
      return undefined as T;
    }

    const bytes = await res.arrayBuffer();
    if (bytes.byteLength > MAX_PANEL_RESPONSE_BYTES) {
      throw new Error("The panel response is too large. Narrow the request or read a smaller file.");
    }
    const text = new TextDecoder().decode(bytes);
    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json") || contentType.includes("vnd.pterodactyl")) {
      return JSON.parse(text) as T;
    }
    return text as T;
  }

  get<T>(path: string, query?: QueryParams) {
    return this.request<T>("GET", path, undefined, query);
  }
  post<T>(path: string, body?: unknown, query?: QueryParams) {
    return this.request<T>("POST", path, body, query);
  }
  // Some endpoints (e.g. files/write) expect the raw string as the request
  // body with a text/plain Content-Type, not a JSON-encoded string.
  async postRaw<T>(
    path: string,
    body: string,
    query?: QueryParams,
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }

    const res = await timedFetch(url.toString(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: "Application/vnd.pterodactyl.v1+json",
        "Content-Type": "text/plain",
      },
      body,
    });

    if (!res.ok) {
      const text = await res.text();
      throw new PterodactylError(res.status, text);
    }

    if (res.status === 204 || res.headers.get("content-length") === "0") {
      return undefined as T;
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (contentType.includes("application/json") || contentType.includes("vnd.pterodactyl")) {
      return (await res.json()) as T;
    }

    return (await res.text()) as T;
  }
  patch<T>(path: string, body?: unknown) {
    return this.request<T>("PATCH", path, body);
  }
  put<T>(path: string, body?: unknown) {
    return this.request<T>("PUT", path, body);
  }
  delete<T = void>(path: string) {
    return this.request<T>("DELETE", path);
  }
}

// ── Application API ──────────────────────────────────────────────────

export class ApplicationAPI {
  constructor(private http: HttpClient) {}

  private base = "/api/application";

  // ─── Users ───

  listUsers(query?: PaginationQuery) {
    return this.http.get<FractalList<User>>(`${this.base}/users`, query);
  }

  getUser(id: number) {
    return this.http.get<FractalItem<User>>(`${this.base}/users/${seg(id)}`);
  }

  getUserByExternalId(externalId: string) {
    return this.http.get<FractalItem<User>>(
      `${this.base}/users/external/${seg(externalId)}`,
    );
  }

  createUser(params: CreateUserParams) {
    return this.http.post<FractalItem<User>>(`${this.base}/users`, params);
  }

  updateUser(id: number, params: UpdateUserParams) {
    return this.http.patch<FractalItem<User>>(
      `${this.base}/users/${seg(id)}`,
      params,
    );
  }

  deleteUser(id: number) {
    return this.http.delete(`${this.base}/users/${seg(id)}`);
  }

  // ─── Nodes ───

  listNodes(query?: PaginationQuery) {
    return this.http.get<FractalList<Node>>(`${this.base}/nodes`, query);
  }

  getNode(id: number) {
    return this.http.get<FractalItem<Node>>(`${this.base}/nodes/${seg(id)}`);
  }

  getNodeConfiguration(id: number) {
    return this.http.get<NodeConfiguration>(
      `${this.base}/nodes/${seg(id)}/configuration`,
    );
  }

  createNode(params: CreateNodeParams) {
    return this.http.post<FractalItem<Node>>(`${this.base}/nodes`, params);
  }

  updateNode(id: number, params: UpdateNodeParams) {
    return this.http.patch<FractalItem<Node>>(
      `${this.base}/nodes/${seg(id)}`,
      params,
    );
  }

  deleteNode(id: number) {
    return this.http.delete(`${this.base}/nodes/${seg(id)}`);
  }

  // ─── Node Allocations ───

  listAllocations(nodeId: number, query?: PaginationQuery) {
    return this.http.get<FractalList<Allocation>>(
      `${this.base}/nodes/${seg(nodeId)}/allocations`,
      query,
    );
  }

  createAllocation(nodeId: number, params: CreateAllocationParams) {
    return this.http.post(
      `${this.base}/nodes/${seg(nodeId)}/allocations`,
      params,
    );
  }

  deleteAllocation(nodeId: number, allocationId: number) {
    return this.http.delete(
      `${this.base}/nodes/${seg(nodeId)}/allocations/${seg(allocationId)}`,
    );
  }

  // ─── Locations ───

  listLocations(query?: PaginationQuery) {
    return this.http.get<FractalList<Location>>(
      `${this.base}/locations`,
      query,
    );
  }

  getLocation(id: number) {
    return this.http.get<FractalItem<Location>>(
      `${this.base}/locations/${seg(id)}`,
    );
  }

  createLocation(params: CreateLocationParams) {
    return this.http.post<FractalItem<Location>>(
      `${this.base}/locations`,
      params,
    );
  }

  updateLocation(id: number, params: Partial<CreateLocationParams>) {
    return this.http.patch<FractalItem<Location>>(
      `${this.base}/locations/${seg(id)}`,
      params,
    );
  }

  deleteLocation(id: number) {
    return this.http.delete(`${this.base}/locations/${seg(id)}`);
  }

  // ─── Servers ───

  listServers(query?: PaginationQuery) {
    return this.http.get<FractalList<AppServer>>(
      `${this.base}/servers`,
      query,
    );
  }

  getServer(id: number) {
    return this.http.get<FractalItem<AppServer>>(
      `${this.base}/servers/${seg(id)}`,
    );
  }

  getServerByExternalId(externalId: string) {
    return this.http.get<FractalItem<AppServer>>(
      `${this.base}/servers/external/${seg(externalId)}`,
    );
  }

  createServer(params: CreateServerParams) {
    return this.http.post<FractalItem<AppServer>>(
      `${this.base}/servers`,
      params,
    );
  }

  updateServerDetails(id: number, params: UpdateServerDetailsParams) {
    return this.http.patch<FractalItem<AppServer>>(
      `${this.base}/servers/${seg(id)}/details`,
      params,
    );
  }

  updateServerBuild(id: number, params: UpdateServerBuildParams) {
    return this.http.patch<FractalItem<AppServer>>(
      `${this.base}/servers/${seg(id)}/build`,
      params,
    );
  }

  updateServerStartup(id: number, params: UpdateServerStartupParams) {
    return this.http.patch<FractalItem<AppServer>>(
      `${this.base}/servers/${seg(id)}/startup`,
      params,
    );
  }

  suspendServer(id: number) {
    return this.http.post(`${this.base}/servers/${seg(id)}/suspend`);
  }

  unsuspendServer(id: number) {
    return this.http.post(`${this.base}/servers/${seg(id)}/unsuspend`);
  }

  reinstallServer(id: number) {
    return this.http.post(`${this.base}/servers/${seg(id)}/reinstall`);
  }

  deleteServer(id: number, force = false) {
    const path = force
      ? `${this.base}/servers/${seg(id)}/force`
      : `${this.base}/servers/${seg(id)}`;
    return this.http.delete(path);
  }

  // ─── Server Databases (admin) ───

  listServerDatabases(serverId: number) {
    return this.http.get<FractalList<AppDatabase>>(
      `${this.base}/servers/${seg(serverId)}/databases`,
    );
  }

  getServerDatabase(serverId: number, databaseId: number) {
    return this.http.get<FractalItem<AppDatabase>>(
      `${this.base}/servers/${seg(serverId)}/databases/${seg(databaseId)}`,
    );
  }

  createServerDatabase(serverId: number, params: CreateDatabaseParams) {
    return this.http.post<FractalItem<AppDatabase>>(
      `${this.base}/servers/${seg(serverId)}/databases`,
      params,
    );
  }

  resetServerDatabasePassword(serverId: number, databaseId: number) {
    return this.http.post(
      `${this.base}/servers/${seg(serverId)}/databases/${seg(databaseId)}/reset-password`,
    );
  }

  deleteServerDatabase(serverId: number, databaseId: number) {
    return this.http.delete(
      `${this.base}/servers/${seg(serverId)}/databases/${seg(databaseId)}`,
    );
  }

  // ─── Nests & Eggs ───

  listNests(query?: PaginationQuery) {
    return this.http.get<FractalList<Nest>>(`${this.base}/nests`, query);
  }

  getNest(id: number) {
    return this.http.get<FractalItem<Nest>>(`${this.base}/nests/${seg(id)}`);
  }

  listEggs(nestId: number, query?: PaginationQuery) {
    return this.http.get<FractalList<Egg>>(
      `${this.base}/nests/${seg(nestId)}/eggs`,
      query,
    );
  }

  getEgg(nestId: number, eggId: number) {
    return this.http.get<FractalItem<Egg>>(
      `${this.base}/nests/${seg(nestId)}/eggs/${seg(eggId)}`,
    );
  }
}

// ── Client API ───────────────────────────────────────────────────────

export class ClientAPI {
  constructor(private http: HttpClient) {}

  private base = "/api/client";

  // ─── Servers ───

  listServers(query?: PaginationQuery) {
    return this.http.get<FractalList<ClientServer>>(this.base, query);
  }

  getServer(serverId: string) {
    return this.http.get<FractalItem<ClientServer>>(
      `${this.base}/servers/${seg(serverId)}`,
    );
  }

  getResourceUsage(serverId: string) {
    return this.http.get<FractalItem<ResourceUsage>>(
      `${this.base}/servers/${seg(serverId)}/resources`,
    );
  }

  getWebSocket(serverId: string) {
    return this.http.get<FractalItem<WebSocketCredentials>>(
      `${this.base}/servers/${seg(serverId)}/websocket`,
    );
  }

  sendCommand(serverId: string, command: string) {
    return this.http.post(`${this.base}/servers/${seg(serverId)}/command`, {
      command,
    });
  }

  sendPowerAction(serverId: string, signal: PowerAction) {
    return this.http.post(`${this.base}/servers/${seg(serverId)}/power`, {
      signal,
    });
  }

  getActivity(serverId: string, query?: PaginationQuery) {
    return this.http.get<FractalList<ActivityLogEntry>>(
      `${this.base}/servers/${seg(serverId)}/activity`,
      query,
    );
  }

  // ─── Files ───

  listFiles(serverId: string, directory = "/") {
    return this.http.get<FractalList<FileObject>>(
      `${this.base}/servers/${seg(serverId)}/files/list`,
      { directory },
    );
  }

  getFileContents(serverId: string, file: string) {
    return this.http.get<string>(
      `${this.base}/servers/${seg(serverId)}/files/contents`,
      { file },
    );
  }

  getDownloadUrl(serverId: string, file: string) {
    return this.http.get<{ attributes: { url: string } }>(
      `${this.base}/servers/${seg(serverId)}/files/download`,
      { file },
    );
  }

  getUploadUrl(serverId: string) {
    return this.http.get<{ attributes: { url: string } }>(
      `${this.base}/servers/${seg(serverId)}/files/upload`,
    );
  }

  /**
   * Upload binary bytes to a server directory through the panel's signed
   * Wings upload URL. The signed URL and panel API key never leave this
   * process: callers only learn success, size and hash from the tool layer.
   */
  async uploadFile(
    serverId: string,
    directory: string,
    filename: string,
    bytes: Uint8Array,
    contentType = "application/octet-stream",
  ): Promise<void> {
    const { attributes } = await this.getUploadUrl(serverId);
    let url: URL;
    try {
      url = new URL(attributes.url);
    } catch {
      throw new Error("The panel returned an invalid upload URL.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error("The panel returned an invalid upload URL.");
    }
    url.searchParams.set("directory", directory);
    const form = new FormData();
    const copy = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    form.append("files", new Blob([copy], { type: contentType }), filename);
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(Math.max(PANEL_TIMEOUT_MS, 120000)),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new Error("The upload to Wings did not finish in time. Check whether the file arrived before retrying.");
      }
      throw new Error("The upload to Wings failed before completion. Check whether the file arrived before retrying.");
    }
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 500);
      throw new Error(`Wings upload failed (${res.status})${text ? `: ${text}` : ""}`);
    }
    await res.arrayBuffer().catch(() => undefined);
  }

  writeFile(serverId: string, file: string, content: string) {
    return this.http.postRaw(
      `${this.base}/servers/${seg(serverId)}/files/write`,
      content,
      { file },
    );
  }

  renameFile(
    serverId: string,
    root: string,
    files: { from: string; to: string }[],
  ) {
    return this.http.put(`${this.base}/servers/${seg(serverId)}/files/rename`, {
      root,
      files,
    });
  }

  copyFile(serverId: string, location: string) {
    return this.http.post(`${this.base}/servers/${seg(serverId)}/files/copy`, {
      location,
    });
  }

  compressFiles(serverId: string, root: string, files: string[]) {
    return this.http.post(`${this.base}/servers/${seg(serverId)}/files/compress`, {
      root,
      files,
    });
  }

  decompressFile(serverId: string, root: string, file: string) {
    return this.http.post(
      `${this.base}/servers/${seg(serverId)}/files/decompress`,
      { root, file },
    );
  }

  deleteFiles(serverId: string, root: string, files: string[]) {
    return this.http.post(`${this.base}/servers/${seg(serverId)}/files/delete`, {
      root,
      files,
    });
  }

  createFolder(serverId: string, root: string, name: string) {
    return this.http.post(
      `${this.base}/servers/${seg(serverId)}/files/create-folder`,
      { root, name },
    );
  }

  chmodFiles(
    serverId: string,
    root: string,
    files: { file: string; mode: number }[],
  ) {
    return this.http.post(`${this.base}/servers/${seg(serverId)}/files/chmod`, {
      root,
      files,
    });
  }

  pullFile(serverId: string, url: string, directory: string, options?: { filename?: string; useHeader?: boolean; foreground?: boolean }) {
    return this.http.post(`${this.base}/servers/${seg(serverId)}/files/pull`, {
      url,
      directory,
      filename: options?.filename,
      use_header: options?.useHeader,
      // Wait for the download so a 404 or bad filename is reported, not hidden.
      foreground: options?.foreground ?? true,
    });
  }

  // ─── Databases ───

  listDatabases(serverId: string) {
    return this.http.get<FractalList<ClientDatabase>>(
      `${this.base}/servers/${seg(serverId)}/databases`,
    );
  }

  createDatabase(serverId: string, params: CreateClientDatabaseParams) {
    return this.http.post<FractalItem<ClientDatabase>>(
      `${this.base}/servers/${seg(serverId)}/databases`,
      params,
    );
  }

  rotateDatabasePassword(serverId: string, databaseId: string) {
    return this.http.post<FractalItem<ClientDatabase>>(
      `${this.base}/servers/${seg(serverId)}/databases/${seg(databaseId)}/rotate-password`,
    );
  }

  deleteDatabase(serverId: string, databaseId: string) {
    return this.http.delete(
      `${this.base}/servers/${seg(serverId)}/databases/${seg(databaseId)}`,
    );
  }

  // ─── Schedules ───

  listSchedules(serverId: string) {
    return this.http.get<FractalList<Schedule>>(
      `${this.base}/servers/${seg(serverId)}/schedules`,
    );
  }

  getSchedule(serverId: string, scheduleId: number) {
    return this.http.get<FractalItem<Schedule>>(
      `${this.base}/servers/${seg(serverId)}/schedules/${seg(scheduleId)}`,
    );
  }

  createSchedule(serverId: string, params: CreateScheduleParams) {
    return this.http.post<FractalItem<Schedule>>(
      `${this.base}/servers/${seg(serverId)}/schedules`,
      // The panel treats an absent is_active as false, silently creating a
      // schedule that never runs. Default to active unless told otherwise.
      { is_active: true, only_when_online: false, ...params },
    );
  }

  async updateSchedule(
    serverId: string,
    scheduleId: number,
    params: Partial<CreateScheduleParams>,
  ) {
    // The panel requires the full schedule and coerces absent booleans to
    // false, so a partial update would deactivate the schedule. Merge first.
    const current = (await this.getSchedule(serverId, scheduleId)).attributes;
    const merged: CreateScheduleParams = {
      name: params.name ?? current.name,
      minute: params.minute ?? current.cron.minute,
      hour: params.hour ?? current.cron.hour,
      day_of_week: params.day_of_week ?? current.cron.day_of_week,
      day_of_month: params.day_of_month ?? current.cron.day_of_month,
      month: params.month ?? current.cron.month,
      is_active: params.is_active ?? current.is_active,
      only_when_online: params.only_when_online ?? current.only_when_online,
    };
    return this.http.post<FractalItem<Schedule>>(
      `${this.base}/servers/${seg(serverId)}/schedules/${seg(scheduleId)}`,
      merged,
    );
  }

  executeSchedule(serverId: string, scheduleId: number) {
    return this.http.post(
      `${this.base}/servers/${seg(serverId)}/schedules/${seg(scheduleId)}/execute`,
    );
  }

  deleteSchedule(serverId: string, scheduleId: number) {
    return this.http.delete(
      `${this.base}/servers/${seg(serverId)}/schedules/${seg(scheduleId)}`,
    );
  }

  createScheduleTask(
    serverId: string,
    scheduleId: number,
    params: CreateScheduleTaskParams,
  ) {
    return this.http.post<FractalItem<ScheduleTask>>(
      `${this.base}/servers/${seg(serverId)}/schedules/${seg(scheduleId)}/tasks`,
      params,
    );
  }

  updateScheduleTask(
    serverId: string,
    scheduleId: number,
    taskId: number,
    params: Partial<CreateScheduleTaskParams>,
  ) {
    return this.http.post<FractalItem<ScheduleTask>>(
      `${this.base}/servers/${seg(serverId)}/schedules/${seg(scheduleId)}/tasks/${seg(taskId)}`,
      params,
    );
  }

  deleteScheduleTask(
    serverId: string,
    scheduleId: number,
    taskId: number,
  ) {
    return this.http.delete(
      `${this.base}/servers/${seg(serverId)}/schedules/${seg(scheduleId)}/tasks/${seg(taskId)}`,
    );
  }

  // ─── Network ───

  listAllocations(serverId: string) {
    return this.http.get<FractalList<NetworkAllocation>>(
      `${this.base}/servers/${seg(serverId)}/network/allocations`,
    );
  }

  createAllocation(serverId: string) {
    return this.http.post<FractalItem<NetworkAllocation>>(
      `${this.base}/servers/${seg(serverId)}/network/allocations`,
    );
  }

  updateAllocation(
    serverId: string,
    allocationId: number,
    notes: string,
  ) {
    return this.http.post<FractalItem<NetworkAllocation>>(
      `${this.base}/servers/${seg(serverId)}/network/allocations/${seg(allocationId)}`,
      { notes },
    );
  }

  setPrimaryAllocation(serverId: string, allocationId: number) {
    return this.http.post<FractalItem<NetworkAllocation>>(
      `${this.base}/servers/${seg(serverId)}/network/allocations/${seg(allocationId)}/primary`,
    );
  }

  deleteAllocation(serverId: string, allocationId: number) {
    return this.http.delete(
      `${this.base}/servers/${seg(serverId)}/network/allocations/${seg(allocationId)}`,
    );
  }

  // ─── Subusers ───

  listSubusers(serverId: string) {
    return this.http.get<FractalList<Subuser>>(
      `${this.base}/servers/${seg(serverId)}/users`,
    );
  }

  getSubuser(serverId: string, userId: string) {
    return this.http.get<FractalItem<Subuser>>(
      `${this.base}/servers/${seg(serverId)}/users/${seg(userId)}`,
    );
  }

  createSubuser(serverId: string, params: CreateSubuserParams) {
    return this.http.post<FractalItem<Subuser>>(
      `${this.base}/servers/${seg(serverId)}/users`,
      params,
    );
  }

  updateSubuser(
    serverId: string,
    userId: string,
    permissions: string[],
  ) {
    return this.http.post<FractalItem<Subuser>>(
      `${this.base}/servers/${seg(serverId)}/users/${seg(userId)}`,
      { permissions },
    );
  }

  deleteSubuser(serverId: string, userId: string) {
    return this.http.delete(
      `${this.base}/servers/${seg(serverId)}/users/${seg(userId)}`,
    );
  }

  // ─── Backups ───

  listBackups(serverId: string, query?: PaginationQuery) {
    return this.http.get<FractalList<Backup>>(
      `${this.base}/servers/${seg(serverId)}/backups`,
      query,
    );
  }

  createBackup(serverId: string, params?: CreateBackupParams) {
    return this.http.post<FractalItem<Backup>>(
      `${this.base}/servers/${seg(serverId)}/backups`,
      params,
    );
  }

  getBackup(serverId: string, backupId: string) {
    return this.http.get<FractalItem<Backup>>(
      `${this.base}/servers/${seg(serverId)}/backups/${seg(backupId)}`,
    );
  }

  getBackupDownloadUrl(serverId: string, backupId: string) {
    return this.http.get<{ attributes: { url: string } }>(
      `${this.base}/servers/${seg(serverId)}/backups/${seg(backupId)}/download`,
    );
  }

  toggleBackupLock(serverId: string, backupId: string) {
    return this.http.post<FractalItem<Backup>>(
      `${this.base}/servers/${seg(serverId)}/backups/${seg(backupId)}/lock`,
    );
  }

  restoreBackup(serverId: string, backupId: string, truncate = false) {
    return this.http.post(
      `${this.base}/servers/${seg(serverId)}/backups/${seg(backupId)}/restore`,
      { truncate },
    );
  }

  deleteBackup(serverId: string, backupId: string) {
    return this.http.delete(
      `${this.base}/servers/${seg(serverId)}/backups/${seg(backupId)}`,
    );
  }

  // ─── Startup ───

  listStartupVariables(serverId: string) {
    return this.http.get<FractalList<StartupVariable>>(
      `${this.base}/servers/${seg(serverId)}/startup`,
    );
  }

  updateStartupVariable(serverId: string, key: string, value: string) {
    return this.http.put<FractalItem<StartupVariable>>(
      `${this.base}/servers/${seg(serverId)}/startup/variable`,
      { key, value },
    );
  }

  // ─── Settings ───

  async renameServer(serverId: string, name: string, description?: string) {
    // An absent description clears the existing one on the panel; keep it.
    const kept = description ?? (await this.getServer(serverId)).attributes.description ?? "";
    return this.http.post(
      `${this.base}/servers/${seg(serverId)}/settings/rename`,
      { name, description: kept },
    );
  }

  reinstallServer(serverId: string) {
    return this.http.post(
      `${this.base}/servers/${seg(serverId)}/settings/reinstall`,
    );
  }

  setDockerImage(serverId: string, docker_image: string) {
    return this.http.put(
      `${this.base}/servers/${seg(serverId)}/settings/docker-image`,
      { docker_image },
    );
  }

  // ─── Account ───

  getAccount() {
    return this.http.get<FractalItem<AccountInfo>>(
      `${this.base}/account`,
    );
  }

  updateEmail(email: string, password: string) {
    return this.http.put(`${this.base}/account/email`, { email, password });
  }

  updatePassword(
    current_password: string,
    password: string,
    password_confirmation: string,
  ) {
    return this.http.put(`${this.base}/account/password`, {
      current_password,
      password,
      password_confirmation,
    });
  }

  listApiKeys() {
    return this.http.get<FractalList<ApiKey>>(
      `${this.base}/account/api-keys`,
    );
  }

  createApiKey(description: string, allowed_ips?: string[]) {
    return this.http.post(`${this.base}/account/api-keys`, {
      description,
      allowed_ips: allowed_ips ?? [],
    });
  }

  deleteApiKey(identifier: string) {
    return this.http.delete(
      `${this.base}/account/api-keys/${seg(identifier)}`,
    );
  }

  listSshKeys() {
    return this.http.get<FractalList<SshKey>>(
      `${this.base}/account/ssh-keys`,
    );
  }

  addSshKey(name: string, public_key: string) {
    return this.http.post(`${this.base}/account/ssh-keys`, {
      name,
      public_key,
    });
  }

  removeSshKey(fingerprint: string) {
    return this.http.post(`${this.base}/account/ssh-keys/remove`, {
      fingerprint,
    });
  }

  getAccountActivity(query?: PaginationQuery) {
    return this.http.get<FractalList<ActivityLogEntry>>(
      `${this.base}/account/activity`,
      query,
    );
  }
}

// ── Main Client ──────────────────────────────────────────────────────

export class PterodactylClient {
  private http: HttpClient;

  /** Admin endpoints (requires ptla_* key) */
  public readonly application: ApplicationAPI;
  /** User endpoints (requires ptlc_* key) */
  public readonly client: ClientAPI;

  constructor(config: PterodactylConfig) {
    this.http = new HttpClient(config);
    this.application = new ApplicationAPI(this.http);
    this.client = new ClientAPI(this.http);
  }
}
