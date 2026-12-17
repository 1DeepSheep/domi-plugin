import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {ensurePrivateDir,readJson,writeJsonPrivate} from "./state.js";
import {taskReferenceToken} from "./protocol.js";

export function visibleTasks(state,sender){
  return Object.values(state.tasks).filter(t=>t.senderId===sender).map(t=>({
    id:t.id,uid:t.uid,title:t.title,status:t.status,progress:t.progress,
    updatedAt:t.updatedAt,model:t.effective,archiveHeld:!!t.archiveHeld,
    pending:t.pendingCount,delivery:t.delivery?.status,threadId:t.threadId,
    dependsOn:t.dependsOn?.map(d=>d.id),result:t.finalResponse||"",error:t.lastError||""
  })).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
}

export function parseControl(text,quote=""){
  const line=text.trim().replace(/[。！!？?]+$/,"");
  const id=taskReferenceToken(line)||taskReferenceToken(quote);
  const op=line.replace(/(?:【|\[)?W\d{1,6}(?:】|\])?|第?\d{1,6}号任务/gi,"").trim()
    .replace(/^(?:请|帮我|把|让|给|将|这条|这个任务|任务|项目|先|[，,：:\s])+/,"");
  for(const [action,pattern] of [
    ["status",/^(?:查一下|查看|看一下|看看|看|汇总|现在|当前|所有|全部|的|任务|工作)*(?:进度|(?:任务)?列表|(?:任务)?中心|(?:任务)?状态|任务进度|进展|进展怎么样|进度怎么样|到哪了|怎么样了)$/],
    ["hold",/^(?:暂停|暂缓|取消|停止|不要|别|不用|不|暂不|暂时不要|暂时不)(?:自动)?(?:归档|入库)$/],
    ["resume",/^(?:恢复|允许|解除暂停)(?:入库|归档)$/],
    ["priority",/^(?:置顶|插队|优先|优先处理|优先执行|加急)$/],
    ["cancel",/^(?:停止|取消|终止)(?:执行|运行|任务)?$/]
  ]) if(pattern.test(op))return {action,id};
  return null;
}

export async function control(manager,sender,op) {
  const {id,action}=op;
  if(action==="status") return manager.statusText(sender,id);
  const t=manager.task(id);
  if(!t || t.senderId!==sender || (op.uid && op.uid!==t.uid))throw Error("未找到对应任务，请查看任务进度。");
  const label="【"+id+"】";
  if(action==="priority")return label+(manager.prioritize(t)?"已在队列中置顶。":"没有等待启动的工作。");
  if(action==="cancel"){
    if(["completed","failed","canceled"].includes(t.status)&&!t.pendingCount)return label+"任务已结束。";
    manager.cancel(sender,id);
    return label+(t.status==="canceling"?"停止请求已发出，正在确认。":"已取消。");
  }
  if(action==="hold"||action==="resume"){
    const held=action==="hold";
    manager.hold(t,held);
    let sent=false;
    if(manager.activeControllers.has(id)){
      try {sent=await manager.codex.steer(t.uid,held
        ?"用户暂停入库。仅保留草稿，禁止对资料库、飞书或正式资料目录做任何写入。报告此前已完成的操作。"
        :"用户解除本任务的暂停入库限制。只执行此前明确授权的操作。");} catch {}
    }
    return label+(held?"已暂停后续 domi 入库，不回滚已完成的操作。":"已解除暂停，不会自动重跑。")
      +(manager.activeControllers.has(id)?sent?"已通知当前轮次。":"当前轮次未确认，需检查是否已写入。":"");
  }
  throw Error("未知操作。");
}

// Only the owner process mutates task state. Commands expire quickly, are claimed
// once, and must never be replayed after a crash with an unknown outcome.
export function serveLocal(manager,owner,root,submit) {
  const inbox=path.join(root,"commands");
  ensurePrivateDir(inbox);
  let busy=false,last="";
  return async function poll(){
    if(busy)return;
    busy=true;
    try{
      const tasks=visibleTasks(manager.state,owner);
      const revision=JSON.stringify(tasks.map(t=>[t.uid,t.status,t.updatedAt,t.pending,t.archiveHeld,t.delivery,t.progress,t.model,t.threadId]));
      if(last!==revision) {
        writeJsonPrivate(path.join(root,"view.json"),{tasks});
        last=revision;
      }
      for(const name of fs.readdirSync(inbox).filter(n=>/^[\da-f-]{36}\.json$/.test(n)).sort().slice(0,8)){
        const src=path.join(inbox,name), file=src+".claimed";
        fs.renameSync(src,file);
        let result;
        try{
          const req=readJson(file,{});
          if(!Number.isFinite(req.at)||Math.abs(Date.now()-req.at)>15000)throw Error("请求已过期，未提交。");
          if(!owner)throw Error("未绑定微信用户");
          const t=manager.task(req.id);
          if(req.action!=="new" && (!t || t.senderId!==owner || req.uid!==t.uid))throw Error("任务已更改，未提交。");
          if(req.action==="compare"){
            if(!Array.isArray(req.refs)||req.refs.some(d=>!d?.uid||manager.task(d.id)?.uid!==d.uid))throw Error("对比目标已变化。");
            const ids=req.refs.map(d=>d.id);
            const task=manager.compare(owner,ids,"对比 "+ids.join("、")+" 的关键结论、依据与风险，缺少证据请标明。",{local:true});
            result={ok:true,id:task.id};
          }else if(req.action==="new" || req.action==="follow") {
            if(typeof req.text!=="string" || !req.text.trim() || req.text.length>64000)throw Error("请填写简短任务说明。");
            const task=req.action==="new"?manager.createTask(owner,req.text):t;
            await submit(task,req.text);
            result={ok:true,id:task.id};
          }else result={ok:true,message:await control(manager,owner,req)};
        }catch(e){result={ok:false,error:e.message}}
        writeJsonPrivate(src+".reply",result);
        fs.unlinkSync(file);
      }
    }finally{busy=false}
  };
}

export async function localCommand(root,action,id,text) {
  const view=readJson(path.join(root,"view.json"),{tasks:[]});
  const task=view.tasks.find(t=>t.id===id);
  if(action==="list")return view.tasks.map(({result,uid,threadId,...t})=>t);
  if(action!=="new"&&!task)throw Error("未找到任务。");
  if(action==="show")return task;
  if(!["hold","resume","cancel","priority","new","follow","compare"].includes(action))throw Error("未知操作。");
  const file=path.join(root,"commands",crypto.randomUUID()+".json");
  const refs=action==="compare"?[id,...String(text||"").split(/\s+/)].map(token=>{
    const t=view.tasks.find(x=>x.id===token.toUpperCase());
    if(!t)throw Error("请提供有效的对比任务编号。");
    return {id:t.id,uid:t.uid};
  }):undefined;
  writeJsonPrivate(file,{action,id,uid:task?.uid,text,refs,at:Date.now()});
  for(let n=0;n<100;n++){
    await new Promise(r=>setTimeout(r,200));
    const reply=readJson(file+".reply",null);
    if(reply){fs.unlinkSync(file+".reply");return reply}
  }
  try{fs.unlinkSync(file)}catch{}
  throw Error("未收到确认，请先查看任务状态，不要重复提交。");
}
