import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { Projects, type Project } from "./projects.ts";
import { Management } from "./management.ts";
import { FusionStore } from "./store.ts";

type Room = {
  store: FusionStore;
  management: Management;
  clients: Set<ServerResponse>;

};

export function rejectRequest(message: string, statusCode = 403): never {
  throw Object.assign(new Error(message), { statusCode });
}

/** Each managed project owns a separate SQLite store, event stream and approval ledger. */
export class Portfolio {
  projects: Projects;
  private rooms = new Map<string, Room>();

  constructor(dbPath: string, discoveryRoot?: string) {
    this.projects = new Projects(dbPath, discoveryRoot);
  }

  room(id: string): Room {
    let room = this.rooms.get(id);
    if (!room) {
      const path = this.projects.dbPathFor(id);
      let isStrict = () => false;
      const store = new FusionStore(path, {managed:true, strict: () => isStrict()});
      const management = new Management(path, store);
      isStrict = () => management.strictWorkflow();
      room = { store, management, clients: new Set() };
      this.rooms.set(id, room);
      store.subscribe(event => this.publish(id, event));
    }
    return room;
  }

  private signals = new Map<string,{revision:string; watchers:Set<() => void>}>();
  private signal(id:string) {
    if (!this.projects.get(id)) rejectRequest("项目不存在",404);
    let signal = this.signals.get(id);
    if (!signal) {
      signal = {revision:randomUUID(), watchers:new Set()};
      this.signals.set(id,signal);
    }
    return signal;
  }

  async watch(id:string, after:string|null) {
    const room = this.signal(id);
    if (after === room.revision) {
      if (room.watchers.size >= 50) rejectRequest("等待中的客户端过多",429);
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timeout);
          room.watchers.delete(finish);
          resolve();
        };
        const timeout = setTimeout(finish,15000);
        room.watchers.add(finish);
      });
    }
    return room.revision;
  }

  publish(id: string, event: unknown) {
    const signal = this.signals.get(id);
    if (signal) {
      signal.revision = randomUUID();
      for (const finish of signal.watchers) finish();
    }
    const room = this.rooms.get(id);
    if (!room) return;
    for (const client of room.clients) {
      if (client.destroyed) room.clients.delete(client);
      else client.write("event: update\ndata: " + JSON.stringify(event) + "\n\n");
    }
  }

  private read<T>(id:string, fn:(room?:Pick<Room,"store"|"management">)=>T):T {
    const path = this.projects.dbPathFor(id);
    if (path === ":memory:") return fn(this.rooms.get(id));
    if (!existsSync(path)) return fn();
    const store = new FusionStore(path,{observing:true,managed:true});
    try {
      return fn({store, management:new Management(path,store,true)});
    } finally { store.close(); }
  }

  observe(id:string, view:string, taskId="") {
    const p = this.projects.get(id);
    if (!p) rejectRequest("项目不存在",404);
    return this.read<unknown>(id,room=>{
      const level = p.paused || p.archived ? 0 : p.level;
      switch (view) {
        case "trace":
          if (!taskId || !room) rejectRequest("需要有效任务编号",404);
          return room.store.taskTrace(taskId);
        case "overview": return room?.management.state(level) ??
          {level,initialized:false,queue:[],agents:[],audit:[]};
        case "briefing": return room?.store.getBriefing(undefined,p.path) ??
          {initialized:false,active_tasks:[],other_agents:[],unread_messages:[],file_locks:[],file_conflicts:[],recent_memories:[],recent_activities:[]};
        case "mindmap": return room ? {tree:room.store.getMindMap(true),version:room.store.getMindMapVersion()} :
          {initialized:false,tree:null,version:0};
        default: rejectRequest("未知监管视图",404);
      }
    });
  }

  summary() {
    return this.projects.list().map(project => this.read(project.id,room=>{
      const tasks = room?.store.listTasks() ?? [];
      const conflictList = room?.store.getFileConflicts() ?? [];
      const usageSummary = room?.store.getTokenUsageSummary();
      return {
        ...project, initialized:!!room, resources:room?.management.resources() ?? [],
        pendingApprovals: room?.management.pendingApprovals(tasks) ?? [],
        conflictFiles: conflictList.map(c => ({ file: c.file, agents: c.agents.map(a => a.name) })),
        usage: usageSummary
          ? {
              net_total: usageSummary.net_total,
              burn_rate_1h: usageSummary.burn_rate_1h,
              burn_rate_24h: usageSummary.burn_rate_24h,
              cache_read: usageSummary.dimensions.cache_read,
              dimensions: usageSummary.dimensions,
            }
          : {
              net_total: 0,
              burn_rate_1h: 0,
              burn_rate_24h: 0,
              cache_read: 0,
              dimensions: { input: 0, cache_write: 0, reasoning: 0, output: 0, cache_read: 0 },
            },
        completed: tasks.filter(t => t.status === "done").length,
        total: tasks.length,
        openTasks: tasks.filter(t => t.status !== "done").length,
        blocked: tasks.filter(t => t.status === "blocked").length,
        online: room?.store.listAgents({includeOffline:false}).length ?? 0,
        conflicts: conflictList.length,
        review: tasks.filter(t => t.status === "in_review").length,
      };
    }));
  }

  knownAgentWorkspaces(): string[] {
    const out: string[] = [];
    for (const project of this.projects.list()) {
      this.read(project.id, room => {
        if (!room) return;
        for (const a of room.store.listAgents()) {
          if (a.workspace) out.push(a.workspace);
        }
      });
    }
    return out;
  }

  heartbeat() {
    for (const room of this.rooms.values()) {
      for (const client of room.clients) client.write(": ping\n\n");
    }
  }

  close() {
    for (const room of this.rooms.values()) {
      for (const client of room.clients) client.end();

      room.management.close();
      room.store.close();
    }
    for (const signal of this.signals.values()) for (const finish of signal.watchers) finish();
    this.projects.close();
  }
}

export function authorizeWrite(
  project: Project, room: Room, method: string, path: string, body: Record<string,unknown>, owner: boolean
) {
  if (project.paused || project.archived) rejectRequest("项目已暂停或归档，不能继续写入");
  if (project.level === 1) rejectRequest("项目处于 L1 观察模式，仅可读取");
  if (path === "/api/cleanup" || (method === "DELETE" && path.startsWith("/api/messages/"))) {
    rejectRequest("受管项目保留协作与审计记录");
  }
  if (!owner && (method === "DELETE" || path === "/api/workflow/stages" ||
      (path.startsWith("/api/api-models") && !path.endsWith("/run")))) {
    rejectRequest("需要管理界面确认");
  }
  if (project.level === 2) {
    const match = path.match(/^\/api\/tasks\/([^/]+)$/);
    const proposal = method === "POST" && path === "/api/tasks" &&
      (!body.status || body.status === "todo") && !body.auto_dispatch && !body.assignee;
    const reporting = path.startsWith("/api/agents") || path.startsWith("/api/messages") || path === "/api/usage";
    const approvedUpdate = match && method === "PATCH" && room.management.approved(decodeURIComponent(match[1])) &&
      Object.keys(body).every(k => ["status","actor","result_summary"].includes(k));
    if (!proposal && !reporting && !approvedUpdate) rejectRequest("L2 请先提交未指派的待办，通过审批后在调度中心执行");
  }
  if ((path === "/api/tasks" || path.startsWith("/api/tasks/")) && body.auto_dispatch) {
    rejectRequest("受管项目请在调度中心派单，付费调用须单独发起");
  }
  if (room.management.strictWorkflow() && (path === "/api/tasks" || path.startsWith("/api/tasks/"))) {
    const existing = method === "PATCH" ? room.store.getTask(decodeURIComponent(path.slice(11))) : null;
    const deps = Array.isArray(body.depends_on) ? body.depends_on.map(String) : existing?.depends_on ?? [];
    const status = body.status ?? existing?.status;
    if (["in_progress","in_review","done"].includes(String(status))) {
      if (deps.some(id => room.store.getTask(id)?.status !== "done")) rejectRequest("上游任务尚未完成",409);
    }
    if (status === "done" && existing?.status !== "done") rejectRequest("请从调度中心提交独立审查后完成任务",409);
  }
}
