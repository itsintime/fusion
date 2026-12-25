import { apiFetch, apiJson, projectUrl } from "./api.js";
import { fillAgentSelect, renderAgentSelects, toggleModelsPopover } from "./render/agents.js";
import { getEffectiveStages, renderStageSelects } from "./render/flow.js";
import { state } from "./state.js";
import { esc } from "./utils.js";

function renderTaskDepsPicker(editingTaskId, selectedDeps) {
  const box = document.getElementById("taskDepsPicker");
  if (!box) return;
  const candidates = (state.snapshot.tasks || []).filter((t) => t.id !== editingTaskId);
  if (!candidates.length) {
    box.innerHTML = `<span class="muted small">暂无其他可选任务</span>`;
    return;
  }
  const selected = new Set(selectedDeps || []);
  box.innerHTML = candidates
    .map(
      (t) => `<label class="dep-opt"><input type="checkbox" name="depends_on" value="${esc(t.id)}" ${selected.has(t.id) ? "checked" : ""} /><span>${esc(t.title)}</span><small>${esc(t.stage || "")}</small></label>`
    )
    .join("");
}

export function updateAutoDispatchVisibility() {
  const sel = document.getElementById("taskAssigneeSelect");
  const wrap = document.getElementById("taskAutoDispatchWrap");
  const cb = document.getElementById("taskAutoDispatch");
  if (!sel || !wrap || !cb) return;
  const assignee = (sel.value || "").trim();
  const isApiModel = Boolean(assignee && (state.snapshot.api_models || []).some((m) => m.id === assignee));
  wrap.hidden = !isApiModel;
  if (isApiModel) {
    cb.checked = true;
  } else {
    cb.checked = false;
  }
}

export function openTaskCreate(defaultStage, defaultAssignee) {
  renderStageSelects();
  const form = document.getElementById("taskEditForm");
  form.reset();
  renderAgentSelects();
  form.elements.id.value = "";
  form.elements.status.value = defaultAssignee ? "in_progress" : "todo";
  form.elements.priority.value = "medium";
  if (defaultStage) form.elements.stage.value = defaultStage;
  if (defaultAssignee) {
    fillAgentSelect(document.getElementById("taskAssigneeSelect"), "", "未指派", defaultAssignee);
    form.elements.assignee.value = defaultAssignee;
  }
  updateAutoDispatchVisibility();
  renderTaskDepsPicker("", []);
  document.getElementById("taskModalTitle").textContent = "新建流程节点 / 任务";
  document.getElementById("saveTaskModalBtn").textContent = "创建任务";
  document.getElementById("deleteTaskModalBtn").hidden = true;
  document.getElementById("taskEditModal").showModal();
}

export function openTaskEdit(taskId) {
  const t = (state.snapshot.tasks || []).find((x) => x.id === taskId);
  if (!t) return;
  renderStageSelects();
  const form = document.getElementById("taskEditForm");
  form.elements.id.value = t.id;
  form.elements.title.value = t.title || "";
  form.elements.description.value = t.description || "";
  form.elements.stage.value = t.stage || getEffectiveStages()[0];
  form.elements.status.value = t.status || "todo";
  form.elements.priority.value = t.priority || "medium";
  fillAgentSelect(document.getElementById("taskAssigneeSelect"), "", "未指派", t.assignee);
  form.elements.assignee.value = t.assignee || "";
  updateAutoDispatchVisibility();
  const cb = document.getElementById("taskAutoDispatch");
  if (cb && t.status !== "todo") {
    cb.checked = false;
  }
  form.elements.files.value = (t.files || []).join(", ");
  form.elements.result_summary.value = t.result_summary || "";
  renderTaskDepsPicker(t.id, t.depends_on || []);
  document.getElementById("taskModalTitle").textContent = "编辑共享任务";
  document.getElementById("saveTaskModalBtn").textContent = "保存修改";
  document.getElementById("deleteTaskModalBtn").hidden = false;
  document.getElementById("taskEditModal").showModal();
}

export async function deleteEditingTask() {
  const id = document.getElementById("taskEditForm").elements.id.value;
  if (!id) return;
  await apiFetch(`/api/tasks/${encodeURIComponent(id)}`, { method: "DELETE" });
  document.getElementById("taskEditModal").close();
  state.refreshSnapshot();
}

export function renderStagesEditor() {
  const box = document.getElementById("stagesEditorList");
  if (!box) return;
  box.innerHTML = state.stagesDraft
    .map(
      (st, idx) => `<div class="stage-row">
      <input value="${esc(st)}" data-action="stage-draft-input" data-idx="${idx}" />
      <button type="button" class="ghost icon-only" data-action="move-stage" data-idx="${idx}" data-dir="-1" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
      <button type="button" class="ghost icon-only" data-action="move-stage" data-idx="${idx}" data-dir="1" ${idx === state.stagesDraft.length - 1 ? "disabled" : ""} title="下移">↓</button>
      <button type="button" class="ghost icon-only" data-action="remove-stage" data-idx="${idx}" ${state.stagesDraft.length <= 1 ? "disabled" : ""} title="删除">✕</button>
    </div>`
    )
    .join("");
}

export function openStagesModal() {
  state.stagesDraft = [...getEffectiveStages()];
  renderStagesEditor();
  document.getElementById("stagesModal").showModal();
}

export function moveStageDraft(idx, dir) {
  const next = idx + dir;
  if (next < 0 || next >= state.stagesDraft.length) return;
  const [item] = state.stagesDraft.splice(idx, 1);
  state.stagesDraft.splice(next, 0, item);
  renderStagesEditor();
}

export function removeStageDraft(idx) {
  if (state.stagesDraft.length <= 1) return;
  state.stagesDraft.splice(idx, 1);
  renderStagesEditor();
}

export function addStageDraft() {
  const input = document.getElementById("newStageInput");
  const val = (input.value || "").trim();
  if (!val) return;
  if (!state.stagesDraft.includes(val)) state.stagesDraft.push(val);
  input.value = "";
  renderStagesEditor();
}

export function resetDefaultStages() {
  state.stagesDraft = ["规划设计", "核心开发", "联调测试", "验收发布"];
  renderStagesEditor();
}

export async function saveWorkflowStages() {
  const cleaned = state.stagesDraft.map((s) => s.trim()).filter(Boolean);
  if (!cleaned.length) return;
  await apiJson("/api/workflow/stages", "PUT", { stages: cleaned });
  document.getElementById("stagesModal").close();
  state.refreshSnapshot();
}

export function switchConnectTab(tab) {
  document
    .querySelectorAll("[data-connect-tab]")
    .forEach((b) => b.classList.toggle("active", b.dataset.connectTab === tab));
  document
    .querySelectorAll(".connect-pane")
    .forEach((p) => p.classList.toggle("active", p.id === `connectTab-${tab}`));
}

export function renderApiModelsModalList() {
  const box = document.getElementById("apiModelsModalList");
  if (!box) return;
  const list = state.snapshot.api_models || [];
  if (!list.length) {
    box.innerHTML = `<div class="muted small">暂无已接入的 API 模型，上方选一个 DeepSeek 预设即可快速添加。</div>`;
    return;
  }
  box.innerHTML = list
    .map(
      (m) => `<div class="api-saved-row">
        <div>
          <div><strong>${esc(m.name)}</strong> <code style="margin-left:4px;">${esc(m.model)}</code></div>
          <div class="muted small">${esc(m.base_url)} · Key: ${esc(m.api_key_masked || "环境变量/未填")}</div>
        </div>
        <div class="modal-actions">
          <button type="button" class="ghost" data-action="test-api-model" data-id="${esc(m.id)}">测试</button>
          <button type="button" class="primary" data-action="open-api-run" data-id="${esc(m.id)}">调用</button>
          <button type="button" class="danger-ghost" data-action="delete-api-model" data-id="${esc(m.id)}">删除</button>
        </div>
      </div>`
    )
    .join("");
}

export function openConnectModal(defaultTab = "api") {
  toggleModelsPopover(false);
  const origin = location.origin;
  document.getElementById("httpMcpUrl").textContent = origin + projectUrl("/mcp");
  document.getElementById("mcpConfigSnippet").textContent = JSON.stringify(
    {
      mcpServers: {
        fusion: {
          command: "node",
          args: [
            "/absolute/path/to/fusion/src/cli.ts",
            "mcp",
            "--name",
            "claude-code",
            "--model",
            "claude-sonnet-4",
            "--tool",
            "claude-code",
          ],
          env: { FUSION_URL: origin, FUSION_PROJECT_ID: new URLSearchParams(location.search).get("project") || undefined },
        },
      },
    },
    null,
    2
  );
  const copyBtn = document.getElementById("copyMcpBtn");
  if (copyBtn) copyBtn.textContent = "复制配置";
  const notice = document.getElementById("apiSaveNotice");
  if (notice) notice.textContent = "";
  renderApiModelsModalList();
  switchConnectTab(defaultTab);
  document.getElementById("connectModal").showModal();
}

export function applyApiPreset(preset) {
  const form = document.getElementById("apiModelForm");
  if (!form) return;
  if (preset === "deepseek-chat") {
    form.elements.provider.value = "deepseek";
    form.elements.name.value = "DeepSeek V3";
    form.elements.model.value = "deepseek-chat";
    form.elements.base_url.value = "https://api.deepseek.com";
    form.elements.role.value = "代码开发 & 通用协作";
  } else if (preset === "deepseek-reasoner") {
    form.elements.provider.value = "deepseek";
    form.elements.name.value = "DeepSeek R1";
    form.elements.model.value = "deepseek-reasoner";
    form.elements.base_url.value = "https://api.deepseek.com";
    form.elements.role.value = "深度推理 & 架构评审";
  } else {
    form.elements.provider.value = "openai-compatible";
    form.elements.name.value = "";
    form.elements.model.value = "";
    form.elements.base_url.value = "https://api.openai.com/v1";
    form.elements.role.value = "";
  }
}

export async function testApiModelBtn(id, btn) {
  const orig = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "测试中…";
  }
  try {
    const res = await apiFetch(`/api/api-models/${encodeURIComponent(id)}/test`, { method: "POST" });
    const data = await res.json();
    if (btn) {
      btn.textContent = data.ok ? `通了 ${data.latency_ms}ms` : "失败";
      setTimeout(() => {
        btn.textContent = orig;
        btn.disabled = false;
      }, 2400);
    }
    if (!data.ok && data.error) {
      alert(`测试失败：${data.error}`);
    }
    state.refreshSnapshot();
  } catch {
    if (btn) {
      btn.textContent = "异常";
      btn.disabled = false;
    }
  }
}

export async function deleteApiModel(id) {
  await apiFetch(`/api/api-models/${encodeURIComponent(id)}`, { method: "DELETE" });
  state.refreshSnapshot();
}

export function openApiRunModal(modelId) {
  toggleModelsPopover(false);
  const cm = document.getElementById("connectModal");
  if (cm && cm.open) cm.close();

  const m = (state.snapshot.api_models || []).find((x) => x.id === modelId);
  if (!m) return;

  const form = document.getElementById("apiRunForm");
  form.reset();
  form.elements.model_id.value = m.id;
  form.elements.include_context.checked = true;

  document.getElementById("apiRunTitle").textContent = `调用 ${m.name}`;
  document.getElementById("apiRunSub").textContent = `${m.model} · ${m.base_url}`;
  document.getElementById("apiRunStatus").textContent = "";
  document.getElementById("apiRunResultBox").hidden = true;
  document.getElementById("apiRunReasoningWrap").hidden = true;

  const taskSel = document.getElementById("apiRunTaskSelect");
  const openTasks = (state.snapshot.tasks || []).filter((t) => t.status !== "done");
  taskSel.innerHTML =
    `<option value="">不关联任务</option>` +
    openTasks.map((t) => `<option value="${esc(t.id)}">[${esc(t.stage)}] ${esc(t.title)}</option>`).join("");

  document.getElementById("apiRunModal").showModal();
}

export async function copyMcpConfig() {
  const btn = document.getElementById("copyMcpBtn");
  const text = document.getElementById("mcpConfigSnippet").textContent || "";
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      btn.textContent = "已复制 ✓";
      setTimeout(() => {
        btn.textContent = "复制配置";
      }, 1800);
    }
  } catch {
    if (btn) btn.textContent = "请手动复制";
  }
}
