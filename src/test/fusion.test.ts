import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PORT } from "../config.ts";
import { resolveApiKey } from "../api-runner.ts";
import { buildLaunchdPlist, DAEMON_LABEL } from "../daemon.ts";
import { buildHudLaunchdPlist, ensureDesktopHudBinary, HUD_DAEMON_LABEL } from "../hud-desktop.ts";
import type { KeychainAdapter } from "../keychain.ts";
import { FusionStore } from "../store.ts";
import { createHubServer } from "../server.ts";
import {
  createHttpBackend,
  createMcpHandler,
  createResilientBackend,
  createStoreBackend,
} from "../mcp.ts";

describe("Fusion Multi-LLM Collaboration Hub", () => {
  const store = new FusionStore(":memory:");
  const httpMcp = createMcpHandler(createStoreBackend(store), {
    agentId: "http-agent",
    name: "HTTP Agent",
    model: "gpt-5",
    tool: "codex",
    workspace: "/repo/demo",
  });
  const server = createHubServer({ store, onMcpRequest: httpMcp });

  let baseUrl = "";

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  });

  it("starts hub server and serves dashboard + health", async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { ok: boolean };
    assert.equal(health.ok, true);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Fusion — Multi-LLM Collaboration Hub/);

    for (const cssPath of ["/themes/hig.css", "/themes/glass.css", "/themes/paper.css"]) {
      const cssRes = await fetch(`${baseUrl}${cssPath}`);
      assert.equal(cssRes.status, 200, `Expected 200 for ${cssPath}`);
    }
  });

  it("lets two MCP agents see each other, detect file conflicts, share memory, and hand off tasks", async () => {
    const claude = createMcpHandler(createHttpBackend(baseUrl), {
      agentId: "claude-backend",
      name: "Claude Backend",
      model: "claude-sonnet-4",
      tool: "claude-code",
      workspace: "/repo/demo",
    });

    const gemini = createMcpHandler(createHttpBackend(baseUrl), {
      agentId: "gemini-frontend",
      name: "Gemini Frontend",
      model: "gemini-2.5-pro",
      tool: "gemini-cli",
      workspace: "/repo/demo",
    });

    // 1. Initialize & list tools
    const initResp = (await claude({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    })) as { result: { serverInfo: { name: string } } };
    assert.equal(initResp.result.serverInfo.name, "fusion-hub");

    // 2. Claude syncs its work and writes a shared memory
    await claude({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "fusion_sync",
        arguments: {
          status: "working",
          current_summary: "Implementing JWT auth middleware",
          active_files: ["src/auth.ts", "src/shared/types.ts"],
        },
      },
    });

    await claude({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "fusion_write_memory",
        arguments: {
          namespace: "api",
          key: "auth-token-format",
          title: "Auth Token Header Format",
          content: "Use Authorization: Bearer <jwt> with 15m expiry.",
          tags: ["auth", "jwt"],
        },
      },
    });

    // 3. Claude creates a task & sends a handoff message to Gemini
    const taskResp = (await claude({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "fusion_create_task",
        arguments: {
          title: "Wire login form to /api/login",
          priority: "high",
          assignee: "gemini-frontend",
          files: ["src/shared/types.ts", "src/ui/Login.tsx"],
        },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const createdTask = JSON.parse(taskResp.result.content[0].text).task;
    assert.ok(createdTask.id.startsWith("task_"));

    await claude({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "fusion_send_message",
        arguments: {
          to_agent_id: "gemini-frontend",
          kind: "handoff",
          subject: "Backend login endpoint ready",
          body: "POST /api/login is ready. Please wire up the UI.",
          task_id: createdTask.id,
        },
      },
    });

    // 4. Gemini syncs while ALSO touching src/shared/types.ts -> sees Claude, conflict, handoff, task, and memory!
    const geminiSync = (await gemini({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "fusion_sync",
        arguments: {
          status: "working",
          current_summary: "Building login page",
          active_files: ["src/shared/types.ts", "src/ui/Login.tsx"],
        },
      },
    })) as { result: { content: Array<{ text: string }> } };

    const briefingText = geminiSync.result.content[0].text;
    assert.match(briefingText, /FILE EDIT CONFLICTS/);
    assert.match(briefingText, /src\/shared\/types\.ts/);
    assert.match(briefingText, /Claude Backend/);
    assert.match(briefingText, /Backend login endpoint ready/);
    assert.match(briefingText, /Wire login form to \/api\/login/);
    assert.match(briefingText, /Auth Token Header Format/);

    // 5. Gemini reads & acks messages, then completes task
    const readResp = (await gemini({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "fusion_read_messages",
        arguments: { unread_only: true },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const msgs = JSON.parse(readResp.result.content[0].text).messages;
    assert.equal(msgs.length, 1);

    await gemini({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: {
        name: "fusion_update_task",
        arguments: {
          task_id: createdTask.id,
          status: "done",
          result_summary: "Login page connected and verified.",
        },
      },
    });

    // 6. Verify HTTP MCP endpoint works too
    const mcpHttpRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }),
    });
    assert.equal(mcpHttpRes.status, 200);
    const mcpHttpJson = (await mcpHttpRes.json()) as { result: { tools: unknown[] } };
    assert.ok(mcpHttpJson.result.tools.length >= 9);
  });

  it("supports Git branch tracking, full task editing/deletion, and cleanup endpoints", async () => {
    const syncRes = await fetch(`${baseUrl}/api/agents/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "offline-bot",
        name: "Offline Bot",
        model: "codex",
        tool: "codex",
        status: "offline",
        git_branch: "feat/old-branch",
        git_dirty_count: 3,
      }),
    });
    assert.equal(syncRes.status, 200);
    const syncData = (await syncRes.json()) as {
      agent: { git_branch: string; git_dirty_count: number };
    };
    assert.equal(syncData.agent.git_branch, "feat/old-branch");
    assert.equal(syncData.agent.git_dirty_count, 3);

    // Briefing for claude-backend includes offline-bot branch or snapshot includes agents
    const snapRes = await fetch(`${baseUrl}/api/snapshot`);
    assert.equal(snapRes.status, 200);
    const snap = (await snapRes.json()) as {
      agents: Array<{ id: string; git_branch: string; git_dirty_count: number }>;
      memories: Array<{ id: string }>;
      messages: Array<{ id: string }>;
    };
    const offlineAgent = snap.agents.find((a) => a.id === "offline-bot");
    assert.equal(offlineAgent?.git_branch, "feat/old-branch");
    assert.equal(offlineAgent?.git_dirty_count, 3);

    // Create, full-edit, and delete a task
    const createTaskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Temp task", priority: "low" }),
    });
    assert.equal(createTaskRes.status, 201);
    const created = ((await createTaskRes.json()) as { task: { id: string } }).task;

    const patchRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(created.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Updated task title",
        description: "Detailed acceptance criteria",
        priority: "urgent",
        status: "in_review",
        result_summary: "Ready for review",
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = ((await patchRes.json()) as {
      task: { title: string; description: string; priority: string; result_summary: string };
    }).task;
    assert.equal(patched.title, "Updated task title");
    assert.equal(patched.description, "Detailed acceptance criteria");
    assert.equal(patched.priority, "urgent");
    assert.equal(patched.result_summary, "Ready for review");

    const delTaskRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(created.id)}`, {
      method: "DELETE",
    });
    assert.equal(delTaskRes.status, 200);

    // Delete memory & message
    if (snap.memories.length > 0) {
      const delMemRes = await fetch(
        `${baseUrl}/api/memories/${encodeURIComponent(snap.memories[0].id)}`,
        { method: "DELETE" }
      );
      assert.equal(delMemRes.status, 200);
    }
    if (snap.messages.length > 0) {
      const delMsgRes = await fetch(
        `${baseUrl}/api/messages/${encodeURIComponent(snap.messages[0].id)}`,
        { method: "DELETE" }
      );
      assert.equal(delMsgRes.status, 200);
    }

    // Cleanup offline_agents & done_tasks
    const cleanOfflineRes = await fetch(`${baseUrl}/api/cleanup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "offline_agents" }),
    });
    assert.equal(cleanOfflineRes.status, 200);
    const cleanOfflineJson = (await cleanOfflineRes.json()) as { removed: number };
    assert.equal(cleanOfflineJson.removed, 1);

    const cleanDoneRes = await fetch(`${baseUrl}/api/cleanup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "done_tasks" }),
    });
    assert.equal(cleanDoneRes.status, 200);
    const cleanDoneJson = (await cleanDoneRes.json()) as { removed: number };
    assert.equal(cleanDoneJson.removed, 1);

    const afterSnap = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as {
      agents: Array<{ id: string }>;
      tasks: Array<{ status: string }>;
    };
    assert.equal(afterSnap.agents.some((a) => a.id === "offline-bot"), false);
    assert.equal(afterSnap.agents.some((a) => a.id === "claude-backend"), true);
    assert.equal(afterSnap.tasks.some((t) => t.status === "done"), false);
  });

  it("supports workflow stages, agent roles, task dependencies, and cascading dependency cleanup", async () => {
    const mcpAgent = createMcpHandler(createHttpBackend(baseUrl), {
      agentId: "flow-architect",
      name: "Flow Architect",
      model: "gemini-2.5-pro",
      tool: "gemini-cli",
      workspace: "/repo/demo",
    });

    // 1. Sync agent with role via MCP
    await mcpAgent({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "fusion_sync",
        arguments: {
          role: "架构与联调",
          status: "working",
          current_summary: "Designing workflow stages",
        },
      },
    });

    // 2. Customize workflow stages via REST API
    const getStagesRes = await fetch(`${baseUrl}/api/workflow/stages`);
    assert.equal(getStagesRes.status, 200);
    const defaultStages = ((await getStagesRes.json()) as { stages: string[] }).stages;
    assert.ok(defaultStages.length >= 4);

    const putStagesRes = await fetch(`${baseUrl}/api/workflow/stages`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stages: ["需求设计", "研发实现", "集成验收"] }),
    });
    assert.equal(putStagesRes.status, 200);
    const updatedStages = ((await putStagesRes.json()) as { stages: string[] }).stages;
    assert.deepEqual(updatedStages, ["需求设计", "研发实现", "集成验收"]);

    // 3. Create upstream & downstream tasks with stage and depends_on via MCP
    const upResp = (await mcpAgent({
      jsonrpc: "2.0",
      id: 102,
      method: "tools/call",
      params: {
        name: "fusion_create_task",
        arguments: {
          title: "Schema Design",
          stage: "需求设计",
          assignee: "flow-architect",
        },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const upTask = JSON.parse(upResp.result.content[0].text).task;
    assert.equal(upTask.stage, "需求设计");

    const downResp = (await mcpAgent({
      jsonrpc: "2.0",
      id: 103,
      method: "tools/call",
      params: {
        name: "fusion_create_task",
        arguments: {
          title: "Implement API",
          stage: "研发实现",
          depends_on: [upTask.id],
          assignee: "claude-backend",
        },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const downTask = JSON.parse(downResp.result.content[0].text).task;
    assert.deepEqual(downTask.depends_on, [upTask.id]);

    // 4. Verify briefing shows role, stage, and depends_on
    const briefResp = (await mcpAgent({
      jsonrpc: "2.0",
      id: 104,
      method: "tools/call",
      params: { name: "fusion_briefing", arguments: {} },
    })) as { result: { content: Array<{ text: string }> } };
    const briefText = briefResp.result.content[0].text;
    assert.match(briefText, /\[研发实现\]/);
    assert.match(briefText, new RegExp(`depends on: ${upTask.id}`));

    // 5. Verify snapshot contains workflow_stages and agent role
    const snap = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as {
      workflow_stages: string[];
      agents: Array<{ id: string; role: string }>;
      tasks: Array<{ id: string; depends_on: string[] }>;
    };
    assert.deepEqual(snap.workflow_stages, ["需求设计", "研发实现", "集成验收"]);
    assert.equal(snap.agents.find((a) => a.id === "flow-architect")?.role, "架构与联调");

    // 6. Deleting upstream task removes dangling reference from downstream depends_on
    const delUpRes = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(upTask.id)}`, {
      method: "DELETE",
    });
    assert.equal(delUpRes.status, 200);

    const afterDelSnap = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as {
      tasks: Array<{ id: string; depends_on: string[] }>;
    };
    const updatedDown = afterDelSnap.tasks.find((t) => t.id === downTask.id);
    assert.deepEqual(updatedDown?.depends_on, []);
  });

  it("serves standalone /mindmap page, REST APIs, and MCP mind map tools", async () => {
    // 1. Static page & assets
    const mmHtmlRes = await fetch(`${baseUrl}/mindmap`);
    assert.equal(mmHtmlRes.status, 200);
    const mmHtml = await mmHtmlRes.text();
    assert.match(mmHtml, /Fusion — 交互式项目思维导图/);

    for (const asset of ["/mindmap.css", "/mindmap.js"]) {
      const r = await fetch(`${baseUrl}${asset}`);
      assert.equal(r.status, 200, `Expected 200 for ${asset}`);
    }

    // 2. REST API GET, PUT, and import-tasks
    const getRes = await fetch(`${baseUrl}/api/mindmap`);
    assert.equal(getRes.status, 200);
    const initial = (await getRes.json()) as { tree: { id: string; label: string } };
    assert.equal(initial.tree.id, "root");

    const customTree = {
      id: "root",
      label: "电商系统重构知识图谱",
      children: [
        {
          id: "b1",
          label: "后端接口层",
          assignee: "claude-backend",
          status: "working",
          children: [
            { id: "b1_1", label: "JWT 鉴权服务", files: ["src/auth/jwt.ts"], children: [] },
          ],
        },
      ],
    };

    const putRes = await fetch(`${baseUrl}/api/mindmap`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tree: customTree }),
    });
    assert.equal(putRes.status, 200);
    const saved = (await putRes.json()) as { tree: { label: string; children: Array<{ id: string }> } };
    assert.equal(saved.tree.label, "电商系统重构知识图谱");
    assert.equal(saved.tree.children[0].id, "b1");

    // 3. MCP tools fusion_get_mindmap and fusion_save_mindmap
    const mcpAgent = createMcpHandler(createHttpBackend(baseUrl), {
      agentId: "mindmap-reader",
      name: "MindMap Reader",
      model: "claude-sonnet-4",
      tool: "claude-code",
      workspace: "/repo/demo",
    });

    const mcpGet = (await mcpAgent({
      jsonrpc: "2.0",
      id: 201,
      method: "tools/call",
      params: { name: "fusion_get_mindmap", arguments: {} },
    })) as { result: { content: Array<{ text: string }> } };
    assert.match(mcpGet.result.content[0].text, /电商系统重构知识图谱/);
    assert.match(mcpGet.result.content[0].text, /JWT 鉴权服务/);

    const mcpSave = (await mcpAgent({
      jsonrpc: "2.0",
      id: 202,
      method: "tools/call",
      params: {
        name: "fusion_save_mindmap",
        arguments: {
          tree: {
            id: "root",
            label: "MCP Updated MindMap",
            children: [{ id: "c1", label: "Phase 1", children: [] }],
          },
        },
      },
    })) as { result: { content: Array<{ text: string }> } };
    assert.match(mcpSave.result.content[0].text, /MCP Updated MindMap/);

    // 4. Import from tasks rebuilds tree
    const importRes = await fetch(`${baseUrl}/api/mindmap/import-tasks`, { method: "POST" });
    assert.equal(importRes.status, 200);
    const imported = (await importRes.json()) as { tree: { id: string; children: unknown[] } };
    assert.equal(imported.tree.id, "root");
    assert.ok(imported.tree.children.length >= 1);
  });

  it("supports DeepSeek / OpenAI-compatible API models, key masking, testing, running, and MCP calling", async () => {
    let seenAuth = "";
    let seenPrompt = "";
    const mockApiServer = createServer(async (req, res) => {
      seenAuth = String(req.headers.authorization || "");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      seenPrompt = JSON.stringify(payload.messages || []);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "Mock DeepSeek reply",
                reasoning_content: "Mock reasoning steps",
              },
            },
          ],
          usage: { total_tokens: 42 },
        })
      );
    });

    await new Promise<void>((resolve) => mockApiServer.listen(0, "127.0.0.1", () => resolve()));
    const mockAddr = mockApiServer.address() as AddressInfo;
    const mockUrl = `http://127.0.0.1:${mockAddr.port}`;

    try {
      // 1. Create API model
      const createRes = await fetch(`${baseUrl}/api/api-models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "api-deepseek-test",
          name: "DeepSeek R1",
          provider: "deepseek",
          base_url: mockUrl,
          model: "deepseek-reasoner",
          api_key: "test-deepseek-fixture-9999",
          role: "架构推理",
        }),
      });
      assert.equal(createRes.status, 201);
      const createdJson = (await createRes.json()) as {
        api_model: { id: string; api_key_masked: string; has_api_key: boolean; api_key?: string };
      };
      assert.equal(createdJson.api_model.api_key_masked, "test••••9999");
      assert.equal(createdJson.api_model.has_api_key, true);
      assert.equal(createdJson.api_model.api_key, undefined);

      // 2. Verify snapshot & list mask key and auto-register agent
      const listJson = (await (await fetch(`${baseUrl}/api/api-models`)).json()) as {
        api_models: Array<{ id: string; api_key_masked: string; api_key?: string }>;
      };
      const foundModel = listJson.api_models.find((m) => m.id === "api-deepseek-test");
      assert.equal(foundModel?.api_key_masked, "test••••9999");
      assert.equal(foundModel?.api_key, undefined);

      const snapJson = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as {
        agents: Array<{ id: string; tool: string }>;
        api_models: Array<{ id: string; api_key?: string }>;
      };
      assert.equal(snapJson.agents.some((a) => a.id === "api-deepseek-test"), true);
      assert.equal(snapJson.api_models.find((m) => m.id === "api-deepseek-test")?.api_key, undefined);

      // 3. Test connectivity
      const testRes = await fetch(`${baseUrl}/api/api-models/api-deepseek-test/test`, {
        method: "POST",
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as { ok: boolean; reply: string };
      assert.equal(testJson.ok, true);
      assert.equal(testJson.reply, "Mock DeepSeek reply");
      assert.equal(seenAuth, "Bearer test-deepseek-fixture-9999");

      // 4. Run against a linked task
      const taskRes = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Review auth design", assignee: "api-deepseek-test" }),
      });
      const linkedTask = ((await taskRes.json()) as { task: { id: string } }).task;

      const runRes = await fetch(`${baseUrl}/api/api-models/api-deepseek-test/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Check token expiry safety",
          task_id: linkedTask.id,
          include_context: true,
        }),
      });
      assert.equal(runRes.status, 200);
      const runJson = (await runRes.json()) as {
        result: { content: string; reasoning_content: string; message_id: string };
      };
      assert.equal(runJson.result.content, "Mock DeepSeek reply");
      assert.equal(runJson.result.reasoning_content, "Mock reasoning steps");
      assert.match(seenPrompt, /Fusion 多模型实时协作上下文/);
      assert.match(seenPrompt, /Check token expiry safety/);

      const updatedTaskRes = await fetch(`${baseUrl}/api/tasks`);
      const tasksData = (await updatedTaskRes.json()) as {
        tasks: Array<{ id: string; status: string; result_summary: string }>;
      };
      const updatedTask = tasksData.tasks.find((t) => t.id === linkedTask.id);
      assert.equal(updatedTask?.status, "in_review");
      assert.equal(updatedTask?.result_summary, "Mock DeepSeek reply");

      // 5. MCP tools: fusion_list_api_models & fusion_call_api_model
      const mcpCaller = createMcpHandler(createHttpBackend(baseUrl), {
        agentId: "antigravity",
        name: "Antigravity",
        model: "gemini",
        tool: "antigravity",
        workspace: "/repo/demo",
      });

      const mcpList = (await mcpCaller({
        jsonrpc: "2.0",
        id: 301,
        method: "tools/call",
        params: { name: "fusion_list_api_models", arguments: {} },
      })) as { result: { content: Array<{ text: string }> } };
      assert.match(mcpList.result.content[0].text, /api-deepseek-test/);
      assert.doesNotMatch(mcpList.result.content[0].text, /test-deepseek-fixture-9999/);

      const mcpCall = (await mcpCaller({
        jsonrpc: "2.0",
        id: 302,
        method: "tools/call",
        params: {
          name: "fusion_call_api_model",
          arguments: { model_id: "api-deepseek-test", prompt: "Ping from MCP" },
        },
      })) as { result: { content: Array<{ text: string }> } };
      assert.match(mcpCall.result.content[0].text, /Mock DeepSeek reply/);

      // 6. Delete API model cleanly
      const delRes = await fetch(`${baseUrl}/api/api-models/api-deepseek-test`, {
        method: "DELETE",
      });
      assert.equal(delRes.status, 200);
      const afterSnap = (await (await fetch(`${baseUrl}/api/snapshot`)).json()) as {
        api_models: Array<{ id: string }>;
      };
      assert.equal(afterSnap.api_models.some((m) => m.id === "api-deepseek-test"), false);
    } finally {
      await new Promise<void>((resolve) => mockApiServer.close(() => resolve()));
    }
  });

  it("uses safe default port 4290, surfaces fetch cause errors, and falls back to SQLite WAL when HTTP is unreachable", async () => {
    assert.equal(DEFAULT_PORT, 4290);

    await assert.rejects(
      () => createHttpBackend("http://127.0.0.1:4190").getBriefing(),
      /bad port/i
    );

    const tempDir = mkdtempSync(join(tmpdir(), "fusion-fallback-"));
    const tempDbPath = join(tempDir, "fusion.db");
    const backendA = createResilientBackend("http://127.0.0.1:1", tempDbPath);
    const backendB = createResilientBackend("http://127.0.0.1:1", tempDbPath);

    try {
      const agentA = createMcpHandler(backendA, {
        agentId: "antigravity",
        name: "Antigravity",
        model: "gemini",
        tool: "antigravity",
        workspace: "/repo/demo",
      });
      const agentB = createMcpHandler(backendB, {
        agentId: "codex",
        name: "Codex",
        model: "gpt-6.2-astra",
        tool: "codex",
        workspace: "/repo/demo",
      });

      await agentA({
        jsonrpc: "2.0",
        id: 401,
        method: "tools/call",
        params: {
          name: "fusion_sync",
          arguments: {
            status: "working",
            current_summary: "Writing shared DB fallback",
            active_files: ["src/mcp.ts"],
          },
        },
      });

      await agentA({
        jsonrpc: "2.0",
        id: 402,
        method: "tools/call",
        params: {
          name: "fusion_write_memory",
          arguments: {
            namespace: "architecture",
            key: "fallback-mode",
            title: "SQLite WAL Fallback",
            content: "MCP clients fall back to SQLite WAL when Hub HTTP is unreachable.",
          },
        },
      });

      const syncB = (await agentB({
        jsonrpc: "2.0",
        id: 403,
        method: "tools/call",
        params: {
          name: "fusion_sync",
          arguments: {
            status: "working",
            current_summary: "Checking peer status via SQLite fallback",
            active_files: ["src/server.ts"],
          },
        },
      })) as { result: { content: Array<{ text: string }> } };

      const textB = syncB.result.content[0].text;
      assert.match(textB, /Antigravity/);
      assert.match(textB, /Writing shared DB fallback/);
      assert.match(textB, /SQLite WAL Fallback/);
    } finally {
      backendA.close();
      backendB.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("restricts CORS/Host headers, enforces X-Fusion-Token on mutating routes, and injects token meta in HTML", async () => {
    const secToken = "sec-test-token-123456";
    const secStore = new FusionStore(":memory:");
    const secServer = createHubServer({ store: secStore, authToken: secToken });
    await new Promise<void>((resolve) => secServer.listen(0, "127.0.0.1", () => resolve()));
    const secPort = (secServer.address() as AddressInfo).port;
    const secBase = `http://127.0.0.1:${secPort}`;

    try {
      // 1. No wildcard CORS
      const snapRes = await fetch(`${secBase}/api/snapshot`);
      assert.equal(snapRes.status, 200);
      assert.equal(snapRes.headers.get("access-control-allow-origin"), null);

      // 2. Rejects external Origin
      const evilOriginRes = await fetch(`${secBase}/api/snapshot`, {
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(evilOriginRes.status, 403);

      // 3. Rejects spoofed Host (DNS rebinding guard)
      const hostCheckStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: secPort,
            path: "/api/snapshot",
            method: "GET",
            headers: { Host: "evil.example:4290" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode || 0);
          }
        );
        req.on("error", reject);
        req.end();
      });
      assert.equal(hostCheckStatus, 403);

      // 4. Rejects mutating requests without token
      const unauthRes = await fetch(`${secBase}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Should fail without token" }),
      });
      assert.equal(unauthRes.status, 401);

      // 5. Accepts mutating requests with X-Fusion-Token
      const authRes = await fetch(`${secBase}/api/tasks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Fusion-Token": secToken,
        },
        body: JSON.stringify({ title: "Authorized task" }),
      });
      assert.equal(authRes.status, 201);

      // 6. Injects <meta name="fusion-token"> in / and /mindmap
      const indexHtml = await (await fetch(`${secBase}/`)).text();
      assert.match(indexHtml, new RegExp(`<meta name="fusion-token" content="${secToken}" />`));

      const mindmapHtml = await (await fetch(`${secBase}/mindmap`)).text();
      assert.match(mindmapHtml, new RegExp(`<meta name="fusion-token" content="${secToken}" />`));
    } finally {
      await new Promise<void>((resolve) => secServer.close(() => resolve()));
      secStore.close();
    }
  });

  it("stores raw API keys in Keychain adapter rather than plaintext SQLite and cleans up on delete", () => {
    const vault = new Map<string, string>();
    const mockKeychain: KeychainAdapter = {
      isAvailable: () => true,
      set: (account, secret) => {
        vault.set(account, secret);
      },
      get: (account) => vault.get(account) || "",
      delete: (account) => {
        vault.delete(account);
      },
    };

    const kcStore = new FusionStore(":memory:", { keychain: mockKeychain });
    try {
      const saved = kcStore.upsertApiModel({
        id: "api-deepseek-kc",
        name: "DeepSeek Keychain",
        provider: "deepseek",
        base_url: "https://api.deepseek.com",
        model: "deepseek-chat",
        api_key: "test-vault-fixture-123456",
      });
      assert.equal(saved.api_key_masked, "🔑 macOS 钥匙串");
      assert.equal(saved.has_api_key, true);

      const secretRow = kcStore.getApiModelSecret("api-deepseek-kc");
      assert.ok(secretRow);
      assert.equal(secretRow.api_key, "keychain:api-deepseek-kc");
      assert.equal(vault.get("api-deepseek-kc"), "test-vault-fixture-123456");
      assert.equal(
        resolveApiKey(secretRow.api_key, "deepseek", kcStore.keychain),
        "test-vault-fixture-123456"
      );

      assert.equal(kcStore.deleteApiModel("api-deepseek-kc"), true);
      assert.equal(vault.has("api-deepseek-kc"), false);
    } finally {
      kcStore.close();
    }
  });

  it("supports file edit locks, implicit heartbeats, and activities retention pruning", async () => {
    const lockA = createMcpHandler(
      createHttpBackend(baseUrl),
      {
        agentId: "lock-agent-a",
        name: "Lock Agent A",
        model: "claude-sonnet-4",
        tool: "claude-code",
        workspace: "/repo/demo",
      },
      { autoLifecycle: true }
    );
    const lockB = createMcpHandler(
      createHttpBackend(baseUrl),
      {
        agentId: "lock-agent-b",
        name: "Lock Agent B",
        model: "gpt-5",
        tool: "codex",
        workspace: "/repo/demo",
      },
      { autoLifecycle: true }
    );

    // 1. Initialize registers agent via autoLifecycle
    await lockA({
      jsonrpc: "2.0",
      id: 501,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(store.getAgent("lock-agent-a"));

    // 2. Agent A claims exclusive lock on src/server.ts
    const claimAResp = (await lockA({
      jsonrpc: "2.0",
      id: 502,
      method: "tools/call",
      params: {
        name: "fusion_claim_files",
        arguments: {
          files: ["src/server.ts"],
          ttl_minutes: 15,
          reason: "Refactoring auth middleware",
        },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const claimAData = JSON.parse(claimAResp.result.content[0].text);
    assert.equal(claimAData.claimed.length, 1);
    assert.equal(claimAData.conflicts.length, 0);

    // 3. Agent B attempts to claim the same file -> gets conflict, does not overwrite
    const claimBResp = (await lockB({
      jsonrpc: "2.0",
      id: 503,
      method: "tools/call",
      params: {
        name: "fusion_claim_files",
        arguments: { files: ["src/server.ts", "src/new.ts"], ttl_minutes: 10 },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const claimBData = JSON.parse(claimBResp.result.content[0].text);
    assert.equal(claimBData.claimed.length, 1);
    assert.equal(claimBData.claimed[0].file, "src/new.ts");
    assert.equal(claimBData.conflicts.length, 1);
    assert.equal(claimBData.conflicts[0].agent_id, "lock-agent-a");

    // 4. Briefing displays active file locks
    const briefResp = (await lockB({
      jsonrpc: "2.0",
      id: 504,
      method: "tools/call",
      params: { name: "fusion_briefing", arguments: {} },
    })) as { result: { content: Array<{ text: string }> } };
    assert.match(briefResp.result.content[0].text, /Active File Locks/);
    assert.match(briefResp.result.content[0].text, /src\/server\.ts: locked by/);

    // 5. Implicit heartbeat via touchAgent does not add extra activity rows
    const actCountBefore = store.listActivities(200).length;
    assert.equal(store.touchAgent("lock-agent-a"), true);
    assert.equal(store.listActivities(200).length, actCountBefore);

    // 6. Going offline automatically releases locks; explicit release releases Agent B's lock
    store.upsertAgent({ id: "lock-agent-a", name: "Lock Agent A", status: "offline" });
    assert.equal(store.listFileLocks().some((l) => l.agent_id === "lock-agent-a"), false);

    await lockB({
      jsonrpc: "2.0",
      id: 505,
      method: "tools/call",
      params: { name: "fusion_release_files", arguments: {} },
    });
    assert.equal(store.listFileLocks().some((l) => l.agent_id === "lock-agent-b"), false);

    // 7. pruneActivities caps rows cleanly
    const actStore = new FusionStore(":memory:");
    try {
      for (let i = 0; i < 12; i++) {
        actStore.createTask({ title: `T${i}` });
      }
      assert.equal(actStore.listActivities(50).length, 12);
      const pruned = actStore.pruneActivities(5, 30);
      assert.equal(pruned, 7);
      assert.equal(actStore.listActivities(50).length, 5);
    } finally {
      actStore.close();
    }
  });

  it("auto-dispatches tasks assigned to API models when auto_dispatch=true", async () => {
    const mockApiServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "Auto-dispatched DeepSeek architecture output" } }],
        })
      );
    });
    await new Promise<void>((resolve) => mockApiServer.listen(0, "127.0.0.1", () => resolve()));
    const mockPort = (mockApiServer.address() as AddressInfo).port;

    try {
      const regRes = await fetch(`${baseUrl}/api/api-models`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "api-auto-dispatch",
          name: "DeepSeek Auto",
          provider: "deepseek",
          base_url: `http://127.0.0.1:${mockPort}`,
          model: "deepseek-chat",
          api_key: "test-auto-dispatch-demo",
        }),
      });
      assert.equal(regRes.status, 201);

      const createRes = await fetch(`${baseUrl}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "Design caching strategy",
          assignee: "api-auto-dispatch",
          auto_dispatch: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const createData = (await createRes.json()) as {
        task: { id: string };
        dispatched: boolean;
      };
      assert.equal(createData.dispatched, true);

      // Wait briefly for background dispatch to finish
      let finalTask = store.getTask(createData.task.id);
      for (let i = 0; i < 20 && finalTask?.status !== "in_review"; i++) {
        await new Promise((r) => setTimeout(r, 25));
        finalTask = store.getTask(createData.task.id);
      }
      assert.equal(finalTask?.status, "in_review");
      assert.match(finalTask?.result_summary || "", /Auto-dispatched DeepSeek/);

      store.deleteApiModel("api-auto-dispatch");
    } finally {
      await new Promise<void>((resolve) => mockApiServer.close(() => resolve()));
    }
  });

  it("builds valid macOS launchd plist XML and serves frontend ES modules", async () => {
    const xml = buildLaunchdPlist({
      nodePath: "/usr/local/bin/node",
      cliPath: "/absolute/path/to/fusion/src/cli.ts",
      host: "127.0.0.1",
      port: 4290,
      dbPath: "/example/home/.fusion/fusion.db",
      logPath: "/example/home/.fusion/hub.log",
    });
    assert.match(xml, new RegExp(`<string>${DAEMON_LABEL}</string>`));
    assert.match(xml, /<string>\/usr\/local\/bin\/node<\/string>/);
    assert.match(xml, /<string>4290<\/string>/);
    assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);

    for (const modPath of ["/js/main.js", "/js/utils.js", "/js/modals.js", "/js/notify.js"]) {
      const res = await fetch(`${baseUrl}${modPath}`);
      assert.equal(res.status, 200, `Expected 200 for ${modPath}`);
      assert.match(res.headers.get("content-type") || "", /text\/javascript/);
    }
  });

  it("serves Dot floating chat assets and mounts them on all HTML pages", async () => {
    const jsRes = await fetch(`${baseUrl}/dot.js`);
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") || "", /javascript/);

    const cssRes = await fetch(`${baseUrl}/dot.css`);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") || "", /text\/css/);

    for (const page of ["/", "/mindmap"]) {
      const res = await fetch(`${baseUrl}${page}`);
      assert.equal(res.status, 200, `Expected 200 for ${page}`);
      const html = await res.text();
      assert.match(html, /\/dot\.js/, `${page} should include /dot.js`);
      assert.match(html, /\/dot\.css/, `${page} should include /dot.css`);
      assert.match(html, /\/hud\.css/, `${page} should include /hud.css`);
      assert.match(html, /id="hudShell"/, `${page} should mount #hudShell`);
    }

    const hudCss = await fetch(`${baseUrl}/hud.css`);
    assert.equal(hudCss.status, 200);
    assert.match(hudCss.headers.get("content-type") || "", /text\/css/);

    const hudJs = await fetch(`${baseUrl}/js/hud.js`);
    assert.equal(hudJs.status, 200);
    assert.match(hudJs.headers.get("content-type") || "", /javascript/);
  });

  it("supports native macOS desktop HUD plist, ?desktop=1 bootstrap, and Swift compilation", async () => {
    const plist = buildHudLaunchdPlist({
      binaryPath: "/example/home/.fusion/bin/fusion-hud",
      hubUrl: "http://127.0.0.1:4290",
      logPath: "/example/home/.fusion/hud.log",
      side: "right",
    });
    assert.match(plist, new RegExp(`<string>${HUD_DAEMON_LABEL}</string>`));
    assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
    assert.match(plist, /<string>--url<\/string>\s*<string>http:\/\/127\.0\.0\.1:4290<\/string>/);
    assert.match(plist, /<string>--side<\/string>\s*<string>right<\/string>/);

    const desktopHtml = await (await fetch(`${baseUrl}/?desktop=1`)).text();
    assert.match(desktopHtml, /dataset\.desktop\s*=\s*"1"/);

    const hudCss = await (await fetch(`${baseUrl}/hud.css`)).text();
    assert.match(hudCss, /:root\[data-desktop="1"\]/);

    if (process.platform === "darwin") {
      const tmp = mkdtempSync(join(tmpdir(), "fusion-hud-build-"));
      try {
        const res = ensureDesktopHudBinary({ outPath: join(tmp, "fusion-hud-test"), force: true });
        assert.equal(res.rebuilt, true);
        assert.equal(res.binaryPath, join(tmp, "fusion-hud-test"));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  });
});
