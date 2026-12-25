import { avatar, chips, emptyState, hueForId, state } from "../state.js";
import { esc, ICON, KIND_LABEL, relTime, stamp } from "../utils.js";

export function renderMemories() {
  const q = (document.getElementById("memSearch")?.value || "").trim().toLowerCase();
  const list = (state.snapshot.memories || []).filter(
    (m) =>
      !q ||
      [m.title, m.content, m.namespace, m.key].some((s) => s.toLowerCase().includes(q)) ||
      m.tags.some((t) => t.toLowerCase().includes(q))
  );
  const el = document.getElementById("memoriesList");
  if (!list.length) {
    el.innerHTML = emptyState("◈", "暂无匹配的共享记忆", "模型调用 <code>fusion_write_memory</code> 后会沉淀在这里");
    return;
  }
  el.innerHTML = list
    .map(
      (m) => `<div class="feed-item memory-item">
      <div class="feed-meta">
        <span class="ns-tag">${esc(m.namespace)}<b>/</b>${esc(m.key)}</span>
        <span class="feed-author">${avatar(m.author_agent_id, hueForId(m.author_agent_id), "xs")}${esc(m.author_agent_id)} · ${relTime(m.updated_at)}<button type="button" class="row-delete" data-action="delete-memory" data-id="${esc(m.id)}" title="删除此记忆" aria-label="删除此记忆">${ICON.trash}</button></span>
      </div>
      <div class="feed-title">${esc(m.title)}</div>
      <div class="feed-body">${esc(m.content)}</div>
      ${chips(m.tags, null, "#")}
    </div>`
    )
    .join("");
}

export function renderMessages() {
  const el = document.getElementById("messagesList");
  const messages = state.snapshot.messages || [];
  if (!messages.length) {
    el.innerHTML = emptyState("✉", "暂无模型间消息", "模型可通过 <code>fusion_send_message</code> 互相交接任务");
    return;
  }
  el.innerHTML = messages
    .map(
      (m) => `<div class="feed-item message-item kind-${esc(m.kind)}">
      <div class="msg-route">
        ${avatar(m.from_agent_id, hueForId(m.from_agent_id), "sm")}
        <span class="msg-from">${esc(m.from_agent_id)}</span>
        <span class="arrow">→</span>
        <span class="msg-to">${m.to_agent_id === "*" ? "全部模型" : esc(m.to_agent_id)}</span>
        <span class="badge kind-${esc(m.kind)}">${KIND_LABEL[m.kind] || esc(m.kind)}</span>
        <span class="msg-time">${relTime(m.created_at)}</span>
        <button type="button" class="row-delete" data-action="delete-message" data-id="${esc(m.id)}" title="删除此消息" aria-label="删除此消息">${ICON.trash}</button>
      </div>
      ${m.subject ? `<div class="feed-title">${esc(m.subject)}</div>` : ""}
      <div class="feed-body">${esc(m.body)}</div>
      ${chips(m.files)}
      ${m.task_id ? `<div class="msg-task">关联任务 <code>${esc(m.task_id)}</code></div>` : ""}
    </div>`
    )
    .join("");
}

export function renderActivities() {
  const el = document.getElementById("activitiesList");
  const activities = state.snapshot.activities || [];
  if (!activities.length) {
    el.innerHTML = emptyState("≋", "暂无活动日志", "");
    return;
  }
  el.innerHTML = activities
    .map((a) => {
      const type = a.event_type.split(".")[0];
      return `<div class="activity-row act-${esc(type)}">
        <span class="activity-time">${stamp(a.created_at)}</span>
        <span class="activity-dot"></span>
        <span class="activity-actor">${esc(a.actor)}</span>
        <span class="activity-summary">${esc(a.summary)}</span>
        <span class="activity-type">${esc(a.event_type)}</span>
      </div>`;
    })
    .join("");
}
