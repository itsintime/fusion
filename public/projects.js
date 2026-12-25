import { apiFetch } from "/js/api.js";
import { esc } from "/js/utils.js";

const levels = ["观察", "建议", "自主开发", "高度自治"];
const current = new URLSearchParams(location.search).get("project") || "";

function navigate(id) {
  const url = new URL(location.href);
  if (id) url.searchParams.set("project", id);
  else url.searchParams.delete("project");
  location.assign(url);
}

async function request(path, method = "GET", body) {
  const response = await apiFetch(path, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "项目操作失败");
  return data;
}

function row(project) {
  const { id, name, path, level, paused, archived, priority, online, openTasks, blocked } = project;
  const state = archived ? "已归档" : paused ? "已暂停" : "已接入";
  return `<article class="pc-row" data-id="${esc(id)}">
    <div class="pc-info">
      <strong>${esc(name)}</strong> <span class="pc-state">${state}${id === current ? " · 当前" : ""}</span>
      <code>${esc(path)}</code>
      <div class="pc-metrics">在线 ${esc(online)}　未完成 ${esc(openTasks)}　<span class="${blocked ? "pc-blocked" : ""}">阻塞 ${esc(blocked)}</span></div>
    </div>
    <div class="pc-controls"><button class="ghost" data-op="history">授权记录</button>${archived ? '<button data-op="restore-project">取消归档</button>' : `
      <select aria-label="${esc(name)} 权限" data-setting="level">
        ${levels.map((label, i) => `<option value="${i+1}" ${i+1 === level ? "selected" : ""}>L${i+1} ${label}</option>`).join("")}
      </select>
      <select aria-label="${esc(name)} 优先级" data-setting="priority">
        ${["P0", "P1", "P2", "P3"].map(p => `<option ${p === priority ? "selected" : ""}>${p}</option>`).join("")}
      </select>
      <button data-op="pause">${paused ? "恢复" : "暂停"}</button>
      <button data-op="archive">归档</button>
      <button data-op="open" class="primary" ${current === id ? "disabled" : ""}>${current === id ? "当前项目" : "进入项目"}</button>`}
    </div>
    <div class="pc-history" hidden></div>
  </article>`;
}

function candidate(item, group) {
  return `<div class="pc-row" data-path="${esc(item.path)}">
    <div class="pc-info"><strong>${esc(item.name)}</strong><code>${esc(item.path)}</code></div>
    <div class="pc-controls">
      ${group === "ignored" ? "" : '<button data-op="add" class="primary">接入 L1</button>'}
      ${group === "candidates" ? '<button data-op="defer">稍后处理</button>' : '<button data-op="restore">移回待确认</button>'}
      ${group === "ignored" ? "" : '<button data-op="ignore">忽略</button>'}
    </div>
  </div>`;
}

function fold(label, rows) {
  return rows.length ? `<details><summary>${label} · ${rows.length}</summary>${rows.join("")}</details>` : "";
}

export function mountProjects(container) {
  const toolbar = document.getElementById("projectSelector");
  const discovery = "/api/projects/discover";
  const registry = "/api/projects";
  let projects = [], busy = false;
  container.innerHTML = `<div class="pc-center">
    <div class="pc-heading"><h2>项目中心</h2><select class="pc-switch"></select><button data-op="refresh">重新扫描</button></div>
    <form class="pc-controls">
      <input name="path" aria-label="项目目录" placeholder="输入项目绝对路径或 ~/ 开头的目录" required>
      <button class="primary" type="submit">手动接入</button>
    </form>
    <div role="status" aria-live="polite">正在读取项目…</div>
    <div class="pc-results"></div>
  </div>`;
  const form = container.querySelector("form");
  const message = container.querySelector('[role="status"]');
  const results = container.querySelector(".pc-results");

  async function refresh() {
    const [portfolio, scan] = await Promise.all([request("/api/portfolio"), request(discovery)]);
    projects = portfolio.projects;
    window.fusionPortfolioProjects = projects;
    document.dispatchEvent(new CustomEvent("fusion:approvals"));
    const active = projects.filter(p => !p.archived);
    for (const selector of [toolbar, container.querySelector(".pc-switch")].filter(Boolean)) {
      selector.setAttribute("aria-label", "切换项目");
      selector.replaceChildren(new Option("默认工作区", ""));
      for (const p of active) {
        const option = new Option(`${p.priority} · ${p.name}${p.paused ? "（已暂停）" : ""}`, p.id);
        option.title = p.path;
        selector.add(option);
      }
      if (current && !active.some(p => p.id === current)) selector.add(new Option("当前项目不可用", current));
      selector.value = current;
      selector.onchange = () => navigate(selector.value);
    }
    const total = field => active.reduce((n, p) => n + Number(p[field] || 0), 0);
    results.innerHTML = `
      <section>
        <div class="pc-heading"><h3>已接入 · ${active.length}</h3>
          <span class="muted">在线 ${total("online")}　未完成 ${total("openTasks")}　阻塞 ${total("blocked")}</span>
        </div>
        ${active.map(row).join("") || '<p class="muted">尚未接入项目。可从下方选择目录，或在上方手动添加。</p>'}
        ${fold("已归档", projects.filter(p => p.archived).map(row))}
      </section>
      <section>
        <h3>待确认 · ${scan.candidates.length}</h3>
        <p class="muted">${scan.unavailable ? "无法扫描" : "扫描目录"} <code>${esc(scan.root)}</code>。首次接入仅开启 L1 观察（纯只读），不会修改项目文件；如需模型报到接入与派单协作，请在接入后将权限调至 L2 或 L3。</p>
        ${scan.candidates.map(item => candidate(item, "candidates")).join("")}
        ${fold("稍后处理", scan.deferred.map(item => candidate(item, "deferred")))}
        ${fold("已忽略", scan.ignored.map(item => candidate(item, "ignored")))}
      </section>`;
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    message.textContent = "";
    results.inert = true;
    try {
      if (action) await action();
      await refresh();
    } catch (error) {
      message.textContent = error.message;
    } finally {
      busy = results.inert = false;
    }
  }

  async function add(path) {
    if (!confirm(`确认接入以下目录并仅开启 L1 观察权限？\n${path}`)) return;
    const created = await request(registry, "POST", { path, confirm: true });
    form.reset();
    message.textContent = `已按 L1 观察模式接入「${created.name}」。如需让模型报到与派单协作，请在下方将其权限调整为 L2 或 L3。`;
  }

  form.onsubmit = event => {
    event.preventDefault();
    run(() => add(form.elements.path.value.trim()));
  };
  container.addEventListener("click", event => {
    const button = event.target.closest("[data-op]");
    if (!button) return;
    const op = button.dataset.op;
    const { id, path } = button.closest(".pc-row")?.dataset || {};
    if (op === "open") return navigate(id);
    if (op === "history") {
      const history = button.closest(".pc-row").querySelector(".pc-history");
      history.hidden = !history.hidden;
      if (!history.hidden) {
        history.textContent = "正在读取…";
        request(registry + "/" + id + "/history").then(({ changes }) => {
          history.textContent = changes.map(change =>
            new Date(change.changed_at).toLocaleString("zh-CN") + "　" +
            (change.previous ? "L" + change.previous + " → " : "首次接入 ") + "L" + change.level
          ).join("\n") || "暂无授权记录";
        }).catch(error => { history.textContent = error.message; });
      }
      return;
    }
    run(async () => {
      if (op === "refresh") return;
      if (op === "add") return add(path);
      if (path) return request(discovery, "POST", { path, action: op });
      const project = projects.find(p => p.id === id);
      if (op === "archive" && !confirm(`归档并暂停「${project.name}」？协作数据会保留。`)) return;
      const changes = op === "pause" ? { paused: !project.paused } : { archived: op === "archive" };
      await request(registry + "/" + id, "PATCH", changes);
      if (id === current && changes.archived) navigate("");
    });
  });
  results.addEventListener("change", event => {
    const select = event.target;
    const key = select.dataset.setting;
    if (!key) return;
    const project = projects.find(p => p.id === select.closest(".pc-row").dataset.id);
    const value = key === "level" ? Number(select.value) : select.value;
    select.value = project[key];
    if (key === "level" && value > project.level &&
      !confirm(`确认将「${project.name}」从 L${project.level} 提升到 L${value} ${levels[value-1]}？`)) return;
    run(() => request(registry + "/" + project.id, "PATCH", { [key]: value }));
  });
  new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) run();
  }).observe(container);
  return run();
}
