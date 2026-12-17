import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
import {STATE_DIR,ensurePrivateDir,readJson} from "./wechat-bridge/src/state.js";

// Run only when explicitly requested. Leave the signed plugin tree untouched.
const action=process.argv[2];
if(!["prepare","login","install"].includes(action))throw Error("请选择 prepare、login 或 install。");
const source=path.dirname(fileURLToPath(import.meta.url));
const {version}=readJson(path.join(source,"wechat-bridge","package.json"));
if(!/^\d+\.\d+\.\d+$/.test(version))throw Error("版本无效。");
if(Number(process.versions.node.split(".")[0])<22)throw Error("请使用 Node.js 22.15 或更高版本。");
ensurePrivateDir();
const releases=path.join(STATE_DIR,"releases");
ensurePrivateDir(releases);
const dest=path.join(releases,version);
function copyFiles(root) {
  const scripts=path.join(root,"scripts");
  ensurePrivateDir(scripts);
  for(const name of ["workflow-models.mjs","model-requirements.json","wechat-bridge/package.json",
    "wechat-bridge/package-lock.json","wechat-bridge/src","wechat-bridge/THIRD_PARTY_LICENSES"]){
    fs.cpSync(path.join(source,name),path.join(scripts,name),{recursive:true});
  }
}
if(!fs.existsSync(dest)){
  const tmp=fs.mkdtempSync(path.join(releases,".stage-"));
  try{
    copyFiles(tmp);
    const cwd=path.join(tmp,"scripts","wechat-bridge");
    execFileSync("npm",["ci","--omit=dev","--ignore-scripts","--no-audit","--no-fund"],{cwd,stdio:"inherit"});
    execFileSync(process.execPath,["--check","src/index.js"],{cwd});
    execFileSync(process.execPath,["--input-type=module","-e",
      'await import("./src/codex-client.js"); await import("./src/media.js"); await import("./src/control.js")'],{cwd});
    fs.renameSync(tmp,dest);
  }finally{fs.rmSync(tmp,{recursive:true,force:true})}
}
const cwd=path.join(dest,"scripts","wechat-bridge");
if(action==="prepare")console.log("微信组件已就绪 "+version);
else execFileSync(process.execPath,["src/"+(action==="login"?"login":"install-launch-agent")+".js"],{cwd,stdio:"inherit"});
