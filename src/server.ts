import { teamStep } from "./team.ts";
import { getHooksStatus, setClientHook, type HookClientId } from "./hooks.ts";
import { normalizeWorkspacePath } from "./projects.ts";
import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { Portfolio, authorizeWrite, rejectRequest } from "./portfolio.ts";
import { createHttpBackend, createMcpHandler } from "./mcp.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";

const STATIC_MIME: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};
import { fileURLToPath } from "node:url";
import { callApiModel, testApiModel } from "./api-runner.ts";
import {
  isAllowedLocalHost,
  isAllowedLocalOrigin,
  verifyAuthToken,
} from "./security.ts";
import type { FusionStore } from "./store.ts";
import type {
  AgentStatus,
  CleanupTarget,
  MessageKind,
  MindMapNode,
  TaskPriority,
  TaskRecord,
  TaskStatus,
} from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

function resolvePublicDir(): string {
  const candidates = [
    join(__dirname, "..", "public"),
    join(process.cwd(), "public"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "index.html"))) {
      return dir;
    }
  }
  return candidates[0];
}

function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  origin?: string
): void {
  const body = JSON.stringify(data);
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  res.writeHead(status, headers);
  res.end(body);
}

function extractRequestToken(req: IncomingMessage): string {
  const headerToken = req.headers["x-fusion-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return headerToken.trim();
  }
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) return match[1].trim();
  }
  return "";
}

function injectAuthTokenMeta(html: string, authToken?: string): string {
  if (!authToken) return html;
  const escaped = authToken.replace(/"/g, "&quot;");
  return html.replace(
    "</head>",
    `  <meta name="fusion-token" content="${escaped}" />\n</head>`
  );
}

function maybeAutoDispatchTask(
  store: FusionStore,
  task: TaskRecord,
  autoDispatch: boolean
): boolean {
  if (!autoDispatch || !task.assignee) return false;
  const apiCfg = store.getApiModelSecret(task.assignee);
  if (!apiCfg) return false;
  const prompt = [
    `请处理共享任务「${task.title}」(${task.id})。`,
    task.description ? `任务说明：${task.description}` : "",
    task.files.length ? `涉及文件：${task.files.join(", ")}` : "",
    "请给出清晰的技术方案、实现要点或直接可用的代码产出。",
  ]
    .filter(Boolean)
    .join("\n");
  void callApiModel(store, {
    modelId: task.assignee,
    prompt,
    caller: "human",
    task_id: task.id,
    include_context: true,
    update_task: true,
  }).catch(() => {});
  return true;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

function readDbFingerprint(dbPath: string): string {
  if (!dbPath || dbPath === ":memory:") return "";
  const parts: string[] = [];
  for (const suffix of ["", "-wal"]) {
    try {
      const st = statSync(`${dbPath}${suffix}`);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push("0:0");
    }
  }
  return parts.join("|");
}

export interface HubServerOptions {
  store: FusionStore;
  discoveryRoot?: string;
  host?: string;
  port?: number;
  authToken?: string;
  onMcpRequest?: (rpcMessage: Record<string, unknown>) => Promise<unknown>;
}

export function createHubServer(options: HubServerOptions): Server {
  const { store } = options;
  const publicDir = resolvePublicDir();
  const portfolio = new Portfolio(store.dbPath, options.discoveryRoot);
  const ownerToken = randomUUID();
  const ownerMeta = '<meta name="fusion-owner" content="' + ownerToken + '" />';
  const browserHtml = (path: string) => injectAuthTokenMeta(
    readFileSync(path, "utf8").replace("</head>", ownerMeta + "</head>"), options.authToken
  );
  const sseClients = new Set<ServerResponse>();
  let lastDbFingerprint = store.dbPath !== ":memory:" ? readDbFingerprint(store.dbPath) : "";

  function broadcastSse(event: { type: string; payload: unknown; timestamp: string }) {
    const payload = `event: update\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const unsubscribe = store.subscribe((evt) => {
    if (store.dbPath !== ":memory:") {
      lastDbFingerprint = readDbFingerprint(store.dbPath);
    }
    broadcastSse(evt);
  });

  const dbWatchInterval =
    store.dbPath !== ":memory:"
      ? setInterval(() => {
          if (sseClients.size === 0) return;
          const nextFingerprint = readDbFingerprint(store.dbPath);
          if (nextFingerprint && nextFingerprint !== lastDbFingerprint) {
            lastDbFingerprint = nextFingerprint;
            broadcastSse({
              type: "external.sync",
              payload: {},
              timestamp: new Date().toISOString(),
            });
          }
        }, 1500)
      : null;
  dbWatchInterval?.unref();

  const keepalive = setInterval(() => {
    portfolio.heartbeat();
    for (const client of sseClients) {
      try {
        client.write(": ping\n\n");
      } catch {
        sseClients.delete(client);
      }
    }
  }, 20_000);
  keepalive.unref();

  const server = createServer(async (req, res) => {
    try {
      const method = req.method || "GET";
      if (!isAllowedLocalHost(req.headers.host)) {
        sendJson(res, 403, { error: "Forbidden host" });
        return;
      }

      const rawOrigin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      if (rawOrigin && !isAllowedLocalOrigin(rawOrigin, req.headers.host)) {
        sendJson(res, 403, { error: "Forbidden origin" });
        return;
      }
      const allowedOrigin = rawOrigin;

      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = url.pathname;

      if (method === "OPTIONS") {
        const optHeaders: Record<string, string> = {
          "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Fusion-Token",
          Vary: "Origin",
        };
        if (allowedOrigin) {
          optHeaders["Access-Control-Allow-Origin"] = allowedOrigin;
        }
        res.writeHead(204, optHeaders);
        res.end();
        return;
      }

      const isMutating = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
      if (
        options.authToken &&
        (isMutating || pathname.startsWith("/api/observe/")) &&
        (pathname.startsWith("/api/") || pathname === "/mcp")
      ) {
        const providedToken = extractRequestToken(req);
        if (!verifyAuthToken(providedToken, options.authToken)) {
          sendJson(
            res,
            401,
            { error: "Unauthorized: missing or invalid X-Fusion-Token" },
            allowedOrigin
          );
          return;
        }
      }

      // ---- Web Dashboard Static ----
      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const indexPath = join(publicDir, "index.html");
        if (!existsSync(indexPath)) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Dashboard index.html not found.");
          return;
        }
        const html = browserHtml(indexPath);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && (pathname === "/mindmap" || pathname === "/mindmap.html")) {
        const mmPath = join(publicDir, "mindmap.html");
        if (!existsSync(mmPath)) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Mind map page not found.");
          return;
        }
        const html = browserHtml(mmPath);
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
        return;
      }

      // ---- Static assets (js / css / svg) ----
      if (method === "GET" && !pathname.startsWith("/api/") && pathname !== "/mcp") {
        const ext = extname(pathname).toLowerCase();
        const mime = STATIC_MIME[ext];
        if (mime) {
          const root = resolve(publicDir);
          const filePath = resolve(root, "." + decodeURIComponent(pathname));
          if ((filePath === root || filePath.startsWith(root + sep)) && existsSync(filePath)) {
            res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
            res.end(readFileSync(filePath));
            return;
          }
        }
      }

      // ---- Health ----
      if (method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, { ok: true, service: "fusion-hub", time: new Date().toISOString() });
        return;
      }

      const body = isMutating ? await readJsonBody(req) : {};
      const owner = !options.authToken || req.headers["x-fusion-owner"] === ownerToken;
      if (pathname === "/api/hooks") {
        if (method === "GET") {
          sendJson(res, 200, getHooksStatus());
          return;
        }
        if (method === "POST") {
          if (!owner) rejectRequest("请从管理界面确认授权");
          const client = typeof body.client === "string" ? body.client.trim() : "";
          if (client !== "claude" && client !== "codex") {
            rejectRequest("不支持的客户端，仅支持 claude 或 codex", 400);
          }
          if (typeof body.enabled !== "boolean") {
            rejectRequest("'enabled' 必须是布尔值", 400);
          }
          const updated = setClientHook(client as HookClientId, body.enabled);
          sendJson(res, 200, { client: updated, ...getHooksStatus() });
          return;
        }
      }
      if (method === "POST" && pathname === "/api/open-workspace") {
        if (!owner) rejectRequest("请从管理界面确认打开本地目录");
        const requested = normalizeWorkspacePath(body.workspace);
        if (!requested) {
          sendJson(res, 400, { error: "请提供有效的工作区绝对路径" });
          return;
        }
        const projectDirs = portfolio.projects
          .list()
          .map((p) => normalizeWorkspacePath(p.path))
          .filter(Boolean);
        const agentDirs = new Set<string>();
        for (const a of options.store.listAgents()) {
          const norm = normalizeWorkspacePath(a.workspace);
          if (norm) agentDirs.add(norm);
        }
        for (const ws of portfolio.knownAgentWorkspaces()) {
          const norm = normalizeWorkspacePath(ws);
          if (norm) agentDirs.add(norm);
        }
        const isAllowed =
          agentDirs.has(requested) ||
          projectDirs.some((dir) => requested === dir || requested.startsWith(dir + sep));
        if (!isAllowed) {
          rejectRequest("仅允许打开已接入的项目或已知模型工作区目录", 403);
        }
        let isDir = false;
        try {
          isDir = lstatSync(requested).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir) {
          sendJson(res, 404, { error: "工作区目录不存在" });
          return;
        }
        const toolKey = String(body.tool || "").trim().toLowerCase();
        const appMap: Record<string, string> = {
          antigravity: "Antigravity",
          cursor: "Cursor",
          vscode: "Visual Studio Code",
          code: "Visual Studio Code",
        };
        const appName = appMap[toolKey];
        const args = appName ? ["-a", appName, requested] : [requested];
        await new Promise<void>((resolveOpen) => {
          execFile("open", args, { timeout: 5000 }, (err) => {
            if (err && appName) {
              execFile("open", [requested], { timeout: 5000 }, () => resolveOpen());
            } else {
              resolveOpen();
            }
          });
        });
        sendJson(res, 200, { ok: true, workspace: requested, app: appName || "Finder" });
        return;
      }
      if (pathname === "/api/projects" || pathname.startsWith("/api/projects/")) {
        if (isMutating && !owner) rejectRequest("请从项目中心确认授权");
        const id = pathname.split("/")[3];
        const previous = id && portfolio.projects.get(id);
        const data = await portfolio.projects.handle(method, pathname, body);
        if (previous && method === "PATCH") {
          const current = portfolio.projects.get(id)!;
          if (current.paused || current.level < previous.level) {
            portfolio.room(id).management.revokeApprovals();
          }
          portfolio.publish(id, {type:"project.updated", payload:current});
        }
        sendJson(res, 200, data);
        return;
      }
      if ((pathname === "/api/portfolio" || pathname === "/api/observe/portfolio") && method === "GET") {
        sendJson(res, 200, {projects:portfolio.summary()});
        return;
      }

      const explicitProject = url.searchParams.has("project");
      const projectId = url.searchParams.get("project") ?? "";
      let project = portfolio.projects.get(projectId);
      if (explicitProject && !project) rejectRequest("项目不存在", 404);
      let implicitProject = false;
      if (
        !explicitProject &&
        pathname.startsWith("/api/") &&
        pathname !== "/api/health" &&
        pathname !== "/api/projects" &&
        !pathname.startsWith("/api/projects/") &&
        pathname !== "/api/portfolio" &&
        pathname !== "/api/open-workspace" &&
        pathname !== "/api/hooks" &&
        !pathname.startsWith("/api/observe/") &&
        !pathname.startsWith("/api/management/") &&
        pathname !== "/api/team"
      ) {
        const actorHint = String(
          body.id ??
            body.agent_id ??
            body.from_agent_id ??
            body.author_agent_id ??
            body.created_by ??
            url.searchParams.get("agent_id") ??
            ""
        )
          .trim()
          .toLowerCase();
        const isDotGlobal =
          actorHint === "dot" ||
          (pathname.startsWith("/api/messages") &&
            String(body.to_agent_id ?? "").trim().toLowerCase() === "dot");
        if (!isDotGlobal) {
          const rawWorkspace =
            typeof body.workspace === "string" && body.workspace.trim()
              ? body.workspace
              : url.searchParams.get("workspace");
          if (rawWorkspace) {
            const matched = portfolio.projects.findByWorkspace(rawWorkspace);
            if (matched) {
              project = matched;
              implicitProject = true;
            }
          }
        }
      }
      if (method === "GET" && pathname === "/api/project-changes" && project) {
        const revision = await portfolio.watch(project.id, url.searchParams.get("after"));
        sendJson(res, 200, {revision, changed: revision !== url.searchParams.get("after")});
        return;
      }
      if (method === "GET" && pathname.startsWith("/api/observe/")) {
        if (!project) rejectRequest("需要项目 ID",400);
        sendJson(res,200,portfolio.observe(project.id,pathname.slice("/api/observe/".length),url.searchParams.get("task_id") ?? ""));
        return;
      }
      if (pathname === "/api/team") {
        if (method!=="POST" || !project || project.level<3 || project.paused || project.archived)
          rejectRequest("需要已授权的 L3 或 L4 项目");
        const team=portfolio.room(project.id);
        sendJson(res,200,teamStep(team.store,team.management,project,body));
        return;
      }
      // Reject ordinary writes before opening (and potentially initializing) a project.
      if (project && isMutating && pathname !== "/mcp" && !pathname.startsWith("/api/management/")) {
        if (project.paused || project.archived) rejectRequest("项目已暂停或归档，不能继续写入");
        if (project.level === 1) rejectRequest("项目处于 L1 观察模式，仅可读取");
      }
      // Keep implicitly routed uninitialized projects strictly read-only without creating <id>.db.
      if (
        project &&
        implicitProject &&
        !isMutating &&
        options.store.dbPath !== ":memory:" &&
        !existsSync(portfolio.projects.dbPathFor(project.id))
      ) {
        if (pathname === "/api/briefing") {
          sendJson(res, 200, portfolio.observe(project.id, "briefing"));
          return;
        }
        if (pathname === "/api/agents") {
          sendJson(res, 200, { agents: [], conflicts: [] });
          return;
        }
        if (pathname === "/api/tasks") {
          sendJson(res, 200, { tasks: [] });
          return;
        }
        if (pathname === "/api/memories") {
          sendJson(res, 200, { memories: [] });
          return;
        }
        if (pathname === "/api/messages") {
          sendJson(res, 200, { messages: [] });
          return;
        }
        if (pathname === "/api/locks") {
          sendJson(res, 200, { locks: [] });
          return;
        }
        if (pathname === "/api/api-models") {
          sendJson(res, 200, { api_models: [] });
          return;
        }
        if (pathname === "/api/activities") {
          sendJson(res, 200, { activities: [] });
          return;
        }
        if (pathname === "/api/usage") {
          sendJson(res, 200, {
            net_total: 0,
            gross_total: 0,
            calls: 0,
            burn_rate_1h: 0,
            burn_rate_24h: 0,
            dimensions: { input: 0, cache_write: 0, reasoning: 0, output: 0, cache_read: 0 },
            by_agent: {},
          });
          return;
        }
        if (pathname === "/api/mindmap") {
          sendJson(res, 200, portfolio.observe(project.id, "mindmap"));
          return;
        }
        if (pathname === "/api/snapshot") {
          sendJson(res, 200, {
            agents: [],
            api_models: [],
            conflicts: [],
            file_locks: [],
            tasks: [],
            memories: [],
            messages: [],
            activities: [],
            workflow_stages: ["规划设计", "核心开发", "联调测试", "验收发布"],
            workspaces_git: {},
            server_time: new Date().toISOString(),
          });
          return;
        }
      }
      const room = project ? portfolio.room(project.id) : undefined;
      const store = room?.store ?? options.store;
      if (pathname.startsWith("/api/management/")) {
        if (!room || !project) rejectRequest("请先在项目中心选择受管项目", 400);
        const teamAction = ["/api/management/request","/api/management/dispatch","/api/management/claim","/api/management/submit"].includes(pathname);
        if (isMutating && !owner && !teamAction) rejectRequest("请从管理界面确认操作");
        if (isMutating && teamAction && (project.paused || project.archived || project.level < 2)) rejectRequest("当前项目不允许执行任务");
        if (isMutating && !owner && pathname.endsWith("/dispatch") && project.level < 3) rejectRequest("L2 须由用户确认派单");
        body.actor = owner ? "human" : "agent:" + String(body.actor || body.agent_id || "mcp");
        const data = await room.management.handle(method, pathname, body, (project.paused || project.archived) ? 0 : project.level);
        if (isMutating) portfolio.publish(project.id,{type:"management.updated"});
        sendJson(res, 200, data);
        return;
      }
      if (project && room && isMutating && pathname !== "/mcp") {
        authorizeWrite(project, room, method, pathname, body, owner);
        body.workspace = project.path;
        if (!owner && body.actor === "human") body.actor = "agent";
      }
      if (project) url.searchParams.set("workspace",project.path);

      // ---- SSE Live Stream ----
      if (method === "GET" && pathname === "/api/events") {
        const sseHeaders: Record<string, string> = {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        };
        if (allowedOrigin) {
          sseHeaders["Access-Control-Allow-Origin"] = allowedOrigin;
          sseHeaders["Vary"] = "Origin";
        }
        res.writeHead(200, sseHeaders);
        res.write(`event: snapshot\ndata: ${JSON.stringify(store.getSnapshot(project?.path))}\n\n`);
        const clients = room?.clients ?? sseClients;
        clients.add(res);
        res.on("close", () => {
          clients.delete(res);
        });
        return;
      }

      // ---- Snapshot & Briefing ----
      if (method === "GET" && pathname === "/api/snapshot") {
        sendJson(res, 200, store.getSnapshot(project?.path));
        return;
      }

      if (method === "GET" && pathname === "/api/briefing") {
        const agentId = url.searchParams.get("agent_id") || undefined;
        const workspace = url.searchParams.get("workspace") || undefined;
        sendJson(res, 200, store.getBriefing(agentId, workspace));
        return;
      }

      // ---- Agents ----
      if (method === "GET" && pathname === "/api/agents") {
        const includeOffline = url.searchParams.get("include_offline") !== "false";
        const workspace = url.searchParams.get("workspace") || undefined;
        sendJson(res, 200, {
          agents: store.listAgents({ includeOffline, workspace }),
          conflicts: store.getFileConflicts(),
        });
        return;
      }

      if (method === "POST" && (pathname === "/api/agents/sync" || pathname === "/api/agents")) {

        if (typeof body.name !== "string" && typeof body.id !== "string") {
          sendJson(res, 400, { error: "Either 'name' or 'id' is required" });
          return;
        }
        const result = store.upsertAgent({
          id: typeof body.id === "string" ? body.id : undefined,
          name: typeof body.name === "string" ? body.name : "",
          model: typeof body.model === "string" ? body.model : undefined,
          tool: typeof body.tool === "string" ? body.tool : undefined,
          role: typeof body.role === "string" ? body.role : undefined,
          workspace: typeof body.workspace === "string" ? body.workspace : undefined,
          status: typeof body.status === "string" ? (body.status as AgentStatus) : undefined,
          current_summary:
            typeof body.current_summary === "string" ? body.current_summary : undefined,
          active_files: Array.isArray(body.active_files)
            ? body.active_files.map(String)
            : undefined,
          git_branch: typeof body.git_branch === "string" ? body.git_branch : undefined,
          git_dirty_count:
            typeof body.git_dirty_count === "number" ? body.git_dirty_count : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      const agentHeartbeatMatch = pathname.match(/^\/api\/agents\/([^/]+)\/heartbeat$/);
      if (method === "POST" && agentHeartbeatMatch) {
        const ok = store.touchAgent(decodeURIComponent(agentHeartbeatMatch[1]));
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      const agentDeleteMatch = pathname.match(/^\/api\/agents\/([^/]+)$/);
      if (method === "DELETE" && agentDeleteMatch) {
        const removed = store.removeAgent(decodeURIComponent(agentDeleteMatch[1]));
        sendJson(res, removed ? 200 : 404, { ok: removed });
        return;
      }

      // ---- File Locks ----
      if (method === "GET" && pathname === "/api/locks") {
        sendJson(res, 200, { locks: store.listFileLocks() });
        return;
      }

      if (method === "POST" && pathname === "/api/locks/claim") {

        if (typeof body.agent_id !== "string" || !body.agent_id.trim()) {
          sendJson(res, 400, { error: "'agent_id' is required" });
          return;
        }
        if (!Array.isArray(body.files) || body.files.length === 0) {
          sendJson(res, 400, { error: "'files' must be a non-empty array" });
          return;
        }
        const result = store.claimFiles({
          agent_id: body.agent_id,
          files: body.files.map(String),
          ttl_minutes: typeof body.ttl_minutes === "number" ? body.ttl_minutes : undefined,
          reason: typeof body.reason === "string" ? body.reason : undefined,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/locks/release") {

        if (typeof body.agent_id !== "string" || !body.agent_id.trim()) {
          sendJson(res, 400, { error: "'agent_id' is required" });
          return;
        }
        const removed = store.releaseFiles(
          body.agent_id,
          Array.isArray(body.files) ? body.files.map(String) : undefined
        );
        sendJson(res, 200, { ok: true, removed, locks: store.listFileLocks() });
        return;
      }

      // ---- Tasks ----
      if (method === "GET" && pathname === "/api/tasks") {
        const status = (url.searchParams.get("status") || undefined) as TaskStatus | undefined;
        const assignee = url.searchParams.get("assignee") || undefined;
        const workspace = url.searchParams.get("workspace") || undefined;
        sendJson(res, 200, { tasks: store.listTasks({ status, assignee, workspace }) });
        return;
      }

      if (method === "POST" && pathname === "/api/tasks") {

        if (typeof body.title !== "string" || !body.title.trim()) {
          sendJson(res, 400, { error: "'title' is required" });
          return;
        }
        const task = store.createTaskOnce(project && typeof body.request_id === "string" ? body.request_id : "", {
          title: body.title,
          description: typeof body.description === "string" ? body.description : undefined,
          priority: typeof body.priority === "string" ? (body.priority as TaskPriority) : undefined,
          stage: typeof body.stage === "string" ? body.stage : undefined,
          depends_on: Array.isArray(body.depends_on) ? body.depends_on.map(String) : undefined,
          workspace: typeof body.workspace === "string" ? body.workspace : undefined,
          created_by: typeof body.created_by === "string" ? body.created_by : undefined,
          assignee:
            typeof body.assignee === "string"
              ? body.assignee
              : body.assignee === null
              ? null
              : undefined,
          files: Array.isArray(body.files) ? body.files.map(String) : undefined,
          status: typeof body.status === "string" ? (body.status as TaskStatus) : undefined,
        });
        const dispatched = maybeAutoDispatchTask(store, task, !project && body.auto_dispatch === true);
        sendJson(res, 201, { task, dispatched });
        return;
      }

      const taskPatchMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (method === "PATCH" && taskPatchMatch) {
        const id = decodeURIComponent(taskPatchMatch[1]);

        const task = store.updateTask(id, {
          title: typeof body.title === "string" ? body.title : undefined,
          description: typeof body.description === "string" ? body.description : undefined,
          status: typeof body.status === "string" ? (body.status as TaskStatus) : undefined,
          priority: typeof body.priority === "string" ? (body.priority as TaskPriority) : undefined,
          stage: typeof body.stage === "string" ? body.stage : undefined,
          depends_on: Array.isArray(body.depends_on) ? body.depends_on.map(String) : undefined,
          assignee:
            typeof body.assignee === "string"
              ? body.assignee
              : body.assignee === null
              ? null
              : undefined,
          files: Array.isArray(body.files) ? body.files.map(String) : undefined,
          result_summary:
            typeof body.result_summary === "string" ? body.result_summary : undefined,
          actor: typeof body.actor === "string" ? body.actor : undefined,
        });
        if (!task) {
          sendJson(res, 404, { error: `Task '${id}' not found` });
          return;
        }
        const dispatched = maybeAutoDispatchTask(store, task, !project && body.auto_dispatch === true);
        sendJson(res, 200, { task, dispatched });
        return;
      }

      if (method === "DELETE" && taskPatchMatch) {
        const id = decodeURIComponent(taskPatchMatch[1]);
        const removed = store.deleteTask(id);
        sendJson(res, removed ? 200 : 404, { ok: removed });
        return;
      }

      // ---- Memories ----
      if (method === "GET" && pathname === "/api/memories") {
        const query = url.searchParams.get("query") || undefined;
        const namespace = url.searchParams.get("namespace") || undefined;
        const workspace = url.searchParams.get("workspace") || undefined;
        const limit = url.searchParams.get("limit")
          ? Number(url.searchParams.get("limit"))
          : undefined;
        sendJson(res, 200, {
          memories: store.searchMemories({ query, namespace, workspace, limit }),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/memories") {

        if (typeof body.key !== "string" || !body.key.trim()) {
          sendJson(res, 400, { error: "'key' is required" });
          return;
        }
        if (typeof body.content !== "string" || !body.content.trim()) {
          sendJson(res, 400, { error: "'content' is required" });
          return;
        }
        const memory = store.writeMemory({
          namespace: typeof body.namespace === "string" ? body.namespace : undefined,
          key: body.key,
          title: typeof body.title === "string" ? body.title : undefined,
          content: body.content,
          tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
          workspace: typeof body.workspace === "string" ? body.workspace : undefined,
          author_agent_id:
            typeof body.author_agent_id === "string" ? body.author_agent_id : undefined,
        });
        sendJson(res, 200, { memory });
        return;
      }

      const memoryDeleteMatch = pathname.match(/^\/api\/memories\/([^/]+)$/);
      if (method === "DELETE" && memoryDeleteMatch) {
        const removed = store.deleteMemory(decodeURIComponent(memoryDeleteMatch[1]));
        sendJson(res, removed ? 200 : 404, { ok: removed });
        return;
      }

      // ---- Messages ----
      if (method === "GET" && pathname === "/api/messages") {
        const agentId = url.searchParams.get("agent_id") || undefined;
        const unreadOnly = url.searchParams.get("unread_only") === "true";
        const limit = url.searchParams.get("limit")
          ? Number(url.searchParams.get("limit"))
          : undefined;
        sendJson(res, 200, {
          messages: store.listMessages({
            agent_id: agentId,
            unread_only: unreadOnly,
            limit,
          }),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/messages") {

        if (typeof body.body !== "string" || !body.body.trim()) {
          sendJson(res, 400, { error: "'body' is required" });
          return;
        }
        const message = store.sendMessage({
          from_agent_id:
            typeof body.from_agent_id === "string" ? body.from_agent_id : "human",
          to_agent_id: typeof body.to_agent_id === "string" ? body.to_agent_id : "*",
          kind: typeof body.kind === "string" ? (body.kind as MessageKind) : "info",
          subject: typeof body.subject === "string" ? body.subject : undefined,
          body: body.body,
          task_id: typeof body.task_id === "string" ? body.task_id : null,
          files: Array.isArray(body.files) ? body.files.map(String) : undefined,
        });
        sendJson(res, 201, { message });
        return;
      }

      if (method === "POST" && pathname === "/api/messages/ack") {

        if (typeof body.agent_id !== "string" || !Array.isArray(body.message_ids)) {
          sendJson(res, 400, { error: "'agent_id' and 'message_ids[]' are required" });
          return;
        }
        const count = store.ackMessages(body.agent_id, body.message_ids.map(String));
        sendJson(res, 200, { acked: count });
        return;
      }

      const messageDeleteMatch = pathname.match(/^\/api\/messages\/([^/]+)$/);
      if (method === "DELETE" && messageDeleteMatch) {
        const removed = store.deleteMessage(decodeURIComponent(messageDeleteMatch[1]));
        sendJson(res, removed ? 200 : 404, { ok: removed });
        return;
      }

      // ---- Cleanup ----
      if (method === "POST" && pathname === "/api/cleanup") {

        const validTargets: CleanupTarget[] = [
          "offline_agents",
          "done_tasks",
          "messages",
          "activities",
          "all",
        ];
        const target = typeof body.target === "string" ? (body.target as CleanupTarget) : null;
        if (!target || !validTargets.includes(target)) {
          sendJson(res, 400, {
            error: `'target' must be one of: ${validTargets.join(", ")}`,
          });
          return;
        }
        const removed = store.cleanup(target);
        sendJson(res, 200, { ok: true, target, removed });
        return;
      }

      // ---- Workflow Stages ----
      if (method === "GET" && pathname === "/api/workflow/stages") {
        sendJson(res, 200, { stages: store.getWorkflowStages() });
        return;
      }

      if (method === "PUT" && pathname === "/api/workflow/stages") {

        if (!Array.isArray(body.stages)) {
          sendJson(res, 400, { error: "'stages' must be an array of strings" });
          return;
        }
        const stages = store.setWorkflowStages(body.stages.map(String));
        sendJson(res, 200, { stages });
        return;
      }

      // ---- Mind Map ----
      if (method === "GET" && pathname === "/api/mindmap") {
        sendJson(res, 200, { tree: store.getMindMap(), version: store.getMindMapVersion() });
        return;
      }

      if (method === "GET" && pathname === "/api/mindmap/history") {
        sendJson(res, 200, {versions: store.listMindMapVersions()});
        return;
      }
      const version = typeof body.version === "number" ? body.version : undefined;
      if (method === "POST" && pathname === "/api/mindmap/restore") {
        if (!owner) rejectRequest("只有用户可以恢复导图");
        const tree = store.restoreMindMapVersion(Number(body.id), "human", version);
        sendJson(res, 200, {tree, version:store.getMindMapVersion()});
        return;
      }
      if (method === "POST" && pathname === "/api/mindmap/dispatch") {
        if (!Array.isArray(body.ids)) rejectRequest("请选择要派发的节点",400);
        sendJson(res, 200, store.dispatchMindMapNodes(body.ids.map(String),owner ? "human" : "agent",version,project?.path));
        return;
      }
      if (method === "PUT" && pathname === "/api/mindmap") {

        const rawTree = body.tree as MindMapNode | undefined;
        if (!rawTree || typeof rawTree !== "object" || typeof rawTree.label !== "string") {
          sendJson(res, 400, { error: "'tree' object with string 'label' is required" });
          return;
        }
        const actor = owner ? "human" : (body.actor && body.actor !== "human" ? String(body.actor) : "agent");
        const tree = store.saveMindMap(rawTree, actor, version);
        sendJson(res, 200, { tree, version:store.getMindMapVersion() });
        return;
      }

      if (method === "POST" && pathname === "/api/mindmap/import-tasks") {
        const built = store.buildMindMapFromTasks();
        const tree = store.saveMindMap(built, owner ? "human" : "agent", version);
        sendJson(res, 200, { tree, version:store.getMindMapVersion() });
        return;
      }

      // ---- API Models (DeepSeek & OpenAI-compatible) ----
      if (method === "GET" && pathname === "/api/api-models") {
        sendJson(res, 200, { api_models: store.listApiModels() });
        return;
      }

      if (method === "POST" && pathname === "/api/api-models") {

        if (typeof body.name !== "string" || !body.name.trim()) {
          sendJson(res, 400, { error: "'name' is required" });
          return;
        }
        if (typeof body.base_url !== "string" || !body.base_url.trim()) {
          sendJson(res, 400, { error: "'base_url' is required" });
          return;
        }
        if (typeof body.model !== "string" || !body.model.trim()) {
          sendJson(res, 400, { error: "'model' is required" });
          return;
        }
        const api_model = store.upsertApiModel({
          id: typeof body.id === "string" ? body.id : undefined,
          name: body.name,
          provider: typeof body.provider === "string" ? body.provider : "deepseek",
          base_url: body.base_url,
          model: body.model,
          api_key: typeof body.api_key === "string" ? body.api_key : undefined,
          role: typeof body.role === "string" ? body.role : undefined,
          system_prompt: typeof body.system_prompt === "string" ? body.system_prompt : undefined,
        });
        sendJson(res, 201, { api_model });
        return;
      }

      const apiModelTestMatch = pathname.match(/^\/api\/api-models\/([^/]+)\/test$/);
      if (method === "POST" && apiModelTestMatch) {
        const id = decodeURIComponent(apiModelTestMatch[1]);
        if (!store.getApiModelSecret(id)) {
          sendJson(res, 404, { error: `API model '${id}' not found` });
          return;
        }
        if (room) {
          try { room.management.reserveCall(); }
          catch (error) { rejectRequest((error as Error).message); }
        }
        const testRes = await testApiModel(store, id);
        sendJson(res, 200, testRes);
        return;
      }

      const apiModelRunMatch = pathname.match(/^\/api\/api-models\/([^/]+)\/run$/);
      if (method === "POST" && apiModelRunMatch) {
        const id = decodeURIComponent(apiModelRunMatch[1]);

        if (typeof body.prompt !== "string" || !body.prompt.trim()) {
          sendJson(res, 400, { error: "'prompt' is required" });
          return;
        }
        if (room) {
          try { room.management.reserveCall(); }
          catch (error) { rejectRequest((error as Error).message); }
        }
        const result = await callApiModel(store, {
          modelId: id,
          prompt: body.prompt,
          caller: typeof body.caller === "string" ? body.caller : "human",
          task_id: typeof body.task_id === "string" ? body.task_id : undefined,
          include_context: body.include_context !== false,
          update_task: body.update_task !== false,
        });
        sendJson(res, 200, { result });
        return;
      }

      const apiModelDeleteMatch = pathname.match(/^\/api\/api-models\/([^/]+)$/);
      if (method === "DELETE" && apiModelDeleteMatch) {
        const removed = store.deleteApiModel(decodeURIComponent(apiModelDeleteMatch[1]));
        sendJson(res, removed ? 200 : 404, { ok: removed });
        return;
      }

      // ---- Usage & Burn Rate ----
      if (method === "GET" && pathname === "/api/usage") {
        sendJson(res, 200, store.getTokenUsageSummary());
        return;
      }

      if (method === "POST" && pathname === "/api/usage") {
        const agentId = typeof body.agent_id === "string" ? body.agent_id.trim() : "";
        if (!agentId) {
          sendJson(res, 400, { error: "'agent_id' is required" });
          return;
        }
        store.recordTokenUsage({
          agent_id: agentId,
          model: typeof body.model === "string" ? body.model : "",
          input: typeof body.input === "number" ? body.input : 0,
          cache_write: typeof body.cache_write === "number" ? body.cache_write : 0,
          reasoning: typeof body.reasoning === "number" ? body.reasoning : 0,
          output: typeof body.output === "number" ? body.output : 0,
          cache_read: typeof body.cache_read === "number" ? body.cache_read : 0,
        });
        sendJson(res, 201, store.getTokenUsageSummary());
        return;
      }

      // ---- Activities ----
      if (method === "GET" && pathname === "/api/activities") {
        const limit = url.searchParams.get("limit")
          ? Number(url.searchParams.get("limit"))
          : 50;
        sendJson(res, 200, { activities: store.listActivities(limit) });
        return;
      }

      // ---- Optional Streamable HTTP MCP Endpoint ----
      if (method === "POST" && pathname === "/mcp" && (project || options.onMcpRequest)) {

        // Re-enter the same project-scoped HTTP policy as stdio clients.
        let handle = options.onMcpRequest;
        if (project) {
          const client = url.searchParams.get("agent") || "http-mcp-agent";
          const address = req.socket.localAddress || "127.0.0.1";
          const host = address.includes(":") ? "[::1]" : "127.0.0.1";
          const backend = createHttpBackend("http://" + host + ":" + req.socket.localPort,
            {projectId:project.id, authToken:options.authToken});
          handle = createMcpHandler(backend, {
            agentId:client, name:client, tool:"mcp-http", model:"unknown", workspace:project.path
          }, {workspace:project.path});
        }
        const rpcResponse = await handle!(body);
        if (rpcResponse === null || rpcResponse === undefined) {
          res.writeHead(202);
          res.end();
        } else {
          sendJson(res, 200, rpcResponse);
        }
        return;
      }

      sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as {statusCode?:number}).statusCode;
      const clientInput = req.url?.startsWith("/api/projects") || req.url?.startsWith("/api/management/");
      sendJson(res, code ?? (clientInput || err instanceof SyntaxError ? 400 : 500), {error:message});
    }
  });

  server.on("close", () => {
    if (dbWatchInterval) clearInterval(dbWatchInterval);
    clearInterval(keepalive);
    unsubscribe();
    portfolio.close();
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  });

  return server;
}
