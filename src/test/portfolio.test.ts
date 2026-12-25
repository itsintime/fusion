import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { FusionStore } from "../store.ts";
import { createHubServer } from "../server.ts";
import { createHttpBackend, createMcpHandler, createResilientBackend } from "../mcp.ts";

test("project isolation, authorization, HTTP MCP, revocation and legacy data", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fusion-scope-"));
  const store = new FusionStore(join(root, "hub.db"));
  const hub = createHubServer({store, discoveryRoot: root});
  t.after(async () => {
    hub.closeAllConnections();
    await new Promise<void>(resolve => hub.close(() => resolve()));
    store.close();
    rmSync(root, {recursive:true,force:true});
  });
  hub.listen(0,"127.0.0.1");
  await once(hub,"listening");
  const addr = hub.address();
  assert(addr && typeof addr === "object");
  const base = "http://127.0.0.1:" + addr.port;
  async function request(path:string, body?:unknown, method = body ? "POST" : "GET", expected=200) {
    const res = await fetch(base+path,{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const data = await res.json() as any;
    assert.equal(res.status,expected,JSON.stringify(data).slice(0,400));
    return data;
  }
  const ids = [];
  for (const name of ["app1","app2"]) {
    const path = join(root,name);
    mkdirSync(path);
    const res = await fetch(base+"/api/projects",{method:"POST",body:JSON.stringify({path,confirm:true})});
    const project = await res.json() as any;
    assert.equal(project.level,1,JSON.stringify(project));
    ids.push(project.id);
  }
  const [a,b] = ids;
  const scope = "?project="+a;
  await request("/api/tasks"+scope,{title:"blocked"},"POST",403);
  await request("/api/projects/"+a,{level:3},"PATCH");
  await request("/api/tasks"+scope,{title:"unique task"},"POST",201);
  assert.equal((await request("/api/snapshot?project="+b)).tasks.length,0);
  assert.equal(store.listTasks().length,0);
  const backend = createHttpBackend(base,{projectId:a});
  assert.equal((await backend.getBriefing()).active_tasks.length,1);
  const rpc = {id:2,jsonrpc:"2.0",method:"tools/call",params:{name:"fusion_create_task",arguments:{title:"scoped MCP"}}};
  const created = await request("/mcp"+scope,rpc);
  assert.ok(!created.result.isError,JSON.stringify(created));
  assert.equal((await request("/api/tasks"+scope)).tasks.length,2);
  await request("/api/projects/"+a,{paused:true},"PATCH");
  await assert.rejects(backend.createTask({title:"cannot start"}));
  assert.equal((await request("/mcp"+scope,rpc)).result.isError,true);
  await request("/api/tasks?project=unknown",{title:"no fallback"},"POST",404);
  assert.equal((await request("/api/portfolio")).projects.length,2);

  // Default strict_workflow=false allows direct task completion at L3
  const scopeB = "?project=" + b;
  await request("/api/projects/" + b, { level: 3 }, "PATCH");
  const freeTask = await request("/api/tasks" + scopeB, { title: "Direct complete" }, "POST", 201);
  await request("/api/tasks/" + freeTask.task.id + scopeB, { status: "done" }, "PATCH", 200);

  // Enabling strict_workflow=true enforces independent review before done (409)
  await request("/api/management/settings" + scopeB, { strict_workflow: true }, "POST", 200);
  const strictTask = await request("/api/tasks" + scopeB, { title: "Strict task" }, "POST", 201);
  await request("/api/tasks/" + strictTask.task.id + scopeB, { status: "done" }, "PATCH", 409);
});

async function startAuthHub(t: import("node:test").TestContext, authToken = "test-hub-token-012345") {
  const root = mkdtempSync(join(tmpdir(), "fusion-p0-"));
  const store = new FusionStore(join(root, "hub.db"), { keychain: null });
  const hub = createHubServer({ store, discoveryRoot: root, authToken });
  t.after(async () => {
    hub.closeAllConnections();
    await new Promise<void>(resolve => hub.close(() => resolve()));
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  const addr = hub.address();
  assert(addr && typeof addr === "object");
  const base = "http://127.0.0.1:" + addr.port;
  const html = await (await fetch(base + "/")).text();
  const ownerMatch = html.match(/<meta name="fusion-owner" content="([^"]+)"/);
  assert.ok(ownerMatch, "owner meta token must exist");
  const ownerToken = ownerMatch[1];

  async function req(
    path: string,
    opts?: { body?: unknown; method?: string; expected?: number; owner?: boolean; token?: string }
  ) {
    const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const tok = opts?.token ?? authToken;
    if (tok) headers["X-Fusion-Token"] = tok;
    if (opts?.owner) headers["X-Fusion-Owner"] = ownerToken;
    const res = await fetch(base + path, {
      method,
      headers,
      body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : {};
    if (opts?.expected !== undefined) {
      assert.equal(res.status, opts.expected, `${method} ${path}: ${JSON.stringify(data).slice(0, 400)}`);
    }
    return { status: res.status, data: data as any };
  }

  async function createProject(name: string) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const res = await req("/api/projects", { body: { path: dir, confirm: true }, owner: true, expected: 200 });
    return res.data as { id: string; path: string; level: number };
  }

  return { root, store, hub, base, authToken, ownerToken, req, createProject };
}

test("P0: auto_dispatch paid bypass is blocked in both free and strict modes; explicit paid calls enforce budget under concurrency", async (t) => {
  const { createServer } = await import("node:http");
  let mockCalls = 0;
  let mockDelayMs = 0;
  const mockVendor = createServer(async (req, res) => {
    for await (const _chunk of req) {
      // drain
    }
    mockCalls += 1;
    if (mockDelayMs > 0) await new Promise(r => setTimeout(r, mockDelayMs));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "mock ok" } }] }));
  });
  mockVendor.listen(0, "127.0.0.1");
  await once(mockVendor, "listening");
  const vendorAddr = mockVendor.address();
  assert(vendorAddr && typeof vendorAddr === "object");
  const vendorUrl = "http://127.0.0.1:" + vendorAddr.port;
  t.after(async () => {
    mockVendor.closeAllConnections();
    await new Promise<void>(resolve => mockVendor.close(() => resolve()));
  });

  const { req, createProject, base, authToken } = await startAuthHub(t);
  const proj = await createProject("paid-guard");
  const scope = "?project=" + proj.id;
  await req("/api/projects/" + proj.id, { method: "PATCH", body: { level: 3 }, owner: true, expected: 200 });

  // Register mock API model as owner
  await req("/api/api-models" + scope, {
    owner: true,
    expected: 201,
    body: {
      id: "mock-llm",
      name: "Mock LLM",
      provider: "openai",
      base_url: vendorUrl,
      model: "mock-model",
      api_key: "test-mock-only",
    },
  });

  // Enable paid calls with generous budget first to prove auto_dispatch is unconditionally blocked
  await req("/api/management/settings" + scope, {
    owner: true,
    expected: 200,
    body: { paid: true, daily: 10, monthly: 10, per_call: 0.5, strict_workflow: false },
  });

  // 1. Free mode: POST & PATCH with auto_dispatch=true must be rejected before write with 0 vendor calls
  await req("/api/tasks" + scope, {
    expected: 403,
    body: { title: "should-not-exist", assignee: "mock-llm", auto_dispatch: true },
  });
  assert.equal((await req("/api/tasks" + scope, { expected: 200 })).data.tasks.length, 0);
  assert.equal(mockCalls, 0);

  const normal = (await req("/api/tasks" + scope, {
    expected: 201,
    body: { title: "original-title", assignee: "codex" },
  })).data.task;
  assert.equal(normal.title, "original-title");

  await req("/api/tasks/" + normal.id + scope, {
    method: "PATCH",
    expected: 403,
    body: { title: "mutated-title", assignee: "mock-llm", auto_dispatch: true },
  });
  const afterFreePatch = (await req("/api/tasks" + scope, { expected: 200 })).data.tasks[0];
  assert.equal(afterFreePatch.title, "original-title");
  assert.equal(afterFreePatch.assignee, "codex");
  assert.equal(mockCalls, 0);

  // Normal non-paid completion still works in free mode
  await req("/api/tasks/" + normal.id + scope, {
    method: "PATCH",
    expected: 200,
    body: { status: "done" },
  });

  // 2. Strict mode: POST & PATCH with auto_dispatch=true must also be rejected with 0 vendor calls
  await req("/api/management/settings" + scope, {
    owner: true,
    expected: 200,
    body: { paid: true, daily: 10, monthly: 10, per_call: 0.5, strict_workflow: true },
  });
  await req("/api/tasks" + scope, {
    expected: 403,
    body: { title: "strict-auto", assignee: "mock-llm", auto_dispatch: true },
  });
  const strictNormal = (await req("/api/tasks" + scope, {
    expected: 201,
    body: { title: "strict-original", assignee: "codex" },
  })).data.task;
  await req("/api/tasks/" + strictNormal.id + scope, {
    method: "PATCH",
    expected: 403,
    body: { title: "strict-mutated", assignee: "mock-llm", auto_dispatch: true },
  });
  const strictFetched = (await req("/api/tasks" + scope, { expected: 200 })).data.tasks.find((x: any) => x.id === strictNormal.id);
  assert.equal(strictFetched.title, "strict-original");
  assert.equal(strictFetched.assignee, "codex");
  assert.equal(mockCalls, 0);

  // 3. Paid disabled: explicit HTTP and MCP calls are rejected with 0 vendor calls
  await req("/api/management/settings" + scope, {
    owner: true,
    expected: 200,
    body: { paid: false, daily: 1, monthly: 1, per_call: 0.6, strict_workflow: false },
  });
  await req("/api/api-models/mock-llm/run" + scope, {
    expected: 403,
    body: { prompt: "hi" },
  });
  const mcpBackend = createHttpBackend(base, { projectId: proj.id, authToken });
  await assert.rejects(() => mcpBackend.callApiModel("mock-llm", { prompt: "hi" }));
  assert.equal(mockCalls, 0);

  // 4. Budget last slot under concurrency: only 1 of 3 concurrent calls may succeed
  await req("/api/management/settings" + scope, {
    owner: true,
    expected: 200,
    body: { paid: true, daily: 1, monthly: 1, per_call: 0.6, strict_workflow: false },
  });
  mockDelayMs = 40;
  const concurrentResults = await Promise.all([
    req("/api/api-models/mock-llm/run" + scope, { body: { prompt: "c1", include_context: false } }),
    req("/api/api-models/mock-llm/run" + scope, { body: { prompt: "c2", include_context: false } }),
    req("/api/api-models/mock-llm/run" + scope, { body: { prompt: "c3", include_context: false } }),
  ]);
  const okCount = concurrentResults.filter(r => r.status === 200).length;
  const rejCount = concurrentResults.filter(r => r.status === 403).length;
  assert.equal(okCount, 1);
  assert.equal(rejCount, 2);
  assert.equal(mockCalls, 1);
  const mgState = (await req("/api/management/state" + scope, { expected: 200 })).data;
  assert.equal(mgState.spending.today, 0.6);

  // Follow-up call after budget exhausted must also fail with 0 additional calls
  await req("/api/api-models/mock-llm/run" + scope, {
    expected: 403,
    body: { prompt: "after-exhausted", include_context: false },
  });
  assert.equal(mockCalls, 1);
});

test("P0: L3 free/strict toggle isolation plus L1, L2 unapproved, paused and archived guards across HTTP, MCP and mindmap", async (t) => {
  const { req, createProject } = await startAuthHub(t);
  const projA = await createProject("mode-a");
  const projB = await createProject("mode-b");
  const scopeA = "?project=" + projA.id;
  const scopeB = "?project=" + projB.id;

  // L1 read-only across HTTP, MCP and mindmap
  await req("/api/tasks" + scopeA, { expected: 403, body: { title: "l1-deny" } });
  const initMap = (await req("/api/mindmap" + scopeA, { expected: 200 })).data;
  await req("/api/mindmap" + scopeA, {
    method: "PUT",
    expected: 403,
    body: { tree: { ...initMap.tree, label: "Denied" }, version: initMap.version },
  });
  await req("/api/mindmap/dispatch" + scopeA, {
    expected: 403,
    body: { ids: ["n_arch"], version: initMap.version },
  });
  await req("/api/management/dispatch" + scopeA, {
    expected: 403,
    body: { task_id: "missing", agent_id: "codex" },
  });
  const mcpCreate = await req("/mcp" + scopeA, {
    expected: 200,
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fusion_create_task", arguments: { title: "l1-mcp" } } },
  });
  assert.equal(mcpCreate.data.result.isError, true);
  const mcpMap = await req("/mcp" + scopeA, {
    expected: 200,
    body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "fusion_save_mindmap", arguments: { tree: initMap.tree, version: initMap.version } } },
  });
  assert.equal(mcpMap.data.result.isError, true);

  // L2 unapproved (even with strict_workflow=false) allows unassigned todo proposal only
  await req("/api/projects/" + projA.id, { method: "PATCH", body: { level: 2 }, owner: true, expected: 200 });
  const proposal = (await req("/api/tasks" + scopeA, { expected: 201, body: { title: "l2-proposal" } })).data.task;
  await req("/api/tasks" + scopeA, { expected: 403, body: { title: "l2-assigned", assignee: "codex" } });
  await req("/api/tasks" + scopeA, { expected: 403, body: { title: "l2-done", status: "done" } });
  await req("/api/tasks/" + proposal.id + scopeA, { method: "PATCH", expected: 403, body: { status: "in_progress" } });
  await req("/api/management/dispatch" + scopeA, { expected: 403, body: { task_id: proposal.id, agent_id: "codex" } });
  await req("/api/mindmap" + scopeA, {
    method: "PUT",
    expected: 403,
    body: { tree: { ...initMap.tree, label: "L2 Denied" }, version: initMap.version },
  });
  await req("/api/mindmap/dispatch" + scopeA, {
    expected: 403,
    body: { ids: ["n_arch"], version: initMap.version },
  });
  const mcpL2 = await req("/mcp" + scopeA, {
    expected: 200,
    body: { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "fusion_update_task", arguments: { task_id: proposal.id, status: "done" } } },
  });
  assert.equal(mcpL2.data.result.isError, true);

  // Independent L3 free vs strict toggling between two projects
  await req("/api/projects/" + projA.id, { method: "PATCH", body: { level: 3 }, owner: true, expected: 200 });
  await req("/api/projects/" + projB.id, { method: "PATCH", body: { level: 3 }, owner: true, expected: 200 });
  await req("/api/management/settings" + scopeB, { owner: true, expected: 200, body: { strict_workflow: true } });

  const taskA1 = (await req("/api/tasks" + scopeA, { expected: 201, body: { title: "A free" } })).data.task;
  const taskB1 = (await req("/api/tasks" + scopeB, { expected: 201, body: { title: "B strict" } })).data.task;
  await req("/api/tasks/" + taskA1.id + scopeA, { method: "PATCH", expected: 200, body: { status: "done" } });
  await req("/api/tasks/" + taskB1.id + scopeB, { method: "PATCH", expected: 409, body: { status: "done" } });

  // Reverse the modes and confirm independence
  await req("/api/management/settings" + scopeA, { owner: true, expected: 200, body: { strict_workflow: true } });
  await req("/api/management/settings" + scopeB, { owner: true, expected: 200, body: { strict_workflow: false } });
  const taskA2 = (await req("/api/tasks" + scopeA, { expected: 201, body: { title: "A strict" } })).data.task;
  await req("/api/tasks/" + taskA2.id + scopeA, { method: "PATCH", expected: 409, body: { status: "done" } });
  await req("/api/tasks/" + taskB1.id + scopeB, { method: "PATCH", expected: 200, body: { status: "done" } });

  // Paused and archived block writes across HTTP, management, mindmap and MCP
  await req("/api/management/settings" + scopeA, { owner: true, expected: 200, body: { strict_workflow: false } });
  await req("/api/projects/" + projA.id, { method: "PATCH", body: { paused: true }, owner: true, expected: 200 });
  await req("/api/tasks" + scopeA, { expected: 403, body: { title: "paused-deny" } });
  await req("/api/management/request" + scopeA, { expected: 403, body: { task_id: taskA2.id } });
  await req("/api/mindmap" + scopeA, {
    method: "PUT",
    expected: 403,
    body: { tree: { ...initMap.tree, label: "Paused" }, version: initMap.version },
  });
  const mcpPaused = await req("/mcp" + scopeA, {
    expected: 200,
    body: { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "fusion_create_task", arguments: { title: "paused-mcp" } } },
  });
  assert.equal(mcpPaused.data.result.isError, true);

  await req("/api/projects/" + projB.id, { method: "PATCH", body: { archived: true }, owner: true, expected: 200 });
  await req("/api/tasks" + scopeB, { expected: 403, body: { title: "archived-deny" } });
  await req("/api/management/request" + scopeB, { expected: 403, body: { task_id: taskB1.id } });
  const mapB = (await req("/api/mindmap" + scopeB, { expected: 200 })).data;
  await req("/api/mindmap/dispatch" + scopeB, {
    expected: 403,
    body: { ids: ["n_arch"], version: mapB.version },
  });
  const mcpArchived = await req("/mcp" + scopeB, {
    expected: 200,
    body: { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "fusion_create_task", arguments: { title: "archived-mcp" } } },
  });
  assert.equal(mcpArchived.data.result.isError, true);
});

test("P2: cross-project isolation for shared model, mindmap locks/dispatch/restore, and independent notification windows", async (t) => {
  const { req, createProject } = await startAuthHub(t);
  const p1 = await createProject("iso-1");
  const p2 = await createProject("iso-2");
  const s1 = "?project=" + p1.id;
  const s2 = "?project=" + p2.id;
  for (const id of [p1.id, p2.id]) {
    await req("/api/projects/" + id, { method: "PATCH", body: { level: 3 }, owner: true, expected: 200 });
  }

  // Same model reused across two projects with isolated messages, locks, tasks, and memories
  for (const s of [s1, s2]) {
    await req("/api/agents/sync" + s, { expected: 200, body: { id: "codex", name: "Codex", model: "gpt-5", tool: "codex", status: "idle" } });
  }
  await req("/api/tasks" + s1, { expected: 201, body: { title: "P1 Task" } });
  await req("/api/messages" + s1, { expected: 201, body: { from_agent_id: "codex", to_agent_id: "*", body: "Only in P1" } });
  await req("/api/memories" + s1, { expected: 200, body: { namespace: "general", key: "only-p1", content: "secret-p1" } });
  await req("/api/locks/claim" + s1, { expected: 200, body: { agent_id: "codex", files: ["shared.ts"] } });

  assert.equal((await req("/api/tasks" + s2, { expected: 200 })).data.tasks.length, 0);
  assert.equal((await req("/api/messages" + s2, { expected: 200 })).data.messages.length, 0);
  assert.equal((await req("/api/memories" + s2, { expected: 200 })).data.memories.length, 0);
  assert.equal((await req("/api/locks" + s2, { expected: 200 })).data.locks.length, 0);

  // Mindmap dispatch, board update, stale version 409, structure/full locks 423, and restore without duplicate dispatch or reverting done
  const baseMap = (await req("/api/mindmap" + s1, { expected: 200 })).data;
  const seededTree = {
    id: "root",
    label: "P1 Plan",
    children: [
      {
        id: "st_plan",
        label: "规划设计",
        children: [
          { id: "n_arch", label: "核心架构与模块划分", children: [] },
          { id: "n_api", label: "接口契约与数据结构", children: [] },
        ],
      },
    ],
  };
  const initialMap = (await req("/api/mindmap" + s1, {
    method: "PUT",
    owner: true,
    expected: 200,
    body: { tree: seededTree, version: baseMap.version },
  })).data;
  const dispatched = (await req("/api/mindmap/dispatch" + s1, {
    owner: true,
    expected: 200,
    body: { ids: ["n_arch"], version: initialMap.version },
  })).data;
  const taskId = dispatched.tree.children[0].children[0].task_id;
  assert.ok(taskId);
  const taskCountAfterDispatch = (await req("/api/tasks" + s1, { expected: 200 })).data.tasks.length;

  // Stale save returns 409
  await req("/api/mindmap" + s1, {
    method: "PUT",
    expected: 409,
    body: { tree: initialMap.tree, version: initialMap.version },
  });

  // Update task to done from board
  await req("/api/tasks/" + taskId + s1, { method: "PATCH", expected: 200, body: { status: "done" } });
  const afterDoneMap = (await req("/api/mindmap" + s1, { expected: 200 })).data;
  assert.equal(afterDoneMap.tree.children[0].children[0].status, "done");

  // Lock branch as structure and verify non-owner cannot unlock or reorder (423)
  const lockedTree = structuredClone(afterDoneMap.tree);
  lockedTree.children[0].lock = "structure";
  const lockedSaved = (await req("/api/mindmap" + s1, {
    method: "PUT",
    owner: true,
    expected: 200,
    body: { tree: lockedTree, version: afterDoneMap.version },
  })).data;

  const unlockAttempt = structuredClone(lockedSaved.tree);
  delete unlockAttempt.children[0].lock;
  await req("/api/mindmap" + s1, {
    method: "PUT",
    expected: 423,
    body: { tree: unlockAttempt, version: lockedSaved.version },
  });

  const reorderAttempt = structuredClone(lockedSaved.tree);
  reorderAttempt.children[0].children.reverse();
  await req("/api/mindmap" + s1, {
    method: "PUT",
    expected: 423,
    body: { tree: reorderAttempt, version: lockedSaved.version },
  });

  // Full lock blocks label edit even via owner task patch or mindmap save without unlocking
  const fullTree = structuredClone(lockedSaved.tree);
  fullTree.children[0].lock = "full";
  const fullSaved = (await req("/api/mindmap" + s1, {
    method: "PUT",
    owner: true,
    expected: 200,
    body: { tree: fullTree, version: lockedSaved.version },
  })).data;
  const fullRename = structuredClone(fullSaved.tree);
  fullRename.children[0].children[0].label = "Blocked";
  await req("/api/mindmap" + s1, {
    method: "PUT",
    expected: 423,
    body: { tree: fullRename, version: fullSaved.version },
  });

  // Restore earlier version after unlocking: must not duplicate tasks or revert done task
  const unlockedTree = structuredClone(fullSaved.tree);
  delete unlockedTree.children[0].lock;
  const unlockedSaved = (await req("/api/mindmap" + s1, {
    method: "PUT",
    owner: true,
    expected: 200,
    body: { tree: unlockedTree, version: fullSaved.version },
  })).data;
  const history = (await req("/api/mindmap/history" + s1, { expected: 200 })).data.versions;
  const targetVer = history.find((v: any) => v.id === dispatched.version);
  assert.ok(targetVer);
  const restored = (await req("/api/mindmap/restore" + s1, {
    owner: true,
    expected: 200,
    body: { id: targetVer.id, version: unlockedSaved.version },
  })).data;
  assert.equal((await req("/api/tasks" + s1, { expected: 200 })).data.tasks.length, taskCountAfterDispatch);
  assert.equal(restored.tree.children[0].children[0].status, "done");

  // Independent quiet hours, digest times and P0 exception per project
  await req("/api/management/settings" + s1, {
    owner: true,
    expected: 200,
    body: { start: "22:00", end: "07:00", morning: "08:30", evening: "17:30", p0: true },
  });
  await req("/api/management/settings" + s2, {
    owner: true,
    expected: 200,
    body: { start: "00:00", end: "06:00", morning: "10:00", evening: "20:00", p0: false },
  });
  const st1 = (await req("/api/management/state" + s1, { expected: 200 })).data.prefs;
  const st2 = (await req("/api/management/state" + s2, { expected: 200 })).data.prefs;
  assert.equal(st1.start, "22:00");
  assert.equal(st1.morning, "08:30");
  assert.equal(st1.p0, true);
  assert.equal(st2.start, "00:00");
  assert.equal(st2.morning, "10:00");
  assert.equal(st2.p0, false);
});

test("global MCP auto-routes by workspace/project, keeps L1 read-only, isolates switches, and protects Dot", async (t) => {
  const { root, base, store, authToken, req, createProject } = await startAuthHub(t);
  const projA = await createProject("route-alpha");
  const projB = await createProject("route-beta");
  const subDirA = join(projA.path, "src");
  mkdirSync(subDirA, { recursive: true });

  // Override readAuthToken via explicit backend? createResilientBackend reads DEFAULT_TOKEN_PATH,
  // so create a small helper using createHttpBackend with authToken directly, plus verify resilient wrapper
  // refuses fallback once bound to a managed project.
  const globalBackend = createHttpBackend(base, { authToken });
  const callGlobal = createMcpHandler(globalBackend, {
    agentId: "codex",
    name: "codex",
    model: "gpt-test",
    tool: "codex",
    workspace: root,
  });

  const rpcCall = async (
    handler: (msg: Record<string, unknown>) => Promise<unknown>,
    name: string,
    args: Record<string, unknown> = {}
  ) => {
    const resp = (await handler({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    return resp.result;
  };

  // 1. L1 new project: fusion_sync returns read-only notice, does NOT initialize project DB or write to global DB
  const l1Sync = await rpcCall(callGlobal, "fusion_sync", {
    workspace: subDirA,
    current_summary: "checking new L1 project",
  });
  assert.ok(!l1Sync.isError, l1Sync.content[0].text);
  assert.match(l1Sync.content[0].text, /L1/);
  assert.match(l1Sync.content[0].text, /route-alpha/);
  const portfolioAfterL1 = (await req("/api/portfolio", { expected: 200 })).data.projects as Array<{
    id: string;
    initialized: boolean;
  }>;
  assert.equal(portfolioAfterL1.find((p) => p.id === projA.id)?.initialized, false);
  assert.equal(store.listAgents().length, 0);

  // Attempting to create a task while L1 must fail cleanly without touching global DB
  const l1Task = await rpcCall(callGlobal, "fusion_create_task", { title: "should fail on L1" });
  assert.equal(l1Task.isError, true);
  assert.match(l1Task.content[0].text, /L1/);
  assert.equal(store.listTasks().length, 0);

  // 2. Promote projA to L2 then L3: fusion_sync auto-binds to projA (never writes to global DB)
  await req("/api/projects/" + projA.id, { method: "PATCH", body: { level: 2 }, owner: true, expected: 200 });
  const l2Sync = await rpcCall(callGlobal, "fusion_sync", {
    workspace: subDirA,
    status: "idle",
    current_summary: "connected to alpha L2",
  });
  assert.ok(!l2Sync.isError, l2Sync.content[0].text);
  assert.match(l2Sync.content[0].text, /Project: route-alpha/);
  assert.equal((await req(`/api/agents?project=${projA.id}`, { expected: 200 })).data.agents.length, 1);
  assert.equal(store.listAgents().length, 0);

  await req("/api/projects/" + projA.id, { method: "PATCH", body: { level: 3 }, owner: true, expected: 200 });
  await req("/api/projects/" + projB.id, { method: "PATCH", body: { level: 3 }, owner: true, expected: 200 });
  const taskA = await rpcCall(callGlobal, "fusion_create_task", { title: "alpha task" });
  assert.ok(!taskA.isError, taskA.content[0].text);
  assert.equal((await req(`/api/tasks?project=${projA.id}`, { expected: 200 })).data.tasks.length, 1);
  assert.equal((await req(`/api/tasks?project=${projB.id}`, { expected: 200 })).data.tasks.length, 0);
  assert.equal(store.listTasks().length, 0);

  // 3. Multi-window coexistence: syncing projB keeps projA online too, and per-call workspace routes tools cleanly
  const switchB = await rpcCall(callGlobal, "fusion_sync", {
    project: "route-beta",
    status: "working",
    current_summary: "switched to beta",
  });
  assert.ok(!switchB.isError, switchB.content[0].text);
  assert.match(switchB.content[0].text, /Project: route-beta/);
  const agentsA = (await req(`/api/agents?project=${projA.id}`, { expected: 200 })).data.agents as Array<{ status: string }>;
  const agentsB = (await req(`/api/agents?project=${projB.id}`, { expected: 200 })).data.agents as Array<{ status: string }>;
  assert.equal(agentsA[0].status, "idle");
  assert.equal(agentsB[0].status, "working");

  // Keepalive refreshes heartbeats across all joined projects without going offline
  assert.ok(globalBackend.keepAlive);
  await globalBackend.keepAlive("codex");
  const agentsAAfter = (await req(`/api/agents?project=${projA.id}`, { expected: 200 })).data.agents as Array<{ status: string }>;
  const agentsBAfter = (await req(`/api/agents?project=${projB.id}`, { expected: 200 })).data.agents as Array<{ status: string }>;
  assert.equal(agentsAAfter[0].status, "idle");
  assert.equal(agentsBAfter[0].status, "working");

  const perCallA = await rpcCall(callGlobal, "fusion_create_task", {
    title: "for A via workspace",
    workspace: projA.path,
  });
  assert.ok(!perCallA.isError, perCallA.content[0].text);
  const perCallB = await rpcCall(callGlobal, "fusion_create_task", {
    title: "for B via workspace",
    workspace: projB.path,
  });
  assert.ok(!perCallB.isError, perCallB.content[0].text);
  assert.equal((await req(`/api/tasks?project=${projA.id}`, { expected: 200 })).data.tasks.length, 2);
  assert.equal((await req(`/api/tasks?project=${projB.id}`, { expected: 200 })).data.tasks.length, 1);
  assert.equal(store.listTasks().length, 0);

  // 3b. Server-side workspace fallback routing (simulating an older unrestarted MCP process)
  const projC = await createProject("route-gamma");
  const subDirC = join(projC.path, "sub");
  await req("/api/agents/sync", {
    expected: 403,
    body: { id: "legacy-agy", name: "legacy-agy", workspace: projC.path, status: "idle" },
  });
  await req(`/api/briefing?workspace=${encodeURIComponent(projC.path)}`, { expected: 200 });
  const portfolioAfterC = (await req("/api/portfolio", { expected: 200 })).data.projects as Array<{
    id: string;
    initialized: boolean;
  }>;
  assert.equal(portfolioAfterC.find((p) => p.id === projC.id)?.initialized, false);
  assert.ok(!store.listAgents().some((a) => a.id === "legacy-agy"));

  await req("/api/projects/" + projC.id, { method: "PATCH", body: { level: 2 }, owner: true, expected: 200 });
  await req("/api/agents/sync", {
    expected: 200,
    body: { id: "legacy-agy", name: "legacy-agy", workspace: subDirC, status: "idle" },
  });
  const agentsC = (await req(`/api/agents?project=${projC.id}`, { expected: 200 })).data.agents as Array<{ id: string; status: string }>;
  assert.equal(agentsC.length, 1);
  assert.equal(agentsC[0].id, "legacy-agy");
  assert.equal(agentsC[0].status, "idle");
  assert.ok(!store.listAgents().some((a) => a.id === "legacy-agy"));

  // 4. Pinned --project client refuses switching to another project
  const pinnedBackend = createHttpBackend(base, { authToken, projectId: projA.id });
  const callPinned = createMcpHandler(pinnedBackend, {
    agentId: "pinned-agent",
    name: "pinned-agent",
    model: "test",
    tool: "test",
    workspace: projA.path,
  });
  const deniedSwitch = await rpcCall(callPinned, "fusion_sync", { project: projB.id });
  assert.equal(deniedSwitch.isError, true);
  assert.match(deniedSwitch.content[0].text, /固定绑定项目/);

  // 5. Dot global client without explicit project stays in global channel even when cwd is inside projA
  const dotBackend = createHttpBackend(base, { authToken });
  const callDot = createMcpHandler(dotBackend, {
    agentId: "dot",
    name: "dot",
    model: "dot",
    tool: "dot",
    workspace: projA.path,
  });
  const dotSync = await rpcCall(callDot, "fusion_sync", { status: "idle", current_summary: "dot online" });
  assert.ok(!dotSync.isError, dotSync.content[0].text);
  assert.equal(dotBackend.getActiveProject?.(), null);
  assert.ok(store.listAgents().some((a) => a.id === "dot"));

  // 6. Resilient backend still exposes routeToProject & disables fallback when projectId is set
  const resilient = createResilientBackend(base, join(root, "fallback.db"), projA.id);
  try {
    assert.equal(resilient.getLockedProjectId?.(), projA.id);
  } finally {
    resilient.close();
  }
});
