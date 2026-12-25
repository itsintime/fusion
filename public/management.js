import { apiFetch, apiJson } from "/js/api.js";
import { esc, PRIORITY_LABEL, STATUS_LABEL, TASK_STATUS_LABEL } from "/js/utils.js";
import { state } from "/js/state.js";

const labels = {
  request:"申请审批", approve:"批准", reject:"拒绝", defer:"暂缓", dispatch:"派单", claim:"确认接单",
  submit:"提交验收", review:"独立审查", pass:"审查通过", return:"退回修改", settings:"调整策略",
  revoke:"撤销授权", rating:"修正评分", reserve:"预算预扣", budget_warning:"预算已达 80%",
  blocked:"任务受阻", in_review:"等待审查", done:"验收完成", conflict:"文件冲突", resolved:"冲突解除",
};
const tabs = ["任务与审批", "能力档案", "预算与通知", "审计记录"];
const field = (name, label, value, attrs = 'type="number" min="0" max="100" step="any"') =>
  `<label>${label}<input name="${name}" value="${esc(value)}" ${attrs}></label>`;
const check = (name, label, value) =>
  `<label class="mg-check"><input type="checkbox" name="${name}" ${value ? "checked" : ""}>${label}</label>`;
const button = (action, enabled = true, label = labels[action], primary = false) =>
  `<button value="${action}" class="${primary ? "primary" : "ghost"}" ${enabled ? "" : "disabled"}>${label}</button>`;

function taskCard(t, data) {
  const { level, agents } = data;
  const approval = t.approval?.state;
  const waiting = approval === "request" || approval === "defer";
  const permitted = level >= 2 && (approval === "approve" || (!approval && level > 2));
  const ready = permitted && !t.dependencies.length;
  const review = t.status === "in_review";
  const choices = review
    ? agents.filter(a => a.status !== "offline" && a.status !== "blocked" && a.id !== t.assignee)
    : t.ranked.filter(r => !t.assignee || r.id === t.assignee).map(r => ({ ...agents.find(a => a.id === r.id), rank: r.rank }));
  const select = `<select aria-label="${review ? "独立审查者" : "执行者"}" name="agent_id">
    ${choices.map(a => `<option value="${esc(a.id)}">${esc(a.name)}${review ? "" : " · " + a.rank + " 分"}</option>`).join("") || "<option value=''>暂无可用模型</option>"}</select>`;
  const canAct = ready && choices.length > 0;
  const approvalButtons = waiting
    ? button("approve", level >= 2, "批准此任务", true) + button("reject") + button("defer", approval !== "defer")
    : approval === "approve" ? "" : button("request", level >= 2, approval ? "重新申请" : "申请审批");
  const status = t.status === "todo" && t.assignee ? "已派单，待确认" : TASK_STATUS_LABEL[t.status];
  return `<form class="mg-box" data-task="${esc(t.id)}" data-scope="${esc(t.approval?.scope)}">
    <div class="mg-line"><strong>${esc(t.title)}</strong><span>${esc(PRIORITY_LABEL[t.priority])} · ${esc(status)}${t.assignee ? " · " + esc(t.assignee) : ""}</span>
      <b>${esc(({ request:"待审批", approve:"已批准", reject:"已拒绝", defer:"已暂缓" })[approval] || (level === 2 ? "需要审批" : ""))}</b></div>
    <small>${esc(t.id)} · ${esc(t.stage)} · ${esc(t.files.join("、") || "未指定文件")}</small>
    ${t.description ? `<div>${esc(t.description)}</div>` : ""}
    ${t.dependencies.length ? `<b>等待依赖 · ${esc(t.dependencies.join("、"))}</b>` : ""}
    ${t.approval?.note ? `<div>申请说明 · ${esc(t.approval.note)}</div>` : ""}
    ${t.result_summary ? `<div>交付记录 · ${esc(t.result_summary)}</div>` : ""}
    <div class="mg-line"><input aria-label="任务说明" name="note" maxlength="2000" placeholder="${review ? "审查结论与依据" : t.status === "in_progress" ? "变更、提交、测试与遗留问题" : "方案、替代方案、成本、风险与回退办法"}">
    ${approvalButtons}</div>
    ${t.status === "todo" ? `<div class="mg-line">${select}${!t.assignee ? button("dispatch", canAct, "派单", true) : ""}${button("claim", canAct, t.assignee ? "登记接单回执" : "登记认领")}</div>`
      : review ? `<div class="mg-line">${select}${button("pass", canAct, "登记通过", true)}${button("return", canAct)}</div>`
      : t.status === "in_progress" ? `<div>${button("submit", ready && !!t.assignee, "登记验收证据", true)}</div>` : ""}
  </form>`;
}

function formatTokens(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return (num / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return String(num);
}

function quotaRing(quota) {
  const known = typeof quota === "number" && Number.isFinite(quota);
  const pct = known ? Math.max(0, Math.min(100, quota)) : 0;
  const r = 15, c = 2 * Math.PI * r;
  const offset = c * (1 - pct / 100);
  const color = !known ? "var(--border)" : pct > 40 ? "#22c55e" : pct > 15 ? "#f59e0b" : "#ef4444";
  return `<div class="mg-ring" title="${known ? `剩余额度 ${pct}%` : "剩余额度未知"}">
    <svg viewBox="0 0 38 38" width="38" height="38" aria-hidden="true">
      <circle cx="19" cy="19" r="${r}" fill="none" stroke="var(--border)" stroke-width="3.5" opacity="0.45"/>
      ${known ? `<circle cx="19" cy="19" r="${r}" fill="none" stroke="${color}" stroke-width="3.5" stroke-linecap="round" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" transform="rotate(-90 19 19)"/>` : ""}
    </svg>
    <span>${known ? `${Math.round(pct)}%` : "—"}</span>
  </div>`;
}

function ratings(data, usage) {
  const u = usage || { net_total: 0, burn_rate_1h: 0, burn_rate_24h: 0, dimensions: {}, by_agent: {} };
  const dims = u.dimensions || {};
  const usageBanner = `<div class="mg-box mg-usage-summary">
    <div class="mg-line">
      <strong>项目 Token 消耗（默认不含缓存读取）</strong>
      <span>净消耗 <b>${formatTokens(u.net_total)}</b> · 近 1h 速率 <b>${formatTokens(u.burn_rate_1h)}/h</b> · 24h 均速 <b>${formatTokens(u.burn_rate_24h)}/h</b></span>
    </div>
    <small>输入 ${formatTokens(dims.input)} · 缓存写入 ${formatTokens(dims.cache_write)} · 推理 ${formatTokens(dims.reasoning)} · 输出 ${formatTokens(dims.output)} · 缓存读取 ${formatTokens(dims.cache_read)}（单独统计，不计入净消耗）</small>
  </div>`;
  return `${usageBanner}<p>初始 20% · 实际 50% · 人工 30%。实际分来自本中心的审查通过率，缺项按已有依据重新加权。清空人工分可撤销修正。</p>
    ${data.agents.map(a => {
      const au = u.by_agent?.[a.id];
      const usageLine = au
        ? `<small>净消耗 ${formatTokens(au.net_total)} · 速率 ${formatTokens(au.burn_rate_1h)}/h · 缓存读取 ${formatTokens(au.cache_read)} · ${au.calls} 次调用</small>`
        : "";
      return `<form class="mg-box" data-agent="${esc(a.id)}">
      <div class="mg-line">${quotaRing(a.quota)}<strong>${esc(a.name)} · ${a.score} 分</strong>${esc(a.model)} / ${esc(a.tool)} · ${esc(STATUS_LABEL[a.status])}
      <small>实际 ${a.actual === null ? "无样本" : a.actual.toFixed(1)} · ${a.samples} 次审查 ${a.samples < 5 ? "· 低置信度" : ""}</small></div>
      ${usageLine}
      <div class="mg-line">${field("initial","初始分",a.initial)}${field("manual","人工分",a.manual)}
      ${field("quota","剩余额度 %（留空为未知）",a.quota)}${check("locked","锁定人工分",a.locked)}${button("rating", true, "保存评分")}</div>
    </form>`;
    }).join("") || "<p>模型接入项目后，可在这里校准评分与额度。</p>"}`;
}

function settings({ prefs: p, spending, window: w }, hooksData) {
  const cash = 'type="number" min="0" max="1000000" step="0.0001" required';
  const hookClients = hooksData?.clients || [];
  const hooksHtml = hookClients.length
    ? hookClients.map(c => `<div class="mg-line" style="justify-content:space-between;">
        <div><strong>${esc(c.label)}</strong><div class="muted" style="font-size:11px;"><code>${esc(c.path)}</code>${c.error ? ` · <span style="color:#dc2626;">${esc(c.error)}</span>` : ""}</div></div>
        <button type="button" data-hook-client="${esc(c.id)}" data-hook-enabled="${c.enabled ? "0" : "1"}" class="${c.enabled ? "ghost" : "primary"}" ${c.error ? "disabled" : ""}>${c.enabled ? "已开启（点击移除）" : "开启 Hook"}</button>
      </div>`).join("")
    : `<small>正在读取本地客户端 Hook 状态…</small>`;
  return `<form class="mg-box">
    <strong>协作流程 · ${p.strict_workflow ? "严格模式" : "自由协作（默认）"}</strong>
    <small>默认关闭：L3/L4 项目可直接与模型对话创建和完成任务，保留项目隔离、导图锁定与 Dot 只读巡检。开启后须在调度中心走完回执与独立审查才能标记完成。</small>
    <div class="mg-line">${check("strict_workflow", "开启严格审查与调度流程", p.strict_workflow)}</div>
    <strong>付费 API · ${p.paid ? "已开启" : "已关闭"}</strong>
    <div>今日预扣 ${spending.today} / ${p.daily} · 本月预扣 ${spending.month} / ${p.monthly}</div>
    <small>按自定单次金额预扣，失败也计入。请统一使用同一货币，保守填写。实际费用以供应商账单为准。预算变更会撤销已有任务授权。</small>
    <div class="mg-line">${check("paid","允许付费",p.paid)}${field("per_call","单次预扣",p.per_call,cash)}
    ${field("daily","日预算",p.daily,cash)}${field("monthly","月预算",p.monthly,cash)}${field("minimum","最低能力分",p.minimum)}</div>
    <strong>项目通知 · 上海时间 · ${w.quiet ? "免打扰中" : "正常时段"}</strong>
    <small>开启顶部桌面通知并保持页面打开。P0 文件冲突、P1 受阻与审批即时提醒，P2 交付按时汇总，P3 日常操作仅留档。</small>
    <div class="mg-line">${check("notify","重要提醒",p.notify)}${check("p0","允许 P0 突破静默",p.p0)}${check("digest","定时摘要",p.digest)}</div>
    <div class="mg-line">${Object.entries({ start:"静默开始", end:"静默结束", morning:"早报", evening:"晚报", weekly:"周日报告" }).map(([k,v]) => field(k,v,p[k],'type="time" required')).join("")}</div>
    <div>${button("settings",true,"保存策略",true)}</div></form>
    <div class="mg-box">
      <strong>本地客户端 Hook（可选，默认关闭）</strong>
      <small>开启后仅在原有配置中追加轻量状态上报 Hook（回合开始 / 结束 / 等待确认），不覆盖已有 Hook，关闭可无损移除。不写入任何 Token 或凭证。</small>
      ${hooksHtml}
    </div>`;
}

function history(data) {
  return `<div class="mg-box">${data.audit.map(r => `<div class="mg-event"><small>${esc(r.created.replace("T"," "))} · P${r.priority}</small>
    <b>${esc(labels[r.action] || r.action)}</b><span>${esc([r.task,r.agent,r.detail].filter(Boolean).join(" · "))}</span></div>`).join("") || "暂无记录"}</div>`;
}

function notify(data) {
  window.fusionQuiet = data.window.quiet || !data.prefs.notify;
  if (!state.notifyEnabled || !("Notification" in window) || Notification.permission !== "granted") return;
  const key = "fusion:mg:" + (new URLSearchParams(location.search).get("project") || "default");
  try {
    const last = JSON.parse(localStorage.getItem(key) || "{}");
    const highest = data.audit[0]?.id || 0;
    const send = (title, rows) => {
      if (!rows.length) return;
      const n = new Notification(`Fusion · ${title} · ${rows.length} 条`, {
        body: rows.slice(0,3).map(r => (labels[r.action] || r.action) + " " + (r.task || r.detail)).join("\n"),
        tag: key + title,
      });
      n.onclick = () => { window.focus(); state.switchTab("management"); n.close(); };
    };
    for (const priority of [0,1]) {
      if (priority === 0 ? !data.window.urgent : data.window.quiet) continue;
      if (data.prefs.notify && last[priority] !== undefined)
        send("P" + priority, data.audit.filter(r => r.priority === priority && r.id > last[priority]));
      last[priority] = highest;
    }
    if (!data.window.quiet && last.digest !== data.window.digest) {
      if (data.prefs.digest && last.digest)
        send("项目摘要", data.audit.filter(r => r.priority === 2 && r.created > last.digest && r.created <= data.window.digest));
      last.digest = data.window.digest;
    }
    localStorage.setItem(key, JSON.stringify(last));
  } catch { /* Desktop notifications and storage can be unavailable in private windows. */ }
}

export function mountManagement(container) {
  if (!container || container.querySelector(".mg-root")) return;
  container.innerHTML = '<div class="mg-root"><div class="mg-line mg-nav"></div><div role="status"></div><div class="mg-body"></div></div>';
  const nav = container.querySelector(".mg-nav"), body = container.querySelector(".mg-body"), message = container.querySelector('[role="status"]');
  let data, usageData = null, hooksData = null, tab = 0, dirty = false, busy = false, queued = false;
  function draw() {
    const pendingList = data.queue.filter(t => ["request","defer"].includes(t.approval?.state));
    const pending = pendingList.length;
    window.fusionPendingApprovals = pendingList.map(t => ({ id: t.id, title: t.title }));
    document.dispatchEvent(new CustomEvent("fusion:approvals"));
    nav.innerHTML = tabs.map((label,i) => `<button type="button" data-view="${i}" aria-pressed="${tab===i}" class="${tab===i ? "primary" : "ghost"}">${label}${i===0 && pending ? " · "+pending : ""}</button>`).join("") +
      `<small>${data.level ? "L" + data.level : "暂停"} · ${data.prefs.strict_workflow ? "严格流程" : "自由协作"} · ${data.prefs.paid ? "允许付费" : "付费关闭"}</small>`;
    body.innerHTML = tab === 0 ? `<p>按优先级排列。推荐权重为优先级 35%、负载 25%、额度 20%、能力 15%、熟悉度 5%。未知额度按零分计算。派单后请等待真实回执，再登记接单。</p>
      ${data.queue.map(t => taskCard(t,data)).join("") || '<div class="mg-box">暂无待处理任务。可在任务板创建待办。</div>'}`
      : tab === 1 ? ratings(data, usageData)
      : tab === 2 ? settings(data, hooksData)
      : history(data);
  }
  async function loadUsage() {
    try {
      const response = await apiFetch("/api/usage");
      if (!response.ok) return;
      usageData = await response.json();
      if (tab === 1 && data && !dirty) draw();
    } catch { /* ignore */ }
  }
  async function loadHooks() {
    try {
      const response = await apiFetch("/api/hooks");
      if (!response.ok) return;
      hooksData = await response.json();
      if (tab === 2 && data && !dirty) draw();
    } catch { /* ignore */ }
  }
  async function refresh(force = false) {
    if (busy) { queued ||= force; return; }
    busy = true;
    try {
      const response = await apiFetch("/api/management/state");
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "加载失败");
      notify(result);
      const changed = JSON.stringify(result) !== JSON.stringify(data);
      data = result;
      if (tab === 1) void loadUsage();
      if (force || (changed && !dirty && !body.contains(document.activeElement))) draw();
    } catch (err) { message.textContent = err.message; }
    finally {
      busy = false;
      if (queued) { queued = false; refresh(true); }
    }
  }
  nav.onclick = event => {
    const target = event.target.closest("[data-view]");
    if (!target) return;
    tab = Number(target.dataset.view);
    dirty = false;
    message.textContent = "";
    draw();
    if (tab === 1) void loadUsage();
    if (tab === 2) void loadHooks();
  };
  body.onclick = async event => {
    const hookBtn = event.target.closest("[data-hook-client]");
    if (!hookBtn || hookBtn.disabled) return;
    const client = hookBtn.dataset.hookClient;
    const enabled = hookBtn.dataset.hookEnabled === "1";
    hookBtn.disabled = true;
    message.textContent = enabled ? "正在开启 Hook…" : "正在移除 Hook…";
    try {
      const response = await apiJson("/api/hooks", "POST", { client, enabled });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "操作失败");
      hooksData = result;
      message.textContent = enabled ? `已开启 ${result.client?.label || client} Hook（未覆盖原有配置）` : `已移除 ${result.client?.label || client} Hook`;
      draw();
    } catch (err) {
      message.textContent = err.message;
      hookBtn.disabled = false;
    }
  };
  body.oninput = () => { dirty = true; };
  body.onsubmit = async event => {
    event.preventDefault();
    const form = event.target;
    let action = event.submitter?.value;
    if (!action || form.dataset.busy) return;
    const values = Object.fromEntries(new FormData(form));
    for (const el of form.querySelectorAll('input[type="checkbox"]')) values[el.name] = el.checked;
    for (const el of form.querySelectorAll('input[type="number"]')) values[el.name] = el.value === "" ? null : el.valueAsNumber;
    if (form.dataset.task) {
      values.task_id = form.dataset.task;
      if (form.dataset.scope) values.scope = form.dataset.scope;
      values.agent_id ||= data.queue.find(t => t.id === values.task_id)?.assignee;
    }
    if (form.dataset.agent) values.agent_id = form.dataset.agent;
    if (["pass","return"].includes(action)) { values.decision = action; action = "review"; }
    if (action === "settings" && values.paid && !data.prefs.paid && !confirm("允许本项目发起付费 API 调用？费用按供应商账单结算。")) return;
    form.dataset.busy = "1";
    message.textContent = "保存中…";
    try {
      const response = await apiJson("/api/management/" + action, "POST", values);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "保存失败");
      dirty = false;
      message.textContent = "已保存";
      await refresh(true);
    } catch (err) { message.textContent = err.message; }
    finally { delete form.dataset.busy; }
  };
  refresh(true);
  let debounce;
  function schedule() {
    if (!debounce) debounce = setTimeout(() => { debounce = null; refresh(); }, 300);
  }
  document.addEventListener("fusion:update", schedule);
  const timer = setInterval(() => {
    if (container.isConnected) refresh();
    else {
      clearInterval(timer);
      document.removeEventListener("fusion:update", schedule);
    }
  }, 30000);
}
