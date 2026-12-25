import {createHash} from "node:crypto";
import type {FusionStore} from "./store.ts";
import type {Management} from "./management.ts";
import type {Project} from "./projects.ts";
import type {TaskStatus,MessageKind} from "./types.ts";

function deny(message:string, statusCode=409):never {
  throw Object.assign(new Error(message),{statusCode});
}

// One project, one task ID. Client IDs identify trusted local sessions, not independent accounts.
export function teamStep(store:FusionStore, management:Management, project:Project, input:Record<string,unknown>) {
  if(project.paused || project.archived || project.level<3) deny("团队转派需要未暂停的 L3 或 L4 项目",403);
  const field=(key:string)=>typeof input[key]==="string" ? input[key].trim() : "";
  const actor=field("actor"), action=field("action"), id=field("task_id"), request=field("request_id");
  const note=field("note"), target=action==="delegate" ? field("agent_id") : "";
  if(!actor || !request || request.length>160 || !id || note.length>4000) deny("请检查身份、任务号、请求号和说明长度",400);
  const digest=createHash("sha256").update(JSON.stringify([actor,action,id,note,target])).digest("hex");
  return store.teamTransaction(db=>{
    const prior=db.prepare("SELECT digest,receipt FROM team_events WHERE request_id=?").get(request);
    if(prior){
      if(prior.digest!==digest) deny("请求号与原操作不符");
      return JSON.parse(String(prior.receipt));
    }
    const task=store.getTask(id);
    if(!task || task.workspace!==project.path) deny("本项目没有此任务",404);
    if(task.created_by!=="dot") deny("仅处理 Dot 下达的团队任务",403);
    const last=db.prepare("SELECT action, snapshot FROM team_events WHERE task=? ORDER BY seq DESC LIMIT 1").get(id);
    const fingerprint=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
    if(last && last.snapshot!==fingerprint(task)) deny("任务已由其他入口变更，请先核对任务记录");
    const state=management.state(project.level);
    const row=state.queue.find(t=>t.id===id);
    if(!row || row.dependencies.length || (row.approval && !management.approved(id))) deny("任务已结束、依赖未完成或审批未通过");
    const agent=state.agents.find(a=>a.id===actor);
    if(!agent || ["offline","blocked"].includes(agent.status)) deny("请先在本项目同步在线身份",403);
    const eligible=(who:string)=>row.ranked.some(a=>a.id===who);
    let assignee=task.assignee;
    let status:TaskStatus;
    let subject:string;
    const recipients=new Map<string,MessageKind>();
    recipients.set("dot","info");
    const review=action==="pass" || action==="return";
    if(action==="claim"){
      if(actor!==assignee || task.status!=="todo" || !eligible(actor)) deny("仅当前可用的负责人可接单");
      if(!last && (actor!=="codex" || !db.prepare("SELECT 1 FROM management_log WHERE action='dispatch' AND task=? AND agent='codex'").get(id)))
        deny("需要先向 Codex 派单");
      if(last && last.action!=="delegate") deny("任务已接单");
      status="in_progress";subject="已接单";
      if(actor!=="codex") recipients.set("codex","info");
    }else if(action==="delegate"){
      if(actor!=="codex" || assignee!==actor || last?.action!=="claim" || task.status!=="in_progress") deny("仅已接单的 Codex 可转派",403);
      if(!note || !target || ["dot","human","codex"].includes(target) || !eligible(target)) deny("请填写交接说明并选择可用执行者");
      assignee=target;status="todo";subject="开发任务交接";recipients.set(target,"handoff");
    }else if(action==="submit"){
      if(actor!==assignee || actor==="codex" || !["claim","return"].includes(String(last?.action)) || task.status!=="in_progress" || !note)
        deny("请由已接单的执行者提交验收证据");
      status="in_review";subject="待技术验收";recipients.set("codex","review_request");
    }else if(review){
      if(actor!=="codex" || !assignee || assignee===actor || task.status!=="in_review" || last?.action!=="submit" || !task.result_summary || !note)
        deny("仅 Codex 可凭提交证据和审查意见进行独立验收",403);
      status=action==="pass"?"done":"in_progress";subject=action==="pass"?"验收通过":"退回修改";
      recipients.set(assignee,"info");
    }else deny("不支持的操作",400);
    const updated=store.updateTask(id,{status,assignee,actor,...(action==="submit"?{result_summary:note}:{})})!;
    const messages=Array.from(recipients,([to,kind])=>store.sendMessage({
      task_id:id,from_agent_id:actor,to_agent_id:to,kind,subject,
      body:note || actor+" 已接单："+task.title,files:task.files,
    }).id);
    const receipt={request_id:request,task_id:id,action,actor,status,assignee,messages};
    const now=new Date().toISOString();
    db.prepare("INSERT INTO team_events(task,request_id,digest,actor,action,note,created,snapshot,receipt) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id,request,digest,actor,action,note,now,fingerprint(updated),JSON.stringify(receipt));
    const worker=review ? state.agents.find(a=>a.id===assignee) : null;
    db.prepare("INSERT INTO management_log(created,priority,action,task,agent,detail,profile,score) VALUES(?,?,?,?,?,?,?,?)")
      .run(now,3,action,id,actor,note || subject,worker?JSON.stringify([worker.id,worker.model,worker.tool]):null,review?(action==="pass"?100:0):null);
    return receipt;
  });
}
