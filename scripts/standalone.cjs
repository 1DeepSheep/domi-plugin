"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { settings, workbench } = require("./automations/settings.cjs");
const { location, read, publish } = require("./automations/preferences.cjs");
const { local } = require("./views/data.cjs");
const { verifyWorkspace } = require("./workspace-setup.cjs");
const { acquireProcessLock } = require("./process-lock.cjs");
const { SCHEMA_VERSION } = require("./domi-repo.cjs");

function verifyWrite(c) {
  const probe = path.join(c.libraryDir, ".domi-" + randomUUID());
  const db = new DatabaseSync(c.databasePath);
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const id = randomUUID();
    db.prepare("INSERT INTO repository_meta (key,value,updated_at) VALUES (?,?,?)").run(id, id, Date.now());
    if (db.prepare("SELECT value FROM repository_meta WHERE key=?").get(id)?.value !== id)
      throw Error("数据库回读失败。");
    fs.writeFileSync(probe, id, { flag: "wx", mode: 0o600 });
    try {
      if (fs.readFileSync(probe, "utf8") !== id) throw Error("工作区回读失败。");
    } finally {
      fs.unlinkSync(probe);
    }
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
}
function configurePlaud(c, mode, browser) {
  if (!["enabled", "disabled"].includes(mode) || (browser && !["chrome", "tabbit"].includes(browser)))
    throw Error("请明确选择录音连接和浏览器。");
  if (workbench()) throw Error("工作台运行时请在录音设置中更改连接，避免覆盖设置。");
  const release = acquireProcessLock(c.configPath + ".edit.lock");
  try {
    const before = read(c.configPath);
    if (before.localDatabasePath !== c.databasePath) throw Error("资料库已变更，请重新检查。");
    const after = { ...before, plaudConnectionMode: mode };
    if (browser) after.plaudBrowser = browser;
    publish(c.configPath, after);
    if (read(c.configPath).plaudConnectionMode !== mode) throw Error("录音设置未能确认。");
    return { ok: true, mode, browser: after.plaudBrowser, loginVerified: false };
  } finally {
    release();
  }
}
async function main([cmd = "status", arg, extra]) {
  if (cmd === "version" || cmd === "update") return require("./plugin-update.cjs").check(cmd === "update");
  const c = local();
  verifyWorkspace(c, SCHEMA_VERSION);
  if (cmd === "plaud") return configurePlaud(c, arg, extra);
  if (!["doctor", "configure", "status", "settings"].includes(cmd))
    throw Error("请使用 status、doctor、settings、configure、plaud 或 version。");
  let patch;
  if (cmd === "configure") {
    if (!arg || !path.isAbsolute(arg) || extra || !(patch = read(arg)))
      throw Error("请使用私有设置文件的绝对路径。");
  }
  const cfg = settings(c, patch);
  if (cmd === "settings")
    return {
      domains: cfg.followed,
      sources: cfg.sources,
      options: read(location(c))?.options,
      supportedDomains: require("./automations/preferences.cjs").domains,
    };
  const checks = {};
  if (cmd === "doctor") {
    verifyWrite(c);
    checks.readWrite = true;
    for (const tool of ["npm", "ffmpeg", "ffprobe"]) {
      checks[tool] =
        spawnSync(tool, [tool === "npm" ? "--version" : "-version"], { timeout: 5000, stdio: "ignore" })
          .status === 0;
    }
    const { status } = await import("./notifications/channel.mjs");
    checks.ownerPush = !!status().enabled;
  }
  const ledger = require("./views/data.cjs").sourcing(c);
  return {
    ok: true,
    version: require("../.codex-plugin/plugin.json").version,
    node: process.version,
    workspace: c.libraryDir,
    databaseVerified: true,
    initialized: cfg.initialized,
    legacySettingsUnavailable: cfg.unavailable,
    followed: cfg.domains,
    suggested: cfg.suggestedDomains,
    sources: cfg.sources.length,
    sourcing: ledger.settings.enabled,
    plaud: read(c.configPath).plaudConnectionMode,
    discovery: cfg.recordings && cfg.discover,
    dailyBackup: cfg.backup,
    checks,
  };
}
if (require.main === module)
  main(process.argv.slice(2))
    .then((result) => console.log(JSON.stringify(result)))
    .catch((e) => {
      console.error(
        JSON.stringify({
          ok: false,
          message: e instanceof SyntaxError ? "配置格式有误，未重置。" : e.message.split("\n")[0],
        }),
      );
      process.exitCode = 1;
    });
module.exports = { verifyWrite, configurePlaud };
