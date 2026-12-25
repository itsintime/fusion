import { state } from "./state.js";

const STORAGE_KEY = "fusion_notify" + (new URLSearchParams(location.search).get("project") || "");

export function updateNotifyButton() {
  const btn = document.getElementById("notifyToggleBtn");
  if (!btn) return;
  const supported = typeof window !== "undefined" && "Notification" in window;
  if (!supported) {
    btn.hidden = true;
    return;
  }
  const active = state.notifyEnabled && Notification.permission === "granted";
  btn.classList.toggle("is-on", active);
  btn.setAttribute("aria-pressed", active ? "true" : "false");
  btn.title = active ? "桌面通知已开启（点击关闭）" : "开启桌面通知（冲突 / 交接 / Review 提醒）";
}

export function initNotifyButton() {
  try {
    state.notifyEnabled = localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    state.notifyEnabled = false;
  }
  updateNotifyButton();
}

export async function toggleNotifications() {
  if (!("Notification" in window)) return;
  if (state.notifyEnabled) {
    state.notifyEnabled = false;
    try {
      localStorage.setItem(STORAGE_KEY, "0");
    } catch {}
    updateNotifyButton();
    return;
  }
  let perm = Notification.permission;
  if (perm === "default") {
    perm = await Notification.requestPermission();
  }
  state.notifyEnabled = perm === "granted";
  try {
    localStorage.setItem(STORAGE_KEY, state.notifyEnabled ? "1" : "0");
  } catch {}
  updateNotifyButton();
  if (state.notifyEnabled) {
    new Notification("Fusion 桌面通知已开启", {
      body: "发生文件冲突、收到交接或待 Review 时将自动提醒。",
    });
  }
}

export function maybeNotifyFromSse(prevSnapshot, nextSnapshot) {
  if (!state.notifyEnabled || !("Notification" in window) || Notification.permission !== "granted") {
    return;
  }
  if (!document.hidden || window.fusionQuiet) return;

  const fire = (title, body, tab) => {
    const n = new Notification(title, { body });
    n.onclick = () => {
      window.focus();
      if (tab) state.switchTab(tab);
      n.close();
    };
  };

  const prevConflicts = new Set((prevSnapshot.conflicts || []).map((c) => c.file));
  const newConflict = (nextSnapshot.conflicts || []).find((c) => !prevConflicts.has(c.file));
  const managed = new URLSearchParams(location.search).has("project");
  if (newConflict && !managed) {
    fire(
      "⚠️ Fusion 文件编辑冲突",
      `${newConflict.file} 正在被 ${newConflict.agents.map((a) => a.name).join(" / ")} 同时修改`,
      "agents"
    );
    return;
  }

  const prevMsgIds = new Set((prevSnapshot.messages || []).map((m) => m.id));
  const newHandoff = (nextSnapshot.messages || []).find(
    (m) => !prevMsgIds.has(m.id) && (m.kind === "handoff" || m.kind === "review_request")
  );
  if (newHandoff) {
    fire(
      newHandoff.kind === "handoff" ? "📨 收到模型任务交接" : "🔍 收到 Review 请求",
      `${newHandoff.from_agent_id} → ${newHandoff.to_agent_id === "*" ? "全部" : newHandoff.to_agent_id}：${newHandoff.subject || newHandoff.body.slice(0, 60)}`,
      "messages"
    );
    return;
  }

  const prevTaskStatus = new Map((prevSnapshot.tasks || []).map((t) => [t.id, t.status]));
  const alertTask = (nextSnapshot.tasks || []).find((t) => {
    const oldStatus = prevTaskStatus.get(t.id);
    return oldStatus && oldStatus !== t.status && (t.status === "in_review" || t.status === "blocked");
  });
  if (alertTask && !managed) {
    fire(
      alertTask.status === "blocked" ? "⛔ 任务受阻" : "👀 任务待 Review",
      `${alertTask.title}${alertTask.assignee ? ` (${alertTask.assignee})` : ""}`,
      "tasks"
    );
  }
}
