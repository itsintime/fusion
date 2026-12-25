import { avatar, chips, hueForId, state } from "../state.js";
import { esc, PRIORITY_LABEL, TASK_STATUS_LABEL } from "../utils.js";

export function renderTasks() {
  const tasks = state.snapshot.tasks || [];
  const cols = [
    { key: "todo", label: "待办" },
    { key: "in_progress", label: "进行中" },
    { key: "in_review", label: "待 Review" },
    { key: "done", label: "已完成" },
  ];
  if (tasks.some((t) => t.status === "blocked")) cols.push({ key: "blocked", label: "阻塞" });

  document.getElementById("kanbanBoard").innerHTML = cols
    .map((col) => {
      const list = tasks.filter((t) => t.status === col.key);
      return `<div class="kanban-col" data-status="${col.key}">
        <h3><span class="col-dot"></span><span>${col.label}</span><span class="col-count">${list.length}</span></h3>
        ${
          list.length
            ? list
                .map(
                  (t) => `<div class="task-card clickable prio-${esc(t.priority)}" data-action="open-task-edit" data-id="${esc(t.id)}">
              <div class="task-top"><span class="prio-tag">${PRIORITY_LABEL[t.priority] || esc(t.priority)}</span><span class="task-id">${esc(t.id)}</span></div>
              <div class="task-title">${esc(t.title)}</div>
              ${t.description ? `<div class="task-desc">${esc(t.description)}</div>` : ""}
              ${t.result_summary ? `<div class="task-result">✓ ${esc(t.result_summary)}</div>` : ""}
              ${chips(t.files)}
              <div class="task-footer">
                <span class="assignee">${t.assignee ? `${avatar(t.assignee, hueForId(t.assignee), "xs")}${esc(t.assignee)}` : `<span class="muted">未指派</span>`}</span>
                <select data-action="task-status-select" data-id="${esc(t.id)}">
                  ${["todo", "in_progress", "in_review", "done", "blocked"]
                    .map(
                      (s) =>
                        `<option value="${s}" ${s === t.status ? "selected" : ""}>${TASK_STATUS_LABEL[s] || s}</option>`
                    )
                    .join("")}
                </select>
              </div>
            </div>`
                )
                .join("")
            : `<div class="col-empty">暂无</div>`
        }
      </div>`;
    })
    .join("");
}
