import { agentHue, esc, formatLockRemaining, hashHue, ICON, initials } from "./utils.js";

export const state = {
  snapshot: {
    agents: [],
    api_models: [],
    conflicts: [],
    file_locks: [],
    tasks: [],
    memories: [],
    messages: [],
    activities: [],
    workflow_stages: [],
    server_time: "",
  },
  currentTab: "agents",
  flowMode: "swimlane",
  connectMode: false,
  connectSourceId: null,
  showHandoffs: true,
  stagesDraft: [],
  notifyEnabled: false,
  render: () => {},
  refreshSnapshot: async () => {},
  switchTab: () => {},
};

export function hueForId(id) {
  const a = state.snapshot.agents.find((x) => x.id === id);
  if (a) return agentHue(a);
  if (id === "human") return 45;
  return hashHue(id);
}

export function avatar(name, hue, size = "") {
  return `<span class="avatar ${size}" style="--hue:${hue}">${esc(initials(name))}</span>`;
}

export function emptyState(icon, title, hint) {
  return `<div class="empty"><div class="empty-icon">${icon}</div><div class="empty-title">${title}</div>${hint ? `<div class="empty-hint">${hint}</div>` : ""}</div>`;
}

export function chips(list, conflictSet, prefix = "") {
  if (!list || !list.length) return "";
  const lockMap = new Map((state.snapshot.file_locks || []).map((l) => [l.file, l]));
  return `<div class="file-chips">${list
    .map((f) => {
      const c = conflictSet && conflictSet.has(f);
      const lock = !prefix ? lockMap.get(f) : null;
      const cls = c ? "conflict" : lock ? "locked" : "";
      const titleAttr = lock
        ? ` title="已锁定：${esc(lock.agent_name || lock.agent_id)}（剩余 ${formatLockRemaining(lock.expires_at)}）${lock.reason ? ` · ${esc(lock.reason)}` : ""}"`
        : "";
      const lockTag = lock ? ` <span class="lock-ttl">${formatLockRemaining(lock.expires_at)}</span>` : "";
      return `<span class="chip ${cls}"${titleAttr}>${c ? ICON.alert : lock ? ICON.lock : ""}${prefix}${esc(f)}${lockTag}</span>`;
    })
    .join("")}</div>`;
}
