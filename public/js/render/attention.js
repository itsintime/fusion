import { state } from "../state.js";
import { esc } from "../utils.js";

function collectAttentionItems() {
  const snap = state.snapshot || {};
  const items = [];

  for (const c of snap.conflicts || []) {
    const names = (c.agents || []).map((a) => a.name).join(" / ");
    items.push({
      priority: "P0",
      kind: "文件冲突",
      title: c.file || "未命名文件",
      sub: names ? `涉及：${names}` : "多个模型正在修改同一文件",
      target: "agents",
    });
  }

  const approvals = Array.isArray(window.fusionPendingApprovals)
    ? window.fusionPendingApprovals
    : [];
  for (const a of approvals) {
    items.push({
      priority: "P1",
      kind: "待审批",
      title: a.title || a.id,
      sub: "L2 项目任务等待你批准或暂缓",
      target: "management",
    });
  }

  for (const ag of snap.agents || []) {
    if (ag.status !== "blocked") continue;
    items.push({
      priority: "P1",
      kind: "等待确认",
      title: ag.name || ag.id,
      sub: ag.current_summary || "模型处于阻塞/等待输入状态",
      target: "agents",
    });
  }

  for (const t of snap.tasks || []) {
    if (t.status === "blocked") {
      items.push({
        priority: "P1",
        kind: "任务受阻",
        title: t.title || t.id,
        sub: t.result_summary || t.stage || "请排查阻塞原因",
        taskId: t.id,
      });
    } else if (t.status === "in_review") {
      const hasProject = new URLSearchParams(location.search).has("project");
      items.push({
        priority: "P2",
        kind: "待验收",
        title: t.title || t.id,
        sub: t.assignee ? `由 ${t.assignee} 提交，等待审查` : "等待独立审查或验收",
        target: hasProject ? "management" : undefined,
        taskId: hasProject ? undefined : t.id,
      });
    }
  }

  const currentProject = new URLSearchParams(location.search).get("project") || "";
  if (!currentProject && Array.isArray(window.fusionPortfolioProjects)) {
    for (const p of window.fusionPortfolioProjects) {
      if (p.archived) continue;
      for (const cf of p.conflictFiles || []) {
        items.push({
          priority: "P0",
          kind: "文件冲突",
          title: `${p.name} · ${cf.file}`,
          sub: (cf.agents || []).length ? `涉及：${cf.agents.join(" / ")}` : "多个模型同时编辑同一文件",
          projectId: p.id,
          target: "agents",
        });
      }
      for (const ap of p.pendingApprovals || []) {
        items.push({
          priority: "P1",
          kind: "待审批",
          title: `${p.name} · ${ap.title}`,
          sub: ap.note || "L2 项目任务等待你批准或暂缓",
          projectId: p.id,
          target: "management",
        });
      }
      for (const ag of p.resources || []) {
        if (ag.status === "blocked") {
          items.push({
            priority: "P1",
            kind: "等待确认",
            title: `${p.name} · ${ag.name || ag.id}`,
            sub: ag.current_summary || "模型等待你的输入或确认",
            projectId: p.id,
            target: "agents",
          });
        }
      }
    }
  }

  const order = { P0: 0, P1: 1, P2: 2 };
  return items.sort((a, b) => (order[a.priority] ?? 9) - (order[b.priority] ?? 9));
}

export function renderAttention() {
  const btn = document.getElementById("attentionBtn");
  const badge = document.getElementById("attentionCount");
  const label = document.getElementById("attentionSummary");
  const list = document.getElementById("attentionPopoverList");
  if (!btn || !badge || !list) return;

  const items = collectAttentionItems();
  const count = items.length;
  btn.classList.toggle("has-items", count > 0);
  badge.textContent = count > 99 ? "99+" : String(count);
  badge.hidden = count === 0;
  if (label) {
    label.textContent = count > 0 ? `${count} 项` : "已清空";
  }

  if (count === 0) {
    list.innerHTML = `<div class="at-empty">当前没有需要你处理的事项</div>`;
    return;
  }

  list.innerHTML = items
    .map((item) => {
      const pClass = item.priority === "P0" ? "is-p0" : item.priority === "P1" ? "is-p1" : "is-p2";
      const attrs = item.projectId
        ? `data-action="attention-open-project" data-project="${esc(item.projectId)}" data-tab="${esc(item.target || "management")}"`
        : item.taskId
        ? `data-action="attention-open-task" data-id="${esc(item.taskId)}"`
        : `data-action="attention-jump" data-tab="${esc(item.target || "agents")}"`;
      return `<button type="button" class="at-row" ${attrs}>
        <span class="at-tag ${pClass}">${esc(item.priority)}</span>
        <span class="at-main">
          <strong>${esc(item.kind)} · ${esc(item.title)}</strong>
          <small>${esc(item.sub)}</small>
        </span>
      </button>`;
    })
    .join("");
}

export function toggleAttentionPopover(force) {
  const pop = document.getElementById("attentionPopover");
  if (!pop) return;
  const modelsPop = document.getElementById("modelsPopover");
  if (modelsPop) modelsPop.hidden = true;
  const nextHidden = typeof force === "boolean" ? !force : !pop.hidden;
  pop.hidden = nextHidden;
  if (!nextHidden) renderAttention();
}

export function closeAttentionPopover() {
  const pop = document.getElementById("attentionPopover");
  if (pop) pop.hidden = true;
}
