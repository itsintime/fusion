import { test } from "node:test";
import assert from "node:assert/strict";
import { FusionStore } from "../store.ts";
import type { MindMapNode } from "../types.ts";

function plan(): MindMapNode {
  return {id:"root", label:"Root", children:[{id:"p", label:"Phase", children:[
    {id:"n", label:"Work", assignee:"codex", children:[]}
  ]}]};
}

test("history and restore append a revision and reject stale writes", () => {
  const s = new FusionStore(":memory:");
  const first = s.saveMindMap(plan(), "human", 0);
  const v = s.getMindMapVersion();
  s.saveMindMap({...first, label:"New"}, "codex", v);
  assert.throws(() => s.saveMindMap(first, "human", v), {statusCode:409});
  assert.equal(s.restoreMindMapVersion(v, "human", v+1).label, "Root");
  assert.equal(s.listMindMapVersions()[0].id, v+2);
  s.close();
});

test("inherited locks prevent structural edits and full locks prevent changes through tasks", () => {
  const s = new FusionStore(":memory:");
  const tree = plan();
  tree.children[0].lock = "structure";
  tree.children[0].children.push({id:"m", label:"Second", children:[]});
  s.saveMindMap(tree);
  tree.children[0].children[0].label = "Allowed";
  s.saveMindMap(tree, "codex");
  const reordered = structuredClone(tree);
  reordered.children[0].children.reverse();
  assert.throws(() => s.saveMindMap(reordered, "codex"), {statusCode:423});
  assert.throws(() => s.saveMindMap({...tree, children:[]}), {statusCode:423});
  const sent = s.dispatchMindMapNodes(["n"], "human", s.getMindMapVersion()).tree;
  sent.children[0].lock = "full";
  s.saveMindMap(sent);
  const fullRename = structuredClone(sent);
  fullRename.children[0].children[0].label = "BlockedByFull";
  assert.throws(() => s.saveMindMap(fullRename, "codex"), {statusCode:423});
  const n = sent.children[0].children[0];
  assert.throws(() => s.updateTask(n.task_id!, {status:"done"}), {statusCode:423});
  assert.equal(s.getTask(n.task_id!)?.status,"todo");
  delete sent.children[0].lock;
  assert.throws(() => s.saveMindMap(sent,"codex"), {statusCode:423});
  s.saveMindMap(sent);
  s.close();
});

test("planning does not dispatch, dispatch is atomic and linked tasks sync both ways", () => {
  const s = new FusionStore(":memory:");
  s.saveMindMap(plan());
  assert.equal(s.listTasks().length,0);
  assert.throws(() => s.dispatchMindMapNodes(["n","unknown"],"human"), {statusCode:400});
  assert.equal(s.listTasks().length,0);
  const {tree} = s.dispatchMindMapNodes(["n"],"human",s.getMindMapVersion(),"/demo");
  assert.equal(s.listTasks({workspace:"/demo"})[0].workspace,"/demo");
  const n = tree.children[0].children[0];
  n.note = "Check tests";
  s.saveMindMap(tree);
  assert.equal(s.getTask(n.task_id!)?.description,"Check tests");
  s.updateTask(n.task_id!,{status:"done",title:"Done"});
  const changed = s.getMindMap().children[0].children[0];
  assert.equal(changed.status,"done");
  assert.equal(changed.label,"Done");
  s.deleteTask(n.task_id!);
  assert.equal(s.getMindMap().children[0].children[0].task_id,undefined);
  s.close();
});

test("managed maps respect review and dependencies, restore preserves live task fields", () => {
  const s = new FusionStore(":memory:", {managed:true});
  const upstream = s.createTask({title:"Dependency"});
  const work = s.createTask({title:"Work", depends_on:[upstream.id]});
  const tree = plan();
  const node = tree.children[0].children[0];
  node.task_id = work.id;
  s.saveMindMap(tree);
  const first = s.getMindMapVersion();
  node.status = "in_progress";
  assert.throws(() => s.saveMindMap(tree), {statusCode:409});
  s.updateTask(upstream.id, {status:"done"});
  node.status = "done";
  assert.throws(() => s.saveMindMap(tree), {statusCode:409});
  s.updateTask(work.id, {status:"in_review",assignee:"reviewer",title:"Updated"});
  const restored = s.restoreMindMapVersion(first).children[0].children[0];
  assert.equal(restored.status, "in_review");
  assert.equal(restored.assignee, "reviewer");
  assert.equal(restored.label, "Updated");
  const draft = plan();
  draft.children[0].children[0].status = "done";
  s.saveMindMap(draft);
  assert.throws(() => s.dispatchMindMapNodes(["n"]), {statusCode:409});
  assert.equal(s.listTasks().length, 2);
  s.close();
});

test("an initially task-derived map cannot silently revert subsequent task edits", () => {
  const s = new FusionStore(":memory:");
  const task = s.createTask({title:"Initial"});
  const tree = s.getMindMap();
  const version = s.getMindMapVersion();
  s.updateTask(task.id,{title:"Updated"});
  assert.throws(() => s.saveMindMap(tree, "human", version), {statusCode:409});
  s.close();
});

test("a rejected batch emits no partial work and history survives reopening", async t => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = mkdtempSync(join(tmpdir(), "fusion-history-"));
  t.after(() => rmSync(directory, {recursive:true, force:true}));
  const path = join(directory, "history.db");
  const s = new FusionStore(path, {keychain:null});
  s.saveMindMap(plan());
  const v = s.getMindMapVersion();
  const events: string[] = [];
  s.subscribe(event => events.push(event.type));
  assert.throws(() => s.dispatchMindMapNodes(["n","missing"]), {statusCode:400});
  assert.deepEqual(events, []);
  s.close();

  const reopened = new FusionStore(path, {keychain:null});
  t.after(() => reopened.close());
  assert.equal(reopened.getMindMapVersion(), v);
  assert.equal(reopened.listMindMapVersions()[0].tree.label, "Root");
  assert.equal(reopened.listTasks().length, 0);
  const tree = reopened.getMindMap();
  tree.children[0].lock = "structure";
  reopened.saveMindMap(tree);
  tree.children[0].children.push({id:"other",label:"Other",children:[]});
  assert.throws(() => reopened.saveMindMap(tree, "agent"), {statusCode:423});
});
