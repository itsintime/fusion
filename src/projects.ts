import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface Project {
  id: string;
  name: string;
  path: string;
  level: number;
  priority: string;
  paused: boolean;
  archived: boolean;
}

type Directory = Pick<Project, "name" | "path">;

const markers = new Set([
  ".git", "package.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "go.mod",
  "pom.xml", "build.gradle", "build.gradle.kts", "Package.swift", "CMakeLists.txt",
  "composer.json", "Gemfile", "pubspec.yaml", "Makefile", "index.html", "AGENTS.md",
]);
const excluded = new Set(["node_modules", "target", "vendor", "dist", "build", "__pycache__"]);

export function normalizeWorkspacePath(raw: unknown): string {
  if (typeof raw !== "string" || /[\x00-\x1f]/.test(raw)) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const expanded =
    trimmed === "~"
      ? homedir()
      : trimmed.startsWith("~/")
      ? join(homedir(), trimmed.slice(2))
      : trimmed;
  if (!isAbsolute(expanded)) return "";
  let probe = normalize(expanded).replace(/\/+$/, "") || "/";
  const tail: string[] = [];
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    tail.unshift(basename(probe));
    probe = parent;
  }
  let basePath = probe;
  if (existsSync(probe)) {
    try {
      basePath = realpathSync(probe);
    } catch {
      basePath = probe;
    }
  }
  const combined = tail.length ? join(basePath, ...tail) : basePath;
  return normalize(combined).replace(/\/+$/, "") || "/";
}

function directory(input: unknown): Directory {
  if (typeof input !== "string" || !input || /[\x00-\x1f]/.test(input)) throw new Error("请输入有效的目录路径");
  const raw = input.startsWith("~/") ? join(homedir(), input.slice(2)) : input;
  if (!isAbsolute(raw)) throw new Error("请使用绝对路径或 ~/ 路径");
  const target = normalize(raw).replace(/\/+$/, "") || "/";
  let path: string;
  try {
    if (!lstatSync(target).isDirectory()) throw new Error();
    path = realpathSync(target);
  } catch {
    throw new Error("目录不存在、不可访问或是符号链接");
  }
  if (path === dirname(path) || path === homedir()) throw new Error("请选择具体项目目录");
  return { path, name: basename(path) };
}

function fromRow(row: Record<string, unknown>): Project {
  return {
    id: String(row.id), name: String(row.name), path: String(row.path),
    level: Number(row.level), priority: String(row.priority),
    paused: Boolean(row.paused), archived: Boolean(row.archived),
  };
}

export class Projects {
  private db: DatabaseSync;
  private dbPath: string;
  private root: string;

  constructor(dbPath: string, root = join(homedir(), "Documents", "work")) {
    this.root = root;
    this.dbPath = dbPath === ":memory:" ? dbPath : resolve(dbPath);
    if (this.dbPath !== ":memory:") mkdirSync(dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
        level INTEGER NOT NULL DEFAULT 1, priority TEXT NOT NULL DEFAULT 'P2',
        paused INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS project_permissions (
        project_id TEXT NOT NULL, previous INTEGER, level INTEGER NOT NULL,
        changed_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE TRIGGER IF NOT EXISTS project_registered AFTER INSERT ON projects
      BEGIN
        INSERT INTO project_permissions(project_id, level) VALUES (NEW.id, NEW.level);
      END;
      CREATE TRIGGER IF NOT EXISTS project_level_changed AFTER UPDATE OF level ON projects
      WHEN OLD.level != NEW.level
      BEGIN
        INSERT INTO project_permissions(project_id, previous, level) VALUES (NEW.id, OLD.level, NEW.level);
      END;
      CREATE TABLE IF NOT EXISTS project_discovery (
        path TEXT PRIMARY KEY, action TEXT NOT NULL
      );
    `);
  }

  close() { this.db.close(); }

  list(): Project[] {
    return this.db.prepare("SELECT * FROM projects ORDER BY archived, priority, name, path").all().map(fromRow);
  }

  get(id: string): Project | undefined {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
    return row && fromRow(row);
  }

  findByWorkspace(raw: unknown): Project | undefined {
    const ws = normalizeWorkspacePath(raw);
    if (!ws) return undefined;
    const matchInPool = (pool: Project[]) => {
      let best: { project: Project; len: number } | undefined;
      for (const p of pool) {
        const projPath = normalizeWorkspacePath(p.path);
        if (!projPath) continue;
        if (ws === projPath || ws.startsWith(projPath + sep)) {
          if (!best || projPath.length > best.len) {
            best = { project: p, len: projPath.length };
          }
        }
      }
      return best?.project;
    };
    const all = this.list();
    return matchInPool(all.filter((p) => !p.archived)) ?? matchInPool(all.filter((p) => p.archived));
  }

  dbPathFor(id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id) || !this.get(id)) throw new Error("项目不存在");
    return this.dbPath === ":memory:" ? ":memory:" : this.dbPath + ".projects/" + id + ".db";
  }

  private async discover() {
    const result = {
      root: this.root, candidates: [] as Directory[], ignored: [] as Directory[],
      deferred: [] as Directory[], unavailable: false,
    };
    const known = new Set(this.list().map(p => p.path));
    const choices = new Map(this.db.prepare("SELECT * FROM project_discovery").all().map(row => [row.path, row.action]));
    const visit = async (path: string, depth: number): Promise<void> => {
      if (known.has(path) || path === this.dbPath + ".projects") return;
      const entries = await readdir(path, { withFileTypes: true });
      if (depth && entries.some(e => !e.isSymbolicLink() &&
        (markers.has(e.name) || /\.(xcodeproj|sln|csproj)$/.test(e.name)))) {
        const choice = choices.get(path);
        const group = choice === "ignore" ? result.ignored : choice === "defer" ? result.deferred : result.candidates;
        group.push({ path, name: basename(path) });
        return;
      }
      if (depth >= 3) return;
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || excluded.has(entry.name)) continue;
        // A directory can disappear or become inaccessible during a scan.
        await visit(join(path, entry.name), depth + 1).catch(() => {});
      }
    };
    try {
      await visit(directory(this.root).path, 0);
    } catch {
      result.unavailable = true;
    }
    return result;
  }

  async handle(method: string, path: string, body: Record<string, unknown>): Promise<unknown> {
    if (path === "/api/projects/discover") {
      if (method === "GET") return this.discover();
      if (method === "POST") {
        const target = directory(body.path);
        const scan = await this.discover();
        if (![...scan.candidates, ...scan.deferred, ...scan.ignored].some(c => c.path === target.path)) {
          throw new Error("目录不在发现列表中");
        }
        if (body.action === "restore") {
          this.db.prepare("DELETE FROM project_discovery WHERE path = ?").run(target.path);
        } else if (body.action === "ignore" || body.action === "defer") {
          this.db.prepare("INSERT OR REPLACE INTO project_discovery VALUES (?, ?)").run(target.path, body.action);
        } else throw new Error("无效的发现操作");
        return { ok: true };
      }
    }
    if (path === "/api/projects") {
      if (method === "GET") return { projects: this.list() };
      if (method === "POST") {
        if (body.confirm !== true || (body.level !== undefined && body.level !== 1)) {
          throw new Error("首次接入须明确确认 L1 观察权限");
        }
        const target = directory(body.path);
        if (this.db.prepare("SELECT id FROM projects WHERE path = ?").get(target.path)) throw new Error("该目录已接入");
        const id = randomUUID();
        this.db.prepare("INSERT INTO projects (id, name, path) VALUES (?, ?, ?)").run(id, target.name, target.path);
        this.db.prepare("DELETE FROM project_discovery WHERE path = ?").run(target.path);
        return this.get(id);
      }
    }
    const history = /^\/api\/projects\/([^/]+)\/history$/.exec(path);
    if (method === "GET" && history && this.get(history[1])) {
      const changes = this.db.prepare(
        "SELECT previous, level, changed_at FROM project_permissions WHERE project_id=? ORDER BY rowid DESC"
      ).all(history[1]);
      return { changes };
    }
    const match = /^\/api\/projects\/([^/]+)$/.exec(path);
    const project = match && this.get(match[1]);
    if (!project) throw new Error("项目不存在");
    if (method === "GET") return project;
    if (method !== "PATCH") throw new Error("不支持的项目操作");
    if (Object.keys(body).some(k => !["level", "priority", "paused", "archived"].includes(k))) {
      throw new Error("不支持的项目设置");
    }
    const { level = project.level, priority = project.priority, paused = project.paused, archived = project.archived } = body;
    if (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > 4) throw new Error("权限范围为 L1 到 L4");
    if (typeof priority !== "string" || !/^P[0-3]$/.test(priority)) throw new Error("优先级范围为 P0 到 P3");
    if (typeof paused !== "boolean" || typeof archived !== "boolean") throw new Error("无效的项目状态");
    this.db.prepare("UPDATE projects SET level=?, priority=?, paused=?, archived=? WHERE id=?")
      .run(level, priority, Number(paused || archived), Number(archived), project.id);
    return this.get(project.id);
  }
}
