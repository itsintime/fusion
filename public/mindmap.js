/* Fusion Interactive Mind Map — NotebookLM Pastel Tree + Task Sync */
let tree = { id: "root", label: "Fusion 项目流程", children: [] };
let agents = [];
let apiModels = [];
let selectedId = "root";
let editingId = null;
let pan = { x: 80, y: 120 };
let zoom = 1;
let undoStack = [];
let redoStack = [];
let saveTimer = null;
let isDirtyTyping = false;

const NODE_H = 38;
const V_GAP = 14;
const L1_EXTRA_GAP = 22;
const H_GAP = 66;
const TOGGLE_SPACE = 30;

const viewportEl = document.getElementById("mmViewport");
const stageEl = document.getElementById("mmStage");
const svgEl = document.getElementById("mmSvg");
const nodesEl = document.getElementById("mmNodes");
const measureEl = document.getElementById("mmMeasure");

import { apiFetch, apiJson, projectUrl } from "/js/api.js";

for (const link of document.querySelectorAll('a[href="/"]')) link.href = projectUrl("/");
let version = 0;
let dirty = false;
let saving = null;
let busy = false;
const saveState = document.getElementById("mmSaveState");
const historyDialog = document.getElementById("mmHistory");

function branchLock(id, node = tree, inherited = "") {
  const lock = inherited === "full" ? inherited : node.lock || inherited;
  if (id === node.id) return lock;
  for (const child of node.children) {
    const found = branchLock(id, child, lock);
    if (found !== null) return found;
  }
  return null;
}

function containsLock(node) {
  return !!node.lock || node.children.some(containsLock);
}

/* ---------- helpers ---------- */
function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function uid() {
  return "mm_" + Math.random().toString(36).slice(2, 10);
}
function cloneTree(t = tree) {
  return JSON.parse(JSON.stringify(t));
}
function findNodeAndParent(id, node = tree, parent = null, depth = 0) {
  if (!node) return null;
  if (node.id === id) return { node, parent, depth };
  for (const child of node.children || []) {
    const found = findNodeAndParent(id, child, node, depth + 1);
    if (found) return found;
  }
  return null;
}
function walkTree(node, fn, depth = 0, parent = null) {
  fn(node, depth, parent);
  for (const c of node.children || []) walkTree(c, fn, depth + 1, node);
}
function showToast(msg) {
  const el = document.getElementById("mmToast");
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.hidden = true; }, 2200);
}
function measureNodeWidth(node) {
  measureEl.textContent = node.label || "未命名";
  let w = Math.ceil(measureEl.getBoundingClientRect().width) + 32;
  if (node.status) w += 14;
  if (node.lock) w += 22;
  if (node.assignee) {
    const ag = agents.find((a) => a.id === node.assignee);
    measureEl.textContent = `@${ag ? ag.name : node.assignee}`;
    w += Math.ceil(measureEl.getBoundingClientRect().width) + 20;
  }
  return Math.max(92, Math.min(340, w));
}

/* ---------- history & save ---------- */
function pushUndo() {
  undoStack.push(cloneTree());
  if (undoStack.length > 40) undoStack.shift();
  redoStack = [];
  updateHistoryBtns();
}
function updateHistoryBtns() {
  document.getElementById("undoBtn").disabled = undoStack.length === 0;
  document.getElementById("redoBtn").disabled = redoStack.length === 0;
}
function undo() {
  if (!undoStack.length) return;
  redoStack.push(cloneTree());
  tree = undoStack.pop();
  if (!findNodeAndParent(selectedId)) selectedId = tree.id;
  updateHistoryBtns();
  renderAll();
  scheduleSave();
}
function redo() {
  if (!redoStack.length) return;
  undoStack.push(cloneTree());
  tree = redoStack.pop();
  if (!findNodeAndParent(selectedId)) selectedId = tree.id;
  updateHistoryBtns();
  renderAll();
  scheduleSave();
}
function scheduleSave() {
  dirty = true;
  saveState.textContent = "保存中…";
  saveState.classList.add("is-saving");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 420);
}

async function readResponse(res) {
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "请求失败");
  return data;
}

function saved(data) {
  version = data.version;
  saveState.textContent = "已保存 · v" + version;
  saveState.classList.remove("is-saving");
  document.getElementById("mmReload").hidden = true;
}

function applyMap(data) {
  tree = data.tree;
  saved(data);
  if (!findNodeAndParent(selectedId)) selectedId = tree.id;
  undoStack = [];
  redoStack = [];
  updateHistoryBtns();
  renderAll();
}

function failed(error) {
  saveState.textContent = dirty ? "尚未保存" : "操作失败";
  saveState.classList.remove("is-saving");
  document.getElementById("mmReload").hidden = false;
  showToast(error.message);
}

async function saveNow() {
  clearTimeout(saveTimer);
  if (saving) return saving;
  saving = (async () => {
    while (dirty) {
      dirty = false;
      try {
        const data = await readResponse(await apiJson("/api/mindmap", "PUT", {tree, version, actor:"human"}));
        saved(data);
        if (!dirty && !editingId && !isDirtyTyping) {
          tree = data.tree;
          renderAll();
        }
      } catch (error) {
        dirty = true;
        failed(error);
        return false;
      }
    }
    return true;
  })();
  try { return await saving; } finally { saving = null; }
}

async function reloadMap() {
  if (dirty && !confirm("放弃尚未保存的本地修改并重新载入？")) return;
  try {
    const data = await readResponse(await apiFetch("/api/mindmap"));
    dirty = false;
    applyMap(data);
  } catch (error) { failed(error); }
}

window.addEventListener("beforeunload", event => {
  if (dirty || saving || busy) { event.preventDefault(); event.returnValue = ""; }
});

/* ---------- layout & render ---------- */
function computeLayout(root) {
  const placed = new Map(); // id -> { node, depth, x, y, w, h }
  const edges = [];

  function measureSubtree(node, depth) {
    const w = measureNodeWidth(node);
    const visibleChildren = node.collapsed ? [] : node.children || [];
    if (visibleChildren.length === 0) {
      return { node, depth, w, subH: NODE_H, children: [] };
    }
    const childBoxes = visibleChildren.map((c) => measureSubtree(c, depth + 1));
    const gap = depth === 0 ? V_GAP + L1_EXTRA_GAP : V_GAP;
    const totalChildrenH = childBoxes.reduce((sum, b) => sum + b.subH, 0) + gap * (childBoxes.length - 1);
    return {
      node,
      depth,
      w,
      subH: Math.max(NODE_H, totalChildrenH),
      gap,
      totalChildrenH,
      children: childBoxes,
    };
  }

  const rootBox = measureSubtree(root, 0);

  function assignPos(box, x, topY) {
    const y = topY + box.subH / 2 - NODE_H / 2;
    placed.set(box.node.id, { node: box.node, depth: box.depth, x, y, w: box.w, h: NODE_H });

    if (box.children.length > 0) {
      let curY = topY + (box.subH - box.totalChildrenH) / 2;
      const childX = x + box.w + TOGGLE_SPACE + H_GAP;
      for (const ch of box.children) {
        edges.push({ from: box.node.id, to: ch.node.id });
        assignPos(ch, childX, curY);
        curY += ch.subH + box.gap;
      }
    }
  }

  assignPos(rootBox, 40, 40);
  return { placed, edges };
}

function renderAll() {
  document.getElementById("mmDocTitle").textContent = tree.label || "项目思维导图";
  const { placed, edges } = computeLayout(tree);

  // Render Bezier curves
  let maxX = 0;
  let maxY = 0;
  for (const p of placed.values()) {
    maxX = Math.max(maxX, p.x + p.w + 80);
    maxY = Math.max(maxY, p.y + p.h + 80);
  }
  svgEl.setAttribute("width", String(maxX));
  svgEl.setAttribute("height", String(maxY));

  let paths = "";
  for (const e of edges) {
    const a = placed.get(e.from);
    const b = placed.get(e.to);
    if (!a || !b) continue;
    const x1 = a.x + a.w + 27; // right edge of circular < toggle
    const y1 = a.y + a.h / 2;
    const x2 = b.x;
    const y2 = b.y + b.h / 2;
    const dx = Math.max(36, (x2 - x1) * 0.52);
    const isHi = selectedId === e.from || selectedId === e.to;
    paths += `<path class="mm-edge${isHi ? " is-highlight" : ""}" d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" />`;
  }
  svgEl.innerHTML = paths;

  // Render HTML pill nodes
  let nodesHtml = "";
  for (const p of placed.values()) {
    const n = p.node;
    const depthCls = p.depth <= 3 ? `depth-${p.depth}` : "depth-deep";
    const colorCls = n.color && n.color !== "auto" ? `color-${n.color}` : "";
    const isSel = selectedId === n.id;
    const hasChildren = (n.children || []).length > 0;
    const ag = n.assignee ? agents.find((a) => a.id === n.assignee) : null;

    nodesHtml += `<div class="mm-node-wrap ${depthCls}${hasChildren ? "" : " no-children"}${isSel ? " is-selected-wrap" : ""}" style="left:${p.x}px; top:${p.y}px;">
      <div class="mm-node ${depthCls} ${colorCls}${isSel ? " is-selected" : ""}" style="width:${p.w}px" data-mm-id="${esc(n.id)}">
        ${n.lock ? '<span title="' + (n.lock === "full" ? "完全锁定" : "结构锁定") + '">🔒</span>' : ""}
        ${n.status ? `<span class="mm-st-dot st-${esc(n.status)}" title="${esc(n.status)}"></span>` : ""}
        ${
          editingId === n.id
            ? `<input class="mm-inline-input" id="mmInlineInput" value="${esc(n.label)}" />`
            : `<span class="mm-node-label">${esc(n.label)}</span>`
        }
        ${n.assignee ? `<span class="mm-owner-tag">@${esc(ag ? ag.name : n.assignee)}</span>` : ""}
      </div>
      ${hasChildren ? `<button type="button" class="mm-toggle" data-toggle-id="${esc(n.id)}" title="${n.collapsed ? "展开子节点" : "折叠子节点"}">${n.collapsed ? "&gt;" : "&lt;"}</button>` : ""}
      <button type="button" class="mm-quick-add" data-add-id="${esc(n.id)}" title="添加子节点 (Tab)">+</button>
    </div>`;
  }
  nodesEl.innerHTML = nodesHtml;

  if (editingId) {
    const inp = document.getElementById("mmInlineInput");
    if (inp) {
      inp.focus();
      inp.select();
      inp.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          commitInlineEdit(inp.value);
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          editingId = null;
          renderAll();
        }
      });
      inp.addEventListener("blur", () => commitInlineEdit(inp.value));
    }
  }

  applyTransform();
  renderInspector();
  renderMmModelsStatus();
}

function renderMmModelsStatus() {
  const dotsEl = document.getElementById("mmModelsDots");
  const textEl = document.getElementById("mmModelsText");
  const countEl = document.getElementById("mmMpCount");
  const listEl = document.getElementById("mmModelsList");
  if (!dotsEl || !textEl || !listEl) return;

  const apiIds = new Set((apiModels || []).map((m) => m.id));
  const map = new Map();
  for (const a of agents || []) {
    map.set(a.id, { id: a.id, name: a.name, model: a.model, role: a.role, status: a.status, isApi: apiIds.has(a.id) });
  }
  for (const m of apiModels || []) {
    if (!map.has(m.id)) {
      map.set(m.id, { id: m.id, name: m.name, model: m.model, role: m.role, status: "idle", isApi: true });
    }
  }
  const items = Array.from(map.values());
  const online = items.filter((i) => i.status !== "offline").length;

  dotsEl.innerHTML = items.slice(0, 4).map((i) => `<i class="mm-mdot st-${esc(i.status)}"></i>`).join("");
  textEl.textContent = items.length ? `已接入 ${items.length} 个模型` : "暂未接入模型";
  if (countEl) countEl.textContent = `${online} 在线 / ${items.length} 总计`;

  if (!items.length) {
    listEl.innerHTML = `<div style="padding:14px; text-align:center; font-size:12px; color:#5a6f87;">暂无已接入模型</div>`;
    return;
  }
  listEl.innerHTML = items
    .map(
      (i) => `<div class="mm-mp-row">
      <span class="mm-mdot st-${esc(i.status)}" style="margin:0; width:9px; height:9px;"></span>
      <div class="mm-mp-info">
        <div class="mm-mp-name"><span>${esc(i.name)}</span><span class="mm-mp-kind ${i.isApi ? "api" : ""}">${i.isApi ? "API" : "MCP"}</span></div>
        <div class="mm-mp-sub">${esc(i.model)}${i.role ? ` · ${esc(i.role)}` : ""}</div>
      </div>
    </div>`
    )
    .join("");
}

function toggleMmModelsPopover(force) {
  const pop = document.getElementById("mmModelsPopover");
  if (!pop) return;
  pop.hidden = typeof force === "boolean" ? !force : !pop.hidden;
}

document.addEventListener("click", (e) => {
  const wrap = document.getElementById("mmModelsWrap");
  const pop = document.getElementById("mmModelsPopover");
  if (wrap && pop && !pop.hidden && !wrap.contains(e.target)) {
    pop.hidden = true;
  }
});

function applyTransform() {
  stageEl.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`;
  document.getElementById("zoomPct").textContent = `${Math.round(zoom * 100)}%`;
}

function fitToScreen() {
  const { placed } = computeLayout(tree);
  if (placed.size === 0) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of placed.values()) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + p.w + 40);
    maxY = Math.max(maxY, p.y + p.h);
  }
  const vw = viewportEl.clientWidth || window.innerWidth;
  const vh = viewportEl.clientHeight || window.innerHeight;
  const ins = document.getElementById("mmInspector");
  const insW = ins && !ins.hidden && window.innerWidth > 820 ? ins.offsetWidth + 24 : 0;
  const availW = Math.max(240, vw - insW);
  const contentW = Math.max(200, maxX - minX);
  const contentH = Math.max(120, maxY - minY);
  const padX = 90;
  const padY = 90;
  zoom = Math.max(0.42, Math.min(1.15, Math.min((availW - padX * 2) / contentW, (vh - padY * 2) / contentH)));
  pan.x = (availW - contentW * zoom) / 2 - minX * zoom;
  pan.y = (vh - contentH * zoom) / 2 - minY * zoom;
  applyTransform();
}

function zoomBy(delta, cx, cy) {
  const prevZoom = zoom;
  zoom = Math.max(0.35, Math.min(2.2, Number((zoom + delta).toFixed(2))));
  const rect = viewportEl.getBoundingClientRect();
  const px = cx ?? rect.width / 2;
  const py = cy ?? rect.height / 2;
  pan.x = px - ((px - pan.x) * zoom) / prevZoom;
  pan.y = py - ((py - pan.y) * zoom) / prevZoom;
  applyTransform();
}

/* ---------- node mutations ---------- */
function commitInlineEdit(val) {
  if (!editingId) return;
  const found = findNodeAndParent(editingId);
  const nextLabel = String(val || "").trim();
  editingId = null;
  if (found && nextLabel && nextLabel !== found.node.label) {
    pushUndo();
    found.node.label = nextLabel;
    scheduleSave();
  }
  renderAll();
}

function addChildToSelected() {
  if (branchLock(selectedId)) return showToast("分支已锁定");
  const found = findNodeAndParent(selectedId);
  if (!found) return;
  pushUndo();
  found.node.collapsed = false;
  const newNode = { id: uid(), label: "新分支节点", children: [] };
  found.node.children = found.node.children || [];
  found.node.children.push(newNode);
  selectedId = newNode.id;
  editingId = newNode.id;
  renderAll();
  scheduleSave();
}

function addSiblingToSelected() {
  const found = findNodeAndParent(selectedId);
  if (!found) return;
  if (!found.parent) {
    addChildToSelected();
    return;
  }
  if (branchLock(found.parent.id)) return showToast("分支已锁定");
  pushUndo();
  const siblings = found.parent.children || [];
  const idx = siblings.findIndex((c) => c.id === found.node.id);
  const newNode = { id: uid(), label: "同级节点", children: [] };
  siblings.splice(idx + 1, 0, newNode);
  selectedId = newNode.id;
  editingId = newNode.id;
  renderAll();
  scheduleSave();
}

function deleteSelectedNode() {
  const found = findNodeAndParent(selectedId);
  if (!found || !found.parent) return;
  if (branchLock(selectedId) || containsLock(found.node)) return showToast("请先解除分支锁定");
  pushUndo();
  found.parent.children = (found.parent.children || []).filter((c) => c.id !== found.node.id);
  selectedId = found.parent.id;
  editingId = null;
  renderAll();
  scheduleSave();
}

function toggleCollapse(id) {
  const found = findNodeAndParent(id);
  if (!found || !(found.node.children || []).length) return;
  found.node.collapsed = !found.node.collapsed;
  renderAll();
  scheduleSave();
}

function expandAll() {
  pushUndo();
  walkTree(tree, (n) => { n.collapsed = false; });
  renderAll();
  scheduleSave();
  fitToScreen();
}

function collapseAll() {
  pushUndo();
  walkTree(tree, (n, depth) => {
    if (depth >= 1 && (n.children || []).length > 0) n.collapsed = true;
  });
  renderAll();
  scheduleSave();
  fitToScreen();
}

/* ---------- inspector ---------- */
function populateAssigneeOptions() {
  const sel = document.getElementById("insAssignee");
  const prev = findNodeAndParent(selectedId)?.node.assignee || "";
  sel.innerHTML = `<option value="">未指派模型</option>` + agents
    .map((a) => `<option value="${esc(a.id)}">${esc(a.name)}${a.role ? ` (${esc(a.role)})` : ` (${esc(a.model)})`}</option>`)
    .join("");
  if (prev && !agents.some(a => a.id === prev)) sel.add(new Option(prev, prev));
  sel.value = prev;
}

function renderInspector() {
  const panel = document.getElementById("mmInspector");
  const found = findNodeAndParent(selectedId);
  if (!found || isDirtyTyping) {
    if (!found) panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const n = found.node;
  document.getElementById("insLabel").value = n.label || "";
  populateAssigneeOptions();
  document.getElementById("insAssignee").value = n.assignee || "";
  document.getElementById("insStatus").value = n.status || "";
  document.getElementById("insFiles").value = (n.files || []).join(", ");
  document.getElementById("insNote").value = n.note || "";
  const lock = branchLock(n.id);
  const inherited = found.parent && branchLock(found.parent.id);
  const select = document.getElementById("insLock");
  select.value = n.lock || "";
  select.disabled = !!inherited;
  document.getElementById("insInherited").textContent = inherited
    ? "继承上级" + (inherited === "full" ? "完全锁定" : "结构锁定") : "";
  for (const field of panel.querySelectorAll("input,textarea,select:not(#insLock),#insColorSwatches button")) {
    field.disabled = lock === "full";
  }
  document.getElementById("insDispatch").disabled = !found.parent || !!n.task_id || lock === "full";
  document.getElementById("insDeleteBtn").disabled = !found.parent || !!lock || containsLock(n);
  document.getElementById("insTaskLink").textContent = n.task_id ? `双向同步 · ${n.task_id}` : "规划中 · 尚未派发";

  const activeColor = n.color || "auto";
  document.querySelectorAll("#insColorSwatches button").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.color === activeColor);
  });
}

function closeInspector() {
  selectedId = null;
  document.getElementById("mmInspector").hidden = true;
  renderAll();
}

function bindInspectorInputs() {
  const updateSelected = (patchFn) => {
    const found = findNodeAndParent(selectedId);
    if (!found) return;
    patchFn(found.node);
    renderAll();
    scheduleSave();
  };

  document.getElementById("insLock").addEventListener("change", async e => {
    const value = e.target.value;
    const target = selectedId;
    if (!await saveNow() || selectedId !== target) return;
    updateSelected(n => { n.lock = value || undefined; });
    undoStack = [];
    redoStack = [];
    updateHistoryBtns();
    await saveNow();
  });

  const labelEl = document.getElementById("insLabel");
  labelEl.addEventListener("focus", () => { isDirtyTyping = true; pushUndo(); });
  labelEl.addEventListener("blur", () => { isDirtyTyping = false; });
  labelEl.addEventListener("input", () => updateSelected((n) => { n.label = labelEl.value || "未命名"; }));

  document.getElementById("insAssignee").addEventListener("change", (e) => {
    pushUndo();
    updateSelected((n) => { n.assignee = e.target.value || undefined; });
  });
  document.getElementById("insStatus").addEventListener("change", (e) => {
    pushUndo();
    updateSelected((n) => { n.status = e.target.value || undefined; });
  });

  const filesEl = document.getElementById("insFiles");
  filesEl.addEventListener("focus", () => { isDirtyTyping = true; pushUndo(); });
  filesEl.addEventListener("blur", () => { isDirtyTyping = false; });
  filesEl.addEventListener("input", () => updateSelected((n) => {
    const list = filesEl.value.split(",").map((s) => s.trim()).filter(Boolean);
    n.files = list.length ? list : undefined;
  }));

  const noteEl = document.getElementById("insNote");
  noteEl.addEventListener("focus", () => { isDirtyTyping = true; pushUndo(); });
  noteEl.addEventListener("blur", () => { isDirtyTyping = false; });
  noteEl.addEventListener("input", () => updateSelected((n) => { n.note = noteEl.value.trim() || undefined; }));

  document.querySelectorAll("#insColorSwatches button").forEach((btn) => {
    btn.addEventListener("click", () => {
      pushUndo();
      updateSelected((n) => { n.color = btn.dataset.color; });
    });
  });
}

/* ---------- task board sync & SVG export ---------- */
async function mapAction(action, body, message) {
  if (busy) return;
  busy = true;
  const app = document.querySelector(".mm-app");
  app.inert = true;
  try {
    if (!await saveNow()) return;
    const data = await readResponse(await apiJson("/api/mindmap/" + action, "POST", {version, ...body}));
    applyMap(data);
    if (action !== "dispatch") fitToScreen();
    showToast(message);
  } catch (error) { failed(error); }
  finally { busy = false; app.inert = false; }
}

function importFromTasks() {
  if (confirm("将按任务板重建整张导图。现有规划可从版本历史恢复，是否继续？")) {
    return mapAction("import-tasks", {}, "已从任务板导入");
  }
}

function pushSelectedNodeToTask() {
  return mapAction("dispatch", { ids:[selectedId] }, "已创建任务，后续修改将双向同步");
}

function syncAllToTasks() {
  const ids = [];
  walkTree(tree, (node, depth) => {
    if (depth && !node.task_id && (node.assignee || node.status) && branchLock(node.id) !== "full") ids.push(node.id);
  });
  if (!ids.length) return showToast("没有设置模型或状态的可派发规划节点");
  if (confirm("为 " + ids.length + " 个规划节点创建任务并开启双向同步？")) {
    return mapAction("dispatch", {ids}, "已派发 " + ids.length + " 个任务");
  }
}

function compareMaps(previous, current) {
  const flatten = root => {
    const rows = new Map();
    walkTree(root, ({children, ...node}, depth, parent) => {
      rows.set(node.id, {...node, parent:parent?.id, order:parent?.children.findIndex(c => c.id === node.id)});
    });
    return rows;
  };
  const old = flatten(previous), next = flatten(current);
  const names = { label:"名称", parent:"父节点", order:"顺序", assignee:"模型", status:"状态",
    lock:"锁定", note:"备注", files:"文件", task_id:"关联任务", color:"配色", collapsed:"折叠" };
  const changes = [];
  for (const [id, node] of old) {
    const now = next.get(id);
    if (!now) changes.push("− 删除 " + node.label);
    else for (const [key, name] of Object.entries(names)) {
      if (JSON.stringify(node[key]) !== JSON.stringify(now[key])) {
        changes.push(node.label + " · " + name + "  " + (node[key] ?? "无") + " → " + (now[key] ?? "无"));
      }
    }
  }
  for (const [id, node] of next) if (!old.has(id)) changes.push("＋ 新增 " + node.label);
  return changes;
}

async function showHistory() {
  try {
    if (!await saveNow()) return;
    const {versions} = await readResponse(await apiFetch("/api/mindmap/history"));
    if (!versions.length) return showToast("首次保存后可查看版本历史");
    const select = document.getElementById("mmRevision");
    const restore = document.getElementById("mmRestore");
    select.replaceChildren(...versions.map(v => new Option(
      "v" + v.id + " · " + new Date(v.created_at).toLocaleString() + " · " + v.actor, v.id)));
    select.selectedIndex = versions.length > 1 ? 1 : 0;
    const base = version;
    select.onchange = () => {
      const selected = versions[select.selectedIndex];
      const changes = compareMaps(selected.tree, tree);
      document.getElementById("mmChanges").textContent = changes.length
        ? "从 v" + selected.id + " 到当前版本的变化\n" + changes.join("\n") : "与当前版本相同";
      restore.disabled = !changes.length;
    };
    select.onchange();
    restore.onclick = () => {
      if (!confirm("恢复到 v" + select.value + " 并同步关联任务？")) return;
      historyDialog.close();
      return mapAction("restore", {id:Number(select.value), version:base}, "已恢复为新版本");
    };
    historyDialog.showModal();
  } catch (error) { failed(error); }
}

function exportMindMapSvg() {
  const { placed, edges } = computeLayout(tree);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of placed.values()) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + p.w + 48);
    maxY = Math.max(maxY, p.y + p.h);
  }
  const pad = 40;
  const w = Math.max(400, Math.ceil(maxX - minX + pad * 2));
  const h = Math.max(300, Math.ceil(maxY - minY + pad * 2));
  const ox = pad - minX;
  const oy = pad - minY;

  const palette = {
    0: ["#cad9fb", "#b1c7f6", "#152747"],
    1: ["#c7defa", "#a8cbf4", "#162a48"],
    2: ["#9ce0cc", "#7ecfb8", "#0f3329"],
    3: ["#e4ecfc", "#c9d8f6", "#1c3150"],
  };
  const overridePal = {
    blue: ["#c7defa", "#a8cbf4", "#162a48"],
    mint: ["#9ce0cc", "#7ecfb8", "#0f3329"],
    lavender: ["#cad9fb", "#b1c7f6", "#152747"],
    amber: ["#fde8bc", "#f4cf82", "#4c3004"],
  };

  let out = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif">`;
  out += `<rect width="100%" height="100%" fill="#ffffff"/>`;

  for (const e of edges) {
    const a = placed.get(e.from);
    const b = placed.get(e.to);
    if (!a || !b) continue;
    const x1 = a.x + ox + a.w + 27;
    const y1 = a.y + oy + a.h / 2;
    const x2 = b.x + ox;
    const y2 = b.y + oy + b.h / 2;
    const dx = Math.max(36, (x2 - x1) * 0.52);
    out += `<path d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" fill="none" stroke="#85a4e6" stroke-width="1.75" stroke-linecap="round"/>`;
  }

  for (const p of placed.values()) {
    const n = p.node;
    const [fill, stroke, text] = (n.color && overridePal[n.color]) || palette[Math.min(3, p.depth)];
    const nx = p.x + ox;
    const ny = p.y + oy;
    out += `<rect x="${nx}" y="${ny}" width="${p.w}" height="${p.h}" rx="10" fill="${fill}" stroke="${stroke}"/>`;
    const ag = n.assignee ? agents.find((a) => a.id === n.assignee) : null;
    const labelTxt = n.assignee ? `${n.label} · @${ag ? ag.name : n.assignee}` : n.label;
    out += `<text x="${nx + 14}" y="${ny + 24}" font-size="13.5" font-weight="${p.depth <= 2 ? 500 : 400}" fill="${text}">${esc(labelTxt)}</text>`;
    if ((n.children || []).length > 0) {
      const cx = nx + p.w + 17;
      const cy = ny + p.h / 2;
      out += `<circle cx="${cx}" cy="${cy}" r="10" fill="#d8e6fc" stroke="#a8c3f2"/>`;
      out += `<text x="${cx}" y="${cy + 4}" text-anchor="middle" font-size="11" font-weight="700" fill="#29497d">${n.collapsed ? "&gt;" : "&lt;"}</text>`;
    }
  }
  out += `</svg>`;

  const blob = new Blob([out], { type: "image/svg+xml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "fusion-mindmap.svg";
  a.click();
  URL.revokeObjectURL(url);
  showToast("已导出 fusion-mindmap.svg");
}

/* ---------- interactions (pan, zoom, clicks, shortcuts) ---------- */
let panStart = null;
viewportEl.addEventListener("pointerdown", (e) => {
  const toggleBtn = e.target.closest("[data-toggle-id]");
  if (toggleBtn) {
    e.stopPropagation();
    toggleCollapse(toggleBtn.dataset.toggleId);
    return;
  }
  const addBtn = e.target.closest("[data-add-id]");
  if (addBtn) {
    e.stopPropagation();
    selectedId = addBtn.dataset.addId;
    addChildToSelected();
    return;
  }
  const nodeEl = e.target.closest("[data-mm-id]");
  if (nodeEl) {
    e.stopPropagation();
    const id = nodeEl.dataset.mmId;
    if (selectedId !== id) {
      selectedId = id;
      renderAll();
    }
    return;
  }
  // Pan background
  panStart = { x: e.clientX - pan.x, y: e.clientY - pan.y };
  viewportEl.classList.add("is-panning");
});

window.addEventListener("pointermove", (e) => {
  if (!panStart) return;
  pan.x = e.clientX - panStart.x;
  pan.y = e.clientY - panStart.y;
  applyTransform();
});
window.addEventListener("pointerup", () => {
  panStart = null;
  viewportEl.classList.remove("is-panning");
});

nodesEl.addEventListener("dblclick", (e) => {
  const nodeEl = e.target.closest("[data-mm-id]");
  if (!nodeEl) return;
  e.stopPropagation();
  selectedId = nodeEl.dataset.mmId;
  if (branchLock(selectedId) === "full") return showToast("分支已完全锁定");
  editingId = selectedId;
  renderAll();
});

viewportEl.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (e.ctrlKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
      const rect = viewportEl.getBoundingClientRect();
      zoomBy(e.deltaY < 0 ? 0.09 : -0.09, e.clientX - rect.left, e.clientY - rect.top);
    } else {
      pan.x -= e.deltaX;
      pan.y -= e.deltaY;
      applyTransform();
    }
  },
  { passive: false }
);

window.addEventListener("keydown", (e) => {
  if (busy || historyDialog.open) return;
  const tag = (e.target && e.target.tagName) || "";
  const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
    if (inInput && !editingId) return;
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
    return;
  }
  if (inInput || editingId || tag === "BUTTON" || tag === "A") return;

  if (e.key === "Tab") {
    e.preventDefault();
    addChildToSelected();
  } else if (e.key === "Enter") {
    e.preventDefault();
    addSiblingToSelected();
  } else if (e.key === "F2") {
    e.preventDefault();
    if (selectedId && branchLock(selectedId) !== "full") {
      editingId = selectedId;
      renderAll();
    }
  } else if (e.key === "Delete" || e.key === "Backspace") {
    e.preventDefault();
    deleteSelectedNode();
  } else if (e.key === " ") {
    e.preventDefault();
    if (selectedId) toggleCollapse(selectedId);
  }
});

/* ---------- bootstrap & SSE ---------- */
async function init() {
  bindInspectorInputs();
  const [mmRes, snapRes] = await Promise.all([apiFetch("/api/mindmap"), apiFetch("/api/snapshot")]);
  if (snapRes.ok) {
    const snap = await snapRes.json();
    agents = snap.agents || [];
    apiModels = snap.api_models || [];
  }
  const initial = await readResponse(mmRes);
  tree = initial.tree;
  saved(initial);
  selectedId = tree.id;
  renderAll();
  fitToScreen();

  const es = new EventSource(projectUrl("/api/events"));
  es.addEventListener("update", async (ev) => {
    try {
      const parsed = JSON.parse(ev.data);
      if (
        parsed.type === "agent.updated" ||
        parsed.type === "agent.removed" ||
        parsed.type === "api_model.updated" ||
        parsed.type === "api_model.deleted" ||
        parsed.type === "cleanup"
      ) {
        const sRes = await apiFetch("/api/snapshot");
        if (sRes.ok) {
          const snap = await sRes.json();
          agents = snap.agents || [];
          apiModels = snap.api_models || [];
          renderAll();
        }
      }
      if (parsed.type === "mindmap.updated" && !dirty && !saving && !busy) {
        const data = await readResponse(await apiFetch("/api/mindmap"));
        if (!dirty && !saving && !busy && !editingId && !isDirtyTyping && data.version > version) {
          applyMap(data);
        }
      }
    } catch {
      // ignore
    }
  });
}

Object.assign(window, { undo, redo, importFromTasks, syncAllToTasks, showHistory, reloadMap,
  exportMindMapSvg, toggleMmModelsPopover, closeInspector, addChildToSelected,
  addSiblingToSelected, pushSelectedNodeToTask, deleteSelectedNode, expandAll,
  collapseAll, fitToScreen, zoomBy });
init().catch(failed);
