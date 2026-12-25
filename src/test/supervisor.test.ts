import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as readline from "node:readline";
import { FusionStore } from "../store.ts";
import { createHubServer } from "../server.ts";
import { createSupervisor } from "../supervisor.ts";
import { createHttpBackend } from "../mcp.ts";

async function startTempHub(root: string, authToken: string, port = 0, onRequest?: () => void) {
  const store = new FusionStore(join(root, "hub.db"), { keychain: null });
  const hub = createHubServer({ store, discoveryRoot: root, authToken });
  if (onRequest) hub.on("request", onRequest);
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    const done = new Promise<void>(resolve => hub.close(() => resolve()));
    hub.closeIdleConnections();
    hub.closeAllConnections();
    await done;
    store.close();
  }
  try {
    hub.listen(port, "127.0.0.1");
    await once(hub, "listening");
    const addr = hub.address();
    assert(addr && typeof addr === "object");
    const base = "http://127.0.0.1:" + addr.port;
    const html = await (await fetch(base + "/", { headers: { Connection: "close" } })).text();
    const ownerMatch = html.match(/<meta name="fusion-owner" content="([^"]+)"/);
    assert.ok(ownerMatch);
    const ownerToken = ownerMatch[1];
    return { store, hub, base, port: addr.port, ownerToken, close };
  } catch (err) {
    await close();
    throw err;
  }
}

test("P1-2: supervisor and HTTP backend read rotated tokens per request and never replay unconfirmed 401 writes", async t => {
  const root = mkdtempSync(join(tmpdir(), "fusion-auth-rot-"));
  const appDir = join(root, "app");
  mkdirSync(appDir);

  let activeToken = "token-alpha-123456";
  let hub1 = await startTempHub(root, activeToken);
  t.after(async () => {
    await hub1.close();
    rmSync(root, { recursive: true, force: true });
  });

  // Register L3 project
  const projRes = await fetch(hub1.base + "/api/projects", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Fusion-Token": activeToken,
      "X-Fusion-Owner": hub1.ownerToken,
    },
    body: JSON.stringify({ path: appDir, confirm: true }),
  });
  const proj = await projRes.json() as { id: string };
  await fetch(hub1.base + "/api/projects/" + proj.id, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      "X-Fusion-Token": activeToken,
      "X-Fusion-Owner": hub1.ownerToken,
    },
    body: JSON.stringify({ level: 3 }),
  });

  // Dynamic token provider simulating rotating token file
  let clientToken = activeToken;
  const supervisor = createSupervisor(hub1.base, "dot", () => clientToken);
  const backend = createHttpBackend(hub1.base, { projectId: proj.id, authToken: () => clientToken });

  const initialPortfolio = await supervisor({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "fusion_portfolio", arguments: {} },
  }) as any;
  assert.ok(!initialPortfolio.result.isError);
  assert.equal(JSON.parse(initialPortfolio.result.content[0].text).projects.length, 1);

  const port = hub1.port;
  await hub1.close();

  // Restart hub on same port with rotated token
  activeToken = "token-beta-654321";
  let postTasksHits = 0;
  hub1 = await startTempHub(root, activeToken, port);
  hub1.hub.on("request", req => {
    if (req.method === "POST" && req.url?.startsWith("/api/tasks")) postTasksHits += 1;
  });

  // Old client token fails with clear 401 reconnect message and does NOT replay write request
  const staleCall = await supervisor({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "fusion_supervise",
      arguments: { project_id: proj.id, action: "propose", request_id: "rot-1", title: "Should not persist" },
    },
  }) as any;
  assert.equal(staleCall.result.isError, true);
  assert.match(staleCall.result.content[0].text, /401/);
  assert.doesNotMatch(staleCall.result.content[0].text, /token-alpha|token-beta/);
  assert.equal(postTasksHits, 1);

  await assert.rejects(
    () => backend.createTask({ title: "Should also fail 401" }),
    /401/
  );
  assert.equal(postTasksHits, 2);

  // Rotate client token -> SAME long-lived supervisor & backend recover cleanly
  clientToken = activeToken;
  const recovered = await supervisor({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: {
      name: "fusion_supervise",
      arguments: { project_id: proj.id, action: "propose", request_id: "rot-2", title: "Recovered write" },
    },
  }) as any;
  assert.ok(!recovered.result.isError, JSON.stringify(recovered));
  const tasks = await backend.listTasks() as { tasks: Array<{ title: string }> };
  assert.equal(tasks.tasks.length, 1);
  assert.equal(tasks.tasks[0].title, "Recovered write");
});

test("P1-3 & P1-4: supervisor CLI entry and full portfolio/supervise lifecycle across L1/L2/L3", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "fusion-sup-e2e-"));
  const token = "sup-e2e-token-987654";
  const hub = await startTempHub(root, token);
  t.after(async () => {
    await hub.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function ownerReq(path: string, body: unknown, method = "POST") {
    const res = await fetch(hub.base + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Fusion-Token": token,
        "X-Fusion-Owner": hub.ownerToken,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json() as any;
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  }

  const projects: Record<string, { id: string; path: string }> = {};
  for (const [key, level] of [["l1", 1], ["l2", 2], ["l3", 3]] as const) {
    const dir = join(root, key);
    mkdirSync(dir);
    const p = await ownerReq("/api/projects", { path: dir, confirm: true });
    if (level !== 1) await ownerReq("/api/projects/" + p.id, { level }, "PATCH");
    projects[key] = p;
  }

  // Register online codex in L3 project
  const codexBackend = createHttpBackend(hub.base, { projectId: projects.l3.id, authToken: token });
  await codexBackend.syncAgent({ id: "codex", name: "Codex", model: "gpt-5", tool: "codex", status: "idle" });

  // Spawn real stdio supervisor CLI against isolated temp hub
  const cliPath = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const child = spawn(
    process.execPath,
    [cliPath, "mcp", "--supervisor", "--name", "dot", "--url", hub.base, "--db", join(root, "unused.db")],
    {
      env: { ...process.env, FUSION_TOKEN: token },
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  let stderrBuf = "";
  child.stderr.on("data", chunk => { stderrBuf += String(chunk); });
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map<number, { resolve: (msg: any) => void; reject: (err: Error) => void }>();
  rl.on("line", line => {
    const parsed = JSON.parse(line);
    const cb = pending.get(parsed.id);
    if (cb) {
      pending.delete(parsed.id);
      cb.resolve(parsed);
    }
  });
  child.on("exit", (code, signal) => {
    for (const [id, cb] of pending) {
      pending.delete(id);
      cb.reject(new Error(`Supervisor CLI exited early (code=${code}, signal=${signal}): ${stderrBuf}`));
    }
  });
  let seq = 1;
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = seq++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout: ${method}${stderrBuf ? ` | stderr: ${stderrBuf}` : ""}`));
      }, 5000);
      pending.set(id, {
        resolve: msg => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: err => {
          clearTimeout(timer);
          reject(err);
        },
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  t.after(async () => {
    rl.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await new Promise<void>(resolve => {
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          resolve();
        }, 1000);
        child.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
  });

  const init = await rpc("initialize", { protocolVersion: "2024-11-05" });
  assert.equal(init.result.serverInfo.name, "fusion-supervisor");
  const toolsList = await rpc("tools/list");
  assert.deepEqual(toolsList.result.tools.map((x: any) => x.name), ["fusion_portfolio", "fusion_supervise"]);

  const callTool = async (name: string, args: Record<string, unknown>) => {
    const res = await rpc("tools/call", { name, arguments: args });
    const text = res.result.content[0].text;
    return { isError: Boolean(res.result.isError), text, data: res.result.isError ? null : JSON.parse(text) };
  };

  // Portfolio & read actions
  const pf = await callTool("fusion_portfolio", {});
  assert.equal(pf.isError, false);
  assert.equal(pf.data.projects.length, 3);

  for (const action of ["overview", "briefing", "mindmap"]) {
    const r = await callTool("fusion_supervise", { project_id: projects.l1.id, action });
    assert.equal(r.isError, false, action + " failed: " + r.text);
  }

  // watch detects revision change
  const watch0 = await callTool("fusion_supervise", { project_id: projects.l3.id, action: "watch" });
  assert.equal(watch0.isError, false);
  const watchPromise = callTool("fusion_supervise", {
    project_id: projects.l3.id,
    action: "watch",
    after: watch0.data.revision,
  });
  await new Promise(r => setTimeout(r, 50));

  // L1 read-only
  const l1Write = await callTool("fusion_supervise", {
    project_id: projects.l1.id,
    action: "propose",
    request_id: "l1-deny",
    title: "Forbidden L1",
  });
  assert.equal(l1Write.isError, true);

  // L2 propose idempotent, dispatch rejected
  const l2p1 = await callTool("fusion_supervise", {
    project_id: projects.l2.id,
    action: "propose",
    request_id: "l2-req-1",
    title: "L2 Proposal",
  });
  const l2p2 = await callTool("fusion_supervise", {
    project_id: projects.l2.id,
    action: "propose",
    request_id: "l2-req-1",
    title: "L2 Proposal",
  });
  assert.equal(l2p1.isError, false);
  assert.equal(l2p2.isError, false);
  assert.equal(l2p1.data.task.id, l2p2.data.task.id);
  const l2Tasks = await (await fetch(hub.base + "/api/tasks?project=" + projects.l2.id)).json() as any;
  assert.equal(l2Tasks.tasks.length, 1);
  const l2Dispatch = await callTool("fusion_supervise", {
    project_id: projects.l2.id,
    action: "dispatch",
    task_id: l2p1.data.task.id,
    agent_id: "codex",
  });
  assert.equal(l2Dispatch.isError, true);

  // L3 propose (idempotent) -> dispatch to online codex -> receipt/claim -> check board, mindmap, audit
  const l3p1 = await callTool("fusion_supervise", {
    project_id: projects.l3.id,
    action: "propose",
    request_id: "l3-req-1",
    title: "L3 Work Item",
    priority: "high",
  });
  const l3p2 = await callTool("fusion_supervise", {
    project_id: projects.l3.id,
    action: "propose",
    request_id: "l3-req-1",
    title: "L3 Work Item",
    priority: "high",
  });
  assert.equal(l3p1.isError, false);
  assert.equal(l3p1.data.task.id, l3p2.data.task.id);
  const watch1 = await watchPromise;
  assert.equal(watch1.data.changed, true);

  const l3Dispatch = await callTool("fusion_supervise", {
    project_id: projects.l3.id,
    action: "dispatch",
    task_id: l3p1.data.task.id,
    agent_id: "codex",
    note: "Please execute",
  });
  assert.equal(l3Dispatch.isError, false, l3Dispatch.text);

  // Verify codex inbox received handoff message
  const inbox = await codexBackend.listMessages({ agent_id: "codex", unread_only: true }) as { messages: Array<{ kind: string; task_id: string }> };
  assert.ok(inbox.messages.some(m => m.kind === "handoff" && m.task_id === l3p1.data.task.id));

  // Codex claims the task (receipt)
  const claimRes = await fetch(hub.base + "/api/management/claim?project=" + projects.l3.id, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Fusion-Token": token },
    body: JSON.stringify({ task_id: l3p1.data.task.id, agent_id: "codex", actor: "codex" }),
  });
  assert.equal(claimRes.status, 200);

  // Verify board, mindmap sync & audit log
  const l3Tasks = await codexBackend.listTasks() as { tasks: Array<{ id: string; status: string; assignee: string }> };
  assert.equal(l3Tasks.tasks.length, 1);
  assert.equal(l3Tasks.tasks[0].status, "in_progress");
  assert.equal(l3Tasks.tasks[0].assignee, "codex");

  const l3Map = await codexBackend.getMindMap();
  assert.ok(JSON.stringify(l3Map.tree).includes(l3p1.data.task.id));

  const l3State = await (await fetch(hub.base + "/api/management/state?project=" + projects.l3.id)).json() as any;
  assert.ok(l3State.audit.some((a: any) => a.action === "dispatch" && a.task === l3p1.data.task.id));
  assert.ok(l3State.audit.some((a: any) => a.action === "claim" && a.task === l3p1.data.task.id));

  // After pausing and downgrading L3 -> L1, the SAME supervisor session cannot write anymore
  await ownerReq("/api/projects/" + projects.l3.id, { paused: true }, "PATCH");
  const afterPause = await callTool("fusion_supervise", {
    project_id: projects.l3.id,
    action: "message",
    agent_id: "codex",
    note: "blocked after pause",
  });
  assert.equal(afterPause.isError, true);

  await ownerReq("/api/projects/" + projects.l3.id, { paused: false, level: 1 }, "PATCH");
  const afterDowngrade = await callTool("fusion_supervise", {
    project_id: projects.l3.id,
    action: "propose",
    request_id: "l3-after-down",
    title: "blocked after downgrade",
  });
  assert.equal(afterDowngrade.isError, true);
});
