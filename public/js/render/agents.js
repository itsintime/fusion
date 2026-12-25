import { avatar, chips, emptyState, state } from "../state.js";
import { agentHue, esc, ICON, relTime, STATUS_LABEL } from "../utils.js";

export function renderWorkspaceGit() {
  const el = document.getElementById("workspaceGitBadge");
  if (!el) return;
  const entries = Object.entries(state.snapshot.workspaces_git || {});
  if (!entries.length) {
    el.hidden = true;
    el.innerHTML = "";
    return;
  }
  const [wsPath, info] = entries[0];
  const repoName = wsPath.split("/").filter(Boolean).pop() || "repo";
  el.hidden = false;
  el.title = `${wsPath}${info.head_commit ? ` (${info.head_commit})` : ""}`;
  el.innerHTML = `${ICON.branch}<span>${esc(repoName)}: <b>${esc(info.branch)}</b>${info.dirty_count ? ` · ${info.dirty_count} 变更` : ""}</span>`;
}

export function renderPageActions() {
  const el = document.getElementById("pageActions");
  if (!el) return;
  const snap = state.snapshot;
  const offlineCount = snap.agents.filter((a) => a.status === "offline").length;
  const doneCount = snap.tasks.filter((t) => t.status === "done").length;
  const btns = [];

  if (state.currentTab === "agents" && offlineCount > 0) {
    btns.push(
      `<button type="button" class="subtle-action" data-action="cleanup" data-target="offline_agents">${ICON.trash}<span>清理离线模型 (${offlineCount})</span></button>`
    );
  } else if (state.currentTab === "tasks") {
    btns.push(`<button type="button" class="toolbar-cta" data-action="open-task-create">＋ 新建任务</button>`);
    if (doneCount > 0) {
      btns.push(
        `<button type="button" class="subtle-action" data-action="cleanup" data-target="done_tasks">${ICON.trash}<span>清理已完成 (${doneCount})</span></button>`
      );
    }
  } else if (state.currentTab === "messages" && snap.messages.length > 0) {
    btns.push(
      `<button type="button" class="subtle-action" data-action="cleanup" data-target="messages" data-confirm="确定清空全部历史消息吗？">${ICON.trash}<span>清空历史消息</span></button>`
    );
  } else if (state.currentTab === "activities" && snap.activities.length > 0) {
    btns.push(
      `<button type="button" class="subtle-action" data-action="cleanup" data-target="activities" data-confirm="确定清空全部动态记录吗？">${ICON.trash}<span>清空动态记录</span></button>`
    );
  }
  el.innerHTML = btns.join("");
}

export function fillAgentSelect(el, firstValue, firstLabel, extraValue) {
  if (!el) return;
  const prev = el.value;
  const ids = new Set(state.snapshot.agents.map((a) => a.id));
  const opts = [`<option value="${esc(firstValue)}">${esc(firstLabel)}</option>`];
  for (const a of state.snapshot.agents) {
    const label = `${a.name} · ${a.role || a.model}（${STATUS_LABEL[a.status] || a.status}）`;
    opts.push(`<option value="${esc(a.id)}">${esc(label)}</option>`);
  }
  const checkExtra = extraValue || prev;
  if (checkExtra && checkExtra !== firstValue && !ids.has(checkExtra)) {
    opts.push(`<option value="${esc(checkExtra)}">${esc(checkExtra)}（未注册）</option>`);
  }
  el.innerHTML = opts.join("");
  if (prev && Array.from(el.options).some((o) => o.value === prev)) {
    el.value = prev;
  } else {
    el.value = firstValue;
  }
}

export function renderAgentSelects() {
  fillAgentSelect(document.getElementById("taskAssigneeSelect"), "", "未指派");
  fillAgentSelect(document.getElementById("msgTargetSelect"), "*", "全部模型（广播）");
}

export function renderCounts() {
  const snap = state.snapshot;
  const set = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v;
  };
  set("count-agents", snap.agents.filter((a) => a.status !== "offline").length);
  set("count-flow", snap.tasks.length);
  set("count-tasks", snap.tasks.filter((t) => t.status !== "done").length);
  set("count-memories", snap.memories.length);
  set("count-messages", snap.messages.length);
  set("count-activities", snap.activities.length);
}

export function renderStats() {
  const snap = state.snapshot;
  const online = snap.agents.filter((a) => a.status !== "offline").length;
  const working = snap.agents.filter((a) => a.status === "working").length;
  const open = snap.tasks.filter((t) => t.status !== "done").length;
  const done = snap.tasks.filter((t) => t.status === "done").length;
  const conflicts = snap.conflicts.length;
  const pct = snap.tasks.length ? Math.round((done / snap.tasks.length) * 100) : 0;

  const card = (cls, label, value, hint, extra = "") =>
    `<div class="stat-card ${cls}"><div class="stat-label">${label}</div><div class="stat-value">${value}</div><div class="stat-hint">${hint}</div>${extra}</div>`;

  document.getElementById("statsBar").innerHTML = [
    card("s-agents", "在线模型", `${online}<small>/${snap.agents.length}</small>`, `${working} 个正在工作`),
    card(conflicts ? "s-conflict alert" : "s-conflict", "文件冲突", conflicts, conflicts ? "存在同时编辑，需协调" : "一切正常"),
    card("s-tasks", "未完成任务", `${open}<small>/${snap.tasks.length}</small>`, `完成率 ${pct}%`, `<div class="progress"><i style="width:${pct}%"></i></div>`),
    card("s-memories", "共享记忆", snap.memories.length, "条决策与约定"),
    card("s-messages", "协作消息", snap.messages.length, "条消息与交接"),
  ].join("");
}

export function renderConflicts() {
  const el = document.getElementById("conflictBanner");
  const conflicts = state.snapshot.conflicts || [];
  if (!conflicts.length) return (el.innerHTML = "");
  el.innerHTML = `<div class="conflict-banner">
    <div class="conflict-title">${ICON.alert}<span>检测到 ${conflicts.length} 处文件同时编辑冲突</span></div>
    ${conflicts
      .map(
        (c) => `<div class="conflict-row"><code>${esc(c.file)}</code><span class="conflict-agents">${c.agents
          .map((a) => `${avatar(a.name, agentHue(a), "xs")}<span>${esc(a.name)}</span>`)
          .join('<span class="vs">×</span>')}</span></div>`
      )
      .join("")}
  </div>`;
}

export function renderAgents() {
  const snap = state.snapshot;
  const grid = document.getElementById("agentsGrid");
  const conflictSet = new Set(snap.conflicts.map((c) => c.file));
  const apiIds = new Set((snap.api_models || []).map((m) => m.id));
  if (!snap.agents.length) {
    grid.innerHTML = emptyState(
      "◉",
      "还没有模型接入",
      "点击右上角「接入模型」配置 DeepSeek API 或获取 MCP 配置，接入后会实时出现在这里。"
    );
    return;
  }
  grid.innerHTML = snap.agents
    .map((a) => {
      const hue = agentHue(a);
      const myTasks = snap.tasks.filter((t) => t.assignee === a.id && t.status !== "done").length;
      const wsName = (a.workspace || "全局").split("/").filter(Boolean).pop() || "全局";
      const isApi = apiIds.has(a.id);
      const myLocked = (snap.file_locks || []).filter((l) => l.agent_id === a.id).map((l) => l.file);
      const displayFiles = Array.from(new Set([...(a.active_files || []), ...myLocked]));
      return `<article class="card agent-card status-${esc(a.status)}" style="--hue:${hue}">
        <div class="agent-header">
          ${avatar(a.name, hue, "lg")}
          <div class="agent-id-block">
            <div class="agent-name">${esc(a.name)}${isApi ? `<span class="kind-badge api">API</span>` : ""}${a.role ? `<span class="role-badge">${esc(a.role)}</span>` : ""}</div>
            <div class="agent-meta"><span class="model-tag">${esc(a.model)}</span><span class="sep">·</span>${esc(a.tool)}</div>
          </div>
          ${isApi ? `<button type="button" class="mini-run-btn" data-action="open-api-run" data-id="${esc(a.id)}">调用</button>` : ""}
          <span class="badge status-${esc(a.status)}"><span class="dot ${a.status === "working" ? "pulse" : ""}"></span>${STATUS_LABEL[a.status] || esc(a.status)}</span>
          <button type="button" class="card-dismiss" data-action="${isApi ? "delete-api-model" : "remove-agent"}" data-id="${esc(a.id)}" title="移除此模型" aria-label="移除此模型">✕</button>
        </div>
        <div class="summary-box">${esc(a.current_summary || "等待同步当前工作内容…")}</div>
        <div class="agent-section-label">正在编辑 / 锁定 · ${displayFiles.length}</div>
        ${displayFiles.length ? chips(displayFiles, conflictSet) : `<div class="muted small">当前未锁定编辑文件</div>`}
        <div class="agent-footer">
          ${a.workspace ? `<button type="button" class="meta-item meta-btn" data-action="open-workspace" data-workspace="${esc(a.workspace)}" data-tool="${esc(a.tool || "")}" title="打开 / 跳回工作区：${esc(a.workspace)}">${ICON.folder}<span>${esc(wsName)} ↗</span></button>` : `<span class="meta-item">${ICON.folder}<span>全局</span></span>`}
          ${a.git_branch ? `<span class="meta-item git-chip" title="Git 分支">${ICON.branch}<span>${esc(a.git_branch)}${a.git_dirty_count ? ` +${a.git_dirty_count}` : ""}</span></span>` : ""}
          <span class="meta-item">${ICON.tasks}<span>${myTasks} 个任务</span></span>
          <span class="meta-item">${ICON.pulse}<span>${a.status === "offline" ? "上次活跃 " : ""}${relTime(a.last_heartbeat)}</span></span>
        </div>
      </article>`;
    })
    .join("");
}

export function getMergedConnectedModels() {
  const snap = state.snapshot;
  const map = new Map();
  for (const a of snap.agents || []) {
    map.set(a.id, {
      id: a.id,
      name: a.name,
      model: a.model,
      tool: a.tool,
      role: a.role,
      status: a.status,
      isApi: false,
      apiInfo: null,
    });
  }
  for (const m of snap.api_models || []) {
    const existing = map.get(m.id);
    map.set(m.id, {
      id: m.id,
      name: m.name,
      model: m.model,
      tool: `${m.provider}-api`,
      role: m.role,
      status: existing?.status || "idle",
      isApi: true,
      apiInfo: m,
    });
  }
  return Array.from(map.values());
}

export function renderModelsStatus() {
  const dotsEl = document.getElementById("modelsDots");
  const textEl = document.getElementById("modelsStatusText");
  const countEl = document.getElementById("mpCountLabel");
  const listEl = document.getElementById("modelsPopoverList");
  if (!dotsEl || !textEl || !listEl) return;

  const models = getMergedConnectedModels();
  const onlineCount = models.filter((m) => m.status !== "offline").length;

  dotsEl.innerHTML = models
    .slice(0, 4)
    .map((m) => `<i class="m-dot st-${esc(m.status)}" style="--hue:${agentHue(m)}"></i>`)
    .join("");
  textEl.textContent = models.length ? `已接入 ${models.length} 个模型` : "暂未接入模型";
  if (countEl) countEl.textContent = `${onlineCount} 在线 / ${models.length} 总计`;

  if (!models.length) {
    listEl.innerHTML = `<div class="muted small" style="padding:14px 12px; text-align:center;">还没有模型接入，点击下方按钮添加 DeepSeek API 或复制 MCP 配置。</div>`;
    return;
  }

  listEl.innerHTML = models
    .map((m) => {
      const hue = agentHue(m);
      return `<div class="mp-row">
        ${avatar(m.name, hue, "sm")}
        <div class="mp-info">
          <div class="mp-name">
            <span>${esc(m.name)}</span>
            <span class="kind-badge ${m.isApi ? "api" : "mcp"}">${m.isApi ? "API" : "MCP"}</span>
          </div>
          <div class="mp-sub">${esc(m.model)}${m.role ? ` · ${esc(m.role)}` : ""}</div>
        </div>
        <div class="mp-actions">
          <span class="dot ${m.status === "working" ? "pulse" : ""} st-dot-${esc(m.status)}" title="${STATUS_LABEL[m.status] || esc(m.status)}"></span>
          <span class="mp-status-text">${STATUS_LABEL[m.status] || esc(m.status)}</span>
          ${
            m.isApi
              ? `<button type="button" class="mp-mini-btn primary-soft" data-action="open-api-run" data-id="${esc(m.id)}">调用</button>
                 <button type="button" class="mp-mini-btn" data-action="test-api-model" data-id="${esc(m.id)}">测试</button>
                 <button type="button" class="mp-mini-btn danger" data-action="delete-api-model" data-id="${esc(m.id)}" title="移除">✕</button>`
              : ""
          }
        </div>
      </div>`;
    })
    .join("");
}

export function toggleModelsPopover(force) {
  const pop = document.getElementById("modelsPopover");
  if (!pop) return;
  const nextHidden = typeof force === "boolean" ? !force : !pop.hidden;
  pop.hidden = nextHidden;
}
