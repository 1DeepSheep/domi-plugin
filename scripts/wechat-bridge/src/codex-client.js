import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";


import { resolvedProxyEnvironment } from "./proxy-environment.js";

function executable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveManagedCodexPath({ homeDir = os.homedir(), environment = process.env } = {}) {
  const candidates = [
    environment.CODEX_WECHAT_CODEX_PATH,
    path.join(homeDir, ".codex", "packages", "standalone", "current", "bin", "codex"),
    path.join(homeDir, ".local", "bin", "codex"),
  ].filter(Boolean);
  return candidates.find((candidate) => path.isAbsolute(candidate) && executable(candidate)) || "";
}

export function managedCodexEnvironment(codexPath, environment = process.env, systemProxy) {
  const inherited = Object.fromEntries(
    Object.entries(environment).filter(([, value]) => typeof value === "string"),
  );
  Object.assign(inherited, resolvedProxyEnvironment(inherited, systemProxy));
  if (!codexPath) return inherited;
  const resolvedBinary = fs.realpathSync(codexPath);
  const packageRoot = path.resolve(path.dirname(resolvedBinary), "..");
  const managedPaths = [
    path.join(packageRoot, "codex-path"),
    path.join(packageRoot, "codex-resources", "zsh", "bin"),
  ].filter((candidate) => fs.existsSync(candidate));
  inherited.PATH = [...managedPaths, inherited.PATH || ""].filter(Boolean).join(path.delimiter);
  return inherited;
}

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CodexAppServer } from "./codex-app-server.cjs";
import { desktopInstalls, newestRuntime, stamp } from "./codex-discovery.cjs";
import { catalog, selectModel } from "./models.js";

let runtime;
async function discover() {
  const binary = resolveManagedCodexPath();
  const candidates = desktopInstalls();
  const identity = JSON.stringify([binary, binary && stamp(binary), candidates]);
  if (runtime?.identity === identity) return runtime.value;
  const value = (async () => {
    const version = binary ? (await promisify(execFile)(binary, ["--version"], {timeout:5000})).stdout.trim() : "";
    const choice = await newestRuntime({path:binary, version}, candidates);
    if (!choice.path) throw new Error("未找到可用的 Codex，请检查安装。");
    return choice.path;
  })();
  runtime = {identity,value};
  try { return await value; } catch (e) { runtime = null; throw e; }
}
function serverFor(opts, callbacks = {}) {
  return new CodexAppServer({
    cwd:opts.workingDirectory, version:"7.0.28", ...callbacks,
    runtimeProvider:async()=>{
      const codexPath = await discover();
      const env = managedCodexEnvironment(codexPath);
      if (opts.guard) env.DOMI_TASK_HOLD_PATH = opts.guard;
      const config = path.join(os.homedir(),"Library","Application Support","domi","domi-plugin-config.json");
      if (!env.DOMI_CONFIG_PATH && fs.existsSync(config)) env.DOMI_CONFIG_PATH=config;
      return {codexPath,env};
    }
  });
}

function encode(input) {
  return (typeof input==="string" ? [{type:"text",text:input}] : input).map(i=>{
    if(i.type==="local_image") return {type:"localImage",path:i.path};
    if(i.type==="text") return {type:"text",text:i.text,text_elements:[]};
    throw Error("不支持的微信输入类型");
  });
}

const kinds={commandExecution:"command_execution",mcpToolCall:"mcp_tool_call",fileChange:"file_change",webSearch:"web_search"};
export function createCodexClient({makeServer=serverFor}={}) {
  // Each live job owns its App Server. Close the whole owned tree in finally,
  // including on timeout, failure to resume and user cancellation.
  const active=new Map();
  async function* stream(id,options,input,signal) {
    signal.throwIfAborted();
    let live, ended=false, wake, usage, timeout;
    const pending=[];
    const push=(method,params)=>{ pending.push({method,params});wake?.(); };
    const server=makeServer(options,{
      onNotification:push,
      onExit:({intentional})=>{ if(!intentional) push("lost",{}); }
    });
    const onAbort=()=>{
      if(live) void server.request("turn/interrupt",{threadId:live.threadId,turnId:live.turnId},{timeoutMs:3000}).catch(()=>{}).finally(()=>push("abort",{}));
      else { push("abort",{}); void server.close(); }
    };
    signal.addEventListener("abort",onAbort,{once:true});
    try {
      const list=await catalog(server);
      const selection=selectModel(list,options.preference,options.role);
      signal.throwIfAborted();
      const params={cwd:options.workingDirectory,model:selection.model,
        approvalPolicy:"never",sandbox:options.sandboxMode,allowProviderModelFallback:false,
        config:{model_reasoning_effort:selection.reasoningEffort}};
      const start=id ? await server.request("thread/resume",{...params,threadId:id,excludeTurns:true})
        : await server.request("thread/start",{...params,serviceName:"domi",...(options.ephemeral?{ephemeral:true}:{})});
      const threadId=start.thread?.id;
      if(!threadId || (id && id!==threadId)) throw Error("无法确认原对话，未发送任务。");
      if(start.model && start.model!==selection.model) throw Error("Codex 返回模型不符，已保留原对话。");
      yield {type:"thread.started",thread_id:threadId,selection};
      signal.throwIfAborted();
      // No automatic replay after this point. A lost start reply can still mean execution.
      yield {type:"turn.submitting"};
      const {turn}=await server.request("turn/start",{threadId,input:encode(input),model:selection.model,effort:selection.reasoningEffort});
      if(!turn?.id) throw Error("未确认任务是否已启动，请核实后再继续。");
      live={server,threadId,turnId:turn.id};
      active.set(options.uid,live);
      signal.throwIfAborted();
      const refresh=()=>{clearTimeout(timeout);timeout=setTimeout(()=>push("stale",{}),15*60_000)};
      refresh();
      while(!ended) {
        if(!pending.length) await new Promise(resolve=>{wake=resolve});
        wake=null;
        signal.throwIfAborted();
        const {method,params:p}=pending.shift();
        if(method==="lost" || method==="stale") throw Error("Codex 连接中断或长时间没有进展，未自动重复提交。");
        if(p.threadId!==threadId || (p.turnId && p.turnId!==live.turnId)) continue;
        refresh();
        if(method==="thread/tokenUsage/updated") usage=p.tokenUsage?.last;
        if(method==="item/started" && kinds[p.item?.type])
          yield {type:"item.started",item:{type:kinds[p.item.type]}};
        if(method==="item/completed" && p.item?.type==="agentMessage" && p.item.phase!=="commentary")
          yield {type:"item.completed",item:{type:"agent_message",text:p.item.text}};
        if(method==="turn/completed" && p.turn?.id===live.turnId){
          ended=true;
          if(p.turn.status!=="completed") throw Error(p.turn.error?.message || "Codex 未完成本轮任务。");
          yield {type:"turn.completed",usage};
        }
      }
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort",onAbort);
      if(active.get(options.uid)===live) active.delete(options.uid);
      await server.close();
    }
  }
  const resumeThread=(id,opts)=>({runStreamed:(input,{signal})=>({events:stream(id,opts,input,signal)})});
  return {managed:true,client:{
    startThread:opts=>resumeThread(null,opts),resumeThread,
    async models(workingDirectory){
      const server=makeServer({workingDirectory});
      try {return await catalog(server)} finally {await server.close()}
    },
    async steer(uid,input){
      const run=active.get(uid);
      if(!run) return false;
      const result=await run.server.request("turn/steer",{threadId:run.threadId,expectedTurnId:run.turnId,input:encode(input)},{timeoutMs:8000});
      if(result?.turnId!==run.turnId) throw Error("补充未获确认，未重复发送。");
      return true;
    }
  }};
}
