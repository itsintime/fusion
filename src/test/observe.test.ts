import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,mkdirSync,existsSync,readdirSync,readFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {DatabaseSync} from "node:sqlite";
import {Portfolio} from "../portfolio.ts";

test("observing fresh, live WAL and closed projects never initializes, prunes or saves a draft",async t=>{
  const root=mkdtempSync(join(tmpdir(),"observe-"));
  const path=join(root,"hub.db");
  let hub=new Portfolio(path);
  t.after(()=>{hub.close();rmSync(root,{recursive:true,force:true})});
  const dir=join(root,"app");mkdirSync(dir);
  const p=await hub.projects.handle("POST","/api/projects",{confirm:true,path:dir}) as {id:string};
  const db=hub.projects.dbPathFor(p.id);
  const check=async()=>{
    assert.equal(hub.summary().length,1);
    for (const view of ["overview","briefing","mindmap"]) assert.ok(hub.observe(p.id,view));
    assert.ok(await hub.watch(p.id,null));
  };
  await check();
  assert.equal(existsSync(db),false);
  const {store}=hub.room(p.id);
  store.createTask({title:"from WAL"});
  const sql=new DatabaseSync(db);
  sql.exec("INSERT INTO file_locks(file,agent_id,reason,expires_at,created_at) VALUES ('old','x','','2000','2000')");
  const snapshot=()=>[...["settings","file_locks","mindmap_versions","activities","management_log"].map(
    table=>sql.prepare("SELECT count(*) AS n FROM "+table).get()),sql.prepare("pragma data_version").get()];
  const before=snapshot();
  await check();
  assert.equal(hub.summary()[0].openTasks,1);
  assert.match(JSON.stringify(hub.observe(p.id,"mindmap")),/from WAL/);
  assert.deepEqual((hub.observe(p.id,"briefing") as any).file_locks,[]);
  assert.deepEqual(snapshot(),before);
  sql.close();hub.close();hub=new Portfolio(path);
  const disk=()=>readdirSync(path+".projects").sort().map(f=>[f,readFileSync(join(path+".projects",f))]);
  const original=disk();await check();assert.deepEqual(disk(),original);
  assert.throws(()=>hub.observe("unknown","overview"));
});
