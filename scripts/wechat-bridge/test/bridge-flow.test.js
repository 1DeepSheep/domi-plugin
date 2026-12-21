import {test} from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";

// Fresh child prevents all access to real bridge state, network and Codex.
async function scenario() {
  const {registerHooks}=await import("node:module");
  const {setTimeout:wait}=await import("node:timers/promises");
  const {writeFileSync,readFileSync}=await import("node:fs");
  const sent=[],started=[],steered=[],stopped=[];
  const mock=({uid})=>({runStreamed:(input,{signal})=>({events:(async function*(){
    started.push(uid);
    yield {type:"thread.started",thread_id:uid};
    yield {type:"turn.submitting"};
    await new Promise(resolve=>signal.addEventListener("abort",()=>{stopped.push(uid);resolve()},{once:true}));
    signal.throwIfAborted();
  })()})});
  globalThis.fake={startThread:mock,steer:async(uid,input)=>{steered.push(uid);return true}};
  registerHooks({load(url,context,next){
    if(url.endsWith("/src/codex-client.js")) return {format:"module",shortCircuit:true,
      source:"export function createCodexClient(){return {client:globalThis.fake,managed:true}}"};
    return next(url,context);
  }});
  writeFileSync("credentials.json",JSON.stringify({baseUrl:"https://example.invalid",token:"test",accountId:"test",ownerUserId:"owner"}));
  const msg=(n,text,quote,sender="owner")=>({from_user_id:sender,message_id:String(n),context_token:"x",
    item_list:[{type:1,text_item:{text},ref_msg:quote?{title:quote}:undefined}]});
  const batches=[
    [msg(1,"研究项目甲"),msg(1,"研究项目甲"),msg(2,"研究项目乙"),msg(3,"研究项目丙"),msg(4,"停止W01","","other")],
    [msg(5,"估值呢"),msg(6,"W01"),msg(7,"查一下创始人","【W02】"),msg(8,"W02 暂停入库"),msg(9,"/tasks")],
    [msg(10,"停止W01")],
  ];
  globalThis.fetch=async(url,opts)=>{
    if(url.pathname.endsWith("/sendmessage")){
      const {msg}=JSON.parse(opts.body);
      sent.push(msg.item_list[0].text_item.text);
      return Response.json({ret:0});
    }
    if(!url.pathname.endsWith("/getupdates"))throw Error("unexpected operation");
    await wait(30);
    if(batches.length) return Response.json({ret:0,msgs:batches.shift()});
    const {tasks}=JSON.parse(readFileSync("tasks.json"));
    const ids=Object.values(tasks).map(t=>t.uid);
    console.log(JSON.stringify({states:Object.values(tasks).map(t=>t.status),sent,
      starts:started.map(x=>ids.indexOf(x)),stops:stopped.map(x=>ids.indexOf(x)),
      steer:steered.map(x=>ids.indexOf(x)),held:Object.values(tasks).map(t=>!!t.archiveHeld)}));
    process.exit(0);
  };
  await import(process.env.TEST_ENTRY);
}
test("iLink simulation: duplicate/foreign inputs, two concurrent tasks, follow-ups, hold and targeted stop",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"bridge-flow-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const result=spawnSync(process.execPath,["--input-type=module","-e","await ("+scenario.toString()+")()"],{
    cwd:root,encoding:"utf8",timeout:12000,env:{HOME:root,CODEX_WECHAT_STATE_DIR:root,CODEX_WECHAT_WORKDIR:root,TEST_ENTRY:fileURLToPath(new URL("../src/index.js",import.meta.url))}
  });
  assert.equal(result.status,0,result.stderr+result.stdout);
  const p=JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.deepEqual(p.states,["canceled","running","running"]);
  assert.deepEqual(p.starts,[0,1,2]);
  assert.deepEqual(p.stops,[0]);
  assert.deepEqual(p.steer,[0,1,1]);
  assert.deepEqual(p.held,[false,true,false]);
  assert.equal(p.sent.filter(s=>s.includes("已收到任务")).length,3);
  assert.ok(p.sent.some(s=>s.includes("属于哪个任务")));
  assert.ok(p.sent.some(s=>s.includes("排队第 1 项")));
});

test("a real built-in status request wakes session-blocked alerts only for the bound owner",t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"bridge-alert-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const entry=new URL("../src/index.js",import.meta.url);
  async function run(){
    const {registerHooks}=await import("node:module");
    const {setTimeout:wait}=await import("node:timers/promises");
    const {writeFileSync}=await import("node:fs");
    registerHooks({load(url,ctx,next){
      if(url.endsWith("/src/codex-client.js"))return {format:"module",shortCircuit:true,
        source:"export function createCodexClient(){return {client:{},managed:true}}"};
      return next(url,ctx);
    }});
    const {configure,queueAlert,alertPump,alertStatus}=await import(process.env.ALERTS);
    const owner={baseUrl:"https://example.invalid",accountId:"fixture",ownerUserId:"owner",token:"unit"};
    const root=process.cwd();
    writeFileSync("credentials.json",JSON.stringify(owner));
    configure(root,owner,true);
    queueAlert(root,owner,{key:"daily",text:"work only"});
    await alertPump(root,owner,()=>({contextToken:"old"}),async()=>{throw Object.assign(Error(),{ilinkCode:-2})})();
    const sent=[];
    const msg=(id,sender)=>({from_user_id:sender,message_id:String(id),context_token:"in"+id,
      item_list:[{type:1,text_item:{text:"/状态"}}]});
    let count=0;
    globalThis.fetch=async(url,opts)=>{
      if(url.pathname.endsWith("/sendmessage")){
        const {msg}=JSON.parse(opts.body);
        sent.push([msg.to_user_id,msg.context_token,msg.item_list[0].text_item.text]);
        return Response.json({ret:0});
      }
      if(!url.pathname.endsWith("/getupdates"))throw Error("unexpected operation");
      await wait(60);
      if(count++===0)return Response.json({ret:0,msgs:[msg(1,"foreign")]});
      if(count===2)return Response.json({ret:0,msgs:[msg(2,"owner"),msg(2,"owner")]});
      console.log(JSON.stringify({sent,states:alertStatus(root,owner).states}));
      process.exit(0);
    };
    await import(process.env.TEST_ENTRY);
  }
  const result=spawnSync(process.execPath,["--input-type=module","-e","await ("+run.toString()+")()"],{
    cwd:root,encoding:"utf8",timeout:12000,env:{HOME:root,CODEX_WECHAT_STATE_DIR:root,CODEX_WECHAT_WORKDIR:root,
      TEST_ENTRY:entry.href, ALERTS:new URL("alerts.js",entry).href}
  });
  assert.equal(result.status,0,result.stderr+result.stdout);
  const {sent,states}=JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.deepEqual(states,{accepted:1});
  assert.equal(sent.length,2);
  assert.ok(sent.every(([to,token])=>to==="owner" && token==="in2"));
  assert.equal(sent.filter(([, ,text])=>text==="work only").length,1);
  assert.ok(sent.some(([, ,text])=>text.includes("微信桥接在线")));
});
