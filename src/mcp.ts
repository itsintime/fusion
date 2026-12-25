import { createSupervisor } from "./supervisor.ts";
import * as readline from "node:readline";
import { basename, sep } from "node:path";
import { DEFAULT_DB_PATH } from "./config.ts";
import { inspectWorkspaceGit } from "./git.ts";
import { callApiModel } from "./api-runner.ts";
import { normalizeWorkspacePath } from "./projects.ts";
import { readAuthToken } from "./security.ts";
import { FusionStore } from "./store.ts";
import type {
  AgentBriefing,
  AgentStatus,
  ApiModelPublic,
  MessageKind,
  MindMapNode,
  TaskPriority,
  TaskStatus,
} from "./types.ts";

export interface McpIdentity {
  agentId: string;
  name: string;
  model: string;
  tool: string;
  workspace: string;
}

export interface ResolvedProject {
  id: string;
  name: string;
  path: string;
  level: number;
  paused: boolean;
  archived: boolean;
  initialized?: boolean;
}

export type ProjectRouteResult =
  | { kind: "locked"; projectId: string }
  | { kind: "global" }
  | { kind: "offline" }
  | { kind: "bound"; project: ResolvedProject }
  | { kind: "readonly"; project: ResolvedProject; briefing: AgentBriefing };

export interface FusionBackend {
  teamStep?(payload:Record<string,unknown>):Promise<unknown>;
  getActiveProject?(): ResolvedProject | null;
  getLockedProjectId?(): string | undefined;
  isReadOnlyProject?(): boolean;
  markAllOffline?(agentId: string, name: string): Promise<void>;
  keepAlive?(agentId: string): Promise<void>;
  routeToProject?(opts: {
    project?: string;
    workspace?: string;
    agentId?: string;
    explicitWorkspace?: boolean;
  }): Promise<ProjectRouteResult>;
  syncAgent(payload: Record<string, unknown>): Promise<unknown>;
  touchAgent(agentId: string): Promise<unknown>;
  claimFiles(payload: Record<string, unknown>): Promise<unknown>;
  releaseFiles(payload: Record<string, unknown>): Promise<unknown>;
  getBriefing(agentId?: string, workspace?: string): Promise<AgentBriefing>;
  createTask(payload: Record<string, unknown>): Promise<unknown>;
  updateTask(id: string, payload: Record<string, unknown>): Promise<unknown>;
  listTasks(params?: Record<string, string | undefined>): Promise<unknown>;
  writeMemory(payload: Record<string, unknown>): Promise<unknown>;
  searchMemories(params?: Record<string, string | number | undefined>): Promise<unknown>;
  sendMessage(payload: Record<string, unknown>): Promise<unknown>;
  listMessages(params?: Record<string, string | boolean | number | undefined>): Promise<unknown>;
  ackMessages(agentId: string, messageIds: string[]): Promise<unknown>;
  getMindMap(): Promise<{ tree: MindMapNode; version?:number }>;
  saveMindMap(tree: MindMapNode, actor?: string, version?: number): Promise<{ tree: MindMapNode; version?:number }>;
  listApiModels(): Promise<{ api_models: ApiModelPublic[] }>;
  callApiModel(modelId: string, payload: Record<string, unknown>): Promise<unknown>;
}

export function createStoreBackend(store: FusionStore): FusionBackend {
  return {
    async syncAgent(payload) {
      return store.upsertAgent({
        id: typeof payload.id === "string" ? payload.id : undefined,
        name: typeof payload.name === "string" ? payload.name : String(payload.id || "agent"),
        model: typeof payload.model === "string" ? payload.model : undefined,
        tool: typeof payload.tool === "string" ? payload.tool : undefined,
        role: typeof payload.role === "string" ? payload.role : undefined,
        workspace: typeof payload.workspace === "string" ? payload.workspace : undefined,
        status: typeof payload.status === "string" ? (payload.status as AgentStatus) : undefined,
        current_summary:
          typeof payload.current_summary === "string" ? payload.current_summary : undefined,
        active_files: Array.isArray(payload.active_files)
          ? payload.active_files.map(String)
          : undefined,
        git_branch: typeof payload.git_branch === "string" ? payload.git_branch : undefined,
        git_dirty_count:
          typeof payload.git_dirty_count === "number" ? payload.git_dirty_count : undefined,
      });
    },
    async getBriefing(agentId, workspace) {
      return store.getBriefing(agentId, workspace);
    },
    async createTask(payload) {
      return {
        task: store.createTask({
          title: String(payload.title || ""),
          description: typeof payload.description === "string" ? payload.description : undefined,
          priority:
            typeof payload.priority === "string" ? (payload.priority as TaskPriority) : undefined,
          stage: typeof payload.stage === "string" ? payload.stage : undefined,
          depends_on: Array.isArray(payload.depends_on)
            ? payload.depends_on.map(String)
            : undefined,
          workspace: typeof payload.workspace === "string" ? payload.workspace : undefined,
          created_by: typeof payload.created_by === "string" ? payload.created_by : undefined,
          assignee:
            typeof payload.assignee === "string"
              ? payload.assignee
              : payload.assignee === null
              ? null
              : undefined,
          files: Array.isArray(payload.files) ? payload.files.map(String) : undefined,
          status: typeof payload.status === "string" ? (payload.status as TaskStatus) : undefined,
        }),
      };
    },
    async updateTask(id, payload) {
      const task = store.updateTask(id, {
        title: typeof payload.title === "string" ? payload.title : undefined,
        description: typeof payload.description === "string" ? payload.description : undefined,
        status: typeof payload.status === "string" ? (payload.status as TaskStatus) : undefined,
        priority:
          typeof payload.priority === "string" ? (payload.priority as TaskPriority) : undefined,
        stage: typeof payload.stage === "string" ? payload.stage : undefined,
        depends_on: Array.isArray(payload.depends_on)
          ? payload.depends_on.map(String)
          : undefined,
        assignee:
          typeof payload.assignee === "string"
            ? payload.assignee
            : payload.assignee === null
            ? null
            : undefined,
        files: Array.isArray(payload.files) ? payload.files.map(String) : undefined,
        result_summary:
          typeof payload.result_summary === "string" ? payload.result_summary : undefined,
        actor: typeof payload.actor === "string" ? payload.actor : undefined,
      });
      if (!task) throw new Error(`Task '${id}' not found`);
      return { task };
    },
    async listTasks(params) {
      return {
        tasks: store.listTasks({
          status: params?.status as TaskStatus | undefined,
          assignee: params?.assignee,
          workspace: params?.workspace,
        }),
      };
    },
    async writeMemory(payload) {
      return {
        memory: store.writeMemory({
          namespace: typeof payload.namespace === "string" ? payload.namespace : undefined,
          key: String(payload.key || ""),
          title: typeof payload.title === "string" ? payload.title : undefined,
          content: String(payload.content || ""),
          tags: Array.isArray(payload.tags) ? payload.tags.map(String) : undefined,
          workspace: typeof payload.workspace === "string" ? payload.workspace : undefined,
          author_agent_id:
            typeof payload.author_agent_id === "string" ? payload.author_agent_id : undefined,
        }),
      };
    },
    async searchMemories(params) {
      return {
        memories: store.searchMemories({
          query: typeof params?.query === "string" ? params.query : undefined,
          namespace: typeof params?.namespace === "string" ? params.namespace : undefined,
          workspace: typeof params?.workspace === "string" ? params.workspace : undefined,
          limit: typeof params?.limit === "number" ? params.limit : undefined,
        }),
      };
    },
    async sendMessage(payload) {
      return {
        message: store.sendMessage({
          from_agent_id: String(payload.from_agent_id || "agent"),
          to_agent_id: typeof payload.to_agent_id === "string" ? payload.to_agent_id : "*",
          kind: typeof payload.kind === "string" ? (payload.kind as MessageKind) : "info",
          subject: typeof payload.subject === "string" ? payload.subject : undefined,
          body: String(payload.body || ""),
          task_id: typeof payload.task_id === "string" ? payload.task_id : null,
          files: Array.isArray(payload.files) ? payload.files.map(String) : undefined,
        }),
      };
    },
    async listMessages(params) {
      return {
        messages: store.listMessages({
          agent_id: typeof params?.agent_id === "string" ? params.agent_id : undefined,
          unread_only: params?.unread_only === true,
          limit: typeof params?.limit === "number" ? params.limit : undefined,
        }),
      };
    },
    async ackMessages(agentId, messageIds) {
      return { acked: store.ackMessages(agentId, messageIds) };
    },
    async getMindMap() {
      return { tree: store.getMindMap(), version:store.getMindMapVersion() };
    },
    async saveMindMap(tree, actor, version) {
      return { tree: store.saveMindMap(tree, actor === "human" ? "agent" : actor || "agent", version), version:store.getMindMapVersion() };
    },
    async listApiModels() {
      return { api_models: store.listApiModels() };
    },
    async callApiModel(modelId, payload) {
      return {
        result: await callApiModel(store, {
          modelId,
          prompt: String(payload.prompt || ""),
          caller: typeof payload.caller === "string" ? payload.caller : "agent",
          task_id: typeof payload.task_id === "string" ? payload.task_id : undefined,
          include_context: payload.include_context !== false,
          update_task: payload.update_task !== false,
        }),
      };
    },
    async touchAgent(agentId) {
      return { ok: store.touchAgent(agentId) };
    },
    async claimFiles(payload) {
      return store.claimFiles({
        agent_id: String(payload.agent_id || "agent"),
        files: Array.isArray(payload.files) ? payload.files.map(String) : [],
        ttl_minutes: typeof payload.ttl_minutes === "number" ? payload.ttl_minutes : undefined,
        reason: typeof payload.reason === "string" ? payload.reason : undefined,
      });
    },
    async releaseFiles(payload) {
      const removed = store.releaseFiles(
        String(payload.agent_id || "agent"),
        Array.isArray(payload.files) ? payload.files.map(String) : undefined
      );
      return { ok: true, removed, locks: store.listFileLocks() };
    },
  };
}

export class HubConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HubConnectionError";
  }
}

function formatFetchError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (err && typeof err === "object" && "cause" in err && err.cause) {
    const cause = err.cause as { message?: unknown; code?: unknown };
    const parts: string[] = [];
    if (typeof cause.code === "string" && cause.code) parts.push(cause.code);
    if (typeof cause.message === "string" && cause.message) parts.push(cause.message);
    const causeDetail = parts.length > 0 ? parts.join(" - ") : String(err.cause);
    if (causeDetail && !message.includes(causeDetail)) {
      return `${message}: ${causeDetail}`;
    }
  }
  return message;
}

function matchProjectByWorkspace(
  projects: ResolvedProject[],
  workspace: string,
  includeArchived = false
): ResolvedProject | undefined {
  const wsNorm = normalizeWorkspacePath(workspace);
  if (!wsNorm) return undefined;
  const pool = includeArchived ? projects : projects.filter((p) => !p.archived);
  let best: { project: ResolvedProject; len: number } | undefined;
  for (const p of pool) {
    const projNorm = normalizeWorkspacePath(p.path);
    if (!projNorm) continue;
    if (wsNorm === projNorm || wsNorm.startsWith(projNorm + sep)) {
      if (!best || projNorm.length > best.len) {
        best = { project: p, len: projNorm.length };
      }
    }
  }
  return best?.project;
}

export function formatReadOnlyProjectNotice(p: ResolvedProject): string {
  if (p.archived) {
    return `项目「${p.name}」(${p.id}) 已归档（只读），模型无法登记在线或写入数据。`;
  }
  if (p.paused) {
    return `项目「${p.name}」(${p.id}) 已暂停（只读），请在 Fusion 项目中心恢复后再写入。`;
  }
  return `已识别受管项目「${p.name}」(${p.id})，当前处于 L1 观察模式（纯只读），模型暂不能登记在线状态或写入任务/记忆/消息。请先在 Fusion 项目中心（http://127.0.0.1:4290）将其权限提升至 L2（建议）或 L3（自主开发），再重新调用 fusion_sync 即可接入。`;
}

export function createHttpBackend(
  hubUrl: string,
  options?: { authToken?: string | (() => string); projectId?: string }
): FusionBackend {
  const base = hubUrl.replace(/\/+$/, "");
  const lockedProjectId = options?.projectId || undefined;
  let activeProjectId: string | undefined = lockedProjectId;
  let activeProject: ResolvedProject | null = null;
  let readOnlyProject: ResolvedProject | null = null;
  let lastSyncedAgentId = "";
  let lastSyncedName = "";
  const joinedProjectIds = new Set<string>();
  if (lockedProjectId) joinedProjectIds.add(lockedProjectId);

  async function request<T>(
    path: string,
    init?: RequestInit,
    timeoutMs = 3000,
    projectOverride?: string | null
  ): Promise<T> {
    let response: Response;
    try {
      const signal =
        init?.signal ??
        (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined);
      const token =
        typeof options?.authToken === "function"
          ? options.authToken()
          : (options?.authToken ?? readAuthToken());
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(init?.headers as Record<string, string> | undefined),
      };
      if (token && !headers["X-Fusion-Token"] && !headers["x-fusion-token"]) {
        headers["X-Fusion-Token"] = token;
      }
      const endpoint = new URL(base + path);
      const targetProject =
        projectOverride === undefined ? activeProjectId : (projectOverride ?? undefined);
      if (targetProject) endpoint.searchParams.set("project", targetProject);
      response = await fetch(endpoint, {
        ...init,
        signal,
        headers,
      });
    } catch (err) {
      const detail = formatFetchError(err);
      throw new HubConnectionError(
        `Cannot reach Fusion Hub at ${base} (${detail}). Start it first with: fusion serve`
      );
    }
    const text = await response.text();
    let data: Record<string, unknown> = {};
    if (text) {
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {
        data = {};
      }
    }
    if (response.status === 401) {
      const baseMsg = typeof data.error === "string" && data.error ? data.error : "Unauthorized";
      throw new Error(`${baseMsg}（HTTP 401，请刷新本地认证或重载 MCP 连接，未自动重放请求）`);
    }
    if (!response.ok) {
      throw new Error((typeof data.error === "string" && data.error) || `Fusion Hub HTTP ${response.status}`);
    }
    return data as T;
  }

  function assertWritable() {
    if (readOnlyProject) {
      throw new Error(formatReadOnlyProjectNotice(readOnlyProject));
    }
  }

  function qs(params?: Record<string, string | number | boolean | undefined>): string {
    if (!params) return "";
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== "") sp.set(k, String(v));
    }
    const s = sp.toString();
    return s ? `?${s}` : "";
  }

  return {
    getActiveProject: () => activeProject,
    getLockedProjectId: () => lockedProjectId,
    isReadOnlyProject: () => readOnlyProject !== null,
    async markAllOffline(agentId: string, name: string) {
      const effectiveId = lastSyncedAgentId || agentId;
      const effectiveName = lastSyncedName || name;
      const targets = joinedProjectIds.size > 0
        ? Array.from(joinedProjectIds)
        : (readOnlyProject ? [] : [null]);
      await Promise.allSettled(
        targets.map((pid) =>
          request(
            "/api/agents/sync",
            {
              method: "POST",
              body: JSON.stringify({
                id: effectiveId,
                ...(effectiveName && effectiveName !== effectiveId ? { name: effectiveName } : {}),
                status: "offline",
              }),
            },
            600,
            pid
          )
        )
      );
    },
    async keepAlive(agentId: string) {
      const effectiveId = lastSyncedAgentId || agentId;
      const targets = joinedProjectIds.size > 0
        ? Array.from(joinedProjectIds)
        : (readOnlyProject ? [] : [null]);
      await Promise.allSettled(
        targets.map((pid) =>
          request(
            `/api/agents/${encodeURIComponent(effectiveId)}/heartbeat`,
            { method: "POST" },
            2000,
            pid
          )
        )
      );
    },
    async routeToProject(opts): Promise<ProjectRouteResult> {
      const projectHint = (opts.project || "").trim();
      if (lockedProjectId) {
        if (projectHint && projectHint !== lockedProjectId) {
          const portfolio = await request<{ projects?: ResolvedProject[] }>(
            "/api/portfolio",
            undefined,
            3000,
            null
          );
          const locked = (portfolio.projects || []).find((p) => p.id === lockedProjectId);
          const hintNorm = normalizeWorkspacePath(projectHint);
          const sameName = locked && locked.name.toLowerCase() === projectHint.toLowerCase();
          const samePath =
            locked && hintNorm && hintNorm === normalizeWorkspacePath(locked.path);
          if (!sameName && !samePath) {
            throw new Error(`当前 MCP 连接已固定绑定项目 ${lockedProjectId}，不可切换到其他项目`);
          }
        }
        return { kind: "locked", projectId: lockedProjectId };
      }

      if (projectHint && /^(default|global|默认工作区)$/i.test(projectHint)) {
        activeProjectId = undefined;
        activeProject = null;
        readOnlyProject = null;
        return { kind: "global" };
      }

      // Preserve global chat channel for Dot when no explicit project is requested.
      if (!projectHint && (opts.agentId || "").toLowerCase() === "dot") {
        activeProjectId = undefined;
        activeProject = null;
        readOnlyProject = null;
        return { kind: "global" };
      }

      let portfolio: { projects?: ResolvedProject[] };
      try {
        portfolio = await request<{ projects?: ResolvedProject[] }>(
          "/api/portfolio",
          undefined,
          3000,
          null
        );
      } catch (err) {
        if (
          err instanceof HubConnectionError &&
          !projectHint &&
          !activeProjectId &&
          !readOnlyProject
        ) {
          return { kind: "offline" };
        }
        throw err;
      }

      const projects = Array.isArray(portfolio.projects) ? portfolio.projects : [];
      let matched: ResolvedProject | undefined;

      if (projectHint) {
        matched = projects.find((p) => p.id === projectHint);
        if (!matched && (projectHint.startsWith("/") || projectHint.startsWith("~/") || projectHint === "~")) {
          const hintNorm = normalizeWorkspacePath(projectHint);
          matched =
            projects.find((p) => !p.archived && normalizeWorkspacePath(p.path) === hintNorm) ??
            projects.find((p) => normalizeWorkspacePath(p.path) === hintNorm) ??
            matchProjectByWorkspace(projects, projectHint, false) ??
            matchProjectByWorkspace(projects, projectHint, true);
        }
        if (!matched) {
          const lower = projectHint.toLowerCase();
          const activeMatches = projects.filter(
            (p) => !p.archived && p.name.toLowerCase() === lower
          );
          if (activeMatches.length > 1) {
            const list = activeMatches.map((p) => `${p.id} (${p.path})`).join("、");
            throw new Error(`存在多个同名项目「${projectHint}」，请改用项目 ID 或路径：${list}`);
          }
          matched =
            activeMatches[0] ?? projects.find((p) => p.name.toLowerCase() === lower);
        }
        if (!matched) {
          throw new Error(`未找到受管项目「${projectHint}」，请先在 Fusion 项目中心确认已接入该目录`);
        }
      } else if (opts.explicitWorkspace) {
        matched =
          matchProjectByWorkspace(projects, opts.workspace || "", false) ??
          matchProjectByWorkspace(projects, opts.workspace || "", true);
        if (!matched) {
          activeProjectId = undefined;
          activeProject = null;
          readOnlyProject = null;
          return { kind: "global" };
        }
      } else {
        const prevId = activeProject?.id ?? readOnlyProject?.id;
        if (prevId) {
          matched = projects.find((p) => p.id === prevId);
        }
        if (!matched && opts.workspace) {
          matched = matchProjectByWorkspace(projects, opts.workspace, false);
        }
        if (!matched) {
          activeProjectId = undefined;
          activeProject = null;
          readOnlyProject = null;
          return { kind: "global" };
        }
      }

      if (matched.archived || matched.paused || matched.level === 1) {
        activeProjectId = undefined;
        activeProject = null;
        readOnlyProject = matched;
        const briefing = await request<AgentBriefing>(
          "/api/observe/briefing",
          undefined,
          3000,
          matched.id
        );
        return { kind: "readonly", project: matched, briefing };
      }

      activeProjectId = matched.id;
      activeProject = matched;
      readOnlyProject = null;
      joinedProjectIds.add(matched.id);
      return { kind: "bound", project: matched };
    },
    teamStep: async (payload) => {
      if (readOnlyProject) {
        throw new Error(formatReadOnlyProjectNotice(readOnlyProject));
      }
      if (!activeProjectId) {
        throw new Error("请先调用 fusion_sync(workspace/project) 接入已授权的 L3/L4 受管项目，或使用 --project 启动");
      }
      return request("/api/team", { method: "POST", body: JSON.stringify(payload) });
    },
    syncAgent: (payload) => {
      assertWritable();
      if (typeof payload.id === "string" && payload.id.trim() && payload.status !== "offline") {
        lastSyncedAgentId = payload.id.trim();
        if (typeof payload.name === "string" && payload.name.trim()) {
          lastSyncedName = payload.name.trim();
        }
      }
      return request("/api/agents/sync", { method: "POST", body: JSON.stringify(payload) });
    },
    getBriefing: (agentId, workspace) =>
      readOnlyProject
        ? request<AgentBriefing>("/api/observe/briefing", undefined, 3000, readOnlyProject.id)
        : request(`/api/briefing${qs({ agent_id: agentId, workspace })}`),
    createTask: (payload) => {
      assertWritable();
      return request("/api/tasks", { method: "POST", body: JSON.stringify(payload) });
    },
    updateTask: (id, payload) => {
      assertWritable();
      return request(`/api/tasks/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
    },
    listTasks: async (params) => {
      if (readOnlyProject) {
        const b = await request<AgentBriefing>(
          "/api/observe/briefing",
          undefined,
          3000,
          readOnlyProject.id
        );
        let tasks = Array.isArray(b.active_tasks) ? b.active_tasks : [];
        if (params?.status) tasks = tasks.filter((t) => t.status === params.status);
        if (params?.assignee) tasks = tasks.filter((t) => t.assignee === params.assignee);
        return { tasks };
      }
      return request(`/api/tasks${qs(params)}`);
    },
    writeMemory: (payload) => {
      assertWritable();
      return request("/api/memories", { method: "POST", body: JSON.stringify(payload) });
    },
    searchMemories: async (params) => {
      if (readOnlyProject) {
        const b = await request<AgentBriefing>(
          "/api/observe/briefing",
          undefined,
          3000,
          readOnlyProject.id
        );
        let memories = Array.isArray(b.recent_memories) ? b.recent_memories : [];
        if (params?.namespace) {
          memories = memories.filter((m) => m.namespace === params.namespace);
        }
        if (typeof params?.query === "string" && params.query.trim()) {
          const q = params.query.trim().toLowerCase();
          memories = memories.filter((m) =>
            `${m.key} ${m.title} ${m.content} ${(m.tags || []).join(" ")}`.toLowerCase().includes(q)
          );
        }
        return { memories };
      }
      return request(`/api/memories${qs(params)}`);
    },
    sendMessage: (payload) => {
      assertWritable();
      return request("/api/messages", { method: "POST", body: JSON.stringify(payload) });
    },
    listMessages: async (params) => {
      if (readOnlyProject) {
        const b = await request<AgentBriefing>(
          "/api/observe/briefing",
          undefined,
          3000,
          readOnlyProject.id
        );
        return { messages: Array.isArray(b.unread_messages) ? b.unread_messages : [] };
      }
      return request(`/api/messages${qs(params)}`);
    },
    ackMessages: (agentId, messageIds) => {
      assertWritable();
      return request("/api/messages/ack", {
        method: "POST",
        body: JSON.stringify({ agent_id: agentId, message_ids: messageIds }),
      });
    },
    getMindMap: async () => {
      if (readOnlyProject) {
        const obs = await request<{ tree: MindMapNode | null; version?: number }>(
          "/api/observe/mindmap",
          undefined,
          3000,
          readOnlyProject.id
        );
        return {
          tree: obs.tree ?? { id: "root", label: readOnlyProject.name, children: [] },
          version: obs.version ?? 0,
        };
      }
      return request("/api/mindmap");
    },
    saveMindMap: (tree, actor, version) => {
      assertWritable();
      return request("/api/mindmap", {
        method: "PUT",
        body: JSON.stringify({ tree, actor, version }),
      });
    },
    listApiModels: async () => {
      if (readOnlyProject) return { api_models: [] };
      return request("/api/api-models");
    },
    callApiModel: (modelId, payload) => {
      assertWritable();
      return request(
        `/api/api-models/${encodeURIComponent(modelId)}/run`,
        {
          method: "POST",
          body: JSON.stringify(payload),
        },
        120_000
      );
    },
    touchAgent: async (agentId) => {
      if (readOnlyProject) return { ok: false };
      return request(`/api/agents/${encodeURIComponent(agentId)}/heartbeat`, { method: "POST" });
    },
    claimFiles: (payload) => {
      assertWritable();
      return request("/api/locks/claim", { method: "POST", body: JSON.stringify(payload) });
    },
    releaseFiles: (payload) => {
      assertWritable();
      return request("/api/locks/release", { method: "POST", body: JSON.stringify(payload) });
    },
  };
}

export function createResilientBackend(
  hubUrl: string,
  dbPath?: string,
  projectId?: string
): FusionBackend & { close(): void } {
  const httpBackend = createHttpBackend(hubUrl, {projectId});
  // Managed projects must never fall back to the legacy database during an outage.
  if (projectId) dbPath = undefined;
  let fallbackStore: FusionStore | null = null;
  let fallbackBackend: FusionBackend | null = null;

  function ensureFallbackBackend(): FusionBackend {
    if (!dbPath) {
      throw new Error("No SQLite fallback DB path configured");
    }
    if (!fallbackBackend) {
      fallbackStore = new FusionStore(dbPath);
      fallbackBackend = createStoreBackend(fallbackStore);
    }
    return fallbackBackend;
  }

  async function withFallback<T>(
    httpCall: () => Promise<T>,
    storeCall: (b: FusionBackend) => Promise<T>
  ): Promise<T> {
    try {
      return await httpCall();
    } catch (err) {
      const boundOrReadOnly = Boolean(
        projectId ||
          httpBackend.getActiveProject?.() ||
          httpBackend.isReadOnlyProject?.()
      );
      if (!(err instanceof HubConnectionError) || !dbPath || boundOrReadOnly) {
        throw err;
      }
      try {
        const local = ensureFallbackBackend();
        return await storeCall(local);
      } catch (fallbackErr) {
        const fbMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        throw new Error(`${err.message} (SQLite fallback at ${dbPath} also failed: ${fbMsg})`);
      }
    }
  }

  return {
    teamStep: httpBackend.teamStep,
    getActiveProject: httpBackend.getActiveProject,
    getLockedProjectId: httpBackend.getLockedProjectId,
    isReadOnlyProject: httpBackend.isReadOnlyProject,
    markAllOffline: httpBackend.markAllOffline,
    keepAlive: httpBackend.keepAlive,
    routeToProject: httpBackend.routeToProject,
    syncAgent: (payload) =>
      withFallback(
        () => httpBackend.syncAgent(payload),
        (b) => b.syncAgent(payload)
      ),
    getBriefing: (agentId, workspace) =>
      withFallback(
        () => httpBackend.getBriefing(agentId, workspace),
        (b) => b.getBriefing(agentId, workspace)
      ),
    createTask: (payload) =>
      withFallback(
        () => httpBackend.createTask(payload),
        (b) => b.createTask(payload)
      ),
    updateTask: (id, payload) =>
      withFallback(
        () => httpBackend.updateTask(id, payload),
        (b) => b.updateTask(id, payload)
      ),
    listTasks: (params) =>
      withFallback(
        () => httpBackend.listTasks(params),
        (b) => b.listTasks(params)
      ),
    writeMemory: (payload) =>
      withFallback(
        () => httpBackend.writeMemory(payload),
        (b) => b.writeMemory(payload)
      ),
    searchMemories: (params) =>
      withFallback(
        () => httpBackend.searchMemories(params),
        (b) => b.searchMemories(params)
      ),
    sendMessage: (payload) =>
      withFallback(
        () => httpBackend.sendMessage(payload),
        (b) => b.sendMessage(payload)
      ),
    listMessages: (params) =>
      withFallback(
        () => httpBackend.listMessages(params),
        (b) => b.listMessages(params)
      ),
    ackMessages: (agentId, messageIds) =>
      withFallback(
        () => httpBackend.ackMessages(agentId, messageIds),
        (b) => b.ackMessages(agentId, messageIds)
      ),
    getMindMap: () =>
      withFallback(
        () => httpBackend.getMindMap(),
        (b) => b.getMindMap()
      ),
    saveMindMap: (tree, actor, version) =>
      withFallback(
        () => httpBackend.saveMindMap(tree, actor, version),
        (b) => b.saveMindMap(tree, actor, version)
      ),
    listApiModels: () =>
      withFallback(
        () => httpBackend.listApiModels(),
        (b) => b.listApiModels()
      ),
    callApiModel: (modelId, payload) =>
      withFallback(
        () => httpBackend.callApiModel(modelId, payload),
        (b) => b.callApiModel(modelId, payload)
      ),
    touchAgent: (agentId) =>
      withFallback(
        () => httpBackend.touchAgent(agentId),
        (b) => b.touchAgent(agentId)
      ),
    claimFiles: (payload) =>
      withFallback(
        () => httpBackend.claimFiles(payload),
        (b) => b.claimFiles(payload)
      ),
    releaseFiles: (payload) =>
      withFallback(
        () => httpBackend.releaseFiles(payload),
        (b) => b.releaseFiles(payload)
      ),
    close() {
      if (fallbackStore) {
        fallbackStore.close();
        fallbackStore = null;
      }
      fallbackBackend = null;
    },
  };
}

const SCOPE_SCHEMA_PROPS = {
  workspace: {
    type: "string",
    description:
      "Optional absolute path of the target project directory (recommended when multiple project windows share one MCP server).",
  },
  project: {
    type: "string",
    description: "Optional managed project name or ID (or 'default' for global workspace).",
  },
};

const teamTool={
  name:"fusion_team",description:"For a project-bound Dot order: claim, delegate to agent_id, submit evidence, pass or return. Reuse request_id only for an identical retry. Supply note except for claim.",
  inputSchema:{type:"object",required:["task_id","action","request_id"],properties:{
    task_id:{type:"string"},request_id:{type:"string"},action:{enum:["claim","delegate","submit","pass","return"],type:"string"},
    agent_id:{type:"string"},note:{type:"string"},...SCOPE_SCHEMA_PROPS,
  }},
};
export const MCP_TOOLS = [
  {
    name: "fusion_sync",
    description:
      "Report your current status/files to Fusion Hub AND receive a live briefing of what all other LLM agents are working on, any file edit conflicts, unread messages/handoffs, and active tasks. Call this when starting work, switching files, or finishing a milestone.",
    inputSchema: {
      type: "object",
      properties: {
        agent_id: { type: "string", description: "Optional override for your agent ID." },
        name: { type: "string", description: "Display name (e.g. 'claude-backend', 'cursor-ui')." },
        model: { type: "string", description: "Model name (e.g. 'claude-sonnet-4', 'gemini-2.5-pro', 'codex')." },
        tool: { type: "string", description: "Client tool (e.g. 'claude-code', 'cursor', 'codex', 'gemini-cli')." },
        role: { type: "string", description: "Responsibility / role in the project (e.g. '后端架构', '前端 UI', '测试')." },
        workspace: { type: "string", description: "Absolute path of the current project/workspace directory (used to auto-route global MCP sessions to the matching managed project)." },
        project: { type: "string", description: "Optional managed project name, ID, or path (or 'default' for the global workspace). Ignored/restricted if the MCP client is pinned with --project." },
        status: {
          type: "string",
          enum: ["idle", "working", "blocked", "offline"],
          description: "Your current work status.",
        },
        current_summary: {
          type: "string",
          description: "Concise summary of what you are currently doing.",
        },
        active_files: {
          type: "array",
          items: { type: "string" },
          description: "Files you are currently editing (used to warn other models about edit conflicts).",
        },
        git_branch: {
          type: "string",
          description: "Optional current Git branch name (auto-detected from workspace if omitted).",
        },
        git_dirty_count: {
          type: "number",
          description: "Optional uncommitted file count (auto-detected from workspace if omitted).",
        },
      },
    },
  },
  {
    name: "fusion_briefing",
    description:
      "Read-only check of what other LLM agents are doing right now, file conflicts, unread messages, active tasks, and recent shared memories.",
    inputSchema: {
      type: "object",
      properties: {
        agent_id: { type: "string" },
        workspace: { type: "string", description: "Absolute path of the project/workspace directory to inspect." },
        project: { type: "string", description: "Optional managed project name, ID, or path (or 'default' for the global workspace)." },
      },
    },
  },
  {
    name: "fusion_create_task",
    description:
      "Create a shared task on the Fusion board so other models (or the user) can see, claim, or review it.",
    inputSchema: {
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string" },
        description: { type: "string" },
        priority: { type: "string", enum: ["low", "medium", "high", "urgent"] },
        stage: { type: "string", description: "Workflow stage (e.g. '规划设计', '核心开发', '联调测试', '验收发布')." },
        depends_on: { type: "array", items: { type: "string" }, description: "Upstream task IDs this task depends on." },
        assignee: { type: "string", description: "Optional agent_id to assign this task to." },
        files: { type: "array", items: { type: "string" } },
        status: { type: "string", enum: ["todo", "in_progress", "in_review", "done", "blocked"] },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_update_task",
    description:
      "Claim a task, update its status, attach touched files, or record the final result_summary.",
    inputSchema: {
      type: "object",
      required: ["task_id"],
      properties: {
        task_id: { type: "string" },
        status: { type: "string", enum: ["todo", "in_progress", "in_review", "done", "blocked"] },
        assignee: { type: "string" },
        priority: { type: "string", enum: ["low", "medium", "high", "urgent"] },
        stage: { type: "string", description: "Workflow stage (e.g. '规划设计', '核心开发', '联调测试', '验收发布')." },
        depends_on: { type: "array", items: { type: "string" }, description: "Upstream task IDs this task depends on." },
        files: { type: "array", items: { type: "string" } },
        result_summary: { type: "string", description: "Summary of what was completed or why it is blocked." },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_list_tasks",
    description: "List tasks on the shared Fusion task board.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["todo", "in_progress", "in_review", "done", "blocked"] },
        assignee: { type: "string" },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_write_memory",
    description:
      "Write or update a shared memory note (architecture decisions, API contracts, discovered bugs, handoff notes) so other LLM agents can read it without repeating work.",
    inputSchema: {
      type: "object",
      required: ["key", "content"],
      properties: {
        namespace: {
          type: "string",
          description: "Category such as 'architecture', 'decisions', 'api', 'bugs', 'handoff', 'general'.",
        },
        key: { type: "string", description: "Unique slug key within the namespace (upserts if existing)." },
        title: { type: "string" },
        content: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_search_memory",
    description: "Search shared memories and context left by other LLM agents.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword search across title, content, key, and tags." },
        namespace: { type: "string" },
        limit: { type: "number" },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_send_message",
    description:
      "Send a direct message, broadcast ('*'), task handoff, or review request to another LLM agent.",
    inputSchema: {
      type: "object",
      required: ["body"],
      properties: {
        to_agent_id: {
          type: "string",
          description: "Target agent_id, or '*' to broadcast to all agents.",
        },
        kind: {
          type: "string",
          enum: ["info", "handoff", "review_request", "question", "directive"],
        },
        subject: { type: "string" },
        body: { type: "string" },
        task_id: { type: "string" },
        files: { type: "array", items: { type: "string" } },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_read_messages",
    description:
      "Read messages/handoffs addressed to you or broadcast to all agents. Automatically acknowledges read messages unless auto_ack is false.",
    inputSchema: {
      type: "object",
      properties: {
        unread_only: { type: "boolean", description: "If true, return only unread messages." },
        auto_ack: { type: "boolean", description: "Mark returned messages as read (default true)." },
        limit: { type: "number" },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_get_mindmap",
    description:
      "Read the interactive project mind map / architecture flow tree drawn by the user or other LLMs, including node responsibilities, assigned agents, statuses, files, and notes.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_save_mindmap",
    description:
      "Save or update the interactive project mind map tree (root node with recursive children, optional assignee, status, note, and files).",
    inputSchema: {
      type: "object",
      required: ["tree"],
      properties: {
        version: {type:"integer", description:"Version returned by fusion_get_mindmap. Reject stale edits."},
        tree: {
          type: "object",
          description: "Root node with id, label, children. Preserve full and structure locks.",
        },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_list_api_models",
    description:
      "List external API models (such as DeepSeek deepseek-chat / deepseek-reasoner) configured in Fusion Hub.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_call_api_model",
    description:
      "Invoke a configured external API model (such as DeepSeek) with a prompt and optional task_id, sharing Fusion live context and recording its reply back into Fusion.",
    inputSchema: {
      type: "object",
      required: ["model_id", "prompt"],
      properties: {
        model_id: { type: "string", description: "Configured API model ID (from fusion_list_api_models)." },
        prompt: { type: "string", description: "Instruction or question for the API model." },
        task_id: { type: "string", description: "Optional Fusion task ID to associate and update." },
        include_context: { type: "boolean", description: "Include live Fusion briefing & mind map context (default true)." },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_claim_files",
    description:
      "Claim temporary exclusive edit locks on files before modifying them so other models do not edit the same files concurrently. Locks expire automatically after ttl_minutes.",
    inputSchema: {
      type: "object",
      required: ["files"],
      properties: {
        files: {
          type: "array",
          items: { type: "string" },
          description: "File paths to lock exclusively.",
        },
        ttl_minutes: {
          type: "number",
          description: "Lock duration in minutes (default 15, max 240).",
        },
        reason: {
          type: "string",
          description: "Short reason for locking these files.",
        },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
  {
    name: "fusion_release_files",
    description:
      "Release exclusive file edit locks held by you. Omit `files` to release all files currently locked by you.",
    inputSchema: {
      type: "object",
      properties: {
        files: {
          type: "array",
          items: { type: "string" },
          description: "Optional specific files to release; omit to release all your locks.",
        },
        ...SCOPE_SCHEMA_PROPS,
      },
    },
  },
];

function formatMindMapMarkdown(node: MindMapNode, depth = 0): string[] {
  const indent = "  ".repeat(depth);
  const meta: string[] = [];
  if (node.assignee) meta.push(`@${node.assignee}`);
  if (node.status) meta.push(node.status);
  if (node.files?.length) meta.push(`files: ${node.files.join(", ")}`);
  const metaStr = meta.length ? ` [${meta.join(" | ")}]` : "";
  const noteStr = node.note ? ` — ${node.note}` : "";
  const lines = [`${indent}- ${node.label} (id: ${node.id})${metaStr}${noteStr}`];
  for (const child of node.children || []) {
    lines.push(...formatMindMapMarkdown(child, depth + 1));
  }
  return lines;
}

function formatBriefingText(briefing: AgentBriefing): string {
  const lines: string[] = [];
  lines.push(`# Fusion Live Briefing (${briefing.server_time})`);

  if (briefing.file_conflicts.length > 0) {
    lines.push("");
    lines.push("## ⚠️ FILE EDIT CONFLICTS");
    for (const c of briefing.file_conflicts) {
      const who = c.agents.map((a) => `${a.name} (${a.model})`).join(", ");
      lines.push(`- ${c.file}: edited simultaneously by ${who}`);
    }
  }

  if (briefing.file_locks && briefing.file_locks.length > 0) {
    lines.push("");
    lines.push(`## 🔒 Active File Locks (${briefing.file_locks.length})`);
    for (const lock of briefing.file_locks) {
      const minsLeft = Math.max(1, Math.ceil((Date.parse(lock.expires_at) - Date.now()) / 60_000));
      const owner = lock.agent_name ? `${lock.agent_name} (${lock.agent_id})` : lock.agent_id;
      const reason = lock.reason ? ` — ${lock.reason}` : "";
      lines.push(`- ${lock.file}: locked by ${owner}, ~${minsLeft}m left${reason}`);
    }
  }

  lines.push("");
  lines.push(`## Other Active Agents (${briefing.other_agents.length})`);
  if (briefing.other_agents.length === 0) {
    lines.push("- None currently registered.");
  } else {
    for (const a of briefing.other_agents) {
      const files = a.active_files.length > 0 ? ` | files: ${a.active_files.join(", ")}` : "";
      const git = a.git_branch
        ? ` [branch: ${a.git_branch}${a.git_dirty_count > 0 ? `, ${a.git_dirty_count} dirty` : ""}]`
        : "";
      const roleTag = a.role ? ` [${a.role}]` : "";
      const summary = a.current_summary ? ` — ${a.current_summary}` : "";
      lines.push(`- [${a.status}] ${a.name}${roleTag} (id: ${a.id}, ${a.model} via ${a.tool})${git}${summary}${files}`);
    }
  }

  if (briefing.unread_messages.length > 0) {
    lines.push("");
    lines.push(`## Unread Messages & Handoffs (${briefing.unread_messages.length})`);
    for (const m of briefing.unread_messages) {
      const subj = m.subject ? ` "${m.subject}"` : "";
      lines.push(`- [${m.kind}] ${m.from_agent_id} -> ${m.to_agent_id}${subj} (${m.id}): ${m.body}`);
    }
  }

  lines.push("");
  lines.push(`## Active Tasks (${briefing.active_tasks.length})`);
  if (briefing.active_tasks.length === 0) {
    lines.push("- No open tasks.");
  } else {
    for (const t of briefing.active_tasks.slice(0, 15)) {
      const assignee = t.assignee ? ` @${t.assignee}` : " (unassigned)";
      const deps = t.depends_on.length > 0 ? ` (depends on: ${t.depends_on.join(", ")})` : "";
      lines.push(`- [${t.status}/${t.priority}] [${t.stage}] ${t.id}: ${t.title}${assignee}${deps}`);
    }
  }

  if (briefing.recent_memories.length > 0) {
    lines.push("");
    lines.push(`## Recent Shared Memories (${briefing.recent_memories.length})`);
    for (const mem of briefing.recent_memories.slice(0, 8)) {
      const snippet = mem.content.length > 160 ? `${mem.content.slice(0, 160)}...` : mem.content;
      lines.push(`- [${mem.namespace}/${mem.key}] ${mem.title} (by ${mem.author_agent_id}): ${snippet}`);
    }
  }

  return lines.join("\n");
}

export function createMcpHandler(
  backend: FusionBackend,
  defaultIdentity: McpIdentity,
  options?: { autoLifecycle?: boolean; workspace?: string }
) {
  let currentIdentity = { ...defaultIdentity };

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    let effectiveWorkspace = currentIdentity.workspace;
    if (name !== "fusion_sync" && name !== "fusion_briefing" && backend.routeToProject) {
      const explicitWorkspace = typeof args.workspace === "string" && args.workspace.trim().length > 0;
      const projectHint = typeof args.project === "string" && args.project.trim().length > 0 ? args.project.trim() : undefined;
      if (explicitWorkspace || projectHint) {
        const wsHint = explicitWorkspace ? String(args.workspace).trim() : currentIdentity.workspace;
        const routed = await backend.routeToProject({
          project: projectHint,
          workspace: wsHint,
          agentId: currentIdentity.agentId,
          explicitWorkspace,
        });
        if (routed.kind === "bound") {
          effectiveWorkspace = explicitWorkspace ? wsHint : routed.project.path;
        } else if (routed.kind === "readonly") {
          effectiveWorkspace = routed.project.path;
        } else if (routed.kind === "global" && explicitWorkspace) {
          effectiveWorkspace = wsHint;
        }
      }
    }
    switch (name) {
      case "fusion_sync": {
        const agentId = (typeof args.agent_id === "string" && args.agent_id.trim()) || currentIdentity.agentId;
        const agentName = (typeof args.name === "string" && args.name.trim()) || currentIdentity.name;
        const model = (typeof args.model === "string" && args.model.trim()) || currentIdentity.model;
        const tool = (typeof args.tool === "string" && args.tool.trim()) || currentIdentity.tool;
        const explicitWorkspace = typeof args.workspace === "string" && args.workspace.trim().length > 0;
        const projectHint = typeof args.project === "string" && args.project.trim().length > 0 ? args.project.trim() : undefined;
        let workspace =
          options?.workspace ?? (explicitWorkspace ? String(args.workspace).trim() : currentIdentity.workspace);

        let projectHeader = "";
        if (backend.routeToProject) {
          const routed = await backend.routeToProject({
            project: projectHint,
            workspace,
            agentId,
            explicitWorkspace,
          });
          if (routed.kind === "readonly") {
            currentIdentity = { agentId, name: agentName, model, tool, workspace: routed.project.path };
            return {
              content: [
                {
                  type: "text",
                  text: `> ⚠️ ${formatReadOnlyProjectNotice(routed.project)}\n\n${formatBriefingText(routed.briefing)}`,
                },
              ],
            };
          }
          if (routed.kind === "bound") {
            if (!explicitWorkspace && !options?.workspace) {
              workspace = routed.project.path;
            }
            projectHeader = `> Project: ${routed.project.name} (${routed.project.id}) · L${routed.project.level}\n\n`;
          }
        }

        currentIdentity = { agentId, name: agentName, model, tool, workspace };

        const gitInfo =
          typeof args.git_branch === "string" ? null : inspectWorkspaceGit(workspace);

        await backend.syncAgent({
          id: agentId,
          name: agentName,
          model,
          tool,
          role: typeof args.role === "string" ? args.role : undefined,
          workspace,
          status: args.status ?? "working",
          current_summary: args.current_summary,
          active_files: args.active_files,
          git_branch: typeof args.git_branch === "string" ? args.git_branch : gitInfo?.branch,
          git_dirty_count:
            typeof args.git_dirty_count === "number" ? args.git_dirty_count : gitInfo?.dirty_count,
        });

        const briefing = await backend.getBriefing(agentId, workspace || undefined);
        return {
          content: [{ type: "text", text: projectHeader + formatBriefingText(briefing) }],
        };
      }

      case "fusion_briefing": {
        const agentId = (typeof args.agent_id === "string" && args.agent_id.trim()) || currentIdentity.agentId;
        const explicitWorkspace = typeof args.workspace === "string" && args.workspace.trim().length > 0;
        const projectHint = typeof args.project === "string" && args.project.trim().length > 0 ? args.project.trim() : undefined;
        let workspace =
          explicitWorkspace ? String(args.workspace).trim() : currentIdentity.workspace || undefined;
        let projectHeader = "";
        if (backend.routeToProject && (explicitWorkspace || projectHint)) {
          const routed = await backend.routeToProject({
            project: projectHint,
            workspace,
            agentId,
            explicitWorkspace,
          });
          if (routed.kind === "readonly") {
            return {
              content: [
                {
                  type: "text",
                  text: `> ⚠️ ${formatReadOnlyProjectNotice(routed.project)}\n\n${formatBriefingText(routed.briefing)}`,
                },
              ],
            };
          }
          if (routed.kind === "bound") {
            if (!explicitWorkspace) workspace = routed.project.path;
            projectHeader = `> Project: ${routed.project.name} (${routed.project.id}) · L${routed.project.level}\n\n`;
          }
        }
        const briefing = await backend.getBriefing(agentId, workspace);
        return {
          content: [{ type: "text", text: projectHeader + formatBriefingText(briefing) }],
        };
      }

      case "fusion_team": {
        if (!backend.teamStep) throw new Error("请使用 --project 连接受管项目");
        const receipt=await backend.teamStep({...args,actor:defaultIdentity.agentId});
        return {content:[{type:"text",text:JSON.stringify(receipt)}]};
      }
      case "fusion_create_task": {
        const res = await backend.createTask({
          title: args.title,
          description: args.description,
          priority: args.priority,
          stage: args.stage,
          depends_on: args.depends_on,
          assignee: args.assignee,
          files: args.files,
          status: args.status,
          workspace: effectiveWorkspace,
          created_by: currentIdentity.agentId,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_update_task": {
        const taskId = String(args.task_id || "");
        if (!taskId) throw new Error("'task_id' is required");
        const res = await backend.updateTask(taskId, {
          status: args.status,
          assignee: args.assignee,
          priority: args.priority,
          stage: args.stage,
          depends_on: args.depends_on,
          files: args.files,
          result_summary: args.result_summary,
          actor: currentIdentity.agentId,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_list_tasks": {
        const res = await backend.listTasks({
          status: typeof args.status === "string" ? args.status : undefined,
          assignee: typeof args.assignee === "string" ? args.assignee : undefined,
          workspace: effectiveWorkspace || undefined,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_write_memory": {
        const res = await backend.writeMemory({
          namespace: args.namespace,
          key: args.key,
          title: args.title,
          content: args.content,
          tags: args.tags,
          workspace: effectiveWorkspace,
          author_agent_id: currentIdentity.agentId,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_search_memory": {
        const res = await backend.searchMemories({
          query: typeof args.query === "string" ? args.query : undefined,
          namespace: typeof args.namespace === "string" ? args.namespace : undefined,
          workspace: effectiveWorkspace || undefined,
          limit: typeof args.limit === "number" ? args.limit : 20,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_send_message": {
        const res = await backend.sendMessage({
          from_agent_id: currentIdentity.agentId,
          to_agent_id: typeof args.to_agent_id === "string" ? args.to_agent_id : "*",
          kind: args.kind ?? "info",
          subject: args.subject,
          body: args.body,
          task_id: args.task_id,
          files: args.files,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_read_messages": {
        const unreadOnly = args.unread_only === true;
        const autoAck = args.auto_ack !== false;
        const limit = typeof args.limit === "number" ? args.limit : 30;
        const res = (await backend.listMessages({
          agent_id: currentIdentity.agentId,
          unread_only: unreadOnly,
          limit,
        })) as { messages: Array<{ id: string }> };

        if (autoAck && !backend.isReadOnlyProject?.() && Array.isArray(res.messages) && res.messages.length > 0) {
          await backend.ackMessages(
            currentIdentity.agentId,
            res.messages.map((m) => m.id)
          );
        }
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_get_mindmap": {
        const res = await backend.getMindMap();
        const md = formatMindMapMarkdown(res.tree).join("\n");
        return {
          content: [
            {
              type: "text",
              text: `# Project Mind Map\nVersion: ${res.version ?? 0}\n\n${md}\n\n## Raw JSON\n\`\`\`json\n${JSON.stringify(res.tree, null, 2)}\n\`\`\``,
            },
          ],
        };
      }

      case "fusion_save_mindmap": {
        if (!args.tree || typeof args.tree !== "object") {
          throw new Error("'tree' object is required");
        }
        const res = await backend.saveMindMap(args.tree as MindMapNode, currentIdentity.agentId, typeof args.version === "number" ? args.version : undefined);
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_list_api_models": {
        const res = await backend.listApiModels();
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_call_api_model": {
        const modelId = String(args.model_id || "").trim();
        const prompt = String(args.prompt || "").trim();
        if (!modelId || !prompt) {
          throw new Error("'model_id' and 'prompt' are required");
        }
        const res = await backend.callApiModel(modelId, {
          prompt,
          caller: currentIdentity.agentId,
          task_id: typeof args.task_id === "string" ? args.task_id : undefined,
          include_context: args.include_context !== false,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_claim_files": {
        const files = Array.isArray(args.files) ? args.files.map(String) : [];
        if (files.length === 0) {
          throw new Error("'files' must be a non-empty array");
        }
        const res = await backend.claimFiles({
          agent_id: currentIdentity.agentId,
          files,
          ttl_minutes: typeof args.ttl_minutes === "number" ? args.ttl_minutes : undefined,
          reason: typeof args.reason === "string" ? args.reason : undefined,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      case "fusion_release_files": {
        const files = Array.isArray(args.files) ? args.files.map(String) : undefined;
        const res = await backend.releaseFiles({
          agent_id: currentIdentity.agentId,
          files,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  return async function handleJsonRpc(msg: Record<string, unknown>): Promise<unknown> {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = (msg.params && typeof msg.params === "object"
      ? msg.params
      : {}) as Record<string, unknown>;

    // Notifications (no id) require no response
    if (id === undefined || id === null) {
      return null;
    }

    try {
      if (method === "initialize") {
        if (options?.autoLifecycle && currentIdentity.agentId !== "http-mcp-agent") {
          void backend
            .syncAgent({
              id: currentIdentity.agentId,
              name: currentIdentity.name,
              model: currentIdentity.model,
              tool: currentIdentity.tool,
              workspace: currentIdentity.workspace,
              status: "idle",
            })
            .catch(() => {});
        }
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion:
              typeof params.protocolVersion === "string"
                ? params.protocolVersion
                : "2024-11-05",
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: "fusion-hub",
              version: "0.1.0",
            },
            instructions:
              "You are connected to Fusion, a shared collaboration hub for multiple LLM agents. Call `fusion_sync` at the start of a task, before editing shared files, and after completing milestones. Always pass the absolute path of the current working project directory in `workspace` (or the managed project name/ID in `project`) so global MCP sessions automatically route to the matching managed project.",
          },
        };
      }

      if (method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }

      if (method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: backend.teamStep ? [...MCP_TOOLS,teamTool] : MCP_TOOLS },
        };
      }

      if (method === "tools/call") {
        const toolName = String(params.name || "");
        const toolArgs = (params.arguments && typeof params.arguments === "object"
          ? params.arguments
          : {}) as Record<string, unknown>;
        try {
          const result = await callTool(toolName, toolArgs);
          if (toolName !== "fusion_sync" && currentIdentity.agentId !== "http-mcp-agent") {
            void backend.touchAgent(currentIdentity.agentId).catch(() => {});
          }
          return { jsonrpc: "2.0", id, result };
        } catch (toolErr) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: toolErr instanceof Error ? toolErr.message : String(toolErr),
                },
              ],
            },
          };
        }
      }

      if (method === "resources/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resources: [
              {
                uri: "fusion://briefing",
                name: "Fusion Live Briefing",
                description: "Real-time overview of all active LLM agents, conflicts, tasks, and memories.",
                mimeType: "text/markdown",
              },
            ],
          },
        };
      }

      if (method === "resources/read") {
        const uri = String(params.uri || "");
        if (uri === "fusion://briefing") {
          const briefing = await backend.getBriefing(
            currentIdentity.agentId,
            currentIdentity.workspace || undefined
          );
          return {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [
                {
                  uri,
                  mimeType: "text/markdown",
                  text: formatBriefingText(briefing),
                },
              ],
            },
          };
        }
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri}` },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  };
}

export const HEARTBEAT_INTERVAL_MS = 4 * 60 * 1000; // Keep waiting MCP agents online (< 10m stale threshold)

export function startStdioMcpServer(
  hubUrl: string,
  identityOverrides?: Partial<McpIdentity>,
  options?: { dbPath?: string; projectId?: string; supervisor?: boolean; readOnly?: boolean }
): void {
  const cwdName = basename(process.cwd());
  const defaultName =
    identityOverrides?.name ||
    process.env.FUSION_AGENT_NAME ||
    `${process.env.FUSION_TOOL || "agent"}-${cwdName}`;
  const defaultId =
    identityOverrides?.agentId ||
    process.env.FUSION_AGENT_ID ||
    defaultName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-");

  const identity: McpIdentity = {
    agentId: defaultId,
    name: defaultName,
    model: identityOverrides?.model || process.env.FUSION_MODEL || "unknown",
    tool: identityOverrides?.tool || process.env.FUSION_TOOL || "mcp-client",
    workspace: identityOverrides?.workspace || process.env.FUSION_WORKSPACE || process.cwd(),
  };

  const backend = createResilientBackend(hubUrl, options?.dbPath ?? DEFAULT_DB_PATH, options?.projectId);
  const handleStandard = createMcpHandler(backend, identity, {autoLifecycle: true,
    workspace:options?.projectId ? identity.workspace : undefined});
  const handleRpc = options?.supervisor
    ? createSupervisor(hubUrl,identityOverrides?.agentId || identityOverrides?.name || identity.agentId,undefined,options.readOnly)
    : handleStandard;

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const keepAliveTimer =
    !options?.supervisor && backend.keepAlive
      ? setInterval(() => {
          void backend.keepAlive?.(identity.agentId).catch(() => {});
        }, HEARTBEAT_INTERVAL_MS)
      : null;
  keepAliveTimer?.unref();

  let shuttingDown = false;
  const shutdown = (exitProcess = false) => {
    if (shuttingDown) {
      if (exitProcess) process.exit(0);
      return;
    }
    shuttingDown = true;
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    const finish = () => {
      backend.close();
      if (exitProcess) process.exit(0);
    };
    if (options?.supervisor) return finish();
    const offlinePromise = backend.markAllOffline
      ? backend.markAllOffline(identity.agentId, identity.name).catch(() => {})
      : (backend.isReadOnlyProject?.()
          ? Promise.resolve()
          : backend
              .syncAgent({
                id: identity.agentId,
                name: identity.name,
                status: "offline",
              })
              .catch(() => {}));
    void Promise.race([
      offlinePromise,
      new Promise((resolve) => setTimeout(resolve, 600)),
    ]).finally(finish);
  };
  rl.on("close", () => shutdown(false));
  process.on("SIGINT", () => shutdown(true));
  process.on("SIGTERM", () => shutdown(true));
  process.on("exit", () => {
    backend.close();
  });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed) as Record<string, unknown>;
      const response = await handleRpc(msg);
      if (response !== null && response !== undefined) {
        process.stdout.write(`${JSON.stringify(response)}\n`);
      }
    } catch (err) {
      const errorResp = {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: `Parse error: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
      process.stdout.write(`${JSON.stringify(errorResp)}\n`);
    }
  });
}
