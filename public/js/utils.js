export const THEMES = ["hig", "glass", "paper", "aurora", "terminal"];

export const PAGE_META = {
  projects: ["项目中心","发现项目，管理授权、优先级与工作区"],
  management: ["调度与审批","任务接单、独立审查、模型评价与项目预算"],
  agents: ["在线模型", "所有接入 Fusion 的大模型正在做什么、改哪些文件"],
  flow: ["项目流程", "一眼看清每个大模型负责哪些环节、任务上下游依赖与交接路径"],
  tasks: ["共享任务板", "跨模型创建、认领、流转与 Review 任务"],
  memories: ["共享记忆", "架构决策、接口约定与踩坑结论，所有模型共用"],
  messages: ["消息与交接", "模型之间的定向消息、广播、任务交接与 Review 请求"],
  activities: ["实时动态", "Fusion 中发生的每一件事，按时间倒序"],
};

export const STATUS_LABEL = {
  working: "工作中",
  idle: "空闲",
  blocked: "阻塞",
  offline: "离线",
};

export const PRIORITY_LABEL = {
  low: "低",
  medium: "中",
  high: "高",
  urgent: "紧急",
};

export const TASK_STATUS_LABEL = {
  todo: "待办",
  in_progress: "进行中",
  in_review: "待 Review",
  done: "已完成",
  blocked: "阻塞",
};

export const KIND_LABEL = {
  handoff: "交接",
  review_request: "Review",
  directive: "指令",
  question: "提问",
  info: "同步",
};

export const ICON = {
  folder: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  tasks: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>',
  pulse: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  alert: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
  branch: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
  trash: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
  lock: '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
};

export function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function relTime(iso, nowMs = Date.now()) {
  if (!iso) return "";
  const sec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (sec < 5) return "刚刚";
  if (sec < 60) return `${sec}秒前`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分钟前`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}小时前`;
  return `${Math.floor(sec / 86400)}天前`;
}

export function clock(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toLocaleTimeString("zh-CN", { hour12: false });
}

export function stamp(iso, nowDate = new Date()) {
  if (!iso) return "";
  const d = new Date(iso);
  const todayStart = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate()
  ).getTime();
  const yestStart = todayStart - 86400000;
  const pad = (n) => String(n).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.getTime() >= todayStart) return `${hm}:${pad(d.getSeconds())}`;
  if (d.getTime() >= yestStart) return `昨天 ${hm}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

export function formatLockRemaining(expiresAt, nowMs = Date.now()) {
  const diffMs = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "已过期";
  return `${Math.max(1, Math.ceil(diffMs / 60_000))}m`;
}

export function hashHue(s) {
  let h = 0;
  for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 360;
}

export function agentHue(a) {
  const k = `${a.model || ""} ${a.tool || ""} ${a.name || ""}`.toLowerCase();
  if (/claude|anthropic/.test(k)) return 22;
  if (/gemini|google|antigravity/.test(k)) return 215;
  if (/gpt|openai|codex|o3|o4/.test(k)) return 158;
  if (/cursor/.test(k)) return 275;
  if (/deepseek/.test(k)) return 235;
  if (/qwen|kimi|glm/.test(k)) return 300;
  return hashHue(a.id || a.name || "");
}

export function initials(name) {
  const parts = String(name || "?").split(/[\s\-_.]+/).filter(Boolean);
  return ((parts[0]?.[0] || "?") + (parts[1]?.[0] || "")).toUpperCase();
}

export function splitList(v) {
  return String(v || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function computeDagLayers(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map();
  const visiting = new Set();

  function depth(id) {
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id)) return 0; // cycle guard
    visiting.add(id);
    const t = byId.get(id);
    let maxParent = -1;
    for (const dep of t?.depends_on || []) {
      if (byId.has(dep) && dep !== id) {
        maxParent = Math.max(maxParent, depth(dep));
      }
    }
    visiting.delete(id);
    const d = maxParent + 1;
    memo.set(id, d);
    return d;
  }

  let maxLayer = 0;
  for (const t of tasks) {
    maxLayer = Math.max(maxLayer, depth(t.id));
  }
  const layers = Array.from({ length: maxLayer + 1 }, () => []);
  for (const t of tasks) {
    layers[memo.get(t.id) || 0].push(t);
  }
  return layers;
}
