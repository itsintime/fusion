import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import type { FusionStore } from "./store.ts";
import type { TaskRecord, AgentRecord } from "./types.ts";

const defaults = {
  paid: false, daily: 0, monthly: 0, per_call: 0, minimum: 0,
  start: "23:00", end: "08:00", p0: false, morning: "09:00", evening: "18:00", weekly: "20:00",
  notify: true, digest: true, strict_workflow: false,
};
type Preferences = typeof defaults;
const local = (d = new Date()) => new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 16);
export function notificationWindow(p: Pick<Preferences, "start"|"end"|"p0"|"morning"|"evening"|"weekly">, now = new Date()) {
  const time = local(now), hhmm = time.slice(11);
  const quiet = p.start > p.end ? hhmm >= p.start || hhmm < p.end : hhmm >= p.start && hhmm < p.end;
  const slots = [0, 1].flatMap(offset => {
    const date = local(new Date(now.getTime() - offset * 86400000)).slice(0, 10);
    const times = [p.morning, p.evening];
    if (!new Date(date).getUTCDay()) times.push(p.weekly);
    return times.map(t => date + "T" + t);
  });
  return { quiet, urgent: !quiet || p.p0, digest: slots.filter(t => t <= time).sort().at(-1)! };
}

function scope(t: TaskRecord) {
  return createHash("sha256").update(JSON.stringify([
    t.id, t.workspace, t.title, t.description, t.stage, t.files, t.depends_on, t.priority,
  ])).digest("hex");
}

function amount(value: unknown, max = 1000000) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max)
    throw new Error("数值超出范围");
  return value;
}

const profileKey = (a: AgentRecord) => JSON.stringify([a.id, a.model, a.tool]);
const weights = { urgent: 100, high: 75, medium: 50, low: 25 };
const initialProfile = { initial: 60, manual: null as number|null, locked: false, quota: null as number|null };
type Profile = typeof initialProfile;

export class Management {
  private db: DatabaseSync;
  private store: FusionStore;
  private unsubscribe: () => void;

  constructor(dbPath: string, store: FusionStore, observing = false) {
    this.store = store;
    if (observing) {
      this.db = store.observationConnection();
      this.unsubscribe = () => {};
      return;
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS management_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS management_approvals (
        task TEXT PRIMARY KEY, scope TEXT NOT NULL, state TEXT NOT NULL, note TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS management_log (
        id INTEGER PRIMARY KEY, created TEXT NOT NULL, priority INTEGER NOT NULL, action TEXT NOT NULL,
        task TEXT, agent TEXT, detail TEXT NOT NULL, profile TEXT, score INTEGER);
      CREATE INDEX IF NOT EXISTS management_scores ON management_log(profile,score);
      CREATE TABLE IF NOT EXISTS management_cost (day TEXT NOT NULL, units INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS management_cost_day ON management_cost(day);
    `);
    let conflicts = new Set(store.getFileConflicts().map(c => c.file));
    const previous = new Map(store.listTasks().map(t => [t.id, t.status]));
    this.unsubscribe = store.subscribe(({ type, payload }) => {
      if (type === "agent.updated" || type === "agent.removed") {
        const next = new Set(store.getFileConflicts().map(c => c.file));
        for (const file of next) if (!conflicts.has(file)) this.log("conflict", 0, null, null, file);
        for (const file of conflicts) if (!next.has(file)) this.log("resolved", 3, null, null, file);
        conflicts = next;
      }
      if (type === "task.deleted") {
        previous.delete((payload as TaskRecord).id);
        this.db.prepare("DELETE FROM management_approvals WHERE task=?").run((payload as TaskRecord).id);
      }
      if (type !== "task.updated") return;
      const task = payload as TaskRecord;
      const changed = previous.get(task.id) !== task.status;
      previous.set(task.id, task.status);
      if (changed && ["blocked", "in_review", "done"].includes(task.status))
        this.log(task.status, task.status === "blocked" ? 1 : 2, task.id, task.assignee, task.title);
      if (task.status === "done") this.db.prepare("DELETE FROM management_approvals WHERE task=?").run(task.id);
      else this.db.prepare("DELETE FROM management_approvals WHERE task=? AND scope<>?").run(task.id, scope(task));
    });
  }

  close() { this.unsubscribe(); this.db.close(); }

  private config<T>(key: string, base: T): T {
    const row = this.db.prepare("SELECT value FROM management_config WHERE key=?").get(key);
    return row ? { ...base, ...JSON.parse(String(row.value)) } : base;
  }

  private save(key: string, value: unknown) {
    this.db.prepare("INSERT OR REPLACE INTO management_config VALUES (?,?)").run(key, JSON.stringify(value));
  }

  private log(action: string, priority: number, task: string|null = null, agent: string|null = null,
              detail = "", profile: string|null = null, score: number|null = null) {
    this.db.prepare(`INSERT INTO management_log(created,priority,action,task,agent,detail,profile,score)
      VALUES(?,?,?,?,?,?,?,?)`).run(local(), priority, action, task, agent, detail, profile, score);
  }

  private spending() {
    const day = local().slice(0, 10);
    const row = this.db.prepare(`SELECT sum(CASE WHEN day=? THEN units ELSE 0 END) AS today,
      sum(units) AS month FROM management_cost WHERE day BETWEEN ? AND ?`).get(day, day.slice(0, 7) + "-01", day)!;
    return { today: Number(row.today) / 10000, month: Number(row.month) / 10000 };
  }

  // Charge the entire configured estimate. No vendor-specific prices are assumed.
  reserveCall() {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const p = this.config("prefs", defaults);
      if (!p.paid) throw new Error("项目付费调用已关闭");
      const { today, month } = this.spending();
      const units = Math.ceil(p.per_call * 10000);
      if (units <= 0 || Math.round(today * 10000) + units > Math.round(p.daily * 10000) ||
          Math.round(month * 10000) + units > Math.round(p.monthly * 10000))
        throw new Error("项目预算不足，请先审批调整额度");
      this.db.prepare("INSERT INTO management_cost VALUES (?,?)").run(local().slice(0,10), units);
      const warn = (today < p.daily * .8 && today + p.per_call >= p.daily * .8) ||
        (month < p.monthly * .8 && month + p.per_call >= p.monthly * .8);
      this.log(warn ? "budget_warning" : "reserve", warn ? 1 : 3, null, null, String(units / 10000));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  approved(taskId: string) {
    const t = this.store.getTask(taskId);
    return !!t && t.status !== "done" && !!this.db.prepare(
      "SELECT 1 FROM management_approvals WHERE task=? AND scope=? AND state='approve'"
    ).get(taskId, scope(t));
  }

  strictWorkflow(): boolean {
    return this.config("prefs", defaults).strict_workflow === true;
  }

  revokeApprovals() {
    this.db.exec("DELETE FROM management_approvals");
    this.log("revoke", 1);
  }

  private candidates(tasks: TaskRecord[]) {
    return this.store.listAgents().map(a => {
      const key = profileKey(a);
      const p = this.config(key, initialProfile);
      const row = this.db.prepare("SELECT avg(score) actual,count(score) samples FROM management_log WHERE profile=?").get(key)!;
      const actual = row.actual === null ? null : Number(row.actual);
      const score = p.locked && p.manual !== null ? p.manual :
        (2 * p.initial + 5 * (actual ?? 0) + 3 * (p.manual ?? 0)) /
        (2 + (actual === null ? 0 : 5) + (p.manual === null ? 0 : 3));
      const assigned = tasks.filter(t => t.assignee === a.id);
      const busy = assigned.filter(t => ["todo", "in_progress"].includes(t.status)).map(t => t.id);
      const familiarity = Math.min(100, 20 * assigned.filter(t => t.status === "done").length);
      return { id: a.id, name: a.name, model: a.model, tool: a.tool, status: a.status, workspace: a.workspace,
        role: a.role, git_branch: a.git_branch, git_dirty_count: a.git_dirty_count, last_heartbeat: a.last_heartbeat,
        current_summary: a.current_summary,
        ...p, actual, score: Math.round(score * 10) / 10, samples: Number(row.samples), busy, familiarity };
    });
  }

  resources() {
    return this.candidates(this.store.listTasks()).map(a => ({
      id:a.id, name:a.name, model:a.model, tool:a.tool, status:a.status,
      role:a.role, git_branch:a.git_branch, git_dirty_count:a.git_dirty_count, last_heartbeat:a.last_heartbeat,
      workspace:a.workspace, current_summary:a.current_summary,
      active:a.busy.length, quota:a.quota, score:a.score,
    }));
  }

  pendingApprovals(tasks: TaskRecord[] = this.store.listTasks()) {
    const approvals = new Map(this.db.prepare("SELECT * FROM management_approvals").all().map(r => [String(r.task), r]));
    const list: Array<{
      task_id: string;
      title: string;
      priority: string;
      stage: string;
      scope: string;
      state: string;
      note: string;
    }> = [];
    for (const t of tasks) {
      if (t.status === "done") continue;
      const app = approvals.get(t.id);
      if (!app) continue;
      const currentScope = scope(t);
      const st = String(app.state || "");
      if (app.scope === currentScope && (st === "request" || st === "defer")) {
        list.push({
          task_id: t.id,
          title: t.title,
          priority: t.priority,
          stage: t.stage,
          scope: currentScope,
          state: st,
          note: String(app.note || ""),
        });
      }
    }
    return list;
  }

  state(level: number) {
    const prefs = this.config("prefs", defaults);
    const tasks = this.store.listTasks();
    const agents = this.candidates(tasks);
    const approvals = new Map(this.db.prepare("SELECT * FROM management_approvals").all().map(r => [r.task, r]));
    const locks = this.store.listFileLocks();
    const byId = new Map(tasks.map(t => [t.id, t]));
    const queue = tasks.filter(t => t.status !== "done").map(t => {
      const approval = approvals.get(t.id);
      const dependencies = t.depends_on.filter(id => byId.get(id)?.status !== "done");
      const ranked = agents.filter(a => a.status !== "offline" && a.status !== "blocked" &&
        a.quota !== 0 && a.score >= prefs.minimum && !a.busy.some(id => id !== t.id) &&
        (!t.workspace || !a.workspace || t.workspace === a.workspace) &&
        !locks.some(l => l.agent_id !== a.id && t.files.includes(l.file)))
        .map(a => ({ id: a.id, rank: Math.round(0.35 * weights[t.priority] + (a.status === "idle" ? 25 : 0)
          + .2 * (a.quota ?? 0) + .15 * a.score + .05 * a.familiarity) }))
        .sort((a, b) => b.rank - a.rank);
      return { ...t, approval: approval?.scope === scope(t) ? approval : null, dependencies, ranked };
    }).sort((a, b) => weights[b.priority] - weights[a.priority]);
    return { level, prefs, queue, agents, spending: this.spending(), window: notificationWindow(prefs),
      audit: this.db.prepare("SELECT * FROM management_log ORDER BY id DESC LIMIT 150").all() };
  }

  private settings(body: Record<string,unknown>) {
    const p = this.config("prefs", { ...defaults });
    for (const key of ["paid","notify","digest","p0","strict_workflow"] as const) {
      if (key in body) {
        if (typeof body[key] !== "boolean") throw new Error("开关值无效");
        p[key] = body[key];
      }
    }
    for (const key of ["start","end","morning","evening","weekly"] as const) {
      if (key in body) {
        if (typeof body[key] !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(body[key])) throw new Error("时间无效");
        p[key] = body[key];
      }
    }
    for (const key of ["daily","monthly","per_call","minimum"] as const)
      if (key in body) p[key] = amount(body[key], key === "minimum" ? 100 : 1000000);
    if (p.paid && (p.per_call < .0001 || p.per_call > Math.min(p.daily,p.monthly))) throw new Error("请设置有效的单次、日、月预算");
    const old = this.config("prefs", defaults);
    if (p.paid !== old.paid || p.daily !== old.daily || p.monthly !== old.monthly || p.per_call !== old.per_call)
      this.revokeApprovals();
    this.save("prefs", p);
    this.log("settings", 3, null, null, JSON.stringify(p));
  }

  async handle(method: string, path: string, body: Record<string,unknown>, level: number): Promise<unknown> {
    if (method === "GET" && path === "/api/management/state") return this.state(level);
    if (method !== "POST" || !path.startsWith("/api/management/")) throw new Error("管理操作无效");
    const actor = typeof body.actor === "string" ? body.actor : "human";
    const action = path.slice("/api/management/".length);
    const note = typeof body.note === "string" ? body.note.trim().slice(0, 2000) : "";
    const agent = typeof body.agent_id === "string" ? this.store.getAgent(body.agent_id) : null;
    if (action === "settings") this.settings(body);
    else if (action === "rating") {
      if (!agent) throw new Error("模型不存在");
      const key = profileKey(agent);
      const profile: Profile = this.config(key, { ...initialProfile });
      for (const k of ["initial","manual","quota"] as const) {
        if (!(k in body)) continue;
        if (k !== "initial" && body[k] === null) profile[k] = null;
        else profile[k] = amount(body[k],100);
      }
      if ("locked" in body) profile.locked = body.locked === true;
      if (profile.manual === null) profile.locked = false;
      this.save(key, profile);
      this.log(action, 3, null, agent.id, JSON.stringify(profile), key);
    } else {
      const task = typeof body.task_id === "string" ? this.store.getTask(body.task_id) : null;
      if (!task || task.status === "done") throw new Error("任务不存在或已完成");
      const id = task.id;
      const approval = this.db.prepare("SELECT * FROM management_approvals WHERE task=?").get(id);
      if (["request","approve","reject","defer"].includes(action)) {
        if (action === "request" && level < 2) throw new Error("项目处于 L1 观察或已暂停");
        if (action === "request" && approval?.scope === scope(task) && approval.state !== "reject")
          throw new Error("此范围已提交，请勿重复申请");
        if (action !== "request" && body.scope !== undefined && body.scope !== approval?.scope)
          throw new Error("任务范围已更新，请刷新后重试");
        if (action !== "request" && (level < 2 && action === "approve" || !approval ||
          approval.scope !== scope(task) || !["request","defer"].includes(String(approval.state))))
          throw new Error("审批已失效或权限不足，请重新申请");
        this.db.prepare("INSERT OR REPLACE INTO management_approvals VALUES(?,?,?,?)")
          .run(id, scope(task), action, action === "request" ? note : String(approval?.note));
        this.log(action, action === "request" ? 1 : 3, id, null, note || task.title);
      } else {
        if (level < 2) throw new Error("项目处于 L1 观察或已暂停");
        if ((level === 2 || approval) && !this.approved(id)) throw new Error("需要有效的任务审批");
        if (task.depends_on.some(dep => this.store.getTask(dep)?.status !== "done")) throw new Error("上游依赖尚未完成");
        if (!agent || agent.status === "offline" || agent.status === "blocked" ||
            (task.workspace && agent.workspace && task.workspace !== agent.workspace)) throw new Error("模型不可用");
        if (action === "dispatch" || action === "claim") {
          if (task.status !== "todo" || (task.assignee && task.assignee !== agent.id)) throw new Error("任务已有负责人或已开始");
          if (task.assignee && action === "dispatch") throw new Error("已派单，请等待接单");
          if (this.store.listFileLocks().some(l => l.agent_id !== agent.id && task.files.includes(l.file))) throw new Error("文件已被其他模型锁定");
          const candidate = this.candidates(this.store.listTasks()).find(a => a.id === agent.id)!;
          if (candidate.busy.some(other => other !== id) || candidate.quota === 0 || candidate.score < this.config("prefs", defaults).minimum)
            throw new Error("模型负载、额度或能力不满足要求");
          this.store.updateTask(id, { assignee: agent.id, status: action === "claim" ? "in_progress" : "todo", actor });
          if (action === "dispatch") this.store.sendMessage({ from_agent_id: actor, to_agent_id: agent.id,
            task_id: id, kind: "handoff", subject: task.title, body: "请确认接单后开始工作。", files: task.files });
        } else if (action === "submit") {
          if (task.status !== "in_progress" || agent.id !== task.assignee || !note) throw new Error("请由执行者提交验收证据");
          this.store.updateTask(id, { status: "in_review", result_summary: note, actor });
        } else if (action === "review") {
          if (task.status !== "in_review" || !task.assignee || agent.id === task.assignee || !note ||
            (body.decision !== "pass" && body.decision !== "return")) throw new Error("请指定独立审查者和审查意见");
          const pass = body.decision === "pass";
          const owner = this.store.getAgent(task.assignee);
          this.store.updateTask(id, { status: pass ? "done" : "in_progress", actor });
          this.store.sendMessage({ from_agent_id: actor, to_agent_id: task.assignee, task_id: id,
            subject: pass ? "审查通过" : "退回修改", body: note });
          this.log(pass ? "pass" : "return", 3, id, agent.id, note, owner ? profileKey(owner) : null, pass ? 100 : 0);
          return { ok: true };
        } else throw new Error("管理操作无效");
        this.log(action, 3, id, agent.id, note || task.title);
      }
    }
    return { ok: true };
  }
}
