import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { inspectWorkspaceGit } from "./git.ts";
import {
  isKeychainRef,
  macOsKeychain,
  parseKeychainAccount,
  toKeychainRef,
  type KeychainAdapter,
} from "./keychain.ts";
import type {
  ActivityRecord,
  AgentBriefing,
  AgentRecord,
  AgentStatus,
  ApiModelPublic,
  ApiModelSecret,
  CleanupTarget,
  FileConflict,
  FileLockRecord,
  FusionSnapshot,
  MemoryRecord,
  MessageKind,
  MessageRecord,
  MindMapNode,
  TaskPriority,
  TaskRecord,
  TaskStatus,
  WorkspaceGitInfo,
} from "./types.ts";

export type StoreEventListener = (event: {
  type: string;
  payload: unknown;
  timestamp: string;
}) => void;

const STALE_AGENT_MS = 10 * 60 * 1000; // 10 minutes without heartbeat -> offline
const DEFAULT_WORKFLOW_STAGES = ["规划设计", "核心开发", "联调测试", "验收发布"];

function maskApiKey(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (s.startsWith("env:")) return s;
  if (isKeychainRef(s)) return "🔑 macOS 钥匙串";
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function shortId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

function parseJsonArray<T = string>(raw: unknown): T[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function normalizeFilePath(file: string): string {
  return file.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function dedupeStrings(items: string[] | undefined): string[] {
  if (!items) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const cleaned = item.trim();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      result.push(cleaned);
    }
  }
  return result;
}

function mapError(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}

function indexMap(root: MindMapNode) {
  const nodes = new Map<string, { node: MindMapNode; parent: string; stage: string }>();
  function visit(node: MindMapNode, parent = "", stage = "") {
    if (nodes.has(node.id)) mapError(400, "节点 ID 重复");
    nodes.set(node.id, { node, parent, stage });
    for (const child of node.children) visit(child, node.id, parent ? stage : child.label);
  }
  visit(root);
  return nodes;
}

function checkLocks(before: MindMapNode, after: MindMapNode, actor: string) {
  const next = indexMap(after);
  const seen = new Set<string>();
  function visit(node: MindMapNode, parent = "", inherited?: MindMapNode["lock"]) {
    seen.add(node.id);
    const lock = inherited === "full" ? inherited : node.lock || inherited;
    const entry = next.get(node.id);
    if (entry?.node.lock !== node.lock && actor !== "human") mapError(423, "锁定设置仅可由用户调整");
    if (lock) {
      const fail = () => mapError(423, "请先解锁「" + node.label + "」所在分支");
      if (!entry || entry.parent !== parent) return fail();
      const updated = entry.node;
      if (node.lock !== updated.lock && actor !== "human") fail();
      const shape = (n: MindMapNode) => n.children.map(c => c.id);
      if (JSON.stringify(shape(node)) !== JSON.stringify(shape(updated))) fail();
      const content = ({ children, collapsed, lock, ...rest }: MindMapNode) => JSON.stringify(rest);
      if (lock === "full" && content(node) !== content(updated)) fail();
    }
    for (const child of node.children) visit(child, node.id, lock);
  }
  visit(before);
  if (actor !== "human") {
    for (const [id, item] of next) {
      if (!seen.has(id) && item.node.lock) mapError(423, "锁定设置仅可由用户调整");
    }
  }
}

export class FusionStore {
  private db: DatabaseSync;
  public readonly dbPath: string;
  public readonly keychain: KeychainAdapter | null;
  private listeners = new Set<StoreEventListener>();
  private activityWriteCount = 0;
  private readonly observing: boolean;
  private readonly managed: boolean;
  private readonly isStrict: () => boolean;

  constructor(
    dbPath: string,
    options?: { observing?: boolean; keychain?: KeychainAdapter | null; managed?: boolean; strict?: boolean | (() => boolean) }
  ) {
    this.observing = options?.observing === true;
    this.managed = options?.managed ?? false;
    this.isStrict =
      options?.strict !== undefined
        ? typeof options.strict === "function"
          ? options.strict
          : () => Boolean(options.strict)
        : () => this.managed;
    this.dbPath = dbPath;
    if (this.observing) {
      this.keychain = null;
      // A closed WAL database must not gain -wal / -shm files just because Dot looked at it.
      // Live databases need normal SQLite locking to include uncheckpointed rows.
      const live = existsSync(dbPath + "-wal");
      if (live && !existsSync(dbPath + "-shm")) throw new Error("项目日志恢复中，请稍后再试");
      const source = live ? dbPath : pathToFileURL(dbPath).href + "?immutable=1";
      this.db = new DatabaseSync(source, {readOnly:true});
      this.db.exec("PRAGMA query_only=ON; BEGIN");
      return;
    }
    if (options && "keychain" in options) {
      this.keychain = options.keychain ?? null;
    } else {
      this.keychain = dbPath !== ":memory:" ? macOsKeychain : null;
    }
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 3000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
    this.pruneActivities();
    if (this.keychain?.isAvailable()) {
      this.migratePlaintextApiKeys();
    }
  }

  observationConnection() {
    if (!this.observing) throw new Error("需要只读连接");
    return this.db;
  }

  close(): void {
    this.db.close();
  }

  subscribe(listener: StoreEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private pendingEvents?: Array<{ type: string; payload: unknown }>;

  // Map edits and linked task writes commit together, including their notifications.
  private atomic<T>(write: () => T): T {
    if (this.pendingEvents) return write();
    this.db.exec("BEGIN IMMEDIATE");
    const events: Array<{ type: string; payload: unknown }> = [];
    this.pendingEvents = events;
    let result: T;
    try {
      result = write();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.pendingEvents = undefined;
    }
    for (const event of events) this.emit(event.type, event.payload);
    return result;
  }

  teamTransaction<T>(step:(db:DatabaseSync)=>T) {
    return this.atomic(()=>{
      this.db.exec(`CREATE TABLE IF NOT EXISTS team_events(
        seq INTEGER PRIMARY KEY, task TEXT NOT NULL, request_id TEXT UNIQUE NOT NULL,
        digest TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, note TEXT NOT NULL,
        created TEXT NOT NULL, snapshot TEXT NOT NULL, receipt TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS team_by_task ON team_events(task,seq);`);
      return step(this.db);
    });
  }

  taskTrace(id:string) {
    const task=this.getTask(id);
    if (!task) mapError(404,"任务不存在");
    const events=this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='team_events'").get()
      ? this.db.prepare("SELECT seq,actor,action,created,note,receipt FROM team_events WHERE task=? ORDER BY seq").all(id)
          .map(row=>({...row,receipt:JSON.parse(String(row.receipt))})) : [];
    const messages=this.db.prepare("SELECT * FROM messages WHERE task_id=? ORDER BY rowid").all(id).map(row=>this.hydrateMessage(row));
    return {task,events,messages};
  }

  private emit(type: string, payload: unknown): void {
    if (this.pendingEvents) {
      this.pendingEvents.push({ type, payload });
      return;
    }
    const evt = { type, payload, timestamp: nowIso() };
    for (const listener of this.listeners) {
      try {
        listener(evt);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT 'unknown',
        tool TEXT NOT NULL DEFAULT 'unknown',
        role TEXT NOT NULL DEFAULT '',
        workspace TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'idle',
        current_summary TEXT NOT NULL DEFAULT '',
        active_files TEXT NOT NULL DEFAULT '[]',
        git_branch TEXT NOT NULL DEFAULT '',
        git_dirty_count INTEGER NOT NULL DEFAULT 0,
        last_heartbeat TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        priority TEXT NOT NULL DEFAULT 'medium',
        stage TEXT NOT NULL DEFAULT '核心开发',
        depends_on TEXT NOT NULL DEFAULT '[]',
        workspace TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'human',
        assignee TEXT,
        files TEXT NOT NULL DEFAULT '[]',
        result_summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_requests (
        request_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, request TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mindmap_versions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tree TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO mindmap_versions (id, tree, actor, created_at)
        SELECT 0, value, 'migration', datetime('now') FROM settings
        WHERE key = 'mindmap_tree' AND json_valid(value)
          AND NOT EXISTS (SELECT 1 FROM mindmap_versions);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        namespace TEXT NOT NULL DEFAULT 'general',
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '[]',
        workspace TEXT NOT NULL DEFAULT '',
        author_agent_id TEXT NOT NULL DEFAULT 'human',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(namespace, key, workspace)
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        from_agent_id TEXT NOT NULL,
        to_agent_id TEXT NOT NULL DEFAULT '*',
        kind TEXT NOT NULL DEFAULT 'info',
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        task_id TEXT,
        files TEXT NOT NULL DEFAULT '[]',
        read_by TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activities (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor TEXT NOT NULL,
        event_type TEXT NOT NULL,
        summary TEXT NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_models (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'deepseek',
        base_url TEXT NOT NULL,
        model TEXT NOT NULL,
        api_key TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS token_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_token_usage_created ON token_usage(created_at);

      CREATE TABLE IF NOT EXISTS file_locks (
        file TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
      CREATE INDEX IF NOT EXISTS idx_memories_ns ON memories(namespace);
      CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(to_agent_id);
      CREATE INDEX IF NOT EXISTS idx_activities_created ON activities(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_file_locks_agent ON file_locks(agent_id);
    `);

    const cols = this.db.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("role")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN role TEXT NOT NULL DEFAULT ''");
    }
    if (!colNames.has("git_branch")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN git_branch TEXT NOT NULL DEFAULT ''");
    }
    if (!colNames.has("git_dirty_count")) {
      this.db.exec("ALTER TABLE agents ADD COLUMN git_dirty_count INTEGER NOT NULL DEFAULT 0");
    }

    const taskCols = this.db.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
    const taskColNames = new Set(taskCols.map((c) => c.name));
    if (!taskColNames.has("stage")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN stage TEXT NOT NULL DEFAULT '核心开发'");
    }
    if (!taskColNames.has("depends_on")) {
      this.db.exec("ALTER TABLE tasks ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]'");
    }
  }

  getWorkflowStages(): string[] {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = 'workflow_stages'")
      .get() as { value: string } | undefined;
    if (!row) return [...DEFAULT_WORKFLOW_STAGES];
    const parsed = parseJsonArray<string>(row.value).map((s) => String(s).trim()).filter(Boolean);
    return parsed.length > 0 ? parsed : [...DEFAULT_WORKFLOW_STAGES];
  }

  setWorkflowStages(stages: string[], actor = "human"): string[] {
    const cleaned = dedupeStrings(stages.map((s) => s.trim()));
    const next = cleaned.length > 0 ? cleaned : [...DEFAULT_WORKFLOW_STAGES];
    this.db
      .prepare(`
        INSERT INTO settings (key, value) VALUES ('workflow_stages', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `)
      .run(JSON.stringify(next));
    this.recordActivity(
      actor,
      "workflow.stages_updated",
      `更新项目阶段：${next.join(" -> ")}`,
      { stages: next }
    );
    this.emit("workflow.updated", { stages: next });
    return next;
  }

  // ==================== MIND MAP ====================

  private normalizeMindMapNode(raw: MindMapNode): MindMapNode {
    const validColors = new Set(["auto", "blue", "mint", "lavender", "amber"]);
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : shortId("mm");
    const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : "未命名节点";
    const children = Array.isArray(raw.children)
      ? raw.children
          .filter((c) => c && typeof c === "object")
          .map((c) => this.normalizeMindMapNode(c as MindMapNode))
      : [];

    const node: MindMapNode = {
      id,
      label,
      collapsed: raw.collapsed === true,
      children,
    };
    if (raw.lock === "full" || raw.lock === "structure") node.lock = raw.lock;
    if (typeof raw.assignee === "string" && raw.assignee.trim()) node.assignee = raw.assignee.trim();
    if (typeof raw.status === "string" && raw.status.trim()) {
      const status = raw.status.trim();
      if (["todo", "in_progress", "in_review", "blocked", "done"].includes(status)) {
        node.status = status as TaskStatus;
      }
    }
    if (typeof raw.note === "string" && raw.note.trim()) node.note = raw.note.trim();
    if (Array.isArray(raw.files) && raw.files.length > 0) {
      node.files = dedupeStrings(raw.files.map((f) => normalizeFilePath(String(f))));
    }
    if (typeof raw.task_id === "string" && raw.task_id.trim()) node.task_id = raw.task_id.trim();
    if (typeof raw.color === "string" && validColors.has(raw.color)) {
      node.color = raw.color as MindMapNode["color"];
    }
    return node;
  }

  buildMindMapFromTasks(): MindMapNode {
    const stages = this.getWorkflowStages();
    const tasks = this.listTasks();

    if (tasks.length === 0) {
      return {
        id: "root",
        label: "Fusion 项目流程",
        children: [
          {
            id: "st_plan",
            label: stages[0] || "规划设计",
            children: [
              { id: "n_arch", label: "核心架构与模块划分", children: [] },
              { id: "n_api", label: "接口契约与数据结构", children: [] },
            ],
          },
          {
            id: "st_dev",
            label: stages[1] || "核心开发",
            children: [
              { id: "n_be", label: "后端服务实现", children: [] },
              { id: "n_fe", label: "前端界面开发", children: [] },
            ],
          },
          {
            id: "st_test",
            label: stages[2] || "联调测试",
            children: [
              { id: "n_e2e", label: "端到端联调与测试", children: [] },
            ],
          },
          {
            id: "st_rel",
            label: stages[3] || "验收发布",
            children: [
              { id: "n_ci", label: "CI 检查与上线验收", children: [] },
            ],
          },
        ],
      };
    }

    const stageOrder = [...stages];
    for (const t of tasks) {
      const st = (t.stage || "").trim();
      if (st && !stageOrder.includes(st)) stageOrder.push(st);
    }

    const children: MindMapNode[] = [];
    for (const stageName of stageOrder) {
      const stageTasks = tasks.filter((t) => (t.stage || stageOrder[0]) === stageName);
      if (stageTasks.length === 0) continue;
      children.push({
        id: `stage_${stageName}`,
        label: stageName,
        children: stageTasks.map((t) => ({
          id: `mm_${t.id}`,
          label: t.title,
          assignee: t.assignee || undefined,
          status: t.status,
          note: t.description || undefined,
          files: t.files.length > 0 ? t.files : undefined,
          task_id: t.id,
          collapsed: t.files.length > 0,
          children: t.files.map((f, idx) => ({
            id: `mm_${t.id}_f${idx}`,
            label: f,
            children: [],
          })),
        })),
      });
    }

    return {
      id: "root",
      label: "项目协作总览",
      children,
    };
  }

  getMindMap(preview = false): MindMapNode {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = 'mindmap_tree'")
      .get() as { value: string } | undefined;
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as MindMapNode;
        if (parsed && typeof parsed.label === "string" && Array.isArray(parsed.children)) {
          return this.normalizeMindMapNode(parsed);
        }
      } catch {
        // Fallback to task-derived mind map
      }
    }
    if (this.observing || preview) return this.normalizeMindMapNode(this.buildMindMapFromTasks());
    // Materialize generated links before another client edits the corresponding tasks.
    return this.atomic(() => {
      const tree = this.normalizeMindMapNode(this.buildMindMapFromTasks());
      const json = JSON.stringify(tree);
      this.db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('mindmap_tree', ?)").run(json);
      this.db.prepare("INSERT OR IGNORE INTO mindmap_versions (id, tree, actor, created_at) VALUES (0, ?, 'system', ?)")
        .run(json, nowIso());
      return tree;
    });
  }

  getMindMapVersion(): number {
    return Number(this.db.prepare("SELECT MAX(id) AS id FROM mindmap_versions").get()?.id ?? 0);
  }

  listMindMapVersions() {
    return this.db.prepare("SELECT * FROM mindmap_versions ORDER BY id DESC LIMIT 100").all()
      .map(row => ({ id: Number(row.id), actor: String(row.actor), created_at: String(row.created_at),
        tree: JSON.parse(String(row.tree)) as MindMapNode }));
  }

  private checkVersion(version?: number) {
    if (version !== undefined && version !== this.getMindMapVersion()) {
      mapError(409, "导图已被其他人更新，请重新载入后再编辑");
    }
  }

  restoreMindMapVersion(id: number, actor = "human", version?: number): MindMapNode {
    return this.atomic(() => {
      const row = this.db.prepare("SELECT tree FROM mindmap_versions WHERE id = ?").get(id);
      if (!row) mapError(404, "未找到该版本");
      const tree = JSON.parse(String(row.tree)) as MindMapNode;
      for (const {node} of indexMap(tree).values()) {
        if (node.task_id) this.hydrateLinkedNode(node);
      }
      return this.saveMindMap(tree, actor, version);
    });
  }

  dispatchMindMapNodes(ids: string[], actor = "human", version?: number, workspace?: string) {
    return this.atomic(() => {
      this.checkVersion(version);
      if (!Array.isArray(ids) || !ids.length) mapError(400, "请选择要派发的节点");
      const tree = this.getMindMap();
      const nodes = indexMap(tree);
      for (const id of new Set(ids)) {
        const entry = nodes.get(id);
        if (!entry?.parent || entry.node.task_id) mapError(400, "只能派发未关联任务的非根节点");
        const {node, stage} = entry;
        const strict = this.isStrict();
        if (strict && node.status === "done") mapError(409, "已完成状态须经独立审查，请先设为待办");
        const task = this.createTask({ title: node.label, description: node.note, files: node.files, workspace,
          assignee: node.assignee, status: strict ? "todo" : node.status || "todo", created_by: actor,
          stage: entry.parent === tree.id ? undefined : stage });
        node.task_id = task.id;
        node.status = task.status;
      }
      return { tree: this.saveMindMap(tree, actor, version), version: this.getMindMapVersion() };
    });
  }

  saveMindMap(tree: MindMapNode, actor = "human", version?: number): MindMapNode {
    return this.atomic(() => {
      this.checkVersion(version);
      const before = this.getMindMap();
      const normalized = this.normalizeMindMapNode({ ...tree, id: tree.id || "root" });
      const linked = new Set<string>();
      for (const {node} of indexMap(normalized).values()) {
        if (!node.task_id) continue;
        if (linked.has(node.task_id)) mapError(400, "同一任务不能重复绑定");
        linked.add(node.task_id);
        const task = this.getTask(node.task_id);
        if (!task) mapError(400, "关联任务不存在");
        node.status ||= task.status;
        if (node.label !== task.title || (node.note || "") !== task.description ||
            node.status !== task.status || (node.assignee || null) !== task.assignee ||
            JSON.stringify(node.files || []) !== JSON.stringify(task.files)) {
          if (this.isStrict()) {
            if (node.status === "done" && task.status !== "done") mapError(409, "须经调度中心独立审查后才能完成任务");
            if (["in_progress", "in_review", "done"].includes(node.status) &&
                task.depends_on.some(id => this.getTask(id)?.status !== "done")) {
              mapError(409, "上游任务尚未完成");
            }
          }
          this.writeTask(task.id, {title:node.label, description:node.note || "", status:node.status,
            assignee:node.assignee || null, files:node.files || [], actor});
        }
      }
      checkLocks(before, normalized, actor);
      return this.persistMap(normalized, actor);
    });
  }

  private persistMap(normalized: MindMapNode, actor: string) {
    const revision = this.db.prepare("INSERT INTO mindmap_versions (tree, actor, created_at) VALUES (?, ?, ?)")
      .run(JSON.stringify(normalized), actor, nowIso());
    this.db
      .prepare(`
        INSERT INTO settings (key, value) VALUES ('mindmap_tree', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `)
      .run(JSON.stringify(normalized));
    this.recordActivity(
      actor,
      "mindmap.updated",
      `更新思维导图「${normalized.label}」`,
      { root_label: normalized.label }
    );
    this.emit("mindmap.updated", { tree: normalized, version: Number(revision.lastInsertRowid) });
    return normalized;
  }

  private recordActivity(
    actor: string,
    eventType: string,
    summary: string,
    metadata: Record<string, unknown> = {}
  ): ActivityRecord {
    const createdAt = nowIso();
    const stmt = this.db.prepare(`
      INSERT INTO activities (actor, event_type, summary, metadata, created_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    const info = stmt.run(actor, eventType, summary, JSON.stringify(metadata), createdAt);
    const activity: ActivityRecord = {
      id: Number(info.lastInsertRowid),
      actor,
      event_type: eventType,
      summary,
      metadata,
      created_at: createdAt,
    };
    this.emit("activity", activity);
    if (++this.activityWriteCount % 100 === 0) {
      this.pruneActivities();
    }
    return activity;
  }

  pruneActivities(
    maxRows = Number(process.env.FUSION_ACTIVITY_MAX_ROWS || 2000),
    maxDays = Number(process.env.FUSION_ACTIVITY_MAX_DAYS || 30)
  ): number {
    let removed = 0;
    if (Number.isFinite(maxDays) && maxDays > 0) {
      const cutoffIso = new Date(Date.now() - maxDays * 86_400_000).toISOString();
      const dateInfo = this.db
        .prepare("DELETE FROM activities WHERE created_at < ?")
        .run(cutoffIso);
      removed += Number(dateInfo.changes);
    }
    if (Number.isFinite(maxRows) && maxRows > 0) {
      const limit = Math.max(1, Math.floor(maxRows));
      const rowInfo = this.db
        .prepare(
          "DELETE FROM activities WHERE id NOT IN (SELECT id FROM activities ORDER BY id DESC LIMIT ?)"
        )
        .run(limit);
      removed += Number(rowInfo.changes);
    }
    return removed;
  }

  // ==================== AGENTS ====================

  private hydrateAgent(row: Record<string, unknown>): AgentRecord {
    const lastHeartbeat = String(row.last_heartbeat);
    const rawStatus = String(row.status) as AgentStatus;
    const isStale =
      rawStatus !== "offline" &&
      Date.now() - Date.parse(lastHeartbeat) > STALE_AGENT_MS;

    return {
      id: String(row.id),
      name: String(row.name),
      model: String(row.model),
      tool: String(row.tool),
      role: String(row.role ?? ""),
      workspace: String(row.workspace),
      status: isStale ? "offline" : rawStatus,
      current_summary: String(row.current_summary),
      active_files: parseJsonArray<string>(row.active_files),
      git_branch: String(row.git_branch ?? ""),
      git_dirty_count: Number(row.git_dirty_count ?? 0),
      last_heartbeat: lastHeartbeat,
      created_at: String(row.created_at),
    };
  }

  upsertAgent(input: {
    id?: string;
    name: string;
    model?: string;
    tool?: string;
    role?: string;
    workspace?: string;
    status?: AgentStatus;
    current_summary?: string;
    active_files?: string[];
    git_branch?: string;
    git_dirty_count?: number;
  }): { agent: AgentRecord; conflicts: FileConflict[] } {
    const now = nowIso();
    const id = (input.id?.trim() || input.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-")).slice(0, 64);
    const existing = this.getAgent(id);

    const name = input.name.trim() || existing?.name || id;
    const model = input.model?.trim() || existing?.model || "unknown";
    const tool = input.tool?.trim() || existing?.tool || "unknown";
    const role = input.role !== undefined ? input.role.trim() : existing?.role ?? "";
    const workspace = input.workspace !== undefined ? input.workspace.trim() : existing?.workspace ?? "";
    const status: AgentStatus = input.status ?? existing?.status ?? "working";
    const current_summary =
      input.current_summary !== undefined
        ? input.current_summary.trim()
        : existing?.current_summary ?? "";
    const active_files =
      input.active_files !== undefined
        ? dedupeStrings(input.active_files.map(normalizeFilePath))
        : existing?.active_files ?? [];

    let git_branch =
      input.git_branch !== undefined ? input.git_branch.trim() : existing?.git_branch ?? "";
    let git_dirty_count =
      input.git_dirty_count !== undefined
        ? Number(input.git_dirty_count)
        : existing?.git_dirty_count ?? 0;

    if (input.git_branch === undefined && workspace) {
      const detected = inspectWorkspaceGit(workspace);
      if (detected) {
        git_branch = detected.branch;
        if (input.git_dirty_count === undefined) {
          git_dirty_count = detected.dirty_count;
        }
      }
    }

    if (existing) {
      this.db
        .prepare(`
          UPDATE agents
          SET name = ?, model = ?, tool = ?, role = ?, workspace = ?, status = ?,
              current_summary = ?, active_files = ?, git_branch = ?, git_dirty_count = ?, last_heartbeat = ?
          WHERE id = ?
        `)
        .run(
          name,
          model,
          tool,
          role,
          workspace,
          status,
          current_summary,
          JSON.stringify(active_files),
          git_branch,
          git_dirty_count,
          now,
          id
        );
    } else {
      this.db
        .prepare(`
          INSERT INTO agents (id, name, model, tool, role, workspace, status, current_summary, active_files, git_branch, git_dirty_count, last_heartbeat, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          id,
          name,
          model,
          tool,
          role,
          workspace,
          status,
          current_summary,
          JSON.stringify(active_files),
          git_branch,
          git_dirty_count,
          now,
          now
        );
    }

    const agent = this.getAgent(id)!;
    if (agent.status === "offline") {
      this.releaseFiles(agent.id);
    }
    const conflicts = this.getFileConflicts().filter((c) =>
      c.agents.some((a) => a.id === agent.id)
    );

    const statusZh: Record<string, string> = {
      working: "工作中",
      idle: "空闲",
      blocked: "阻塞",
      offline: "离线",
    };
    const summaryText = existing
      ? `${agent.name} (${agent.model}) 更新状态为 [${statusZh[agent.status] || agent.status}]${agent.current_summary ? `：${agent.current_summary}` : ""}`
      : `${agent.name} (${agent.model} · ${agent.tool}) 接入 Fusion`;

    this.recordActivity(agent.id, existing ? "agent.updated" : "agent.joined", summaryText, {
      status: agent.status,
      active_files: agent.active_files,
      conflicts: conflicts.map((c) => c.file),
    });
    this.emit("agent.updated", { agent, conflicts });

    return { agent, conflicts };
  }

  getAgent(id: string): AgentRecord | null {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.hydrateAgent(row) : null;
  }

  listAgents(options?: { includeOffline?: boolean; workspace?: string }): AgentRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM agents ORDER BY last_heartbeat DESC")
      .all() as Record<string, unknown>[];
    let agents = rows.map((r) => this.hydrateAgent(r));
    if (options?.includeOffline === false) {
      agents = agents.filter((a) => a.status !== "offline");
    }
    if (options?.workspace) {
      agents = agents.filter((a) => !a.workspace || a.workspace === options.workspace);
    }
    return agents;
  }

  touchAgent(id: string): boolean {
    const info = this.db
      .prepare("UPDATE agents SET last_heartbeat = ? WHERE id = ?")
      .run(nowIso(), id);
    return Number(info.changes) > 0;
  }

  removeAgent(id: string): boolean {
    const info = this.db.prepare("DELETE FROM agents WHERE id = ?").run(id);
    if (Number(info.changes) > 0) {
      this.releaseFiles(id);
      this.recordActivity(id, "agent.removed", `模型 ${id} 已断开`);
      this.emit("agent.removed", { id });
      return true;
    }
    return false;
  }

  // ==================== FILE LOCKS ====================

  pruneExpiredFileLocks(): void {
    this.db.prepare("DELETE FROM file_locks WHERE expires_at <= ?").run(nowIso());
  }

  listFileLocks(): FileLockRecord[] {
    const rows = this.db
      .prepare(`
        SELECT l.file, l.agent_id, a.name AS agent_name, l.reason, l.expires_at, l.created_at
        FROM file_locks l
        LEFT JOIN agents a ON a.id = l.agent_id
        WHERE l.expires_at > ?
        ORDER BY l.expires_at ASC
      `)
      .all(nowIso()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      file: String(r.file),
      agent_id: String(r.agent_id),
      agent_name: r.agent_name ? String(r.agent_name) : String(r.agent_id),
      reason: String(r.reason ?? ""),
      expires_at: String(r.expires_at),
      created_at: String(r.created_at),
    }));
  }

  claimFiles(input: {
    agent_id: string;
    files: string[];
    ttl_minutes?: number;
    reason?: string;
  }): { claimed: FileLockRecord[]; conflicts: FileLockRecord[]; locks: FileLockRecord[] } {
    this.pruneExpiredFileLocks();
    const agentId = input.agent_id.trim();
    const normalizedFiles = dedupeStrings((input.files || []).map(normalizeFilePath));
    const ttlMinutes = Math.min(Math.max(Number(input.ttl_minutes) || 15, 1), 240);
    const reason = (input.reason || "").trim();
    const now = nowIso();
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();

    const getExistingStmt = this.db.prepare(
      `SELECT l.file, l.agent_id, a.name AS agent_name, l.reason, l.expires_at, l.created_at
       FROM file_locks l LEFT JOIN agents a ON a.id = l.agent_id WHERE l.file = ?`
    );
    const upsertStmt = this.db.prepare(`
      INSERT INTO file_locks (file, agent_id, reason, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(file) DO UPDATE SET
        agent_id = excluded.agent_id,
        reason = excluded.reason,
        expires_at = excluded.expires_at,
        created_at = excluded.created_at
    `);

    const claimed: FileLockRecord[] = [];
    const conflicts: FileLockRecord[] = [];

    for (const file of normalizedFiles) {
      const existing = getExistingStmt.get(file) as Record<string, unknown> | undefined;
      if (existing && String(existing.agent_id) !== agentId) {
        conflicts.push({
          file: String(existing.file),
          agent_id: String(existing.agent_id),
          agent_name: existing.agent_name
            ? String(existing.agent_name)
            : String(existing.agent_id),
          reason: String(existing.reason ?? ""),
          expires_at: String(existing.expires_at),
          created_at: String(existing.created_at),
        });
        continue;
      }

      upsertStmt.run(file, agentId, reason, expiresAt, now);
      claimed.push({
        file,
        agent_id: agentId,
        reason,
        expires_at: expiresAt,
        created_at: now,
      });
    }

    const locks = this.listFileLocks();
    if (claimed.length > 0) {
      this.recordActivity(
        agentId,
        "file_locks.claimed",
        `${agentId} 锁定了 ${claimed.length} 个文件（${ttlMinutes} 分钟）`,
        { files: claimed.map((c) => c.file), ttl_minutes: ttlMinutes, reason }
      );
      this.emit("file_locks.updated", { locks });
    }

    return { claimed, conflicts, locks };
  }

  releaseFiles(agentId: string, files?: string[]): number {
    const cleanAgent = agentId.trim();
    if (!cleanAgent) return 0;
    const normalized = files ? dedupeStrings(files.map(normalizeFilePath)) : [];
    let removed = 0;

    if (normalized.length > 0) {
      const stmt = this.db.prepare("DELETE FROM file_locks WHERE file = ? AND agent_id = ?");
      for (const file of normalized) {
        const info = stmt.run(file, cleanAgent);
        removed += Number(info.changes);
      }
    } else {
      const info = this.db.prepare("DELETE FROM file_locks WHERE agent_id = ?").run(cleanAgent);
      removed = Number(info.changes);
    }

    if (removed > 0) {
      this.emit("file_locks.updated", { locks: this.listFileLocks() });
    }
    return removed;
  }

  getFileConflicts(): FileConflict[] {
    const activeAgents = this.listAgents({ includeOffline: false });
    const fileMap = new Map<string, AgentRecord[]>();
    for (const agent of activeAgents) {
      for (const file of agent.active_files) {
        const list = fileMap.get(file) ?? [];
        list.push(agent);
        fileMap.set(file, list);
      }
    }
    const conflicts: FileConflict[] = [];
    for (const [file, agents] of fileMap.entries()) {
      if (agents.length > 1) {
        conflicts.push({
          file,
          agents: agents.map((a) => ({
            id: a.id,
            name: a.name,
            model: a.model,
            tool: a.tool,
            status: a.status,
          })),
        });
      }
    }
    return conflicts;
  }

  // ==================== TASKS ====================

  private hydrateTask(row: Record<string, unknown>): TaskRecord {
    return {
      id: String(row.id),
      title: String(row.title),
      description: String(row.description),
      status: String(row.status) as TaskStatus,
      priority: String(row.priority) as TaskPriority,
      stage: String(row.stage || "核心开发"),
      depends_on: parseJsonArray<string>(row.depends_on),
      workspace: String(row.workspace),
      created_by: String(row.created_by),
      assignee: row.assignee ? String(row.assignee) : null,
      files: parseJsonArray<string>(row.files),
      result_summary: String(row.result_summary),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  createTaskOnce(key: string, input: Parameters<FusionStore["createTask"]>[0]): TaskRecord {
    if (!key) return this.createTask(input);
    if (key.length > 160) mapError(400, "请求编号过长");
    return this.atomic(() => {
      const request = JSON.stringify(input);
      const row = this.db.prepare("SELECT * FROM task_requests WHERE request_id=?").get(key);
      if (row) {
        const task = this.getTask(String(row.task_id));
        if (!task || row.request !== request) mapError(409, "请求编号已使用，请核对原任务");
        return task;
      }
      const task = this.createTask(input);
      this.db.prepare("INSERT INTO task_requests VALUES (?,?,?)").run(key, task.id, request);
      return task;
    });
  }

  createTask(input: {
    title: string;
    description?: string;
    priority?: TaskPriority;
    stage?: string;
    depends_on?: string[];
    workspace?: string;
    created_by?: string;
    assignee?: string | null;
    files?: string[];
    status?: TaskStatus;
  }): TaskRecord {
    const now = nowIso();
    const id = shortId("task");
    const status: TaskStatus = input.status ?? (input.assignee && !this.managed ? "in_progress" : "todo");
    const priority: TaskPriority = input.priority ?? "medium";
    const stages = this.getWorkflowStages();
    const stage = input.stage?.trim() || stages[0] || "核心开发";
    const dependsOn = dedupeStrings(input.depends_on).filter((d) => d !== id);
    const createdBy = input.created_by?.trim() || "human";
    const assignee = input.assignee?.trim() || null;
    const files = dedupeStrings(input.files?.map(normalizeFilePath));

    this.db
      .prepare(`
        INSERT INTO tasks (id, title, description, status, priority, stage, depends_on, workspace, created_by, assignee, files, result_summary, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
      `)
      .run(
        id,
        input.title.trim(),
        (input.description ?? "").trim(),
        status,
        priority,
        stage,
        JSON.stringify(dependsOn),
        (input.workspace ?? "").trim(),
        createdBy,
        assignee,
        JSON.stringify(files),
        now,
        now
      );

    const task = this.getTask(id)!;
    this.recordActivity(createdBy, "task.created", `创建任务「${task.title}」(${task.id})`, {
      task_id: task.id,
      assignee: task.assignee,
      priority: task.priority,
    });
    this.emit("task.updated", task);
    return task;
  }

  getTask(id: string): TaskRecord | null {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.hydrateTask(row) : null;
  }

  listTasks(filters?: { status?: TaskStatus; assignee?: string; workspace?: string }): TaskRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters?.status) {
      clauses.push("status = ?");
      params.push(filters.status);
    }
    if (filters?.assignee) {
      clauses.push("assignee = ?");
      params.push(filters.assignee);
    }
    if (filters?.workspace) {
      clauses.push("(workspace = '' OR workspace = ?)");
      params.push(filters.workspace);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM tasks ${where} ORDER BY updated_at DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.hydrateTask(r));
  }

  private hydrateLinkedNode(node: MindMapNode) {
    const task = node.task_id && this.getTask(node.task_id);
    if (!task) delete node.task_id;
    else Object.assign(node, {
      label: task.title, note: task.description || undefined, status: task.status,
      assignee: task.assignee || undefined, files: task.files.length ? task.files : undefined,
    });
  }

  private refreshLinkedNodes(ids: Set<string>, actor: string) {
    if (!this.db.prepare("SELECT 1 FROM settings WHERE key = 'mindmap_tree'").get()) return;
    const before = this.getMindMap();
    const next = structuredClone(before);
    for (const {node} of indexMap(next).values()) {
      if (!node.task_id || !ids.has(node.task_id)) continue;
      this.hydrateLinkedNode(node);
    }
    const normalized = this.normalizeMindMapNode(next);
    if (JSON.stringify(before) === JSON.stringify(normalized)) return;
    checkLocks(before, normalized, actor);
    this.persistMap(normalized, actor);
  }

  updateTask(
    id: string,
    patch: {
      title?: string;
      description?: string;
      status?: TaskStatus;
      priority?: TaskPriority;
      stage?: string;
      depends_on?: string[];
      assignee?: string | null;
      files?: string[];
      result_summary?: string;
      actor?: string;
    }
  ): TaskRecord | null {
    return this.atomic(() => {
      const updated = this.writeTask(id, patch);
      if (updated) this.refreshLinkedNodes(new Set([id]), patch.actor || updated.assignee || "human");
      return updated;
    });
  }

  private writeTask(id: string, patch: Parameters<FusionStore["updateTask"]>[1]): TaskRecord | null {
    const existing = this.getTask(id);
    if (!existing) return null;

    const now = nowIso();
    const title = patch.title !== undefined ? patch.title.trim() : existing.title;
    const description =
      patch.description !== undefined ? patch.description.trim() : existing.description;
    const status = patch.status ?? existing.status;
    const priority = patch.priority ?? existing.priority;
    const stage = patch.stage !== undefined ? (patch.stage.trim() || existing.stage) : existing.stage;
    const depends_on =
      patch.depends_on !== undefined
        ? dedupeStrings(patch.depends_on).filter((d) => d !== id)
        : existing.depends_on;
    const assignee = patch.assignee !== undefined ? patch.assignee : existing.assignee;
    const files =
      patch.files !== undefined
        ? dedupeStrings(patch.files.map(normalizeFilePath))
        : existing.files;
    const result_summary =
      patch.result_summary !== undefined
        ? patch.result_summary.trim()
        : existing.result_summary;

    this.db
      .prepare(`
        UPDATE tasks
        SET title = ?, description = ?, status = ?, priority = ?, stage = ?, depends_on = ?, assignee = ?,
            files = ?, result_summary = ?, updated_at = ?
        WHERE id = ?
      `)
      .run(
        title,
        description,
        status,
        priority,
        stage,
        JSON.stringify(depends_on),
        assignee,
        JSON.stringify(files),
        result_summary,
        now,
        id
      );

    const updated = this.getTask(id)!;
    const actor = patch.actor?.trim() || assignee || "human";
    const taskStatusZh: Record<string, string> = {
      todo: "待办",
      in_progress: "进行中",
      in_review: "待 Review",
      done: "已完成",
      blocked: "阻塞",
    };
    this.recordActivity(
      actor,
      "task.updated",
      `任务「${updated.title}」→ ${taskStatusZh[updated.status] || updated.status}${updated.assignee ? `（指派给 ${updated.assignee}）` : ""}`,
      { task_id: updated.id, status: updated.status, assignee: updated.assignee }
    );
    this.emit("task.updated", updated);
    return updated;
  }

  deleteTask(id: string, actor = "human"): boolean {
    return this.atomic(() => {
      const removed = this.removeTask(id, actor);
      if (removed) this.refreshLinkedNodes(new Set([id]), actor);
      return removed;
    });
  }

  private removeTask(id: string, actor: string): boolean {
    const existing = this.getTask(id);
    if (!existing) return false;
    const info = this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
    if (Number(info.changes) > 0) {
      // Remove dangling dependency references from downstream tasks
      const allTasks = this.listTasks();
      const updateDeps = this.db.prepare("UPDATE tasks SET depends_on = ? WHERE id = ?");
      for (const t of allTasks) {
        if (t.depends_on.includes(id)) {
          updateDeps.run(JSON.stringify(t.depends_on.filter((d) => d !== id)), t.id);
        }
      }
      this.recordActivity(actor, "task.deleted", `删除任务「${existing.title}」(${id})`, {
        task_id: id,
      });
      this.emit("task.deleted", { id });
      return true;
    }
    return false;
  }

  // ==================== MEMORIES ====================

  private hydrateMemory(row: Record<string, unknown>): MemoryRecord {
    return {
      id: String(row.id),
      namespace: String(row.namespace),
      key: String(row.key),
      title: String(row.title),
      content: String(row.content),
      tags: parseJsonArray<string>(row.tags),
      workspace: String(row.workspace),
      author_agent_id: String(row.author_agent_id),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  writeMemory(input: {
    namespace?: string;
    key: string;
    title?: string;
    content: string;
    tags?: string[];
    workspace?: string;
    author_agent_id?: string;
  }): MemoryRecord {
    const now = nowIso();
    const namespace = (input.namespace?.trim() || "general").toLowerCase();
    const key = input.key.trim();
    const workspace = (input.workspace ?? "").trim();
    const title = (input.title?.trim() || key).trim();
    const content = input.content.trim();
    const tags = dedupeStrings(input.tags);
    const author = input.author_agent_id?.trim() || "human";

    const existing = this.db
      .prepare("SELECT * FROM memories WHERE namespace = ? AND key = ? AND workspace = ?")
      .get(namespace, key, workspace) as Record<string, unknown> | undefined;

    let id: string;
    if (existing) {
      id = String(existing.id);
      this.db
        .prepare(`
          UPDATE memories
          SET title = ?, content = ?, tags = ?, author_agent_id = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(title, content, JSON.stringify(tags), author, now, id);
    } else {
      id = shortId("mem");
      this.db
        .prepare(`
          INSERT INTO memories (id, namespace, key, title, content, tags, workspace, author_agent_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(id, namespace, key, title, content, JSON.stringify(tags), workspace, author, now, now);
    }

    const memory = this.hydrateMemory(
      this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) as Record<string, unknown>
    );

    this.recordActivity(
      author,
      existing ? "memory.updated" : "memory.created",
      `${author} ${existing ? "更新" : "写入"}记忆 [${memory.namespace}/${memory.key}]：${memory.title}`,
      { memory_id: memory.id, namespace: memory.namespace, key: memory.key }
    );
    this.emit("memory.updated", memory);
    return memory;
  }

  searchMemories(options?: {
    query?: string;
    namespace?: string;
    workspace?: string;
    limit?: number;
  }): MemoryRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (options?.namespace) {
      clauses.push("namespace = ?");
      params.push(options.namespace.trim().toLowerCase());
    }
    if (options?.workspace) {
      clauses.push("(workspace = '' OR workspace = ?)");
      params.push(options.workspace.trim());
    }
    if (options?.query?.trim()) {
      const like = `%${options.query.trim()}%`;
      clauses.push("(title LIKE ? OR content LIKE ? OR key LIKE ? OR tags LIKE ? OR namespace LIKE ?)");
      params.push(like, like, like, like, like);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];
    return rows.map((r) => this.hydrateMemory(r));
  }

  deleteMemory(id: string, actor = "human"): boolean {
    const row = this.db.prepare("SELECT title, namespace, key FROM memories WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return false;
    const info = this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
    if (Number(info.changes) > 0) {
      this.recordActivity(
        actor,
        "memory.deleted",
        `删除记忆 [${String(row.namespace)}/${String(row.key)}]：${String(row.title)}`,
        { memory_id: id }
      );
      this.emit("memory.deleted", { id });
      return true;
    }
    return false;
  }

  // ==================== MESSAGES ====================

  private hydrateMessage(row: Record<string, unknown>): MessageRecord {
    return {
      id: String(row.id),
      from_agent_id: String(row.from_agent_id),
      to_agent_id: String(row.to_agent_id),
      kind: String(row.kind) as MessageKind,
      subject: String(row.subject),
      body: String(row.body),
      task_id: row.task_id ? String(row.task_id) : null,
      files: parseJsonArray<string>(row.files),
      read_by: parseJsonArray<string>(row.read_by),
      created_at: String(row.created_at),
    };
  }

  sendMessage(input: {
    from_agent_id: string;
    to_agent_id?: string;
    kind?: MessageKind;
    subject?: string;
    body: string;
    task_id?: string | null;
    files?: string[];
  }): MessageRecord {
    const now = nowIso();
    const id = shortId("msg");
    const from = input.from_agent_id.trim() || "human";
    const to = input.to_agent_id?.trim() || "*";
    const kind: MessageKind = input.kind ?? "info";
    const subject = (input.subject ?? "").trim();
    const body = input.body.trim();
    const taskId = input.task_id?.trim() || null;
    const files = dedupeStrings(input.files?.map(normalizeFilePath));
    const readBy = [from];

    this.db
      .prepare(`
        INSERT INTO messages (id, from_agent_id, to_agent_id, kind, subject, body, task_id, files, read_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(id, from, to, kind, subject, body, taskId, JSON.stringify(files), JSON.stringify(readBy), now);

    const message = this.hydrateMessage(
      this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as Record<string, unknown>
    );

    const targetLabel = to === "*" ? "全部模型" : to;
    this.recordActivity(
      from,
      "message.sent",
      `${from} → ${targetLabel} [${kind}]${subject ? `：${subject}` : ""}`,
      { message_id: message.id, to, kind, task_id: taskId }
    );
    this.emit("message.created", message);
    return message;
  }

  listMessages(options?: {
    agent_id?: string;
    unread_only?: boolean;
    limit?: number;
  }): MessageRecord[] {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 200);
    let rows: Record<string, unknown>[];

    if (options?.agent_id) {
      rows = this.db
        .prepare(`
          SELECT * FROM messages
          WHERE to_agent_id = '*' OR to_agent_id = ? OR from_agent_id = ?
          ORDER BY created_at DESC
          LIMIT ?
        `)
        .all(options.agent_id, options.agent_id, limit) as Record<string, unknown>[];
    } else {
      rows = this.db
        .prepare("SELECT * FROM messages ORDER BY created_at DESC LIMIT ?")
        .all(limit) as Record<string, unknown>[];
    }

    let messages = rows.map((r) => this.hydrateMessage(r));
    if (options?.agent_id && options?.unread_only) {
      const aid = options.agent_id;
      messages = messages.filter((m) => !m.read_by.includes(aid));
    }
    return messages;
  }

  ackMessages(agentId: string, messageIds: string[]): number {
    let updatedCount = 0;
    const selectStmt = this.db.prepare("SELECT read_by FROM messages WHERE id = ?");
    const updateStmt = this.db.prepare("UPDATE messages SET read_by = ? WHERE id = ?");

    for (const msgId of messageIds) {
      const row = selectStmt.get(msgId) as Record<string, unknown> | undefined;
      if (!row) continue;
      const readBy = parseJsonArray<string>(row.read_by);
      if (!readBy.includes(agentId)) {
        readBy.push(agentId);
        updateStmt.run(JSON.stringify(readBy), msgId);
        updatedCount++;
      }
    }

    if (updatedCount > 0) {
      this.emit("message.acked", { agent_id: agentId, message_ids: messageIds });
    }
    return updatedCount;
  }

  deleteMessage(id: string): boolean {
    const info = this.db.prepare("DELETE FROM messages WHERE id = ?").run(id);
    if (Number(info.changes) > 0) {
      this.emit("message.deleted", { id });
      return true;
    }
    return false;
  }

  cleanup(target: CleanupTarget, actor = "human"): number {
    let removed = 0;

    if (target === "offline_agents") {
      const offline = this.listAgents().filter((a) => a.status === "offline");
      const delStmt = this.db.prepare("DELETE FROM agents WHERE id = ?");
      for (const a of offline) {
        const info = delStmt.run(a.id);
        removed += Number(info.changes);
      }
      if (removed > 0) {
        this.recordActivity(actor, "agent.cleanup", `清理了 ${removed} 个离线模型`, {
          target,
          removed,
        });
      }
      this.emit("cleanup", { target, removed });
      return removed;
    }

    if (target === "done_tasks") {
      removed = this.atomic(() => {
        const ids = new Set(this.listTasks().filter(t => t.status === "done").map(t => t.id));
        const info = this.db.prepare("DELETE FROM tasks WHERE status = 'done'").run();
        this.refreshLinkedNodes(ids, actor);
        return Number(info.changes);
      });
      if (removed > 0) {
        this.recordActivity(actor, "task.cleanup", `清理了 ${removed} 个已完成任务`, {
          target,
          removed,
        });
      }
      this.emit("cleanup", { target, removed });
      return removed;
    }

    if (target === "messages") {
      const info = this.db.prepare("DELETE FROM messages").run();
      removed = Number(info.changes);
      if (removed > 0) {
        this.recordActivity(actor, "message.cleanup", `清空了 ${removed} 条消息`, {
          target,
          removed,
        });
      }
      this.emit("cleanup", { target, removed });
      return removed;
    }

    if (target === "activities") {
      const info = this.db.prepare("DELETE FROM activities").run();
      removed = Number(info.changes);
      this.emit("cleanup", { target, removed });
      return removed;
    }

    if (target === "all") {
      const tables = ["agents", "tasks", "memories", "messages", "activities", "file_locks", "token_usage"];
      for (const tbl of tables) {
        const exists = this.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(tbl);
        if (!exists) continue;
        const info = this.db.prepare(`DELETE FROM ${tbl}`).run();
        removed += Number(info.changes);
      }
      this.emit("cleanup", { target, removed });
      return removed;
    }

    return 0;
  }

  // ==================== TOKEN USAGE ====================

  recordTokenUsage(input: {
    agent_id: string;
    model?: string;
    input?: number;
    cache_write?: number;
    reasoning?: number;
    output?: number;
    cache_read?: number;
    created_at?: string;
  }): void {
    const clean = (v: unknown) =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
    const inp = clean(input.input);
    const cw = clean(input.cache_write);
    const reas = clean(input.reasoning);
    const out = clean(input.output);
    const cr = clean(input.cache_read);
    if (inp + cw + reas + out + cr === 0) return;
    const parsedTs = input.created_at ? Date.parse(input.created_at) : Number.NaN;
    const createdIso = Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : nowIso();
    const info = this.db
      .prepare(`
        INSERT INTO token_usage (
          agent_id, model, input_tokens, cache_write_tokens, reasoning_tokens,
          output_tokens, cache_read_tokens, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        input.agent_id,
        input.model || "",
        inp,
        cw,
        reas,
        out,
        cr,
        createdIso
      );
    // Prune oldest records periodically to keep token_usage bounded at 10,000 rows
    const rowId = Number(info.lastInsertRowid) || 0;
    if (rowId > 10_000 && rowId % 100 === 0) {
      this.db
        .prepare(
          "DELETE FROM token_usage WHERE id <= COALESCE((SELECT id FROM token_usage ORDER BY id DESC LIMIT 1 OFFSET 10000), 0)"
        )
        .run();
    }
    this.emit("usage.updated", { agent_id: input.agent_id });
  }

  getTokenUsageSummary(nowMs = Date.now()): {
    net_total: number;
    gross_total: number;
    calls: number;
    burn_rate_1h: number;
    burn_rate_24h: number;
    dimensions: {
      input: number;
      cache_write: number;
      reasoning: number;
      output: number;
      cache_read: number;
    };
    by_agent: Record<
      string,
      {
        net_total: number;
        cache_read: number;
        calls: number;
        burn_rate_1h: number;
        dimensions: {
          input: number;
          cache_write: number;
          reasoning: number;
          output: number;
          cache_read: number;
        };
      }
    >;
  } {
    const hasTable = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='token_usage'")
      .get();
    const emptyDims = () => ({ input: 0, cache_write: 0, reasoning: 0, output: 0, cache_read: 0 });
    if (!hasTable) {
      return {
        net_total: 0,
        gross_total: 0,
        calls: 0,
        burn_rate_1h: 0,
        burn_rate_24h: 0,
        dimensions: emptyDims(),
        by_agent: {},
      };
    }

    const hourAgoIso = new Date(nowMs - 3600_000).toISOString();
    const dayAgoIso = new Date(nowMs - 24 * 3600_000).toISOString();
    const aggRows = this.db
      .prepare(`
        SELECT
          agent_id,
          COUNT(*) AS calls,
          COALESCE(SUM(input_tokens), 0) AS input_sum,
          COALESCE(SUM(cache_write_tokens), 0) AS cw_sum,
          COALESCE(SUM(reasoning_tokens), 0) AS reas_sum,
          COALESCE(SUM(output_tokens), 0) AS out_sum,
          COALESCE(SUM(cache_read_tokens), 0) AS cr_sum,
          COALESCE(SUM(CASE WHEN created_at >= ? THEN (input_tokens + cache_write_tokens + reasoning_tokens + output_tokens) ELSE 0 END), 0) AS net_1h,
          COALESCE(SUM(CASE WHEN created_at >= ? THEN (input_tokens + cache_write_tokens + reasoning_tokens + output_tokens) ELSE 0 END), 0) AS net_24h
        FROM token_usage
        GROUP BY agent_id
      `)
      .all(hourAgoIso, dayAgoIso) as Array<Record<string, unknown>>;

    const dimensions = emptyDims();
    let totalCalls = 0;
    let net1h = 0;
    let net24h = 0;
    const by_agent: Record<
      string,
      {
        net_total: number;
        cache_read: number;
        calls: number;
        burn_rate_1h: number;
        dimensions: ReturnType<typeof emptyDims>;
      }
    > = {};

    for (const r of aggRows) {
      const aid = String(r.agent_id);
      const calls = Number(r.calls) || 0;
      const inp = Number(r.input_sum) || 0;
      const cw = Number(r.cw_sum) || 0;
      const reas = Number(r.reas_sum) || 0;
      const out = Number(r.out_sum) || 0;
      const cr = Number(r.cr_sum) || 0;
      const agentNet = inp + cw + reas + out;
      const agent1h = Number(r.net_1h) || 0;
      const agent24h = Number(r.net_24h) || 0;

      totalCalls += calls;
      dimensions.input += inp;
      dimensions.cache_write += cw;
      dimensions.reasoning += reas;
      dimensions.output += out;
      dimensions.cache_read += cr;
      net1h += agent1h;
      net24h += agent24h;

      by_agent[aid] = {
        net_total: agentNet,
        cache_read: cr,
        calls,
        burn_rate_1h: agent1h,
        dimensions: {
          input: inp,
          cache_write: cw,
          reasoning: reas,
          output: out,
          cache_read: cr,
        },
      };
    }

    const net_total =
      dimensions.input + dimensions.cache_write + dimensions.reasoning + dimensions.output;
    return {
      net_total,
      gross_total: net_total + dimensions.cache_read,
      calls: totalCalls,
      burn_rate_1h: net1h,
      burn_rate_24h: Math.round(net24h / 24),
      dimensions,
      by_agent,
    };
  }

  // ==================== ACTIVITIES & BRIEFING ====================

  listActivities(limit = 50): ActivityRecord[] {
    const clamped = Math.min(Math.max(limit, 1), 200);
    const rows = this.db
      .prepare("SELECT * FROM activities ORDER BY id DESC LIMIT ?")
      .all(clamped) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: Number(row.id),
      actor: String(row.actor),
      event_type: String(row.event_type),
      summary: String(row.summary),
      metadata: parseJsonObject(row.metadata),
      created_at: String(row.created_at),
    }));
  }

  getBriefing(agentId?: string, workspace?: string): AgentBriefing {
    const allAgents = this.listAgents({ workspace });
    const you = agentId ? allAgents.find((a) => a.id === agentId) ?? null : null;
    const otherAgents = agentId ? allAgents.filter((a) => a.id !== agentId) : allAgents;
    const conflicts = this.getFileConflicts();
    const fileLocks = this.listFileLocks();
    const unreadMessages = agentId
      ? this.listMessages({ agent_id: agentId, unread_only: true, limit: 25 })
      : this.listMessages({ limit: 20 });
    const activeTasks = this.listTasks({ workspace }).filter((t) => t.status !== "done").slice(0, 30);
    const recentMemories = this.searchMemories({ workspace, limit: 15 });
    const recentActivities = this.listActivities(20);

    return {
      server_time: nowIso(),
      you,
      other_agents: otherAgents,
      file_conflicts: conflicts,
      file_locks: fileLocks,
      unread_messages: unreadMessages,
      active_tasks: activeTasks,
      recent_memories: recentMemories,
      recent_activities: recentActivities,
    };
  }

  getSnapshot(workspace?: string): FusionSnapshot {
    const agents = this.listAgents();
    const workspaces = new Set<string>();
    if (workspace !== undefined) {
      if (workspace) workspaces.add(workspace);
    } else {
      for (const a of agents) {
        if (a.workspace) workspaces.add(a.workspace);
      }
      workspaces.add(process.cwd());
    }

    const workspaces_git: Record<string, WorkspaceGitInfo> = {};
    for (const ws of workspaces) {
      const info = inspectWorkspaceGit(ws);
      if (info) {
        workspaces_git[ws] = info;
      }
    }

    return {
      agents,
      api_models: this.listApiModels(),
      conflicts: this.getFileConflicts(),
      file_locks: this.listFileLocks(),
      tasks: this.listTasks(),
      memories: this.searchMemories({ limit: 100 }),
      messages: this.listMessages({ limit: 100 }),
      activities: this.listActivities(80),
      workflow_stages: this.getWorkflowStages(),
      workspaces_git,
      server_time: nowIso(),
    };
  }

  // ==================== API MODELS ====================

  private migratePlaintextApiKeys(): void {
    if (!this.keychain?.isAvailable()) return;
    const rows = this.db
      .prepare(
        "SELECT id, api_key FROM api_models WHERE api_key != '' AND api_key NOT LIKE 'env:%' AND api_key NOT LIKE 'keychain:%'"
      )
      .all() as Array<{ id: string; api_key: string }>;
    const updateStmt = this.db.prepare("UPDATE api_models SET api_key = ? WHERE id = ?");
    for (const row of rows) {
      const id = String(row.id);
      const rawKey = String(row.api_key).trim();
      if (!rawKey) continue;
      try {
        this.keychain.set(id, rawKey);
        updateStmt.run(toKeychainRef(id), id);
      } catch {
        // Leave untouched if Keychain is locked or unavailable
      }
    }
  }

  private hydrateApiModelSecret(row: Record<string, unknown>): ApiModelSecret {
    const rawKey = String(row.api_key ?? "");
    return {
      id: String(row.id),
      name: String(row.name),
      provider: String(row.provider || "deepseek"),
      base_url: String(row.base_url),
      model: String(row.model),
      role: String(row.role ?? ""),
      system_prompt: String(row.system_prompt ?? ""),
      api_key_masked: maskApiKey(rawKey),
      has_api_key: rawKey.trim().length > 0,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      api_key: rawKey,
    };
  }

  private toPublicApiModel(secret: ApiModelSecret): ApiModelPublic {
    const { api_key: _omitted, ...pub } = secret;
    return pub;
  }

  upsertApiModel(input: {
    id?: string;
    name: string;
    provider?: string;
    base_url: string;
    model: string;
    api_key?: string;
    role?: string;
    system_prompt?: string;
  }): ApiModelPublic {
    const now = nowIso();
    const rawId =
      input.id?.trim() ||
      `api-${input.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")}`;
    const id = rawId.replace(/^-+|-+$/g, "").slice(0, 64) || shortId("api");
    const existing = this.getApiModelSecret(id);

    const name = input.name.trim();
    const provider = (input.provider?.trim() || existing?.provider || "deepseek").toLowerCase();
    const base_url = input.base_url.trim().replace(/\/+$/, "");
    const model = input.model.trim();
    const role = input.role !== undefined ? input.role.trim() : existing?.role ?? "";
    const system_prompt =
      input.system_prompt !== undefined
        ? input.system_prompt.trim()
        : existing?.system_prompt ?? "";
    const incomingKey = input.api_key !== undefined ? input.api_key.trim() : "";
    let api_key = existing?.api_key || "";
    if (incomingKey) {
      if (this.managed && isKeychainRef(incomingKey)) mapError(400,"请使用本项目独立的密钥");
      if (incomingKey.startsWith("env:") || isKeychainRef(incomingKey)) {
        api_key = incomingKey;
      } else if (this.keychain?.isAvailable()) {
        try {
          const account = this.managed ? basename(this.dbPath) + "/" + id : id;
          this.keychain.set(account, incomingKey);
          api_key = toKeychainRef(account);
        } catch {
          throw new Error(
            "无法写入 macOS 钥匙串，请解锁钥匙串或改用 env:DEEPSEEK_API_KEY 环境变量"
          );
        }
      } else {
        api_key = incomingKey;
      }
    }

    if (existing) {
      this.db
        .prepare(`
          UPDATE api_models
          SET name = ?, provider = ?, base_url = ?, model = ?, api_key = ?,
              role = ?, system_prompt = ?, updated_at = ?
          WHERE id = ?
        `)
        .run(name, provider, base_url, model, api_key, role, system_prompt, now, id);
    } else {
      this.db
        .prepare(`
          INSERT INTO api_models (id, name, provider, base_url, model, api_key, role, system_prompt, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(id, name, provider, base_url, model, api_key, role, system_prompt, now, now);
    }

    this.upsertAgent({
      id,
      name,
      model,
      tool: `${provider}-api`,
      role,
      status: "idle",
      current_summary: `API 模型已接入 (${model})`,
    });

    const saved = this.toPublicApiModel(this.getApiModelSecret(id)!);
    this.emit("api_model.updated", saved);
    return saved;
  }

  listApiModels(): ApiModelPublic[] {
    const rows = this.db
      .prepare("SELECT * FROM api_models ORDER BY updated_at DESC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.toPublicApiModel(this.hydrateApiModelSecret(r)));
  }

  getApiModelSecret(id: string): ApiModelSecret | null {
    const row = this.db.prepare("SELECT * FROM api_models WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.hydrateApiModelSecret(row) : null;
  }

  deleteApiModel(id: string): boolean {
    const existing = this.getApiModelSecret(id);
    const info = this.db.prepare("DELETE FROM api_models WHERE id = ?").run(id);
    if (Number(info.changes) > 0) {
      if (existing && isKeychainRef(existing.api_key) && this.keychain?.isAvailable()) {
        const account = parseKeychainAccount(existing.api_key);
        if (account) this.keychain.delete(account);
      }
      this.removeAgent(id);
      this.emit("api_model.deleted", { id });
      return true;
    }
    return false;
  }
}
