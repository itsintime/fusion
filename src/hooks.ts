import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_HUB_URL } from "./config.ts";
import { readAuthToken } from "./security.ts";

export type HookClientId = "claude" | "codex";
export type HookEventName = "UserPromptSubmit" | "Stop" | "Notification";

export const HOOK_EVENTS: HookEventName[] = ["UserPromptSubmit", "Stop", "Notification"];
export const HOOK_MARKER = "fusion-hub-hook";

interface HookSpec {
  type: "command";
  command: string;
}

interface HookMatcherGroup {
  matcher?: string;
  hooks: HookSpec[];
}

interface HookClientMeta {
  id: HookClientId;
  label: string;
  defaultPath: string;
}

export interface HookClientStatus {
  id: HookClientId;
  label: string;
  path: string;
  exists: boolean;
  enabled: boolean;
  events: HookEventName[];
  error?: string;
}

export const HOOK_CLIENTS: HookClientMeta[] = [
  {
    id: "claude",
    label: "Claude Code",
    defaultPath: join(homedir(), ".claude", "settings.json"),
  },
  {
    id: "codex",
    label: "Codex CLI",
    defaultPath: join(homedir(), ".codex", "hooks.json"),
  },
];

export interface HookOptions {
  paths?: Partial<Record<HookClientId, string>>;
  nodePath?: string;
  cliPath?: string;
  hubUrl?: string;
}

function resolveClientMeta(clientId: HookClientId): HookClientMeta {
  const meta = HOOK_CLIENTS.find((c) => c.id === clientId);
  if (!meta) throw new Error(`不支持的客户端：${clientId}`);
  return meta;
}

function resolveConfigPath(clientId: HookClientId, opts?: HookOptions): string {
  return opts?.paths?.[clientId] ?? resolveClientMeta(clientId).defaultPath;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function buildHookCommand(clientId: HookClientId, event: HookEventName, opts?: HookOptions): string {
  const nodePath = opts?.nodePath ?? process.execPath;
  const cliPath = opts?.cliPath ?? resolve(dirname(fileURLToPath(import.meta.url)), "cli.ts");
  const hubUrl = opts?.hubUrl ?? DEFAULT_HUB_URL;
  return `${shellQuote(nodePath)} ${shellQuote(cliPath)} hook ${clientId} ${event} --url ${shellQuote(hubUrl)} # ${HOOK_MARKER}`;
}

function isFusionHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const cmd = (entry as { command?: unknown }).command;
  return typeof cmd === "string" && cmd.includes(HOOK_MARKER);
}

function readJsonObject(filePath: string): { exists: boolean; data: Record<string, unknown> } {
  if (!existsSync(filePath)) return { exists: false, data: {} };
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return { exists: true, data: {} };
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`配置文件根节点必须是 JSON 对象：${filePath}`);
  }
  return { exists: true, data: parsed as Record<string, unknown> };
}

function detectInstalledEvents(data: Record<string, unknown>): HookEventName[] {
  const hooks = data.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return [];
  const found: HookEventName[] = [];
  for (const ev of HOOK_EVENTS) {
    const groups = (hooks as Record<string, unknown>)[ev];
    if (!Array.isArray(groups)) continue;
    const hasFusion = groups.some((g) => {
      if (!g || typeof g !== "object") return false;
      const list = (g as { hooks?: unknown }).hooks;
      return Array.isArray(list) && list.some(isFusionHookEntry);
    });
    if (hasFusion) found.push(ev);
  }
  return found;
}

export function getHooksStatus(opts?: HookOptions): { clients: HookClientStatus[] } {
  const clients: HookClientStatus[] = HOOK_CLIENTS.map((meta) => {
    const path = resolveConfigPath(meta.id, opts);
    try {
      const { exists, data } = readJsonObject(path);
      const events = detectInstalledEvents(data);
      return {
        id: meta.id,
        label: meta.label,
        path,
        exists,
        enabled: events.length === HOOK_EVENTS.length,
        events,
      };
    } catch (err) {
      return {
        id: meta.id,
        label: meta.label,
        path,
        exists: existsSync(path),
        enabled: false,
        events: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
  return { clients };
}

export function setClientHook(
  clientId: HookClientId,
  enabled: boolean,
  opts?: HookOptions
): HookClientStatus {
  const meta = resolveClientMeta(clientId);
  const path = resolveConfigPath(clientId, opts);
  const { exists, data } = readJsonObject(path);
  if (!enabled && !exists) {
    return {
      id: meta.id,
      label: meta.label,
      path,
      exists: false,
      enabled: false,
      events: [],
    };
  }

  const hooksObj: Record<string, unknown> =
    data.hooks && typeof data.hooks === "object" && !Array.isArray(data.hooks)
      ? { ...(data.hooks as Record<string, unknown>) }
      : {};

  for (const ev of HOOK_EVENTS) {
    const rawGroups = hooksObj[ev];
    const existingGroups: HookMatcherGroup[] = Array.isArray(rawGroups)
      ? rawGroups.filter((g): g is HookMatcherGroup => !!g && typeof g === "object" && Array.isArray((g as { hooks?: unknown }).hooks))
      : [];

    // Strip any previous Fusion hook entries while keeping all user hooks untouched.
    const cleanedGroups: HookMatcherGroup[] = [];
    for (const group of existingGroups) {
      const kept = group.hooks.filter((h) => !isFusionHookEntry(h));
      if (kept.length > 0) {
        cleanedGroups.push({ ...group, hooks: kept });
      }
    }

    if (enabled) {
      cleanedGroups.push({
        hooks: [{ type: "command", command: buildHookCommand(clientId, ev, opts) }],
      });
    }

    if (cleanedGroups.length > 0) {
      hooksObj[ev] = cleanedGroups;
    } else {
      delete hooksObj[ev];
    }
  }

  if (Object.keys(hooksObj).length > 0) {
    data.hooks = hooksObj;
  } else {
    delete data.hooks;
  }

  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.fusion-tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // ignore chmod failures on filesystems that disallow it
    }
    renameSync(tmpPath, path);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }

  return {
    id: meta.id,
    label: meta.label,
    path,
    exists: true,
    enabled,
    events: enabled ? [...HOOK_EVENTS] : [],
  };
}

function truncateSummary(text: string, max = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export async function handleHookEvent(
  clientId: string,
  event: string,
  stdinText: string,
  hubUrl = DEFAULT_HUB_URL
): Promise<void> {
  const normalizedClient = clientId.toLowerCase();
  let payload: Record<string, unknown> = {};
  if (stdinText.trim()) {
    try {
      const parsed: unknown = JSON.parse(stdinText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
  }

  const workspace =
    typeof payload.cwd === "string" && payload.cwd.trim()
      ? payload.cwd.trim()
      : typeof payload.workspace === "string" && payload.workspace.trim()
      ? payload.workspace.trim()
      : process.cwd();

  let status: "working" | "idle" | "blocked" = "idle";
  let summary = "";
  if (event === "UserPromptSubmit") {
    status = "working";
    summary = "正在处理新一轮指令";
  } else if (event === "Notification") {
    status = "blocked";
    const msg =
      typeof payload.message === "string"
        ? payload.message
        : typeof payload.title === "string"
        ? payload.title
        : "";
    summary = msg ? truncateSummary(`等待确认：${msg}`) : "等待用户确认或回复";
  } else if (event === "Stop") {
    status = "idle";
    summary = "回合结束，等待下一条指令";
  } else {
    return;
  }

  const agentId = normalizedClient === "claude" ? "claude-code" : normalizedClient;
  const token = readAuthToken();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["X-Fusion-Token"] = token;

  try {
    await fetch(`${hubUrl.replace(/\/+$/, "")}/api/agents/sync`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: agentId,
        tool: normalizedClient,
        workspace,
        status,
        current_summary: summary,
      }),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    // Non-blocking: never interrupt the user's coding agent if Fusion Hub is offline.
  }
}
