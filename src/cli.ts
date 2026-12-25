#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DB_PATH,
  DEFAULT_HOST,
  DEFAULT_HUB_URL,
  DEFAULT_PORT,
} from "./config.ts";
import { FusionStore } from "./store.ts";
import { createHubServer } from "./server.ts";
import { createMcpHandler, createStoreBackend, startStdioMcpServer } from "./mcp.ts";
import { getOrCreateAuthToken, readAuthToken } from "./security.ts";
import {
  getDaemonStatus,
  getDefaultLogPath,
  installDaemon,
  uninstallDaemon,
} from "./daemon.ts";
import {
  ensureDesktopHudBinary,
  getDesktopHudStatus,
  installDesktopHud,
  uninstallDesktopHud,
} from "./hud-desktop.ts";
import { handleHookEvent } from "./hooks.ts";
import type { FusionSnapshot } from "./types.ts";

function parseArgs(argv: string[]) {
  const command = argv[0] || "serve";
  const flags: Record<string, string> = {};
  const positionals: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        flags[arg.slice(2)] = argv[++i];
      } else {
        flags[arg.slice(2)] = "true";
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command, flags, positionals };
}

async function runServe(flags: Record<string, string>) {
  const host = flags.host || DEFAULT_HOST;
  const port = flags.port ? Number(flags.port) : DEFAULT_PORT;
  const dbPath = flags.db ? resolve(flags.db) : DEFAULT_DB_PATH;

  const store = new FusionStore(dbPath);
  const authToken = getOrCreateAuthToken();
  const httpMcpHandler = createMcpHandler(createStoreBackend(store), {
    agentId: "http-mcp-agent",
    name: "HTTP MCP Agent",
    model: "unknown",
    tool: "mcp-http",
    workspace: "",
  });

  const server = createHubServer({
    store,
    host,
    port,
    authToken,
    onMcpRequest: httpMcpHandler,
  });

  server.listen(port, host, () => {
    const url = `http://${host}:${port}`;
    console.log("");
    console.log("  ⚡ Fusion Hub is running");
    console.log(`  ├─ Dashboard : ${url}`);
    console.log(`  ├─ REST API  : ${url}/api/snapshot`);
    console.log(`  ├─ HTTP MCP  : ${url}/mcp`);
    console.log(`  └─ SQLite DB : ${dbPath}`);
    console.log("");
    console.log("  Run `fusion config` in another terminal to get MCP configs for Claude Code / Cursor / Codex / Gemini CLI.");
    console.log("");
  });

  const shutdown = () => {
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function runMcp(flags: Record<string, string>) {
  if ("read-only" in flags && (flags["read-only"] !== "true" || flags.supervisor !== "true"))
    throw new Error("--read-only 必须与 --supervisor 配合使用");
  const hubUrl = flags.url || DEFAULT_HUB_URL;
  const dbPath = flags.db ? resolve(flags.db) : DEFAULT_DB_PATH;
  startStdioMcpServer(
    hubUrl,
    {
      agentId: flags.id,
      name: flags.name,
      model: flags.model,
      tool: flags.tool,
      workspace: flags.workspace,
    },
    { dbPath, projectId:flags.project || process.env.FUSION_PROJECT_ID, supervisor:flags.supervisor === "true", readOnly:flags["read-only"] === "true" }
  );
}

async function runStatus(flags: Record<string, string>) {
  const hubUrl = (flags.url || DEFAULT_HUB_URL).replace(/\/+$/, "");
  try {
    const res = await fetch(`${hubUrl}/api/snapshot`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const snap = (await res.json()) as FusionSnapshot;

    console.log(`\n⚡ Fusion Hub (${hubUrl}) — ${snap.server_time}\n`);

    console.log(`Agents (${snap.agents.length}):`);
    if (snap.agents.length === 0) {
      console.log("  (none)");
    } else {
      for (const a of snap.agents) {
        const files = a.active_files.length ? ` [files: ${a.active_files.join(", ")}]` : "";
        console.log(`  • [${a.status}] ${a.name} (${a.model} / ${a.tool}) — ${a.current_summary || "no summary"}${files}`);
      }
    }

    if (snap.conflicts.length > 0) {
      console.log(`\n⚠️  File Conflicts (${snap.conflicts.length}):`);
      for (const c of snap.conflicts) {
        console.log(`  • ${c.file}: ${c.agents.map((a) => a.name).join(", ")}`);
      }
    }

    const openTasks = snap.tasks.filter((t) => t.status !== "done");
    console.log(`\nOpen Tasks (${openTasks.length}/${snap.tasks.length}):`);
    if (openTasks.length === 0) {
      console.log("  (none)");
    } else {
      for (const t of openTasks.slice(0, 10)) {
        console.log(`  • [${t.status}/${t.priority}] ${t.id}: ${t.title}${t.assignee ? ` (@${t.assignee})` : ""}`);
      }
    }

    console.log(`\nShared Memories: ${snap.memories.length} | Messages: ${snap.messages.length}\n`);
  } catch (err) {
    console.error(`Failed to reach Fusion Hub at ${hubUrl}: ${err instanceof Error ? err.message : String(err)}`);
    console.error("Start it with: npm start  (or: fusion serve)");
    process.exit(1);
  }
}

function runConfig() {
  const cliPath = resolve(fileURLToPath(import.meta.url));
  const snippet = {
    mcpServers: {
      fusion: {
        command: "node",
        args: [cliPath, "mcp", "--name", "claude-code", "--model", "claude-sonnet-4", "--tool", "claude-code"],
        env: {
          FUSION_URL: DEFAULT_HUB_URL,
        },
      },
    },
  };
  console.log("\nPaste this into your MCP client config (Claude Code, Cursor, Codex, Gemini CLI, Antigravity):");
  console.log("Customize --name, --model, and --tool per client so agents recognize each other.\n");
  console.log(JSON.stringify(snippet, null, 2));
  console.log("\nOr for HTTP MCP clients, point directly to:");
  console.log(`  ${DEFAULT_HUB_URL}/mcp\n`);
}

async function runDemo(flags: Record<string, string>) {
  const base = (flags.url || DEFAULT_HUB_URL).replace(/\/+$/, "");
  const token = readAuthToken();
  const post = async (path: string, body: unknown, method = "POST") => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers["X-Fusion-Token"] = token;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
    return res.json() as Promise<any>;
  };
  const ws = "/example/home/projects/shop";
  await post("/api/agents/sync", { id: "claude-backend", name: "Claude Backend", model: "claude-sonnet-4", tool: "claude-code", role: "后端架构 & API", workspace: ws, status: "working", current_summary: "实现 JWT 鉴权中间件与 /api/login 接口，补齐单测", active_files: ["src/auth/jwt.ts", "src/shared/types.ts"], git_branch: "feat/auth-jwt", git_dirty_count: 2 });
  await post("/api/agents/sync", { id: "gemini-frontend", name: "Gemini Frontend", model: "gemini-2.5-pro", tool: "gemini-cli", role: "前端 UI & 交互", workspace: ws, status: "working", current_summary: "搭建登录页与表单校验，对接后端登录接口", active_files: ["src/ui/Login.tsx", "src/shared/types.ts"], git_branch: "feat/login-ui", git_dirty_count: 1 });
  await post("/api/agents/sync", { id: "codex-tests", name: "Codex Tester", model: "gpt-5-codex", tool: "codex", role: "E2E 自动化测试", workspace: ws, status: "idle", current_summary: "等待登录流程合并后编写 E2E 测试", active_files: [], git_branch: "main", git_dirty_count: 0 });
  await post("/api/agents/sync", { id: "cursor-infra", name: "Cursor Infra", model: "claude-opus-4", tool: "cursor", role: "CI / 运维", workspace: ws, status: "blocked", current_summary: "配置 CI 流水线，等待仓库 secrets 权限", active_files: [".github/workflows/ci.yml"], git_branch: "chore/ci", git_dirty_count: 1 });

  const t5 = await post("/api/tasks", { title: "定义共享 User 类型", priority: "low", stage: "规划设计", assignee: "claude-backend", created_by: "claude-backend" });
  const t1 = await post("/api/tasks", { title: "实现 /api/login 接口", description: "返回 access + refresh token，15 分钟过期", priority: "high", stage: "核心开发", depends_on: [t5.task.id], assignee: "claude-backend", files: ["src/auth/jwt.ts"], created_by: "human" });
  const t2 = await post("/api/tasks", { title: "登录页对接后端", priority: "high", stage: "核心开发", depends_on: [t5.task.id, t1.task.id], assignee: "gemini-frontend", files: ["src/ui/Login.tsx"], created_by: "claude-backend" });
  const t3 = await post("/api/tasks", { title: "登录流程 E2E 测试", description: "覆盖成功 / 密码错误 / token 过期三种场景", priority: "medium", stage: "联调测试", depends_on: [t1.task.id, t2.task.id], assignee: "codex-tests", created_by: "human" });
  await post("/api/tasks", { title: "CI 接入单测与 lint", priority: "urgent", stage: "验收发布", depends_on: [t3.task.id], assignee: "cursor-infra", status: "blocked", created_by: "human" });
  await post(`/api/tasks/${t5.task.id}`, { status: "done", result_summary: "已合并到 src/shared/types.ts" }, "PATCH");
  await post(`/api/tasks/${t1.task.id}`, { status: "in_review" }, "PATCH");

  await post("/api/memories", { namespace: "api", key: "auth-token-format", title: "Token 传递规范", content: "统一使用 Authorization: Bearer <jwt>，access 15m / refresh 7d，刷新走 POST /api/refresh。", tags: ["auth", "jwt"], author_agent_id: "claude-backend" });
  await post("/api/memories", { namespace: "architecture", key: "state-management", title: "前端状态管理选型", content: "采用 Zustand + React Query，禁止引入 Redux。服务端状态一律走 React Query。", tags: ["frontend"], author_agent_id: "gemini-frontend" });
  await post("/api/memories", { namespace: "bugs", key: "sqlite-wal-lock", title: "测试并发锁库问题", content: "并行跑测试时需给每个 worker 独立 DB 文件，否则会 SQLITE_BUSY。", tags: ["test", "db"], author_agent_id: "codex-tests" });

  await post("/api/messages", { from_agent_id: "claude-backend", to_agent_id: "gemini-frontend", kind: "handoff", subject: "登录接口已就绪", body: "POST /api/login 已完成，返回结构见共享记忆 api/auth-token-format，可以开始对接了。", task_id: t1.task.id, files: ["src/auth/jwt.ts"] });
  await post("/api/messages", { from_agent_id: "gemini-frontend", to_agent_id: "claude-backend", kind: "review_request", subject: "请 Review shared/types.ts 改动", body: "我给 User 加了 avatarUrl 字段，和你在改的同一个文件，麻烦确认一下不冲突。", files: ["src/shared/types.ts"] });
  await post("/api/messages", { from_agent_id: "human", to_agent_id: "*", kind: "directive", subject: "今晚优先级", body: "先把登录闭环跑通，CI 的事情明天再处理。" });

  console.log(`Demo data seeded into ${base}. Open the dashboard to see it.`);
}

function runDaemon(action: string, flags: Record<string, string>) {
  const host = flags.host || DEFAULT_HOST;
  const port = flags.port ? Number(flags.port) : DEFAULT_PORT;
  const dbPath = flags.db ? resolve(flags.db) : DEFAULT_DB_PATH;
  const logPath = flags.log ? resolve(flags.log) : getDefaultLogPath();

  if (action === "install") {
    const cliPath = resolve(fileURLToPath(import.meta.url));
    const res = installDaemon({
      nodePath: process.execPath,
      cliPath,
      host,
      port,
      dbPath,
      logPath,
    });
    console.log(`\n✅ Fusion Hub launchd service installed & started:`);
    console.log(`  ├─ Plist : ${res.plistPath}`);
    console.log(`  ├─ Log   : ${res.logPath}`);
    console.log(`  └─ URL   : http://${host}:${port}\n`);
    return;
  }

  if (action === "uninstall") {
    const res = uninstallDaemon();
    console.log(
      res.removed
        ? `\n✅ Fusion Hub launchd service uninstalled (${res.plistPath}).\n`
        : `\nℹ️  No launchd plist found at ${res.plistPath}.\n`
    );
    return;
  }

  if (action === "status") {
    const st = getDaemonStatus();
    console.log(`\nFusion launchd daemon:`);
    console.log(`  ├─ Installed : ${st.installed ? "yes" : "no"}`);
    console.log(`  ├─ Running   : ${st.running ? "yes" : "no"} (${st.detail})`);
    console.log(`  └─ Plist     : ${st.plistPath}\n`);
    return;
  }

  console.error(`Unknown daemon action: ${action}. Use install | uninstall | status`);
  process.exit(1);
}

function runHud(action: string, flags: Record<string, string>) {
  const hubUrl = (flags.url || DEFAULT_HUB_URL).replace(/\/+$/, "");
  const side = flags.side === "left" || flags.side === "right" ? flags.side : undefined;

  if (action === "start" || action === "install") {
    const res = installDesktopHud({
      hubUrl,
      side,
      forceRebuild: flags.rebuild === "true",
    });
    console.log(`\n✅ Fusion Desktop HUD installed & started:`);
    console.log(`  ├─ Binary : ${res.binaryPath}${res.rebuilt ? " (compiled)" : " (cached)"}`);
    console.log(`  ├─ Plist  : ${res.plistPath}`);
    console.log(`  ├─ Log    : ${res.logPath}`);
    console.log(`  └─ Target : ${hubUrl}/?desktop=1\n`);
    return;
  }

  if (action === "stop" || action === "uninstall") {
    const res = uninstallDesktopHud();
    console.log(
      res.removed
        ? `\n✅ Fusion Desktop HUD stopped & removed (${res.plistPath}).\n`
        : `\nℹ️  No HUD launchd plist found at ${res.plistPath}.\n`
    );
    return;
  }

  if (action === "build") {
    const res = ensureDesktopHudBinary({ force: true });
    console.log(`\n✅ Compiled Fusion Desktop HUD binary: ${res.binaryPath}\n`);
    return;
  }

  if (action === "status") {
    const st = getDesktopHudStatus();
    console.log(`\nFusion Desktop HUD (macOS screen-edge dock):`);
    console.log(`  ├─ Binary    : ${st.binaryExists ? "yes" : "no"} (${st.binaryPath})`);
    console.log(`  ├─ Installed : ${st.installed ? "yes" : "no"}`);
    console.log(`  ├─ Running   : ${st.running ? "yes" : "no"} (${st.detail})`);
    console.log(`  ├─ Plist     : ${st.plistPath}`);
    console.log(`  └─ Log       : ${st.logPath}\n`);
    return;
  }

  console.error(`Unknown hud action: ${action}. Use start | install | stop | uninstall | status | build`);
  process.exit(1);
}

function printHelp() {
  console.log(`
Fusion — Multi-LLM Collaboration Hub

Usage:
  fusion serve [--port 4290] [--host 127.0.0.1] [--db ~/.fusion/fusion.db]
      Start the central Fusion Hub (Web Dashboard + REST API + SSE + HTTP MCP).

  fusion mcp [--project <id> | --supervisor [--read-only]] [--name <name>] [--model <model>] [--tool <tool>] [--url http://127.0.0.1:4290] [--db ~/.fusion/fusion.db]
      Run a stdio MCP server bridge for Claude Code, Cursor, Codex, Gemini CLI, etc.

  fusion daemon <install|uninstall|status> [--port 4290]
      Manage macOS launchd background auto-start service.

  fusion hud <start|stop|status|build> [--url http://127.0.0.1:4290] [--side right|left] [--rebuild]
      Build and manage the native macOS screen-edge floating Agent HUD (no browser needed).

  fusion status [--url http://127.0.0.1:4290]
      Print a live summary of active models, file conflicts, and tasks.

  fusion config
      Print ready-to-paste MCP configuration JSON for your AI coding tools.

  fusion hook <claude|codex> <UserPromptSubmit|Stop|Notification> [--url http://127.0.0.1:4290]
      Internal lightweight hook receiver invoked by optional client hooks.
`);
}

const { command, flags, positionals } = parseArgs(process.argv.slice(2));

switch (command) {
  case "serve":
    await runServe(flags);
    break;
  case "mcp":
    runMcp(flags);
    break;
  case "daemon":
    runDaemon(positionals[0] || "status", flags);
    break;
  case "hud":
    runHud(positionals[0] || "start", flags);
    break;
  case "status":
    await runStatus(flags);
    break;
  case "config":
    runConfig();
    break;
  case "demo":
    await runDemo(flags);
    break;
  case "hook": {
    let stdinText = "";
    if (!process.stdin.isTTY) {
      for await (const chunk of process.stdin) {
        stdinText += String(chunk);
        if (stdinText.length > 64 * 1024) break;
      }
    }
    await handleHookEvent(
      positionals[0] || "",
      positionals[1] || "",
      stdinText,
      flags.url || DEFAULT_HUB_URL
    );
    break;
  }
  case "help":
  case "--help":
  case "-h":
    printHelp();
    break;
  default:
    console.error(`Unknown command: ${command}`);
    printHelp();
    process.exit(1);
}
