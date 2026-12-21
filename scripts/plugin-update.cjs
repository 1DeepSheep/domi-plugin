"use strict";
// Only for the documented personal Git install. The managed marketplace has
// its own signed updater; never modify its cache or change enabled channels.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { verify } = require("node:crypto");
const current = require("../.codex-plugin/plugin.json").version;
const repo = "1DeepSheep/domi-plugin";
const key = {
  key: Buffer.from("MCowBQYDK2VwAyEA8xYKbT5cdiyFEDY3wmn3oaPEGSl3A+i/CbS5WAGToAM=", "base64"),
  format: "der",
  type: "spki",
};
function metadata(bytes, sig, tag) {
  if (!verify(null, bytes, key, sig)) throw Error("发布签名无效，未更新。");
  const m = JSON.parse(bytes);
  if (
    m.name !== "domi" ||
    m.schemaVersion !== 1 ||
    !/^\d+\.\d+\.\d+$/.test(m.version) ||
    !/^[0-9a-f]{40}$/.test(m.gitCommit) ||
    tag !== "plugin-" + m.version + "-" + m.gitCommit.slice(0, 12) ||
    m.archiveUrl !== "https://github.com/" + repo + "/releases/download/" + tag + "/domi-plugin.tar.gz"
  )
    throw Error("版本或发布来源不匹配。");
  return {
    current,
    latest: m.version,
    commit: m.gitCommit,
    updateAvailable: m.version.localeCompare(current, "en", { numeric: true }) > 0,
  };
}
function get(endpoint) {
  const accept = endpoint === "latest" ? "application/vnd.github+json" : "application/octet-stream";
  try {
    return execFileSync(
      "curl",
      [
        "-q",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "-fsSL",
        "--max-time",
        "25",
        "-H",
        "Accept: " + accept,
        "https://api.github.com/repos/" + repo + "/releases/" + endpoint,
      ],
      { maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch {
    try {
      return execFileSync(
        "gh",
        ["api", "-H", "Accept: " + accept, "repos/" + repo + "/releases/" + endpoint],
        { timeout: 25000, maxBuffer: 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch {
      throw Error("未能读取 GitHub 正式版本，请稍后重试。");
    }
  }
}
function check(apply = false) {
  const release = JSON.parse(get("latest"));
  function asset(name) {
    const id = release.assets?.find((a) => a.name === name)?.id;
    if (!Number.isSafeInteger(id) || release.draft || release.prerelease) throw Error("正式版资源不完整。");
    return get("assets/" + id);
  }
  const info = metadata(asset("latest.json"), asset("latest.json.sig"), release.tag_name);
  if (!apply || !info.updateAvailable) return info;
  const home = os.homedir(),
    cwd = path.join(home, "plugins/domi");
  const market = JSON.parse(fs.readFileSync(path.join(home, ".agents/plugins/marketplace.json"), "utf8"));
  const entries = market.plugins.filter((x) => x.name === "domi");
  if (
    entries.length !== 1 ||
    entries[0].source?.source !== "local" ||
    entries[0].source.path !== "./plugins/domi" ||
    !/^[a-zA-Z0-9_-]+$/.test(market.name) ||
    market.name === "domi-managed"
  )
    throw Error("请用原安装渠道更新，未更改现有插件。");
  const call = (bin, ...args) =>
    execFileSync(bin, args, {
      cwd,
      encoding: "utf8",
      timeout: 90000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const git = (...args) => call("git", ...args);
  const enabled = (version) =>
    JSON.parse(call("codex", "plugin", "list", "--marketplace", market.name, "--json")).installed.some(
      (item) => item.pluginId === "domi@" + market.name && item.enabled && item.version === version,
    );
  if (
    !enabled(current) ||
    git("status", "--porcelain") ||
    git("branch", "--show-current") !== "main" ||
    git("remote", "get-url", "origin") !== "https://github.com/" + repo + ".git" ||
    git("rev-parse", "--show-toplevel") !== fs.realpathSync(cwd)
  )
    throw Error("安装目录或当前版本不匹配，请检查本地更改。");
  git("fetch", "--no-tags", "origin", "main");
  git("merge-base", "--is-ancestor", info.commit, "FETCH_HEAD");
  git("merge-base", "--is-ancestor", "HEAD", info.commit);
  git("merge", "--ff-only", info.commit);
  call("codex", "plugin", "add", "domi@" + market.name, "--json");
  if (!enabled(info.latest)) throw Error("源码已更新，Codex 尚未确认启用新版，请重新检查。");
  return { ...info, installed: info.latest };
}
module.exports = { check, metadata };
