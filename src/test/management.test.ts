import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { FusionStore } from "../store.ts";
import { Management, notificationWindow } from "../management.ts";

function setup(t: TestContext) {
  const store = new FusionStore(":memory:");
  const mg = new Management(":memory:", store);
  t.after(() => { mg.close(); store.close(); });
  for (const id of ["a", "b"]) store.upsertAgent({ id, name: id, status: "idle" });
  const task = store.createTask({ title: "开发登录", files: ["src/login.ts"] });
  const post = (action: string, body = {}, level = 2) =>
    mg.handle("POST", "/api/management/" + action, { task_id: task.id, agent_id: "a", ...body }, level);
  return { store, mg, task, post };
}

test("approval binds task scope and is revoked on downgrade", async t => {
  const { store, mg, task, post } = setup(t);
  await assert.rejects(post("dispatch", {}, 1), /L1/);
  await assert.rejects(post("dispatch"), /审批/);
  await post("request");
  await post("approve");
  assert.ok(mg.approved(task.id));
  store.updateTask(task.id, { files: ["other"] });
  assert.equal(mg.approved(task.id), false);
  await post("request");
  await post("approve");
  mg.revokeApprovals();
  assert.equal(mg.approved(task.id), false);
});

test("dispatch waits for dependencies, locks, receipt and independent review", async t => {
  const { store, task, post } = setup(t);
  const upstream = store.createTask({ title: "设计" });
  store.updateTask(task.id, { depends_on: [upstream.id] });
  await post("request");
  await post("approve");
  await assert.rejects(post("dispatch"), /依赖/);
  store.updateTask(upstream.id, { status: "done" });
  store.claimFiles({ agent_id: "b", files: task.files });
  await assert.rejects(post("dispatch"), /锁/);
  store.releaseFiles("b");
  await post("dispatch");
  assert.equal(store.getTask(task.id)?.status, "todo");
  await assert.rejects(post("claim", { agent_id: "b" }));
  await post("claim");
  assert.equal(store.getTask(task.id)?.status, "in_progress");
  await assert.rejects(post("claim"));
  await post("submit", { note: "测试通过" });
  await assert.rejects(post("review", { decision: "pass", note: "复核" }), /独立/);
  await post("review", { agent_id: "b", decision: "pass", note: "复核" });
  assert.equal(store.getTask(task.id)?.status, "done");
});

test("paid calls require explicit limits and cannot oversubscribe the ledger", async t => {
  const { mg, post } = setup(t);
  assert.throws(() => mg.reserveCall(), /关闭/);
  await post("settings", { paid: true, daily: 1, monthly: 1, per_call: 0.6 });
  mg.reserveCall();
  assert.throws(() => mg.reserveCall(), /预算/);
  await assert.rejects(post("settings", { per_call: -1 }));
});

test("quiet hours span midnight, with opt-in P0 and scheduled catch-up", () => {
  const prefs = { start: "23:00", end: "08:00", p0: false, morning: "09:00", evening: "18:00", weekly: "20:00" };
  const now = new Date("2026-12-18T17:30:00Z");
  assert.equal(notificationWindow(prefs, now).quiet, true);
  assert.equal(notificationWindow(prefs, now).urgent, false);
  assert.equal(notificationWindow({ ...prefs, p0: true }, now).urgent, true);
  assert.equal(notificationWindow(prefs, new Date("2026-12-19T01:05:00Z")).digest, "2026-12-19T09:00");
});

test("ratings normalize missing evidence, honor manual locks and filter by available quota", async t => {
  const { mg, post } = setup(t);
  const read = async () => await mg.handle("GET", "/api/management/state", {}, 3) as {
    agents: Array<{id:string,score:number}>, queue: Array<{ranked:Array<{id:string}>}>
  };
  await post("rating", { initial: 50, manual: 100, quota: 75 });
  assert.equal((await read()).agents.find(a => a.id === "a")?.score, 80);
  await post("rating", { locked: true, quota: 0 });
  const state = await read();
  assert.equal(state.agents.find(a => a.id === "a")?.score, 100);
  assert.deepEqual(state.queue[0].ranked.map(r => r.id), ["b"]);
  await post("rating", { manual: null });
  assert.equal((await read()).agents.find(a => a.id === "a")?.score, 50);
});

test("repeated conflict heartbeats produce only one urgent alert per incident", async t => {
  const { mg, store } = setup(t);
  for (const id of ["a","b","b"]) store.upsertAgent({id,name:id,active_files:["file.ts"],status:"working"});
  const result = await mg.handle("GET","/api/management/state",{},3) as { audit: Array<{priority:number}> };
  assert.equal(result.audit.filter(a => a.priority === 0).length, 1);
});

test("approval, budget and audit survive reopening a project and stay isolated", async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const folder = mkdtempSync(join(tmpdir(), "fusion-management-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  function open(name: string) {
    const path = join(folder, name);
    const store = new FusionStore(path, { managed: true, keychain: null });
    const mg = new Management(path, store);
    return { mg, store, close() { mg.close(); store.close(); } };
  }
  const original = open("one.db");
  const task = original.store.createTask({ title: "范围 A" });
  try {
    for (const action of ["request","approve"]) {
      await original.mg.handle("POST", "/api/management/" + action, { task_id: task.id }, 2);
    }
  } finally { original.close(); }
  const one = open("one.db"), two = open("two.db");
  try {
    assert.ok(one.mg.approved(task.id));
    assert.equal(two.mg.approved(task.id), false);
    await one.mg.handle("POST", "/api/management/settings", { paid: true, per_call: 1, daily: 1, monthly: 1 }, 3);
    assert.equal(one.mg.approved(task.id), false);
    one.mg.reserveCall();
    assert.throws(() => two.mg.reserveCall(), /关闭/);
  } finally { one.close(); two.close(); }
  const reopened = open("one.db");
  try {
    assert.throws(() => reopened.mg.reserveCall(), /预算/);
    const read = await reopened.mg.handle("GET", "/api/management/state", {}, 3) as {audit: Array<{action:string}>};
    assert.deepEqual(read.audit.map(r => r.action), ["budget_warning","settings","revoke","approve","request"]);
  } finally { reopened.close(); }
});

test("a duplicate request cannot overwrite a pending or approved scope", async t => {
  const { mg, post, task } = setup(t);
  await post("request", {note:"登录页"});
  await assert.rejects(post("request", {note:"变更范围"}), /重复/);
  await post("approve");
  await assert.rejects(post("request"), /重复/);
  assert.ok(mg.approved(task.id));
});

test("concurrent last-slot reserveCall across separate Management handles never oversubscribes", async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const folder = mkdtempSync(join(tmpdir(), "fusion-budget-race-"));
  const dbPath = join(folder, "budget.db");
  const storeA = new FusionStore(dbPath, { managed: true, keychain: null });
  const storeB = new FusionStore(dbPath, { managed: true, keychain: null });
  const mgA = new Management(dbPath, storeA);
  const mgB = new Management(dbPath, storeB);
  t.after(() => {
    mgA.close();
    mgB.close();
    storeA.close();
    storeB.close();
    rmSync(folder, { recursive: true, force: true });
  });
  await mgA.handle("POST", "/api/management/settings", { paid: true, per_call: 0.6, daily: 1, monthly: 1 }, 3);
  const results = [mgA, mgB, mgA].map(m => {
    try {
      m.reserveCall();
      return "ok";
    } catch {
      return "rejected";
    }
  });
  assert.equal(results.filter(r => r === "ok").length, 1);
  assert.equal(results.filter(r => r === "rejected").length, 2);
  const st = await mgB.handle("GET", "/api/management/state", {}, 3) as { spending: { today: number; month: number } };
  assert.equal(st.spending.today, 0.6);
  assert.equal(st.spending.month, 0.6);
});

test("recommendation order reflects workload, priority, unknown quota not treated as unlimited, and manual rating", async t => {
  const { store, mg, post } = setup(t);
  store.upsertAgent({ id: "c", name: "c", status: "working" });
  store.createTask({ title: "Urgent task", priority: "urgent" });
  await post("rating", { agent_id: "a", initial: 60, quota: null });
  await post("rating", { agent_id: "b", initial: 60, quota: 80 });
  await post("rating", { agent_id: "c", initial: 60, quota: 100 });
  const state = await mg.handle("GET", "/api/management/state", {}, 3) as {
    queue: Array<{ title: string; priority: string; ranked: Array<{ id: string; rank: number }> }>;
  };
  assert.equal(state.queue[0].priority, "urgent");
  // idle+quota(80) > idle+unknown(null treated as 0) > working+quota(100)
  assert.deepEqual(state.queue[0].ranked.map(r => r.id), ["b", "a", "c"]);
  // Raising manual score on a with locked=true lets manual adjustment reorder ahead when scores dominate or reflect higher rank
  await post("rating", { agent_id: "a", manual: 100, locked: true, quota: 100 });
  await post("rating", { agent_id: "b", quota: 50 });
  const updated = await mg.handle("GET", "/api/management/state", {}, 3) as {
    queue: Array<{ ranked: Array<{ id: string }> }>;
  };
  assert.equal(updated.queue[0].ranked[0].id, "a");
});

test("independent project notification windows evaluate quiet hours, P0 override and digest times separately", () => {
  const projOne = { start: "22:00", end: "07:00", p0: true, morning: "08:30", evening: "17:30", weekly: "20:00" };
  const projTwo = { start: "23:30", end: "06:30", p0: false, morning: "10:00", evening: "19:00", weekly: "21:00" };
  // 2026-12-19T14:30:00Z -> 22:30 Shanghai time
  const late = new Date("2026-12-19T14:30:00Z");
  assert.equal(notificationWindow(projOne, late).quiet, true);
  assert.equal(notificationWindow(projOne, late).urgent, true);
  assert.equal(notificationWindow(projTwo, late).quiet, false);
  assert.equal(notificationWindow(projTwo, late).urgent, true);
  // 2026-12-19T01:00:00Z -> 09:00 Shanghai time
  const morning = new Date("2026-12-19T01:00:00Z");
  assert.equal(notificationWindow(projOne, morning).digest, "2026-12-19T08:30");
  assert.equal(notificationWindow(projTwo, morning).digest, "2026-12-18T19:00");
});
