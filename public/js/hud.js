import { FUSION_TOKEN } from "./api.js";
import { esc, relTime, STATUS_LABEL } from "./utils.js";

const ACTIVE_POLL_MS = 4500;
const DOCKED_IDLE_POLL_MS = 12000;
const HOVER_COLLAPSE_DELAY_MS = 280;

const GAUGE_STORAGE_KEY = "fusion-hud-gauge"; // "ring" | "segments" | "bar"
const GLASS_STORAGE_KEY = "fusion-hud-glass"; // "obsidian" | "frost"
const SIDE_STORAGE_KEY = "fusion-hud-side"; // "right" | "left"
const PIN_STORAGE_KEY = "fusion-hud-pinned"; // "0" | "1"

let hudTimer = null;
let leaveTimer = null;
let hudBound = false;
let exitCallback = null;
let lastFetchAt = 0;
let lastDockHtml = "";
let lastDrawerHtml = "";
let lastPendingCount = 0;
let geometryRaf = 0;

let lastProjects = [];
let globalSnapshot = { agents: [], conflicts: [], tasks: [] };
let globalUsage = {
  net_total: 0,
  burn_rate_1h: 0,
  burn_rate_24h: 0,
  dimensions: { input: 0, cache_write: 0, reasoning: 0, output: 0, cache_read: 0 },
};
let statusNotice = "";
let refreshing = false;
let selectedAgentId = "";

let gaugeStyle = readPref(GAUGE_STORAGE_KEY, ["ring", "segments", "bar"], "ring");
let glassStyle = readPref(GLASS_STORAGE_KEY, ["obsidian", "frost"], "obsidian");
let dockSide = readPref(SIDE_STORAGE_KEY, ["right", "left"], "right");
let isPinned = readPref(PIN_STORAGE_KEY, ["0", "1"], "0") === "1";
let isHovered = false;

function readPref(key, allowed, fallback) {
  try {
    const v = localStorage.getItem(key);
    return allowed.includes(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

function writePref(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore private mode errors
  }
}

function isDesktopShell() {
  return (
    document.documentElement.dataset.desktop === "1" ||
    new URLSearchParams(location.search).get("desktop") === "1"
  );
}

function postNative(msg) {
  if (!isDesktopShell()) return;
  try {
    window.webkit?.messageHandlers?.fusionHud?.postMessage(msg);
  } catch {
    // ignore bridge errors outside WKWebView
  }
}

function scheduleNativeGeometry() {
  if (!isDesktopShell()) return;
  if (geometryRaf) cancelAnimationFrame(geometryRaf);
  geometryRaf = requestAnimationFrame(() => {
    geometryRaf = 0;
    reportNativeGeometry();
  });
}

function reportNativeGeometry() {
  if (!isDesktopShell()) return;
  const dockTab = document.getElementById("hudDockTab");
  const drawer = document.getElementById("hudDrawer");
  const dockHeight = Math.max(96, Math.round(dockTab?.offsetHeight || 180));
  const rawDrawerHeight = drawer ? Math.max(drawer.scrollHeight, drawer.offsetHeight) : 480;
  const drawerHeight = Math.min(700, Math.max(260, Math.round(rawDrawerHeight || 480)));
  postNative({
    type: "geometry",
    side: dockSide,
    pinned: isPinned,
    expanded: isDrawerOpen(),
    glass: glassStyle,
    dockHeight,
    drawerHeight,
    pendingCount: lastPendingCount,
  });
}

export function isHudActive() {
  return document.documentElement.dataset.view === "hud";
}

function isDrawerOpen() {
  return isHudActive() || isPinned || isHovered;
}

function ensureShell() {
  let shell = document.getElementById("hudShell");
  if (!shell && document.body) {
    shell = document.createElement("aside");
    shell.id = "hudShell";
    shell.className = "hud-shell";
    shell.setAttribute("aria-label", "Fusion Agent HUD");
    document.body.appendChild(shell);
  }
  if (shell && !shell.querySelector("#hudDrawer")) {
    shell.innerHTML = `
      <div class="hud-dock-tab" id="hudDockTab" role="button" tabindex="0" aria-label="移入展开 Agent HUD 侧边栏"></div>
      <div class="hud-drawer-wrap" id="hudDrawerWrap">
        <div class="hud-drawer" id="hudDrawer"></div>
      </div>
    `;
    lastDockHtml = "";
    lastDrawerHtml = "";
  }
  return shell;
}

function syncShellClasses() {
  const shell = ensureShell();
  if (!shell) return;
  shell.classList.toggle("is-left", dockSide === "left");
  shell.classList.toggle("is-pinned", !isHudActive() && isPinned);
  shell.classList.toggle("is-expanded", !isHudActive() && isHovered);

  if (glassStyle === "frost") {
    shell.dataset.hudGlass = "frost";
    if (isHudActive() || isDesktopShell()) document.documentElement.dataset.hudGlass = "frost";
    else delete document.documentElement.dataset.hudGlass;
  } else {
    delete shell.dataset.hudGlass;
    delete document.documentElement.dataset.hudGlass;
  }

  const topBtn = document.getElementById("hudToggleBtn");
  if (topBtn) {
    topBtn.setAttribute("aria-pressed", String(!isHudActive() && (isPinned || isHovered)));
  }

  scheduleNativeGeometry();
}

function buildDashboardUrl(targetProj = "", targetTab = "agents") {
  const nextUrl = new URL(location.origin + "/");
  if (targetProj) nextUrl.searchParams.set("project", targetProj);
  if (targetTab) nextUrl.searchParams.set("tab", targetTab);
  const scheme = new URLSearchParams(location.search).get("scheme");
  const theme = new URLSearchParams(location.search).get("theme");
  if (scheme) nextUrl.searchParams.set("scheme", scheme);
  if (theme) nextUrl.searchParams.set("theme", theme);
  return nextUrl;
}

function rawHeaders(json = false) {
  const headers = new Headers();
  if (FUSION_TOKEN) headers.set("X-Fusion-Token", FUSION_TOKEN);
  const owner = document.querySelector('meta[name="fusion-owner"]')?.content;
  if (owner) headers.set("X-Fusion-Owner", owner);
  if (json) headers.set("Content-Type", "application/json");
  return headers;
}

function formatTok(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return (num / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, "") + "k";
  return String(num);
}

/** Distinct vendor visual identity (gradient + crisp SVG glyph) */
function vendorIdentity(agent) {
  const hay = `${agent.id || ""} ${agent.name || ""} ${agent.model || ""} ${agent.tool || ""}`.toLowerCase();
  if (hay.includes("claude") || hay.includes("anthropic")) {
    return {
      bg: "linear-gradient(135deg, #e07a5f, #c85a32)",
      ring: "#f4a261",
      glyph: `<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 2v12M2 8h12M3.8 3.8l8.4 8.4M12.2 3.8l-8.4 8.4"/></svg>`,
    };
  }
  if (hay.includes("codex") || hay.includes("gpt") || hay.includes("openai")) {
    return {
      bg: "linear-gradient(135deg, #10b981, #047857)",
      ring: "#34d399",
      glyph: `<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><polygon points="8,2 13.2,5 13.2,11 8,14 2.8,11 2.8,5"/></svg>`,
    };
  }
  if (hay.includes("gemini") || hay.includes("antigravity")) {
    return {
      bg: "linear-gradient(135deg, #38bdf8, #6366f1)",
      ring: "#60a5fa",
      glyph: `<svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor"><path d="M8 1.5C8.5 5.2 10.8 7.5 14.5 8 10.8 8.5 8.5 10.8 8 14.5 7.5 10.8 5.2 8.5 1.5 8 5.2 7.5 7.5 5.2 8 1.5Z"/></svg>`,
    };
  }
  if (hay.includes("deepseek")) {
    return {
      bg: "linear-gradient(135deg, #0ea5e9, #1d4ed8)",
      ring: "#38bdf8",
      glyph: `<svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M2.5 9.5c2-3 4-3 6 0s4 3 5-1"/></svg>`,
    };
  }
  if (hay.includes("cursor")) {
    return {
      bg: "linear-gradient(135deg, #475569, #1e293b)",
      ring: "#94a3b8",
      glyph: `<svg viewBox="0 0 16 16" width="10" height="10" fill="currentColor"><path d="M3 2.5 13.5 7.5 8.5 9.2 6.8 14.2Z"/></svg>`,
    };
  }
  const initial = String(agent.name || agent.id || "A").trim().slice(0, 1).toUpperCase();
  return {
    bg: "linear-gradient(135deg, #8b5cf6, #6d28d9)",
    ring: "#a78bfa",
    glyph: esc(initial),
  };
}

function quotaColor(pct, known, fallbackColor) {
  if (!known) return fallbackColor;
  if (pct > 40) return "#34d399";
  if (pct > 15) return "#fbbf24";
  return "#f87171";
}

/** Renders Agent HUD style orbital emblem with Ring or Segmented arc (1.8pt stroke) */
function renderOrbitalEmblem(agent, size = "md", mode = gaugeStyle) {
  const v = vendorIdentity(agent);
  const known = typeof agent.quota === "number" && Number.isFinite(agent.quota);
  const pct = known ? Math.max(0, Math.min(100, agent.quota)) : (agent.status === "offline" ? 0 : 100);
  const dim = size === "sm" ? 26 : 34;
  const r = size === "sm" ? 11.2 : 14.8;
  const center = dim / 2;
  const c = 2 * Math.PI * r;
  const strokeColor = quotaColor(pct, known, v.ring);
  const trackColor = size === "sm" ? "rgba(255,255,255,0.14)" : "var(--h-track)";
  const tip = `${agent.name || agent.id} · ${STATUS_LABEL[agent.status] || agent.status}${known ? ` · 剩余额度 ${Math.round(pct)}%` : ""}`;

  let svgArc = "";
  if (mode === "segments") {
    const segCount = 8;
    const step = c / segCount;
    const gap = 2.4;
    const segLen = Math.max(1, step - gap);
    const activeSegs = known ? Math.round((pct / 100) * segCount) : (agent.status === "offline" ? 0 : segCount);
    const parts = [];
    for (let i = 0; i < segCount; i++) {
      const rot = -90 + (i * 360) / segCount;
      const col = i < activeSegs ? strokeColor : trackColor;
      const op = !known && agent.status !== "offline" ? "0.55" : "1";
      parts.push(
        `<circle cx="${center}" cy="${center}" r="${r}" fill="none" stroke="${col}" stroke-opacity="${op}" stroke-width="1.9" stroke-linecap="round" stroke-dasharray="${segLen.toFixed(1)} ${c.toFixed(1)}" transform="rotate(${rot.toFixed(1)} ${center} ${center})"/>`
      );
    }
    svgArc = parts.join("");
  } else if (mode === "ring") {
    const offset = c * (1 - pct / 100);
    const arcOpacity = known ? "1" : (agent.status === "offline" ? "0" : "0.42");
    svgArc = `
      <circle cx="${center}" cy="${center}" r="${r}" fill="none" stroke="${trackColor}" stroke-width="1.8"/>
      <circle cx="${center}" cy="${center}" r="${r}" fill="none" stroke="${strokeColor}" stroke-opacity="${arcOpacity}" stroke-width="1.85" stroke-linecap="round" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" transform="rotate(-90 ${center} ${center})"/>
    `;
  } else {
    svgArc = `<circle cx="${center}" cy="${center}" r="${r}" fill="none" stroke="${trackColor}" stroke-width="1.3"/>`;
  }

  return `<span class="hud-gauge-wrap ${size === "sm" ? "sm" : ""}" title="${esc(tip)}">
    <svg viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" aria-hidden="true" style="position:absolute;inset:0;">
      ${svgArc}
    </svg>
    <span class="hud-emblem" style="background:${v.bg};">${v.glyph}</span>
    <span class="hud-status-pip st-${esc(agent.status || "offline")}"></span>
  </span>`;
}

function buildPendingItems(projects) {
  const items = [];
  for (const p of projects) {
    if (p.archived) continue;
    for (const cf of p.conflictFiles || []) {
      items.push({
        priority: "p0",
        badge: "P0 冲突",
        projectId: p.id,
        title: `${p.name} · ${cf.file}`,
        sub: (cf.agents || []).length ? `同时编辑：${cf.agents.join(" × ")}` : "多模型文件同时编辑冲突",
        tab: "agents",
      });
    }
    for (const ap of p.pendingApprovals || []) {
      items.push({
        priority: "p1",
        badge: "待审批",
        projectId: p.id,
        taskId: ap.task_id,
        scope: ap.scope,
        state: ap.state,
        title: `${p.name} · ${ap.title}`,
        sub: ap.note || `${ap.stage || "待办"} · L${p.level} 需确认后执行`,
        isApproval: true,
        tab: "management",
      });
    }
    for (const ag of p.resources || []) {
      if (ag.status === "blocked") {
        items.push({
          priority: "p1",
          badge: "等待输入",
          projectId: p.id,
          agentId: ag.id,
          title: `${p.name} · ${ag.name || ag.id}`,
          sub: ag.current_summary || "模型正在等待你的确认或回复",
          workspace: ag.workspace || p.path,
          tool: ag.tool || "",
          tab: "agents",
        });
      }
    }
    if (p.review > 0) {
      items.push({
        priority: "p2",
        badge: "待验收",
        projectId: p.id,
        title: `${p.name} · ${p.review} 项任务待审查验收`,
        sub: "模型已提交产出证据，等待验收确认",
        tab: "management",
      });
    }
  }

  for (const cf of globalSnapshot.conflicts || []) {
    const names = (cf.agents || []).map((a) => a.name).join(" × ");
    items.push({
      priority: "p0",
      badge: "P0 冲突",
      projectId: "",
      title: `默认工作区 · ${cf.file}`,
      sub: names ? `同时编辑：${names}` : "多模型文件同时编辑冲突",
      tab: "agents",
    });
  }
  for (const ag of globalSnapshot.agents || []) {
    if (ag.status === "blocked") {
      items.push({
        priority: "p1",
        badge: "等待输入",
        projectId: "",
        agentId: ag.id,
        title: `默认工作区 · ${ag.name || ag.id}`,
        sub: ag.current_summary || "模型正在等待你的确认或回复",
        workspace: ag.workspace || "",
        tool: ag.tool || "",
        tab: "agents",
      });
    }
  }
  return items;
}

function collectNotchOrbitals(activeProjects, globalAgents) {
  const byId = new Map();
  const rank = { working: 3, blocked: 2, idle: 1, offline: 0 };
  const consider = (a) => {
    if (!a || a.id === "dot") return;
    const prev = byId.get(a.id);
    if (!prev || (rank[a.status] ?? 0) > (rank[prev.status] ?? 0) || (prev.quota == null && a.quota != null)) {
      byId.set(a.id, a);
    }
  };
  for (const p of activeProjects) {
    for (const r of p.resources || []) consider(r);
  }
  for (const g of globalAgents) consider(g);
  return Array.from(byId.values())
    .sort((a, b) => (rank[b.status] ?? 0) - (rank[a.status] ?? 0))
    .slice(0, 6);
}

function aggregateDimensions(activeProjects) {
  const dims = {
    input: Number(globalUsage.dimensions?.input || 0),
    cache_write: Number(globalUsage.dimensions?.cache_write || 0),
    reasoning: Number(globalUsage.dimensions?.reasoning || 0),
    output: Number(globalUsage.dimensions?.output || 0),
    cache_read: Number(globalUsage.dimensions?.cache_read || 0),
  };
  let net = Number(globalUsage.net_total || 0);
  let rate1h = Number(globalUsage.burn_rate_1h || 0);
  let rate24h = Number(globalUsage.burn_rate_24h || 0);

  for (const p of activeProjects) {
    const u = p.usage || {};
    net += Number(u.net_total || 0);
    rate1h += Number(u.burn_rate_1h || 0);
    rate24h += Number(u.burn_rate_24h || 0);
    const pd = u.dimensions || {};
    dims.input += Number(pd.input || 0);
    dims.cache_write += Number(pd.cache_write || 0);
    dims.reasoning += Number(pd.reasoning || 0);
    dims.output += Number(pd.output || 0);
    dims.cache_read += Number(pd.cache_read || u.cache_read || 0);
  }
  return { net, rate1h, rate24h, dims };
}

function renderHudDom() {
  const shell = ensureShell();
  if (!shell) return;

  const dockTab = shell.querySelector("#hudDockTab");
  const drawer = shell.querySelector("#hudDrawer");
  if (!dockTab || !drawer) return;

  const standalone = isHudActive();
  const desktop = isDesktopShell();
  const activeProjects = lastProjects.filter((p) => !p.archived);
  const globalAgents = (globalSnapshot.agents || []).filter((a) => a.id !== "dot");
  const orbitals = collectNotchOrbitals(activeProjects, globalAgents);
  if (selectedAgentId && !orbitals.some((o) => o.id === selectedAgentId)) {
    selectedAgentId = "";
  }

  const globalOnline = globalAgents.filter((a) => a.status !== "offline").length;
  const projectOnline = activeProjects.reduce((sum, p) => sum + Number(p.online || 0), 0);
  const totalOnline = projectOnline + globalOnline;

  const anyWorking = orbitals.some((o) => o.status === "working");
  const pendingItems = buildPendingItems(activeProjects);
  lastPendingCount = pendingItems.length;
  const hasConflict = pendingItems.some((i) => i.priority === "p0");
  const stageClass = hasConflict
    ? "state-conflict"
    : pendingItems.length > 0
    ? "state-alert"
    : anyWorking
    ? "state-working"
    : "";

  dockTab.className = `hud-dock-tab ${stageClass}`.trim();

  const smallOrbitalsMode = gaugeStyle === "bar" ? "ring" : gaugeStyle;
  const dockOrbitalsHtml = orbitals
    .map(
      (ag) => `<button type="button" class="hud-dock-orb-btn ${ag.status === "offline" ? "is-offline" : ""}" data-hud-action="filter-agent" data-agent="${esc(ag.id)}">
        ${renderOrbitalEmblem(ag, "sm", smallOrbitalsMode)}
      </button>`
    )
    .join("");

  const gripGlyph = isPinned ? "📌" : dockSide === "left" ? "›" : "‹";
  const nextDockHtml = `
    <div class="hud-dock-head" title="移入展开 Agent HUD（在线 ${totalOnline}，待办 ${pendingItems.length}）">
      <span class="hud-dock-bolt" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/></svg>
      </span>
      ${pendingItems.length > 0 ? `<span class="hud-dock-badge">${pendingItems.length}</span>` : ""}
    </div>
    ${orbitals.length ? `<div class="hud-dock-divider"></div><div class="hud-dock-orbitals">${dockOrbitalsHtml}</div>` : ""}
    <span class="hud-dock-grip" aria-hidden="true">${gripGlyph}</span>
  `;
  if (nextDockHtml !== lastDockHtml) {
    dockTab.innerHTML = nextDockHtml;
    lastDockHtml = nextDockHtml;
  }

  const { net, rate1h, dims } = aggregateDimensions(activeProjects);
  const denom = Math.max(1, dims.input + dims.cache_write + dims.reasoning + dims.output);
  const segPct = (v) => (net > 0 && v > 0 ? Math.max(3, (v / denom) * 100).toFixed(1) : "0");

  const gaugeLabel = gaugeStyle === "ring" ? "◎" : gaugeStyle === "segments" ? "◐" : "▬";
  const glassLabel = glassStyle === "obsidian" ? "☾" : "☀";
  const sideLabel = dockSide === "right" ? "⇤" : "⇥";
  const isPopup = !desktop && (window.opener != null || window.innerWidth <= 500);
  const popoutTitle = desktop ? "在默认浏览器打开完整 Fusion 看板" : "弹出独立常驻小窗";

  const orbitalsHtml = orbitals
    .map((ag) => {
      const known = typeof ag.quota === "number" && Number.isFinite(ag.quota);
      const selected = selectedAgentId === ag.id;
      return `<button type="button" class="hud-orbital ${selected ? "is-selected" : ""} ${ag.status === "offline" ? "is-offline" : ""}" data-hud-action="filter-agent" data-agent="${esc(ag.id)}" title="点击筛选 ${esc(ag.name || ag.id)}">
        ${renderOrbitalEmblem(ag, "sm", smallOrbitalsMode)}
        ${known ? `<span class="hud-orbital-pct">${Math.round(ag.quota)}%</span>` : ""}
      </button>`;
    })
    .join("");

  const alertsHtml = pendingItems.length
    ? `<div class="hud-section-head">
         <span>需要你处理 · ${pendingItems.length}</span>
         <span>免切屏确认</span>
       </div>
       <div class="hud-alerts">
         ${pendingItems
           .map((it) => {
             const tagCls = it.priority === "p0" ? "is-p0" : it.priority === "p1" ? "is-p1" : "is-p2";
             const actions = it.isApproval
               ? `<button type="button" class="hud-btn approve" data-hud-action="approve" data-project="${esc(it.projectId)}" data-task="${esc(it.taskId)}" data-scope="${esc(it.scope)}">✓ 批准</button>
                  ${it.state !== "defer" ? `<button type="button" class="hud-btn" data-hud-action="defer" data-project="${esc(it.projectId)}" data-task="${esc(it.taskId)}" data-scope="${esc(it.scope)}">暂缓</button>` : ""}
                  <button type="button" class="hud-btn" data-hud-action="jump" data-project="${esc(it.projectId)}" data-tab="${esc(it.tab)}">详情</button>`
               : `${it.workspace ? `<button type="button" class="hud-btn primary" data-action="open-workspace" data-workspace="${esc(it.workspace)}" data-tool="${esc(it.tool || "")}">跳回窗口 ↗</button>` : ""}
                  <button type="button" class="hud-btn" data-hud-action="jump" data-project="${esc(it.projectId)}" data-tab="${esc(it.tab)}">进入看板</button>`;
             return `<div class="hud-alert-card ${esc(it.priority)}">
               <div class="hud-alert-top">
                 <span class="hud-alert-title" title="${esc(it.title)}">${esc(it.title)}</span>
                 <span class="at-tag ${tagCls}">${esc(it.badge)}</span>
               </div>
               <div class="hud-alert-sub" title="${esc(it.sub)}">${esc(it.sub)}</div>
               <div class="hud-alert-actions">${actions}</div>
             </div>`;
           })
           .join("")}
       </div>`
    : `<div class="hud-calm">
         <div class="hud-calm-left"><span class="hud-calm-dot">✓</span><span>所有项目运行平稳，暂无待审批或冲突事项</span></div>
         <span class="hud-pill">在线 ${totalOnline}</span>
       </div>`;

  const renderAgentRows = (list, fallbackWs = "") => {
    const filtered = selectedAgentId ? list.filter((a) => a.id === selectedAgentId) : list;
    if (!filtered.length) {
      return `<div class="hud-empty">${selectedAgentId ? "该项目无此筛选模型的会话" : "尚无模型报到"}</div>`;
    }
    return `<div class="hud-agent-list">${filtered
      .map((a) => {
        const ws = a.workspace || fallbackWs;
        const known = typeof a.quota === "number" && Number.isFinite(a.quota);
        const pct = known ? Math.max(0, Math.min(100, a.quota)) : 0;
        const barCol = quotaColor(pct, known, "#60a5fa");
        const hb = a.last_heartbeat ? relTime(a.last_heartbeat) : "";
        const subMetaParts = [];
        if (gaugeStyle === "bar" && known) {
          subMetaParts.push(
            `<span class="hud-mini-bar" title="剩余额度 ${Math.round(pct)}%"><i style="width:${pct}%;background:${barCol};"></i></span><span class="hud-agent-model">${Math.round(pct)}%</span>`
          );
        } else if (known) {
          subMetaParts.push(`<span class="hud-branch-tag">额度 ${Math.round(pct)}%</span>`);
        }
        if (a.git_branch) {
          subMetaParts.push(
            `<span class="hud-branch-tag">⎇ ${esc(a.git_branch)}${a.git_dirty_count ? ` +${a.git_dirty_count}` : ""}</span>`
          );
        }
        if (a.role) {
          subMetaParts.push(`<span class="hud-agent-model">${esc(a.role)}</span>`);
        }

        return `<div class="hud-agent-row ${a.status === "offline" ? "is-offline" : ""}">
          ${renderOrbitalEmblem(a, "md", gaugeStyle)}
          <div class="hud-agent-body">
            <div class="hud-agent-top">
              <span class="hud-agent-name">${esc(a.name || a.id)}</span>
              <span class="hud-agent-model">${esc(a.model || "")}</span>
              ${hb ? `<span class="hud-agent-time">${esc(hb)}</span>` : ""}
            </div>
            <div class="hud-agent-sum" title="${esc(a.current_summary || "")}">${esc(a.current_summary || STATUS_LABEL[a.status] || a.status)}</div>
            ${subMetaParts.length ? `<div class="hud-agent-submeta">${subMetaParts.join("")}</div>` : ""}
          </div>
          ${ws ? `<button type="button" class="hud-jump-btn" data-action="open-workspace" data-workspace="${esc(ws)}" data-tool="${esc(a.tool || "")}" title="一键跳回工作区：${esc(ws)}" aria-label="打开工作区">↗</button>` : ""}
        </div>`;
      })
      .join("")}</div>`;
  };

  const projectsHtml = activeProjects
    .map((p) => {
      const rate = p.usage?.burn_rate_1h ? ` · ${formatTok(p.usage.burn_rate_1h)}/h` : "";
      const lvl = p.paused ? "暂停" : `L${p.level}`;
      return `<section class="hud-glass-card hud-project">
        <div class="hud-project-head">
          <div class="hud-project-title">
            <span class="hud-pill">${esc(p.priority)}</span>
            <strong title="${esc(p.path)}">${esc(p.name)}</strong>
            <span class="hud-pill lvl">${esc(lvl)}</span>
          </div>
          <div class="hud-project-meta">
            <span>待办 ${esc(p.openTasks)}${esc(rate)}</span>
            <button type="button" class="hud-btn" data-hud-action="jump" data-project="${esc(p.id)}" data-tab="agents">看板</button>
          </div>
        </div>
        ${renderAgentRows(p.resources || [], p.path)}
      </section>`;
    })
    .join("");

  const visibleGlobalAgents = selectedAgentId
    ? globalAgents.filter((a) => a.id === selectedAgentId)
    : globalAgents;

  const globalHtml = visibleGlobalAgents.length
    ? `<section class="hud-glass-card hud-project">
        <div class="hud-project-head">
          <div class="hud-project-title">
            <span class="hud-pill">GLOBAL</span>
            <strong>默认工作区</strong>
          </div>
          <div class="hud-project-meta">
            <span>在线 ${globalOnline}</span>
            <button type="button" class="hud-btn" data-hud-action="jump" data-project="" data-tab="agents">看板</button>
          </div>
        </div>
        ${renderAgentRows(visibleGlobalAgents, "")}
      </section>`
    : "";

  const notchControlsHtml = standalone
    ? `
      <button type="button" class="hud-icon-btn" data-hud-action="cycle-gauge" title="切换额度样式（圆环 / 分段 / 进度条）">${gaugeLabel}</button>
      <button type="button" class="hud-icon-btn" data-hud-action="toggle-glass" title="切换曜石深色毛玻璃 / 冰晶浅色毛玻璃">${glassLabel}</button>
      ${!isPopup ? `<button type="button" class="hud-icon-btn" data-hud-action="popout" title="${popoutTitle}">↗</button>` : ""}
      <button type="button" class="hud-icon-btn" data-hud-action="exit-hud" title="返回完整看板">看板</button>
    `
    : `
      <button type="button" class="hud-icon-btn" data-hud-action="toggle-side" title="${dockSide === "right" ? "切换到左侧边缘停靠" : "切换到右侧边缘停靠"}">${sideLabel}</button>
      <button type="button" class="hud-icon-btn" data-hud-action="cycle-gauge" title="切换额度样式（圆环 / 分段 / 进度条）">${gaugeLabel}</button>
      <button type="button" class="hud-icon-btn" data-hud-action="toggle-glass" title="切换曜石深色毛玻璃 / 冰晶浅色毛玻璃">${glassLabel}</button>
      <button type="button" class="hud-icon-btn ${isPinned ? "is-active" : ""}" data-hud-action="toggle-pin" aria-pressed="${isPinned}" title="${isPinned ? "取消固定（鼠标移出后自动缩回侧边）" : "固定展开侧边面板"}">📌</button>
      ${!isPopup ? `<button type="button" class="hud-icon-btn" data-hud-action="popout" title="${popoutTitle}">↗</button>` : ""}
    `;

  const nextDrawerHtml = `
    <div class="hud-notch-stage ${stageClass}">
      <div class="hud-notch-glow" aria-hidden="true"></div>
      <header class="hud-notch" aria-label="Agent HUD Notch Bar">
        <div class="hud-orbitals">
          <button type="button" class="hud-brand-chip ${!selectedAgentId ? "is-active" : ""}" data-hud-action="clear-filter" title="显示全部模型（在线 ${totalOnline}）">
            <span class="hud-bolt" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/></svg>
            </span>
            <span>HUD${totalOnline ? ` · ${totalOnline}` : ""}</span>
          </button>
          ${orbitalsHtml}
        </div>
        <div class="hud-notch-controls">
          ${notchControlsHtml}
        </div>
      </header>
    </div>

    <section class="hud-glass-card hud-telemetry" aria-label="Token 消耗与速率">
      <div class="hud-tele-top">
        <div class="hud-tele-main">
          <span class="hud-tele-val">${formatTok(net)}</span>
          <span class="hud-tele-lbl">净 Token（剔除缓存读取）</span>
        </div>
        <div class="hud-tele-rates">
          <span class="hud-rate-pill ${rate1h > 0 ? "hot" : ""}" title="近 1 小时消耗速率">${formatTok(rate1h)}/h</span>
          ${pendingItems.length ? `<span class="at-tag is-p0">待办 ${pendingItems.length}</span>` : ""}
        </div>
      </div>
      <div class="hud-spectrum" role="img" aria-label="Token 5维构成">
        <span class="hud-seg s-in" style="width:${segPct(dims.input)}%" title="输入 ${formatTok(dims.input)}"></span>
        <span class="hud-seg s-cw" style="width:${segPct(dims.cache_write)}%" title="缓存写入 ${formatTok(dims.cache_write)}"></span>
        <span class="hud-seg s-re" style="width:${segPct(dims.reasoning)}%" title="推理 ${formatTok(dims.reasoning)}"></span>
        <span class="hud-seg s-out" style="width:${segPct(dims.output)}%" title="输出 ${formatTok(dims.output)}"></span>
      </div>
      <div class="hud-tele-legend">
        <div class="hud-leg-items">
          <span class="hud-leg-item"><i class="hud-leg-dot" style="background:#38bdf8;"></i>输入 ${formatTok(dims.input)}</span>
          <span class="hud-leg-item"><i class="hud-leg-dot" style="background:#818cf8;"></i>写缓 ${formatTok(dims.cache_write)}</span>
          <span class="hud-leg-item"><i class="hud-leg-dot" style="background:#c084fc;"></i>推理 ${formatTok(dims.reasoning)}</span>
          <span class="hud-leg-item"><i class="hud-leg-dot" style="background:#34d399;"></i>输出 ${formatTok(dims.output)}</span>
        </div>
        <span class="hud-cache-pill" title="缓存命中单独统计，不计入净消耗">读缓 ${formatTok(dims.cache_read)}</span>
      </div>
    </section>

    <div class="hud-status-msg" role="status" aria-live="polite">${esc(statusNotice)}</div>

    ${alertsHtml}

    <div class="hud-section-head">
      <span>受管项目与会话 · ${activeProjects.length}</span>
      <span>${selectedAgentId ? `筛选: ${esc(selectedAgentId)}` : isPinned ? "已固定展开" : "移出自动缩回"}</span>
    </div>
    <div class="hud-projects">
      ${projectsHtml || (!globalHtml ? `<div class="hud-glass-card hud-project"><div class="hud-empty">暂未接入受管项目，可在项目中心添加并纳管工作区。</div></div>` : "")}
      ${globalHtml}
    </div>
  `;

  if (nextDrawerHtml !== lastDrawerHtml) {
    drawer.innerHTML = nextDrawerHtml;
    lastDrawerHtml = nextDrawerHtml;
  }

  syncShellClasses();
}

export async function refreshHud() {
  if (refreshing || (document.hidden && !isDesktopShell())) return;
  refreshing = true;
  try {
    const [portRes, snapRes, usageRes] = await Promise.all([
      fetch("/api/portfolio", { headers: rawHeaders() }),
      fetch("/api/snapshot", { headers: rawHeaders() }),
      fetch("/api/usage", { headers: rawHeaders() }),
    ]);
    if (portRes.ok) {
      const portData = await portRes.json();
      lastProjects = Array.isArray(portData.projects) ? portData.projects : [];
      window.fusionPortfolioProjects = lastProjects;
      document.dispatchEvent(new CustomEvent("fusion:approvals"));
    }
    if (snapRes.ok) {
      globalSnapshot = await snapRes.json();
    }
    if (usageRes.ok) {
      globalUsage = await usageRes.json();
    }
    lastFetchAt = Date.now();
    renderHudDom();
  } catch {
    // ignore transient offline errors
  } finally {
    refreshing = false;
  }
}

function syncPollTimer() {
  if (hudTimer) {
    clearInterval(hudTimer);
    hudTimer = null;
  }
  const interval = isDrawerOpen() ? ACTIVE_POLL_MS : DOCKED_IDLE_POLL_MS;
  hudTimer = setInterval(refreshHud, interval);
}

/** Toggles the side-edge HUD drawer open/pinned right on the current page */
export function toggleHudDrawer() {
  if (isHudActive()) {
    setHudMode(false);
    return;
  }
  clearTimeout(leaveTimer);
  if (isPinned || isHovered) {
    isPinned = false;
    isHovered = false;
    writePref(PIN_STORAGE_KEY, "0");
  } else {
    isPinned = true;
    isHovered = true;
    writePref(PIN_STORAGE_KEY, "1");
    if (Date.now() - lastFetchAt > 2500) void refreshHud();
  }
  renderHudDom();
  syncPollTimer();
}

/** Enters or exits standalone full-window ?view=hud mode (used for ↗ popout window) */
export function setHudMode(enable) {
  const url = new URL(location.href);
  if (enable) {
    document.documentElement.dataset.view = "hud";
    url.searchParams.set("view", "hud");
    history.replaceState(null, "", url);
    renderHudDom();
    void refreshHud();
  } else {
    delete document.documentElement.dataset.view;
    delete document.documentElement.dataset.hudGlass;
    url.searchParams.delete("view");
    history.replaceState(null, "", url);
    renderHudDom();
  }
  syncPollTimer();
}

function installDesktopBridge() {
  window.__fusionDesktopHud = {
    setExpanded(flag) {
      clearTimeout(leaveTimer);
      const next = Boolean(flag);
      if (isHovered === next) return;
      isHovered = next;
      syncShellClasses();
      syncPollTimer();
      if (isHovered && Date.now() - lastFetchAt > 2500) void refreshHud();
    },
    setSide(side) {
      if (side !== "left" && side !== "right") return;
      if (dockSide === side) return;
      dockSide = side;
      writePref(SIDE_STORAGE_KEY, dockSide);
      renderHudDom();
    },
    setPinned(flag) {
      const next = Boolean(flag);
      isPinned = next;
      if (!next) isHovered = false;
      writePref(PIN_STORAGE_KEY, isPinned ? "1" : "0");
      renderHudDom();
      syncPollTimer();
    },
    refresh() {
      return refreshHud();
    },
  };
}

export function initHud(onExitToTab) {
  if (onExitToTab) exitCallback = onExitToTab;
  const shell = ensureShell();
  if (!shell || hudBound) return;
  hudBound = true;

  if (isDesktopShell()) {
    installDesktopBridge();
  }

  const expandFromHover = () => {
    if (isHudActive() || isDesktopShell()) return;
    clearTimeout(leaveTimer);
    if (!isHovered) {
      isHovered = true;
      syncShellClasses();
      syncPollTimer();
      if (Date.now() - lastFetchAt > 2500) void refreshHud();
    }
  };

  const scheduleCollapse = () => {
    if (isHudActive() || isDesktopShell()) return;
    clearTimeout(leaveTimer);
    leaveTimer = setTimeout(() => {
      isHovered = false;
      syncShellClasses();
      syncPollTimer();
    }, HOVER_COLLAPSE_DELAY_MS);
  };

  shell.addEventListener("mouseenter", expandFromHover);
  shell.addEventListener("mouseleave", scheduleCollapse);
  shell.addEventListener("focusin", expandFromHover);

  shell.addEventListener("click", async (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;

    // Handle open-workspace directly inside HUD so it works on /mindmap too without double-firing on /
    const wsBtn = target.closest('[data-action="open-workspace"]');
    if (wsBtn) {
      e.stopPropagation();
      const workspace = wsBtn.getAttribute("data-workspace");
      const tool = wsBtn.getAttribute("data-tool") || "";
      if (!workspace) return;
      const res = await fetch("/api/open-workspace", {
        method: "POST",
        headers: rawHeaders(true),
        body: JSON.stringify({ workspace, tool }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        window.alert(err.error || "无法打开工作区目录");
      }
      return;
    }

    const btn = target.closest("[data-hud-action]");
    if (!btn) {
      // Clicking the collapsed dock strip itself (e.g. touch/trackpad tap) expands immediately
      if (target.closest("#hudDockTab") && !isHudActive()) {
        if (isDesktopShell()) {
          isHovered = true;
          syncShellClasses();
          syncPollTimer();
          if (Date.now() - lastFetchAt > 2500) void refreshHud();
        } else {
          expandFromHover();
        }
      }
      return;
    }

    const action = btn.dataset.hudAction;

    if (action === "exit-hud") {
      setHudMode(false);
      exitCallback?.();
      return;
    }

    if (action === "toggle-pin") {
      isPinned = !isPinned;
      writePref(PIN_STORAGE_KEY, isPinned ? "1" : "0");
      renderHudDom();
      syncPollTimer();
      return;
    }

    if (action === "toggle-side") {
      dockSide = dockSide === "right" ? "left" : "right";
      writePref(SIDE_STORAGE_KEY, dockSide);
      renderHudDom();
      return;
    }

    if (action === "clear-filter") {
      selectedAgentId = "";
      renderHudDom();
      return;
    }

    if (action === "filter-agent") {
      const aid = btn.dataset.agent || "";
      if (target.closest("#hudDockTab") && !isDrawerOpen()) {
        selectedAgentId = aid;
        if (isDesktopShell()) {
          isHovered = true;
          syncShellClasses();
          syncPollTimer();
          if (Date.now() - lastFetchAt > 2500) void refreshHud();
        } else {
          expandFromHover();
        }
      } else {
        selectedAgentId = selectedAgentId === aid ? "" : aid;
      }
      renderHudDom();
      return;
    }

    if (action === "cycle-gauge") {
      const order = ["ring", "segments", "bar"];
      gaugeStyle = order[(order.indexOf(gaugeStyle) + 1) % order.length];
      writePref(GAUGE_STORAGE_KEY, gaugeStyle);
      renderHudDom();
      return;
    }

    if (action === "toggle-glass") {
      glassStyle = glassStyle === "obsidian" ? "frost" : "obsidian";
      writePref(GLASS_STORAGE_KEY, glassStyle);
      renderHudDom();
      return;
    }

    if (action === "popout") {
      const curProj = new URLSearchParams(location.search).get("project") || "";
      if (isDesktopShell()) {
        const dashUrl = buildDashboardUrl(curProj, "agents");
        postNative({ type: "openBrowser", url: dashUrl.toString() });
        if (!isPinned) {
          isHovered = false;
          syncShellClasses();
          syncPollTimer();
        }
        return;
      }
      const popUrl = new URL(location.origin + "/");
      if (curProj) popUrl.searchParams.set("project", curProj);
      popUrl.searchParams.set("view", "hud");
      window.open(popUrl.toString(), "fusion-agent-hud", "popup=yes,width=430,height=660");
      return;
    }

    if (action === "jump") {
      const targetProj = btn.dataset.project || "";
      const targetTab = btn.dataset.tab || "agents";
      const nextUrl = buildDashboardUrl(targetProj, targetTab);
      if (isDesktopShell()) {
        postNative({ type: "openBrowser", url: nextUrl.toString() });
        if (!isPinned) {
          isHovered = false;
          syncShellClasses();
          syncPollTimer();
        }
        return;
      }
      const curProj = new URLSearchParams(location.search).get("project") || "";
      if (location.pathname !== "/" || targetProj !== curProj) {
        location.assign(nextUrl);
        return;
      }
      if (isHudActive()) {
        setHudMode(false);
      } else if (!isPinned) {
        clearTimeout(leaveTimer);
        isHovered = false;
        syncShellClasses();
      }
      exitCallback?.(targetTab);
      return;
    }

    if (action === "approve" || action === "defer") {
      const projectId = btn.dataset.project;
      const taskId = btn.dataset.task;
      const scope = btn.dataset.scope;
      if (!projectId || !taskId) return;
      btn.disabled = true;
      statusNotice = action === "approve" ? "正在批准任务…" : "正在暂缓任务…";
      renderHudDom();
      try {
        const endpoint = `/api/management/${action}?project=${encodeURIComponent(projectId)}`;
        const res = await fetch(endpoint, {
          method: "POST",
          headers: rawHeaders(true),
          body: JSON.stringify({ task_id: taskId, scope, note: "从 HUD 快捷操作" }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "操作失败");
        statusNotice = action === "approve" ? "✓ 已批准该任务" : "已暂缓该任务";
        await refreshHud();
        setTimeout(() => {
          statusNotice = "";
          renderHudDom();
        }, 2500);
      } catch (err) {
        statusNotice = err instanceof Error ? err.message : "审批操作失败";
        renderHudDom();
      }
    }
  });

  // Tap/click outside collapses hover drawer on touch/hybrid pointers when not pinned
  document.addEventListener("pointerdown", (e) => {
    if (isHudActive() || isDesktopShell() || isPinned || !isHovered) return;
    const t = e.target instanceof Element ? e.target : null;
    if (t && !shell.contains(t) && !t.closest("#hudToggleBtn")) {
      clearTimeout(leaveTimer);
      isHovered = false;
      syncShellClasses();
      syncPollTimer();
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !isHudActive() && (isHovered || isPinned)) {
      if (document.querySelector("dialog[open]")) return;
      clearTimeout(leaveTimer);
      isHovered = false;
      if (isPinned) {
        isPinned = false;
        writePref(PIN_STORAGE_KEY, "0");
      }
      renderHudDom();
      syncPollTimer();
    }
  });

  document.addEventListener("fusion:update", () => {
    void refreshHud();
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden || isDesktopShell()) void refreshHud();
  });

  if (new URLSearchParams(location.search).get("view") === "hud") {
    document.documentElement.dataset.view = "hud";
  }
  if (new URLSearchParams(location.search).get("desktop") === "1") {
    document.documentElement.dataset.desktop = "1";
    installDesktopBridge();
  }

  renderHudDom();
  void refreshHud();
  syncPollTimer();
}

// Auto-mount on pages that load hud.js directly (such as /mindmap)
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => initHud(), { once: true });
} else {
  queueMicrotask(() => initHud());
}
