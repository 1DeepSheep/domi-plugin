"use strict";
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");
const mirror = require("./local-mirror.cjs");
const todo = require("../skills/todo/scripts/todo-ledger.js");
const {ensureLocalWorkspace,DomiRepository} = require("./domi-repo.cjs");
const {TodoDailyScheduler} = require("./automations/todo-daily-scheduler.cjs");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),"domi-offline-"));
  t.mock.method(os,"homedir",()=>home);
  t.mock.method(require("node:child_process"),"spawn",()=>({on(){},unref(){}}));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const root = path.join(home,"Library","CloudStorage","sandbox","library");
  const file = ensureLocalWorkspace(root);
  assert.equal(mirror.enabled(root),true);
  return {home,root,file};
}
test("offline merge, receipt readback, idempotent delivery and stale writer rejection", t=>{
  const {root,file}=fixture(t);
  const first=todo.readLocalLedger(file);
  fs.renameSync(root,root+"-offline");
  ensureLocalWorkspace(root);
  const result=todo.mergeLocalLedger(file,{runId:"run-1",expectedLedgerHash:first.ledgerSha256,candidates:[],now:"2026-10-01T09:00:00.000Z"});
  assert.equal(result.exportState,"pending");
  assert.equal(todo.readRunReceipt(file,"run-1").ledgerSha256,result.ledgerSha256);
  assert.throws(()=>mirror.save(root,file,"stale",first.documentSha256),{code:"ESTALE"});
  assert.equal(mirror.flush(root).pending,1);
  assert.equal(fs.existsSync(root),false);
  const backup = path.join(os.homedir(),"snapshot.sqlite3");
  assert.equal(mirror.snapshot(root,backup),true);
  const db = new (require("node:sqlite").DatabaseSync)(backup,{readOnly:true});
  try {
    const saved=db.prepare("SELECT state,digest FROM files").get();
    assert.equal(saved.state,"pending");
    assert.equal(saved.digest,result.documentSha256);
  } finally { db.close(); }
  fs.renameSync(root+"-offline",root);
  assert.equal(mirror.flush(root,true).synced,1);
  assert.equal(mirror.flush(root,true).synced,0);
  assert.equal(mirror.hash(fs.readFileSync(file)),result.documentSha256);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,".domi-todo-last-run.json"))).runId,"run-1");
});
test("conflicting edits are kept intact until manually reconciled", t=>{
  const {root,file}=fixture(t);
  const first=mirror.read(root,file);
  mirror.save(root,file,first.content+"\nlocal",first.digest);
  fs.appendFileSync(file,"\nremote");
  assert.equal(mirror.flush(root,true).conflict,1);
  assert.ok(fs.readFileSync(file,"utf8").endsWith("remote"));
  assert.ok(mirror.lookup(root,file).content.endsWith("local"));
  assert.throws(()=>mirror.save(root,file,"override",mirror.lookup(root,file).digest),{code:"ESTALE"});
  fs.writeFileSync(file,mirror.lookup(root,file).content);
  assert.equal(mirror.flush(root,true).synced,1);
});
test("clean remote changes can be imported, broken data and symlinks cannot",t=>{
  const {root,file}=fixture(t);
  fs.writeFileSync(file,"broken");
  assert.throws(()=>todo.readLocalLedger(file));
  assert.equal(mirror.lookup(root,file),null);
  fs.unlinkSync(file);
  assert.throws(()=>todo.readLocalLedger(file));
  ensureLocalWorkspace(root);
  todo.readLocalLedger(file);
  const check=text=>todo.parseLedgerDocument(text).found;
  fs.appendFileSync(file,"\nmanual");
  mirror.flush(root,true,check);
  const last=mirror.lookup(root,file);
  assert.ok(last.content.endsWith("manual"));
  fs.writeFileSync(file,"truncated");
  mirror.flush(root,true,check);
  assert.equal(mirror.lookup(root,file).digest,last.digest);
  fs.unlinkSync(file);
  fs.symlinkSync(path.join(root,"missing"),file);
  mirror.save(root,file,last.content+"\nedit",last.digest);
  assert.equal(mirror.flush(root,true).pending,1);
  assert.ok(fs.lstatSync(file).isSymbolicLink());
  assert.throws(()=>mirror.save(root,path.join(root,"../outside.md"),"x",null));
});
test("generated research survives an offline directory and exports just one canonical copy",t=>{
  const {home,root,file}=fixture(t);
  const repo=new DomiRepository({libraryDir:root,databasePath:path.join(home,"index.sqlite3")});
  t.after(()=>repo.close());
  todo.readLocalLedger(file);
  t.mock.method(repo,"getProject",()=>({documentPath:path.join(root,"3.项目库","sample","项目主页.md")}));
  fs.renameSync(root,root+"-offline");
  const doc=repo.createDocument({ownerId:"demo",kind:"研究",title:"报告",content:"# demo"});
  assert.equal(doc.storageReceipt.status,"pending");
  assert.equal(mirror.lookup(root,doc.document.path).content,"# demo\n");
  assert.equal(fs.existsSync(root),false);
  fs.renameSync(root+"-offline",root);
  assert.equal(mirror.flush(root,true).synced,1);
  assert.equal(mirror.flush(root,true).synced,0);
  assert.deepEqual(fs.readdirSync(path.dirname(doc.document.path)),["报告.md"]);
  assert.equal(fs.readFileSync(doc.document.path,"utf8"),"# demo\n");
});
test("fourth daily run is recoverable and success prevents double work",t=>{
  const {home}=fixture(t);
  let now=new Date(2026,9,1,9).getTime();
  const schedule=new TodoDailyScheduler({filePath:path.join(home,"schedule.json"),now:()=>now});
  const input={repositoryIdentity:"test"};
  for(const minutes of [5,30,120]) {
    const run=schedule.claim(input);
    assert.ok(run.claimed);
    const backoff=schedule.finish({...input,token:run.token,success:false});
    now+=minutes*60000;
    assert.equal(backoff.nextRunAt,now);
  }
  const run=schedule.claim(input);
  assert.ok(run.claimed);
  assert.equal(schedule.finish({...input,token:run.token,success:true}).state,"completed");
  assert.equal(schedule.claim(input).claimed,false);
});
