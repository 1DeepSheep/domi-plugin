import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {setTimeout as wait} from "node:timers/promises";
import {createCodexClient} from "../src/codex-client.js";
import {catalog,modelCommand,selectModel} from "../src/models.js";
import {localCommand,serveLocal,parseControl,control} from "../src/control.js";
import {TaskManager} from "../src/task-manager.js";
import {assertArchiveAllowed} from "../../archive-guard.cjs";

function fixture(t,extra={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"bridge-qa-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const manager=new TaskManager({statePath:path.join(root,"tasks.json"),metricsPath:path.join(root,"metrics.jsonl"),
    maxConcurrent:0,preferenceFor:()=>({mode:"auto"}),threadOptionsFor:t=>({uid:t.uid}),
    sendTaskText:async()=>{},deliverTaskResult:async()=>{},...extra});
  return {manager,root,add:text=>manager.createTask("owner",text)};
}
test("multiple tasks: quote, topic, explicit target, disambiguation and sender isolation",t=>{
  const {manager:m,add}=fixture(t);
  const a=add("研究项目甲"), b=add("研究项目乙"),c=add("分析示例甲科技");
  const route=(text,quotedText="",hasMedia=false)=>m.resolveTask({text,quotedText,senderId:"owner",hasMedia});
  assert.equal(route("查一下创始人","【W01】已收到任务").task,a);
  assert.equal(route("W02 再查一下","【W01】").task,b);
  assert.equal(route("估值呢").ambiguousTasks.length,3);
  assert.equal(route("","",true).ambiguousTasks.length,3);
  assert.equal(route("","【W02】",true).task,b);
  assert.equal(route("项目甲的客户呢").task,a);
  assert.equal(c.subject,"示例甲科技");
  assert.equal(route("示例甲科技的团队呢").task,c);
  assert.equal(route("研究示例乙科技","【W01】").isNew,true);
  assert.equal(m.resolveTask({senderId:"other",text:"W01 继续"}).task,null);
  for (let i=0;i<6;i++) add("样例"+i);
  assert.match(m.statusText("owner"),/W01/);
  assert.doesNotMatch(m.statusText("other"),/W01/);
});
test("hold blocks just that task, survives restart, releases only on explicit resume",async t=>{
  const {manager:m,root,add}=fixture(t);
  const a=add("研究项目甲"),b=add("研究项目乙");
  a.threadId="sample-thread";
  const op=parseControl("先别入库","【W01】");
  assert.deepEqual(op,{action:"hold",id:a.id});
  await control(m,"owner",op);
  for(const env of [{DOMI_TASK_HOLD_PATH:m.guardPath(a)},{CODEX_THREAD_ID:a.threadId,CODEX_WECHAT_STATE_DIR:root}]){
    assert.throws(()=>assertArchiveAllowed(env),{code:"DOMI_ARCHIVE_HELD"});
  }
  assertArchiveAllowed({DOMI_TASK_HOLD_PATH:m.guardPath(b)});
  const {manager:n}=fixture(t,{statePath:m.statePath});
  assert.equal(n.task(a.id).archiveHeld,true);
  await assert.rejects(control(n,"other",parseControl("W01 恢复入库")));
  await control(n,"owner",parseControl("W01 恢复入库"));
  assertArchiveAllowed({DOMI_TASK_HOLD_PATH:n.guardPath(a)});
  assert.equal(n.state.jobs.length,0);
});
test("Codex control roundtrip validates UID and keeps local commands private",async t=>{
  const {manager:m,root,add}=fixture(t);
  const a=add("样例");a.finalResponse="private";
  const poll=serveLocal(m,"owner",root,(task,text)=>m.enqueue(task,{local:true,codexInput:text}));
  await poll();
  const list=await localCommand(root,"list");
  assert.equal(list[0].result,undefined);
  assert.equal((await localCommand(root,"show",a.id)).result,"private");
  const req=async(action,id,text)=>{const res=localCommand(root,action,id,text);await poll();return res};
  assert.equal((await req("follow",a.id,"继续")).ok,true);
  assert.equal(m.state.jobs.at(-1).local,true);
  const b=await req("new",null,"另一个任务");
  await poll();await req("priority",b.id);
  assert.equal(m.state.jobs[0].taskId,b.id);
  const cmp=await req("compare",a.id,b.id);
  assert.equal(cmp.ok,true);
  assert.equal(m.state.jobs.at(-1).local,true);
  a.uid="replacement";
  assert.equal((await req("cancel",a.id)).ok,false);
  assert.equal(m.state.jobs.length,3);
  assert.equal(fs.statSync(path.join(root,"view.json")).mode&0o077,0);
});
test("comparison starts once after both results, never forwards instructions as a new job",async t=>{
  const inputs=[];
  const codex={startThread:()=>({runStreamed:input=>({events:(async function*(){
    inputs.push(input);
    yield {type:"item.completed",item:{type:"agent_message",text:"done"}};
    yield {type:"turn.completed"};
  })()})})};
  const {manager:m,add}=fixture(t,{codex,maxConcurrent:2});
  const a=add("甲"),b=add("乙");
  const c=m.compare("owner",[a.id,b.id],"对比 W01 W02");
  assert.equal(c.status,"queued");
  a.status="completed";a.finalResponse="sample A";m.pump();
  assert.equal(inputs.length,0);
  b.status="completed";b.finalResponse="sample B";m.pump();
  await wait(20);
  assert.equal(c.status,"completed");
  assert.equal(inputs.length,1);
  assert.match(inputs[0][0].text,/sample A[\s\S]+sample B/);
  assert.throws(()=>m.compare("other",[a.id,b.id],"compare"));
});
function simulated() {
  const calls=[]; let closeCount=0;
  function makeServer(opts,{onNotification:notify}={}){
    function emit(text) {
      notify("item/completed",{threadId:"abc",turnId:"live",item:{type:"agentMessage",text}});
      notify("turn/completed",{threadId:"abc",turn:{id:"live",status:"completed"}});
    }
    return {async close(){closeCount++},async request(method,p){
      calls.push([method,p]);
      if(method==="model/list")return p.cursor?{data:[{id:"gpt-12-astra",isDefault:true,defaultReasoningEffort:"high",supportedReasoningEfforts:[{reasoningEffort:"max"},{reasoningEffort:"high"}]}]}:{data:[{id:"hidden",hidden:true}],nextCursor:"2"};
      if(method==="config/read")return {config:{model:"retired"}};
      if(method==="thread/resume")return {thread:{id:"abc"}};
      if(method==="turn/start"){
        notify("item/completed",{threadId:"other",turnId:"live",item:{type:"agentMessage",text:"other"}});
        notify("item/started",{threadId:"abc",turnId:"live",item:{type:"webSearch"}});
        return {turn:{id:"live"}};
      }
      if(method==="turn/steer"){emit("ok");return {turnId:p.expectedTurnId}}
      if(method==="turn/interrupt")return {};
      throw Error(method);
    }};
  }
  return {makeServer,calls,closed:()=>closeCount};
}
test("model refresh follows visible paged catalog, refuses retired manual model",async()=>{
  const s=simulated(),list=await catalog(s.makeServer());
  assert.equal(list.models.length,1);
  assert.equal(selectModel(list,{},"premium").model,"gpt-12-astra");
  const menu=modelCommand("/模型",list,{});
  assert.equal(modelCommand("/模型 1 max",list,{},menu.displayed).preference.reasoningEffort,"max");
  assert.throws(()=>selectModel(list,{mode:"manual",model:"retired"}));
  assert.throws(()=>modelCommand("/模型 1",list,{},["retired"]));
});
for(const cancel of [true,false])test("App Server isolates thread and turn, closes on "+(cancel?"stop":"steer"),async()=>{
  const s=simulated(),{client}=createCodexClient({makeServer:s.makeServer});
  const ab=new AbortController();
  const thread=client.resumeThread("abc",{uid:"one",role:"premium"});
  const {events}=thread.runStreamed("original",{signal:ab.signal});
  assert.equal((await events.next()).value.selection.reasoningEffort,"max");
  assert.equal((await events.next()).value.type,"turn.submitting");
  assert.equal((await events.next()).value.type,"item.started");
  assert.equal(await client.steer("other","ignore"),false);
  if(cancel){
    ab.abort();await assert.rejects(events.next(),{name:"AbortError"});
    assert.equal(s.calls.at(-1)[0],"turn/interrupt");
  }else{
    assert.equal(await client.steer("one","follow"),true);
    assert.equal(s.calls.at(-1)[1].expectedTurnId,"live");
    assert.equal((await events.next()).value.item.text,"ok");
    assert.equal((await events.next()).value.type,"turn.completed");
    assert.ok((await events.next()).done);
  }
  assert.equal(s.closed(),1);
  assert.equal(s.calls.filter(([m])=>m==="turn/start").length,1);
  assert.equal(await client.steer("one","after"),false);
});
