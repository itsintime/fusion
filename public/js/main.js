import { mountProjects } from "/projects.js";
import { mountManagement } from "/management.js";
import { apiFetch, apiJson, projectUrl } from "./api.js";
import {
  addStageDraft,
  applyApiPreset,
  copyMcpConfig,
  deleteApiModel,
  deleteEditingTask,
  moveStageDraft,
  openApiRunModal,
  openConnectModal,
  openStagesModal,
  openTaskCreate,
  openTaskEdit,
  removeStageDraft,
  renderApiModelsModalList,
  resetDefaultStages,
  saveWorkflowStages,
  switchConnectTab,
  testApiModelBtn,
  updateAutoDispatchVisibility,
} from "./modals.js";
import { initHud, toggleHudDrawer } from "./hud.js";
import { initNotifyButton, maybeNotifyFromSse, toggleNotifications } from "./notify.js";
import {
  renderAgents,
  renderAgentSelects,
  renderConflicts,
  renderCounts,
  renderModelsStatus,
  renderPageActions,
  renderStats,
  renderWorkspaceGit,
  toggleModelsPopover,
} from "./render/agents.js";
import {
  closeAttentionPopover,
  renderAttention,
  toggleAttentionPopover,
} from "./render/attention.js";
import { renderActivities, renderMemories, renderMessages } from "./render/feeds.js";
import {
  clearFlowHighlight,
  drawFlowEdges,
  highlightFlowPath,
  onFlowNodeClick,
  renderFlow,
  renderStageSelects,
  toggleConnectMode,
} from "./render/flow.js";
import { renderTasks } from "./render/tasks.js";
import { state } from "./state.js";
import { clock, PAGE_META, splitList, THEMES } from "./utils.js";

function render() {
  renderCounts();
  renderAttention();
  renderModelsStatus();
  renderApiModelsModalList();
  renderWorkspaceGit();
  renderPageActions();
  renderAgentSelects();
  renderStageSelects();
  renderStats();
  renderConflicts();
  renderAgents();
  renderFlow();
  renderTasks();
  renderMemories();
  renderMessages();
  renderActivities();
  const timeEl = document.getElementById("serverTime");
  if (timeEl) {
    timeEl.textContent = state.snapshot.server_time ? `同步于 ${clock(state.snapshot.server_time)}` : "";
  }
}

async function refreshSnapshot() {
  const res = await apiFetch("/api/snapshot");
  if (res.ok) {
    const prev = state.snapshot;
    const next = await res.json();
    state.snapshot = next;
    maybeNotifyFromSse(prev, next);
    render();
  }
}

function switchTab(tab) {
  if (!PAGE_META[tab]) return;
  state.currentTab = tab;
  document.querySelectorAll(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  document.querySelector("nav.tabs .tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  document.querySelectorAll(".section").forEach((s) => s.classList.toggle("active", s.id === `tab-${tab}`));
  document.getElementById("statsBar").hidden = tab !== "agents";
  const [title, desc] = PAGE_META[tab];
  document.getElementById("pageTitle").textContent = title;
  document.getElementById("pageDesc").textContent = desc;
  const crumb = document.getElementById("toolbarCurrent");
  if (crumb) crumb.textContent = title;
  renderPageActions();
  if (tab === "flow") renderFlow();
}

state.render = render;
state.refreshSnapshot = refreshSnapshot;
state.switchTab = switchTab;

function setTheme(theme) {
  if (!THEMES.includes(theme)) return;
  document.documentElement.setAttribute("data-theme", theme);
  document.getElementById("themeCss").setAttribute("href", `/themes/${theme}.css`);
}

async function runCleanup(target, confirmMsg) {
  if (confirmMsg && !window.confirm(confirmMsg)) return;
  await apiJson("/api/cleanup", "POST", { target });
  refreshSnapshot();
}

/* ---------- centralized event delegation (no inline onclick) ---------- */
document.addEventListener("click", async (e) => {
  const targetEl = e.target instanceof Element ? e.target : null;
  if (!targetEl) return;

  // Close models/attention popovers when clicking outside
  const wrap = document.getElementById("modelsStatusWrap");
  const pop = document.getElementById("modelsPopover");
  if (wrap && pop && !pop.hidden && !wrap.contains(targetEl)) {
    pop.hidden = true;
  }
  const atWrap = document.getElementById("attentionWrap");
  const atPop = document.getElementById("attentionPopover");
  if (atWrap && atPop && !atPop.hidden && !atWrap.contains(targetEl)) {
    atPop.hidden = true;
  }

  const actionEl = targetEl.closest("[data-action]");
  if (!actionEl) return;
  const action = actionEl.dataset.action;

  switch (action) {
    case "enter-hud":
      closeAttentionPopover();
      toggleHudDrawer();
      break;
    case "toggle-attention-popover":
      toggleAttentionPopover();
      break;
    case "attention-open-project": {
      closeAttentionPopover();
      const pid = actionEl.dataset.project;
      const tab = actionEl.dataset.tab || "management";
      if (pid) {
        const nextUrl = new URL(location.origin + "/");
        nextUrl.searchParams.set("project", pid);
        nextUrl.searchParams.set("tab", tab);
        location.assign(nextUrl);
      }
      break;
    }
    case "attention-jump":
      closeAttentionPopover();
      if (actionEl.dataset.tab) switchTab(actionEl.dataset.tab);
      break;
    case "attention-open-task":
      closeAttentionPopover();
      if (actionEl.dataset.id) openTaskEdit(actionEl.dataset.id);
      break;
    case "open-workspace": {
      const workspace = actionEl.dataset.workspace;
      const tool = actionEl.dataset.tool || "";
      if (!workspace) break;
      const res = await apiJson("/api/open-workspace", "POST", { workspace, tool });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        window.alert(err.error || "无法打开工作区目录");
      }
      break;
    }
    case "toggle-models-popover":
      closeAttentionPopover();
      toggleModelsPopover();
      break;
    case "open-connect-modal":
      openConnectModal(actionEl.dataset.tab || "api");
      break;
    case "refresh-snapshot":
      refreshSnapshot();
      break;
    case "toggle-notify":
      await toggleNotifications();
      break;
    case "toggle-connect-mode":
      toggleConnectMode();
      break;
    case "open-stages-modal":
      openStagesModal();
      break;
    case "open-task-create":
      openTaskCreate(actionEl.dataset.stage || undefined, actionEl.dataset.assignee || undefined);
      break;
    case "open-task-edit":
      if (actionEl.dataset.id) openTaskEdit(actionEl.dataset.id);
      break;
    case "flow-node-click":
      if (actionEl.dataset.id) await onFlowNodeClick(actionEl.dataset.id, openTaskEdit);
      break;
    case "close-dialog": {
      const dlgId = actionEl.dataset.dialog;
      if (dlgId) document.getElementById(dlgId)?.close();
      break;
    }
    case "delete-editing-task":
      await deleteEditingTask();
      break;
    case "add-stage-draft":
      addStageDraft();
      break;
    case "move-stage":
      moveStageDraft(Number(actionEl.dataset.idx), Number(actionEl.dataset.dir));
      break;
    case "remove-stage":
      removeStageDraft(Number(actionEl.dataset.idx));
      break;
    case "reset-default-stages":
      resetDefaultStages();
      break;
    case "save-workflow-stages":
      await saveWorkflowStages();
      break;
    case "apply-api-preset":
      applyApiPreset(actionEl.dataset.preset || "custom");
      break;
    case "copy-mcp-config":
      await copyMcpConfig();
      break;
    case "test-api-model":
      if (actionEl.dataset.id) await testApiModelBtn(actionEl.dataset.id, actionEl);
      break;
    case "open-api-run":
      if (actionEl.dataset.id) openApiRunModal(actionEl.dataset.id);
      break;
    case "delete-api-model":
      if (actionEl.dataset.id) await deleteApiModel(actionEl.dataset.id);
      break;
    case "remove-agent":
      if (actionEl.dataset.id) {
        await apiFetch(`/api/agents/${encodeURIComponent(actionEl.dataset.id)}`, { method: "DELETE" });
        refreshSnapshot();
      }
      break;
    case "delete-memory":
      if (actionEl.dataset.id) {
        await apiFetch(`/api/memories/${encodeURIComponent(actionEl.dataset.id)}`, { method: "DELETE" });
        refreshSnapshot();
      }
      break;
    case "delete-message":
      if (actionEl.dataset.id) {
        await apiFetch(`/api/messages/${encodeURIComponent(actionEl.dataset.id)}`, { method: "DELETE" });
        refreshSnapshot();
      }
      break;
    case "cleanup":
      if (actionEl.dataset.target) {
        await runCleanup(actionEl.dataset.target, actionEl.dataset.confirm || "");
      }
      break;
    case "task-status-select":
      e.stopPropagation();
      break;
  }
});

document.addEventListener("change", async (e) => {
  const el = e.target instanceof Element ? e.target : null;
  if (!el) return;
  if (el.dataset.action === "task-status-select" && el.dataset.id) {
    const saved = await saveForm(`/api/tasks/${encodeURIComponent(el.dataset.id)}`, "PATCH", {
      status: el.value,
      actor: "human",
    });
    if (!saved) await refreshSnapshot();
  } else if (el.id === "taskAssigneeSelect") {
    updateAutoDispatchVisibility();
  }
});

document.addEventListener("input", (e) => {
  const el = e.target instanceof Element ? e.target : null;
  if (!el) return;
  if (el.dataset.action === "stage-draft-input") {
    const idx = Number(el.dataset.idx);
    if (!Number.isNaN(idx)) state.stagesDraft[idx] = el.value;
  }
});

const flowViewport = document.getElementById("flowViewport");
if (flowViewport) {
  flowViewport.addEventListener("mouseover", (e) => {
    const node = e.target instanceof Element ? e.target.closest(".flow-node") : null;
    if (node?.dataset.nodeId) highlightFlowPath(node.dataset.nodeId);
  });
  flowViewport.addEventListener("mouseout", (e) => {
    const node = e.target instanceof Element ? e.target.closest(".flow-node") : null;
    const related = e.relatedTarget instanceof Element ? e.relatedTarget.closest(".flow-node") : null;
    if (node && node !== related) clearFlowHighlight();
  });
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    const pop = document.getElementById("modelsPopover");
    if (pop) pop.hidden = true;
    closeAttentionPopover();
  }
});

/* ---------- tabs & controls ---------- */
const urlTheme = new URLSearchParams(location.search).get("theme");
setTheme(urlTheme && THEMES.includes(urlTheme) ? urlTheme : "hig");

document.querySelectorAll(".tab[data-tab]").forEach((b) =>
  b.addEventListener("click", () => switchTab(b.dataset.tab))
);
document.querySelectorAll("[data-flow-mode]").forEach((b) =>
  b.addEventListener("click", () => {
    state.flowMode = b.dataset.flowMode;
    document.querySelectorAll("[data-flow-mode]").forEach((x) => x.classList.toggle("active", x === b));
    renderFlow();
  })
);
document.querySelectorAll("[data-connect-tab]").forEach((b) =>
  b.addEventListener("click", () => switchConnectTab(b.dataset.connectTab))
);

const handoffToggle = document.getElementById("showHandoffsToggle");
if (handoffToggle) {
  handoffToggle.addEventListener("change", (e) => {
    state.showHandoffs = e.target.checked;
    renderFlow();
  });
}

let resizeTimer = null;
window.addEventListener("resize", () => {
  if (state.currentTab !== "flow") return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(drawFlowEdges, 80);
});

const params = new URLSearchParams(location.search);
const currentProject = params.get("project");
for (const link of document.querySelectorAll('a[href="/mindmap"]')) link.href = projectUrl("/mindmap");
mountProjects(document.getElementById("tab-projects"));
if (currentProject) mountManagement(document.getElementById("tab-management"));
const initialTab = params.get("tab") || (currentProject ? "agents" : "projects");
if (initialTab && PAGE_META[initialTab]) switchTab(initialTab);
const hubUrlEl = document.getElementById("hubUrl");
if (hubUrlEl) hubUrlEl.textContent = location.host;
document.getElementById("memSearch")?.addEventListener("input", renderMemories);

initNotifyButton();

/* ---------- forms ---------- */
async function saveForm(url,method,payload) {
  const response = await apiJson(url,method,payload);
  if (!response.ok) alert((await response.json()).error || "保存失败");
  return response.ok;
}

function bindForm(id, url, build) {
  const form = document.getElementById(id);
  if (!form) return;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    if (!(await saveForm(url, "POST", build(fd)))) return;
    e.target.reset();
  });
}

bindForm("memoryForm", "/api/memories", (fd) => ({
  namespace: fd.get("namespace") || "general",
  key: fd.get("key"),
  title: fd.get("title"),
  content: fd.get("content"),
  tags: splitList(fd.get("tags")),
  author_agent_id: "human",
}));

bindForm("messageForm", "/api/messages", (fd) => ({
  from_agent_id: "human",
  to_agent_id: fd.get("to_agent_id") || "*",
  kind: fd.get("kind"),
  subject: fd.get("subject"),
  body: fd.get("body"),
}));

document.getElementById("taskEditForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const id = String(fd.get("id") || "");
  const depends_on = Array.from(e.target.querySelectorAll('input[name="depends_on"]:checked')).map(
    (el) => el.value
  );
  const autoWrap = document.getElementById("taskAutoDispatchWrap");
  const autoCb = document.getElementById("taskAutoDispatch");
  const auto_dispatch = Boolean(autoWrap && !autoWrap.hidden && autoCb?.checked);

  const payload = {
    title: fd.get("title"),
    description: fd.get("description"),
    stage: fd.get("stage"),
    status: fd.get("status"),
    priority: fd.get("priority"),
    assignee: String(fd.get("assignee") || "").trim() || null,
    files: splitList(fd.get("files")),
    depends_on,
    result_summary: fd.get("result_summary"),
    auto_dispatch,
  };
  if (id) {
    if (!(await saveForm(`/api/tasks/${encodeURIComponent(id)}`, "PATCH", { ...payload, actor: "human" }))) return;
  } else {
    if (!(await saveForm("/api/tasks", "POST", { ...payload, created_by: "human" }))) return;
  }
  document.getElementById("taskEditModal").close();
  refreshSnapshot();
});

document.getElementById("apiModelForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const notice = document.getElementById("apiSaveNotice");
  const res = await apiJson("/api/api-models", "POST", {
    name: fd.get("name"),
    provider: fd.get("provider"),
    base_url: fd.get("base_url"),
    model: fd.get("model"),
    api_key: fd.get("api_key"),
    role: fd.get("role"),
    system_prompt: fd.get("system_prompt"),
  });
  const data = await res.json();
  if (!res.ok) {
    if (notice) notice.textContent = data.error || "保存失败";
    return;
  }
  e.target.elements.api_key.value = "";
  if (notice) notice.textContent = `已接入 ${data.api_model.name} ✓`;
  refreshSnapshot();
});

document.getElementById("apiRunForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const modelId = String(fd.get("model_id") || "");
  const btn = document.getElementById("apiRunSubmitBtn");
  const statusEl = document.getElementById("apiRunStatus");
  const resultBox = document.getElementById("apiRunResultBox");
  const reasoningWrap = document.getElementById("apiRunReasoningWrap");

  btn.disabled = true;
  btn.textContent = "思考中…";
  statusEl.textContent = "正在携带 Fusion 上下文请求模型…";

  try {
    const res = await apiJson(`/api/api-models/${encodeURIComponent(modelId)}/run`, "POST", {
      prompt: fd.get("prompt"),
      task_id: String(fd.get("task_id") || "") || undefined,
      include_context: e.target.elements.include_context.checked,
    });
    const data = await res.json();
    if (!res.ok) {
      statusEl.textContent = `调用失败：${data.error || res.status}`;
      return;
    }
    const r = data.result;
    resultBox.hidden = false;
    document.getElementById("apiRunReply").textContent = r.content || "";
    if (r.reasoning_content) {
      reasoningWrap.hidden = false;
      document.getElementById("apiRunReasoning").textContent = r.reasoning_content;
    } else {
      reasoningWrap.hidden = true;
    }
    statusEl.textContent = "已完成 ✓";
    refreshSnapshot();
  } catch (err) {
    statusEl.textContent = `请求异常：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    btn.disabled = false;
    btn.textContent = "发送执行";
  }
});

/* ---------- live SSE ---------- */
function connectSse() {
  const pill = document.getElementById("livePill");
  const es = new EventSource(projectUrl("/api/events"));
  es.addEventListener("snapshot", (ev) => {
    state.snapshot = JSON.parse(ev.data);
    pill.classList.remove("disconnected");
    pill.querySelector(".live-text").textContent = "LIVE";
    render();
  });
  let pending = null;
  es.addEventListener("update", (event) => {
    document.dispatchEvent(new CustomEvent("fusion:update",{detail:JSON.parse(event.data)}));
    clearTimeout(pending);
    pending = setTimeout(refreshSnapshot, 120);
  });
  es.onerror = () => {
    pill.classList.add("disconnected");
    pill.querySelector(".live-text").textContent = "RECONNECT";
  };
}

refreshSnapshot();
connectSse();
document.addEventListener("fusion:approvals", renderAttention);
initHud((targetTab) => {
  if (targetTab) switchTab(targetTab);
  render();
});
