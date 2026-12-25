import { test } from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,mkdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import {FusionStore} from "../store.ts";
import {createHubServer} from "../server.ts";
import {createSupervisor} from "../supervisor.ts";
import {createMcpHandler,createHttpBackend} from "../mcp.ts";

test("Dot → Codex → Gemini → review/return → Dot with isolated durable receipts",async t=>{
  const root=mkdtempSync(join(tmpdir(),"relay-"));
  const store=new FusionStore(join(root,"hub.db"),{keychain:null});
  const token="local-test-only";
  const server=createHubServer({store,authToken:token,discoveryRoot:root});
  server.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));store.close();rmSync(root,{recursive:true,force:true})});
  const addr=server.address();assert(addr && typeof addr!=="string");
  const base="http://127.0.0.1:"+addr.port;
  const owner=(await (await fetch(base)).text()).match(/name="fusion-owner" content="([^"]+)"/)![1];
  async function admin(path:string,body:object,method="POST"){
    const res=await fetch(base+path,{method,headers:{"X-Fusion-Token":token,"X-Fusion-Owner":owner,"Content-Type":"application/json"},body:JSON.stringify(body)});
    assert.equal(res.status,200);return await res.json() as any;
  }
  const path=join(root,"repo");mkdirSync(path);
  const {id}=await admin("/api/projects",{path,confirm:true});
  const set=(body:object)=>admin("/api/projects/"+id,body,"PATCH");
  const dot=createSupervisor(base,"dot",token);
  const rpc=async(client:any,name:string,args:object,error=false)=>{
    const {result}=await client({id:1,method:"tools/call",params:{name,arguments:args}});
    assert.equal(Boolean(result.isError),error,result.content[0].text);
    if(!error)return JSON.parse(result.content[0].text);
  };
  const supervise=(action:string,args={},error=false)=>rpc(dot,"fusion_supervise",{project_id:id,action,...args},error);
  await supervise("propose",{title:"L1"},true);
  await set({level:3});
  const observer=createSupervisor(base,"dot",token,true);
  await rpc(observer,"fusion_supervise",{project_id:id,action:"propose",title:"denied"},true);
  assert.equal((await rpc(observer,"fusion_portfolio",{})).projects[0].initialized,false);
  assert.equal((await fetch(base+"/api/observe/overview?project="+id)).status,401);
  await admin("/api/management/settings?project="+id,{strict_workflow:true});
  const backend=createHttpBackend(base,{projectId:id,authToken:token});
  async function member(agentId:string){
    await backend.syncAgent({id:agentId,name:agentId,status:"idle"});
    return createMcpHandler(backend,{agentId,name:agentId,tool:"test",model:"test",workspace:path});
  }
  const codex=await member("codex"), gemini=await member("antigravity");
  const task_id=(await supervise("propose",{title:"verify",request_id:"order"})).task.id;
  await supervise("dispatch",{task_id,agent_id:"codex"});
  const step=(who:any,action:string,request_id:string,note="",error=false)=>
    rpc(who,"fusion_team",{task_id,action,request_id,note,agent_id:"antigravity"},error);
  await step(gemini,"claim","wrong","",true);
  await step(codex,"claim","accept");
  await step(codex,"delegate","delegate","run checks");
  await step(codex,"delegate","delegate","run checks");
  await step(codex,"delegate","delegate","different",true);
  await set({paused:true});
  await step(gemini,"claim","pause","",true);
  await set({paused:false});
  await step(gemini,"claim","start");
  await step(gemini,"submit","missing","",true);
  await step(gemini,"submit","first","first proof");
  await step(gemini,"pass","self","self",true);
  await step(codex,"return","revise","add coverage");
  await step(gemini,"submit","second","second proof");
  await step(codex,"pass","ok","verified tests");
  await step(codex,"pass","ok","verified tests");
  const trace=await supervise("trace",{task_id});
  assert.equal(trace.task.status,"done");
  assert.equal(trace.task.result_summary,"second proof");
  assert.deepEqual(trace.events.map((x:any)=>x.action),["claim","delegate","claim","submit","return","submit","pass"]);
  assert.equal(trace.messages.filter((m:any)=>m.to_agent_id==="dot"&&m.subject==="验收通过").length,1);
  assert.equal(trace.messages.filter((m:any)=>m.to_agent_id==="antigravity"&&m.kind==="handoff").length,1);
  assert.equal(store.listTasks().length,0);
  await set({level:1});
  await step(codex,"pass","ok","verified tests",true);
  assert.equal((await supervise("trace",{task_id})).task.status,"done");
});
