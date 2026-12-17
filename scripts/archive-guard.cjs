const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
function assertArchiveAllowed(env = process.env) {
  const root = env.CODEX_WECHAT_STATE_DIR || path.join(os.homedir(),"Library","Application Support","domi","wechat-bridge");
  const id=env.CODEX_THREAD_ID;
  const candidates=[env.DOMI_TASK_HOLD_PATH];
  if(id && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) candidates.push(path.join(root,"holds",id));
  if(candidates.some(p=>p && fs.existsSync(p)))
    throw Object.assign(new Error("此任务已暂停入库，保留草稿，等待用户明确恢复。"),{code:"DOMI_ARCHIVE_HELD"});
}
module.exports={assertArchiveAllowed};
