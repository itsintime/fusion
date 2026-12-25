import { readAuthToken } from "./security.ts";

const views = ["overview","trace","watch","briefing","mindmap"];
function definitions(readOnly:boolean) {
  return [
  { name:"fusion_portfolio", description:"Read current project priorities, levels, workload and risks.", inputSchema:{type:"object",properties:{}} },
  { name:"fusion_supervise", description:readOnly ? "Read-only project observation. Use trace with task_id for receipts and evidence." : "Use trace with task_id for receipts and evidence. Read a project's live state or submit a proposal, dispatch a task, request approval, or coordinate a handoff. Never changes user permissions or approves its own requests.",
    inputSchema:{type:"object",required:["project_id","action"],properties:{
      project_id:{type:"string"},action:{type:"string",enum:readOnly ? views : [...views,"propose","dispatch","request","message"]},
      after:{type:"string", description:"Previous watch revision. Waits up to 15s for project activity."},
      request_id:{type:"string", description:"Stable ID to reuse when retrying a proposal."},
      title:{type:"string"},description:{type:"string"},task_id:{type:"string"},agent_id:{type:"string"},note:{type:"string"},
      priority:{type:"string",enum:["low","medium","high","urgent"]}, files:{type:"array",items:{type:"string"}},
    }} },
];
}

/** An explicitly selected local supervisor connection. No database fallback or approval tools. */
export function createSupervisor(base:string, actor:string, token?:string | (() => string), readOnly=false) {
  const tools=definitions(readOnly);
  async function request(path:string, project?:string, payload?:Record<string,unknown>) {
    if(readOnly && payload) throw new Error("只读监管连接拒绝写入");
    const url = new URL(path,base);
    if (project) url.searchParams.set("project",project);
    const authToken = typeof token === "function" ? token() : (token ?? readAuthToken());
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (authToken) headers["X-Fusion-Token"] = authToken;
    const response = await fetch(url, {
      method:payload ? "POST":"GET",
      headers,
      body:payload ? JSON.stringify(payload):undefined, signal:AbortSignal.timeout(20000),
    });
    const text = await response.text();
    let data: Record<string, unknown> = {};
    if (text) {
      try {
        data = JSON.parse(text) as Record<string, unknown>;
      } catch {
        data = {};
      }
    }
    if (response.status === 401) {
      throw new Error("认证已失效（HTTP 401），请刷新本地认证或重载 MCP 连接后重试");
    }
    if (!response.ok) throw new Error(String(data.error ?? response.status));
    return data;
  }
  async function run(name:unknown,args:Record<string,unknown>) {
    if (name === "fusion_portfolio") return request("/api/observe/portfolio");
    if (name !== "fusion_supervise" || !args.project_id) throw new Error("需要有效项目 ID");
    if(readOnly && !views.includes(String(args.action))) throw new Error("只读监管连接拒绝写入");
    const id = String(args.project_id);
    switch (args.action) {
      case "trace": return request("/api/observe/trace?task_id="+encodeURIComponent(String(args.task_id ?? "")),id);
      case "watch": return request("/api/project-changes?after=" + encodeURIComponent(String(args.after ?? "")),id);
      case "overview": return request("/api/observe/overview",id);
      case "briefing": return request("/api/observe/briefing",id);
      case "mindmap": return request("/api/observe/mindmap",id);
      case "propose": return request("/api/tasks",id,{
        request_id:args.request_id,title:args.title,description:args.description,priority:args.priority,files:args.files,created_by:actor,
      });
      case "message": {
        if (!args.agent_id) throw new Error("请选择收件人");
        return request("/api/messages",id,{from_agent_id:actor,to_agent_id:args.agent_id,
          kind:"directive",body:args.note,task_id:args.task_id});
      }
      case "request": case "dispatch":
        return request("/api/management/"+args.action,id,{task_id:args.task_id,agent_id:args.agent_id,note:args.note,actor});
      default: throw new Error("不支持此操作");
    }
  }
  return async (message:Record<string,unknown>) => {
    if (message.id == null) return null;
    const rpc = {jsonrpc:"2.0",id:message.id};
    const params = (message.params ?? {}) as Record<string,unknown>;
    switch (message.method) {
      case "initialize": return {...rpc,result:{protocolVersion:params.protocolVersion || "2024-11-05",
        capabilities:{tools:{}},serverInfo:{name:"fusion-supervisor",version:"1.1.0"}}};
      case "ping": return {...rpc,result:{}};
      case "tools/list": return {...rpc,result:{tools}};
      case "tools/call":
        try {
          const data = await run(params.name,(params.arguments ?? {}) as Record<string,unknown>);
          return {...rpc,result:{content:[{type:"text",text:JSON.stringify(data)}]}};
        } catch(error) {
          return {...rpc,result:{isError:true,content:[{type:"text",text:String(error)}]}};
        }
      default: return {...rpc,error:{code:-32601,message:"Method not found"}};
    }
  };
}
