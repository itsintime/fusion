import { apiJson } from "../api.js";
import { avatar, emptyState, hueForId, state } from "../state.js";
import { computeDagLayers, esc, ICON, PRIORITY_LABEL, STATUS_LABEL } from "../utils.js";

export function getEffectiveStages() {
  const snap = state.snapshot;
  const base =
    Array.isArray(snap.workflow_stages) && snap.workflow_stages.length
      ? snap.workflow_stages
      : ["规划设计", "核心开发", "联调测试", "验收发布"];
  const set = new Set(base);
  const out = [...base];
  for (const t of snap.tasks) {
    const st = (t.stage || "").trim();
    if (st && !set.has(st)) {
      set.add(st);
      out.push(st);
    }
  }
  return out;
}

export function renderStageSelects() {
  const stages = getEffectiveStages();
  for (const selector of ['#taskEditForm select[name="stage"]']) {
    const el = document.querySelector(selector);
    if (!el) continue;
    const prev = el.value;
    el.innerHTML = stages.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join("");
    if (prev && stages.includes(prev)) el.value = prev;
  }
}

export function buildFlowEdges() {
  const snap = state.snapshot;
  const edges = [];
  const taskMap = new Map(snap.tasks.map((t) => [t.id, t]));

  for (const t of snap.tasks) {
    for (const depId of t.depends_on || []) {
      const fromTask = taskMap.get(depId);
      if (fromTask) {
        edges.push({ from: fromTask.id, to: t.id, kind: "dep", status: fromTask.status });
      }
    }
  }

  if (state.showHandoffs) {
    const latestByAgent = new Map();
    for (const t of snap.tasks) {
      if (t.assignee && (!latestByAgent.has(t.assignee) || t.status !== "done")) {
        latestByAgent.set(t.assignee, t);
      }
    }
    for (const m of snap.messages) {
      if (m.kind !== "handoff" && m.kind !== "review_request") continue;
      let fromTask = m.task_id ? taskMap.get(m.task_id) : latestByAgent.get(m.from_agent_id);
      if (!fromTask) fromTask = latestByAgent.get(m.from_agent_id);
      let toTask = null;
      if (m.to_agent_id && m.to_agent_id !== "*") {
        toTask = snap.tasks.find(
          (t) =>
            t.assignee === m.to_agent_id &&
            t.id !== fromTask?.id &&
            !(fromTask?.depends_on || []).includes(t.id)
        );
      }
      if (fromTask && toTask && fromTask.id !== toTask.id) {
        const already = edges.some((e) => e.from === fromTask.id && e.to === toTask.id);
        if (!already) {
          edges.push({ from: fromTask.id, to: toTask.id, kind: "handoff", status: m.kind });
        }
      }
    }
  }
  return edges;
}

function renderFlowNodeCard(t, opts = {}) {
  const a = state.snapshot.agents.find((x) => x.id === t.assignee);
  const hue = t.assignee ? hueForId(t.assignee) : 215;
  const isSrc = state.connectMode && state.connectSourceId === t.id;
  const assigneeLabel = a ? a.name : t.assignee || "未指派";
  const roleLabel = a && a.role ? a.role : "";
  return `<div class="flow-node status-${esc(t.status)}${isSrc ? " is-connect-source" : ""}" data-node-id="${esc(t.id)}" data-action="flow-node-click" data-id="${esc(t.id)}">
    <div class="flow-node-top">
      <span class="flow-status-dot st-${esc(t.status)}" title="${STATUS_LABEL[t.status] || esc(t.status)}"></span>
      <span class="flow-node-title">${esc(t.title)}</span>
    </div>
    <div class="flow-node-meta">
      ${
        opts.showOwner
          ? `<span class="flow-owner">${avatar(assigneeLabel, hue, "xs")}<span>${esc(assigneeLabel)}</span>${roleLabel ? `<span class="flow-role-pill">${esc(roleLabel)}</span>` : ""}</span>`
          : `<span class="prio-tag prio-${esc(t.priority)}">${PRIORITY_LABEL[t.priority] || esc(t.priority)}</span>`
      }
      <span class="flow-node-right">${opts.showStage ? `<span class="flow-stage-pill">${esc(t.stage || "核心开发")}</span>` : ""}${t.files?.length ? `<span class="flow-files-badge">${t.files.length} 文件</span>` : ""}</span>
    </div>
  </div>`;
}

function renderSwimlaneFlow(canvas, stages) {
  const snap = state.snapshot;
  const agentIds = new Set(snap.agents.map((a) => a.id));
  const lanes = snap.agents.map((a) => ({
    id: a.id,
    agent: a,
    label: a.name,
    sub: a.role || a.model,
  }));
  const hasUnassigned = snap.tasks.some((t) => !t.assignee || !agentIds.has(t.assignee));
  if (hasUnassigned || lanes.length === 0) {
    lanes.push({ id: "__unassigned__", agent: null, label: "待指派", sub: "点击节点分配模型" });
  }

  const colTemplate = `210px repeat(${stages.length}, minmax(210px, 1fr))`;
  let html = `<div class="swimlane-grid" style="grid-template-columns:${colTemplate}">`;
  html += `<div class="sl-corner">负责模型 / 角色</div>`;
  for (const st of stages) {
    const cnt = snap.tasks.filter((t) => (t.stage || stages[0]) === st).length;
    html += `<div class="sl-stage-head"><span>${esc(st)}</span><span class="col-count">${cnt}</span></div>`;
  }

  for (const lane of lanes) {
    const a = lane.agent;
    const hue = a ? hueForId(a.id) : 215;
    html += `<div class="sl-lane-head">
      <div class="sl-lane-top">
        ${avatar(lane.label, hue, "sm")}
        <div class="sl-lane-info">
          <div class="sl-lane-name">${esc(lane.label)}</div>
          <div class="sl-lane-sub">${esc(lane.sub)}</div>
        </div>
        ${a ? `<span class="dot ${a.status === "working" ? "pulse" : ""} st-dot-${esc(a.status)}" title="${STATUS_LABEL[a.status] || esc(a.status)}"></span>` : ""}
      </div>
      ${a && a.git_branch ? `<div class="sl-lane-branch">${ICON.branch}<span>${esc(a.git_branch)}${a.git_dirty_count ? ` +${a.git_dirty_count}` : ""}</span></div>` : ""}
    </div>`;

    for (const st of stages) {
      const cellTasks = snap.tasks.filter((t) => {
        const tStage = t.stage || stages[0];
        if (tStage !== st) return false;
        if (lane.id === "__unassigned__") return !t.assignee || !agentIds.has(t.assignee);
        return t.assignee === lane.id;
      });
      const assigneeParam = lane.id === "__unassigned__" ? "" : lane.id;
      html += `<div class="sl-cell">
        ${cellTasks.map((t) => renderFlowNodeCard(t, { showOwner: false, showStage: false })).join("")}
        <button type="button" class="sl-add-btn" data-action="open-task-create" data-stage="${esc(st)}" data-assignee="${esc(assigneeParam)}" title="在此添加节点">＋ 添加</button>
      </div>`;
    }
  }
  html += `</div><svg class="flow-svg" id="flowSvg"></svg>`;
  canvas.innerHTML = html;
}

function renderDagFlow(canvas) {
  const tasks = state.snapshot.tasks;
  if (!tasks.length) {
    canvas.innerHTML = emptyState(
      "◈",
      "还没有项目流程节点",
      "点击右上角「＋ 新增节点」创建任务并串联上下游依赖。"
    );
    return;
  }
  const layers = computeDagLayers(tasks);
  let html = `<div class="dag-columns">`;
  layers.forEach((items, idx) => {
    html += `<div class="dag-col">
      <div class="dag-col-head"><span>第 ${idx + 1} 步</span><span class="col-count">${items.length}</span></div>
      <div class="dag-col-body">
        ${items.map((t) => renderFlowNodeCard(t, { showOwner: true, showStage: true })).join("")}
      </div>
    </div>`;
  });
  html += `</div><svg class="flow-svg" id="flowSvg"></svg>`;
  canvas.innerHTML = html;
}

export function drawFlowEdges() {
  const canvas = document.getElementById("flowCanvas");
  const svg = document.getElementById("flowSvg");
  if (!canvas || !svg) return;

  const width = canvas.scrollWidth;
  const height = canvas.scrollHeight;
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

  const canvasRect = canvas.getBoundingClientRect();
  const edges = buildFlowEdges();
  const statusColor = {
    done: "#1a8540",
    in_progress: "#0066dc",
    in_review: "#b35f00",
    blocked: "#d70015",
    todo: "#8aa0b8",
    handoff: "#7d3fc2",
    review_request: "#b35f00",
  };

  let defs = `<defs>`;
  for (const [k, color] of Object.entries(statusColor)) {
    defs += `<marker id="arrow-${k}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="${color}" /></marker>`;
  }
  defs += `</defs>`;

  let paths = "";
  for (const e of edges) {
    const fromEl = canvas.querySelector(`[data-node-id="${CSS.escape(e.from)}"]`);
    const toEl = canvas.querySelector(`[data-node-id="${CSS.escape(e.to)}"]`);
    if (!fromEl || !toEl) continue;

    const r1 = fromEl.getBoundingClientRect();
    const r2 = toEl.getBoundingClientRect();
    const sameCol = Math.abs(r1.left - r2.left) < 40;

    let x1, y1, x2, y2, d;
    if (sameCol) {
      x1 = r1.right - canvasRect.left;
      y1 = r1.top + r1.height / 2 - canvasRect.top;
      x2 = r2.right - canvasRect.left + 2;
      y2 = r2.top + r2.height / 2 - canvasRect.top;
      const bulge = Math.max(36, Math.abs(y2 - y1) * 0.35);
      d = `M ${x1} ${y1} C ${x1 + bulge} ${y1}, ${x2 + bulge} ${y2}, ${x2} ${y2}`;
    } else if (r2.left >= r1.left) {
      x1 = r1.right - canvasRect.left;
      y1 = r1.top + r1.height / 2 - canvasRect.top;
      x2 = r2.left - canvasRect.left - 2;
      y2 = r2.top + r2.height / 2 - canvasRect.top;
      const dx = Math.max(44, Math.abs(x2 - x1) * 0.5);
      d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
    } else {
      x1 = r1.left - canvasRect.left;
      y1 = r1.top + r1.height / 2 - canvasRect.top;
      x2 = r2.right - canvasRect.left + 2;
      y2 = r2.top + r2.height / 2 - canvasRect.top;
      const dx = Math.max(44, Math.abs(x1 - x2) * 0.5);
      d = `M ${x1} ${y1} C ${x1 - dx} ${y1}, ${x2 + dx} ${y2}, ${x2} ${y2}`;
    }

    const colorKey = e.status;
    const stroke = statusColor[colorKey] || "#0066dc";
    const dash = e.kind === "handoff" ? 'stroke-dasharray="5 4"' : "";
    paths += `<path class="flow-edge ${e.kind}" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${d}" fill="none" stroke="${stroke}" stroke-width="1.8" ${dash} marker-end="url(#arrow-${colorKey})" />`;
  }
  svg.innerHTML = defs + paths;
}

export function renderFlow() {
  const canvas = document.getElementById("flowCanvas");
  if (!canvas) return;
  if (state.currentTab !== "flow") return;

  const hasTasks = state.snapshot.tasks.length > 0;
  const connectBtn = document.getElementById("connectModeBtn");
  const handoffsToggle = document.getElementById("showHandoffsToggle");
  if (connectBtn) connectBtn.disabled = !hasTasks;
  if (handoffsToggle) handoffsToggle.disabled = !hasTasks;
  if (!hasTasks && state.connectMode) toggleConnectMode(false);

  const stages = getEffectiveStages();
  if (state.flowMode === "dag") {
    renderDagFlow(canvas);
  } else {
    renderSwimlaneFlow(canvas, stages);
  }
  requestAnimationFrame(() => drawFlowEdges());
}

export function highlightFlowPath(rootId) {
  if (state.connectMode) return;
  const canvas = document.getElementById("flowCanvas");
  if (!canvas) return;
  const edges = buildFlowEdges();
  const related = new Set([rootId]);

  const walk = (dir) => {
    const queue = [rootId];
    const seen = new Set([rootId]);
    while (queue.length) {
      const cur = queue.shift();
      for (const e of edges) {
        if (dir === "up" && e.to === cur && !seen.has(e.from)) {
          seen.add(e.from);
          related.add(e.from);
          queue.push(e.from);
        }
        if (dir === "down" && e.from === cur && !seen.has(e.to)) {
          seen.add(e.to);
          related.add(e.to);
          queue.push(e.to);
        }
      }
    }
  };
  walk("up");
  walk("down");

  canvas.querySelectorAll(".flow-node").forEach((n) => {
    const id = n.dataset.nodeId;
    n.classList.toggle("is-highlighted", related.has(id));
    n.classList.toggle("is-dimmed", !related.has(id));
  });
  canvas.querySelectorAll(".flow-edge").forEach((p) => {
    const match = related.has(p.dataset.from) && related.has(p.dataset.to);
    p.classList.toggle("is-highlighted", match);
    p.classList.toggle("is-dimmed", !match);
  });
}

export function clearFlowHighlight() {
  const canvas = document.getElementById("flowCanvas");
  if (!canvas) return;
  canvas.querySelectorAll(".flow-node, .flow-edge").forEach((el) => {
    el.classList.remove("is-highlighted", "is-dimmed");
  });
}

export function toggleConnectMode(forceState) {
  state.connectMode = typeof forceState === "boolean" ? forceState : !state.connectMode;
  state.connectSourceId = null;
  const btn = document.getElementById("connectModeBtn");
  const hint = document.getElementById("connectModeHint");
  if (btn) btn.classList.toggle("is-active", state.connectMode);
  if (hint) hint.hidden = !state.connectMode;
  renderFlow();
}

export async function onFlowNodeClick(taskId, onOpenTaskEdit) {
  if (!state.connectMode) {
    onOpenTaskEdit(taskId);
    return;
  }
  if (!state.connectSourceId) {
    state.connectSourceId = taskId;
    renderFlow();
    return;
  }
  if (state.connectSourceId === taskId) {
    state.connectSourceId = null;
    renderFlow();
    return;
  }
  const target = state.snapshot.tasks.find((t) => t.id === taskId);
  if (!target) {
    state.connectSourceId = null;
    return;
  }
  const deps = new Set(target.depends_on || []);
  if (deps.has(state.connectSourceId)) {
    deps.delete(state.connectSourceId);
  } else {
    deps.add(state.connectSourceId);
  }
  const sourceId = state.connectSourceId;
  state.connectSourceId = null;
  await apiJson(`/api/tasks/${encodeURIComponent(taskId)}`, "PATCH", {
    depends_on: [...deps],
    actor: "human",
  });
  if (sourceId) state.refreshSnapshot();
}
