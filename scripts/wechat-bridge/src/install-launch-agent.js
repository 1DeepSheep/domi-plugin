import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { STATE_DIR, ensurePrivateDir, migrateLegacyState, TASKS_PATH, CREDENTIALS_PATH, readJson } from "./state.js";
import { resolvedProxyEnvironment } from "./proxy-environment.js";

const LABEL = "com.codex.wechat-bridge";
const currentFile = fileURLToPath(import.meta.url);
const serviceRoot = path.resolve(path.dirname(currentFile), "..");
const repositoryRoot = path.resolve(serviceRoot, "../..");
const entryPath = path.join(serviceRoot, "src", "index.js");
const launchAgentsDirectory = path.join(os.homedir(), "Library", "LaunchAgents");
const plistPath = path.join(launchAgentsDirectory, `${LABEL}.plist`);
const workspace = path.resolve(
  process.env.CODEX_WECHAT_WORKDIR || path.join(os.homedir(), "Documents", "Codex"),
);

function xml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function environmentEntries(environment) {
  return Object.entries(environment)
    .map(([key, value]) => `      <key>${xml(key)}</key>\n      <string>${xml(value)}</string>`)
    .join("\n");
}

ensurePrivateDir();
const migrated = migrateLegacyState();
fs.mkdirSync(launchAgentsDirectory, { recursive: true });
fs.mkdirSync(workspace, { recursive: true });

if (process.platform !== "darwin") throw Error("本机自动启动仅支持 macOS。");
const session = readJson(CREDENTIALS_PATH, {});
if (!session.token || !session.ownerUserId || !session.accountId) throw Error("请先扫码绑定微信。");
function requireIdle() {
  const state=readJson(TASKS_PATH, {});
  if (state.jobs?.length || Object.values(state.tasks || {}).some(t=>["running","canceling","queued"].includes(t.status)))
    throw Error("仍有执行中或排队任务，请稍后更新。");
}
requireIdle();
const previous = fs.existsSync(plistPath) ? fs.readFileSync(plistPath) : null;
const old = previous ? JSON.parse(execFileSync("/usr/bin/plutil", ["-convert","json","-o","-",plistPath],{encoding:"utf8"})) : null;
if(old && (old.Label!==LABEL || (old.EnvironmentVariables?.CODEX_WECHAT_STATE_DIR && old.EnvironmentVariables.CODEX_WECHAT_STATE_DIR!==STATE_DIR))) throw Error("旧服务路径不同，请先核对运行目录。");
const environment = old?.EnvironmentVariables || {
  ...resolvedProxyEnvironment(process.env),
  HOME: os.homedir(),
  CODEX_WECHAT_FULL_ACCESS: process.env.CODEX_WECHAT_FULL_ACCESS || "0",
  CODEX_WECHAT_WORKDIR: workspace,
  CODEX_WECHAT_STATE_DIR: STATE_DIR,
};

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xml(process.execPath)}</string>
      <string>${xml(entryPath)}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${xml(repositoryRoot)}</string>
    <key>EnvironmentVariables</key>
    <dict>
${environmentEntries(environment)}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>5</integer>
    <key>StandardOutPath</key>
    <string>${xml(path.join(STATE_DIR, "bridge.log"))}</string>
    <key>StandardErrorPath</key>
    <string>${xml(path.join(STATE_DIR, "bridge-error.log"))}</string>
  </dict>
</plist>
`;

const domain="gui/"+process.getuid();
const run=(...args)=>execFileSync("/bin/launchctl",args,{stdio:"ignore"});
function isLoaded(){
  try{run("print",domain+"/"+LABEL);return true}catch{return false}
}
const loaded=isLoaded();
if(loaded && !previous)throw Error("同名服务已加载，请先检查其来源。");
if(previous) fs.writeFileSync(path.join(STATE_DIR,"launch-agent-"+Date.now()+".bak"),previous,{flag:"wx",mode:0o600});
const writePlist=data=>{
  const temp=plistPath+".new-"+process.pid;
  fs.writeFileSync(temp,data,{mode:0o600,flag:"wx"});
  fs.renameSync(temp,plistPath);
};
if(loaded)run("bootout",domain,plistPath);
const began=Date.now();
try{
  requireIdle();
  writePlist(plist);
  run("bootstrap",domain,plistPath);
  let ready=false;
  while(Date.now()-began<15000) {
    await new Promise(resolve=>setTimeout(resolve,300));
    const health=readJson(path.join(STATE_DIR,"health.json"),{});
    if(health.startedAt>=began && health.entry===entryPath && isLoaded()){
      process.kill(health.pid,0);
      ready=true;
      break;
    }
  }
  if(!ready)throw Error("新服务未通过启动检查。");
}catch(e){
  if(isLoaded())run("bootout",domain,plistPath);
  if(previous) writePlist(previous);
  else fs.rmSync(plistPath,{force:true});
  if(loaded)run("bootstrap",domain,plistPath);
  throw e;
}
console.log("微信桥接已启用，沿用原有绑定和权限。");
if (migrated.length) console.log("已迁移旧版运行状态。");
