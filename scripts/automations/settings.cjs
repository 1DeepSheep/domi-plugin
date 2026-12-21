"use strict";
const fs = require("node:fs"),
  path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { readOnly } = require("../views/data.cjs");
const hour = 3600000;
const hash = (s) => createHash("sha256").update(s).digest("hex");
function identity(c) {
  return hash(
    JSON.stringify(["local", c.libraryDir, c.databasePath, c.materialDir].map((v) => String(v || "").trim())),
  );
}
function workbench() {
  if (process.platform !== "darwin") return false;
  const result = spawnSync("/usr/bin/pgrep", ["-x", "domi"], { timeout: 3000 });
  if (result.status !== 0 && result.status !== 1) throw Error("无法确认工作台是否在运行，暂停自动执行。");
  return result.status === 0;
}
const prefsStore = require("./preferences.cjs");
function settings(c, patch) {
  let desktop,
    unavailable = false;
  try {
    desktop = desktopConfig(c);
  } catch (e) {
    if (e.code === "WORKSPACE_MISMATCH" || !fs.existsSync(prefsStore.location(c))) throw e;
    // Keep the last confirmed scope only. Never infer new podcast processing permission.
    unavailable = true;
    desktop = null;
  }
  const cfg =
    patch === undefined ? prefsStore.effective(c, desktop) : prefsStore.configure(c, desktop, patch);
  const prefs = JSON.parse(fs.readFileSync(c.configPath, "utf8"));
  return {
    ...cfg,
    unavailable,
    recordings: prefs.plaudConnectionMode === "enabled",
    watchlist: path.join(path.dirname(c.configPath), "investment-radar", "priority-watchlist.md"),
  };
}
function desktopConfig(c) {
  const dir = path.dirname(c.configPath);
  const cfg = {
    domains: [],
    sources: [],
    podcasts: [],
    watermarks: {},
  };
  const file = path.join(dir, "domi.sqlite3");
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=3000");
    function get(table, key, fields) {
      const row = db
        .prepare(
          "SELECT " +
            fields.map((k) => "json_extract(value,'$." + k + "') AS " + k).join(",") +
            " FROM " +
            table +
            " WHERE key=?",
        )
        .get(key);
      return row || {};
    }
    const runtime = get("app_settings", "runtime", [
      "radarFollowedDomains",
      "localDatabasePath",
      "localRepositoryDir",
      "localLibraryDir",
    ]);
    if (
      (runtime.localDatabasePath &&
        path.resolve(runtime.localDatabasePath) !== path.resolve(c.databasePath)) ||
      (runtime.localRepositoryDir && path.resolve(runtime.localRepositoryDir) !== path.resolve(c.libraryDir))
    )
      throw Object.assign(Error("资料库与定时任务设置不匹配。"), { code: "WORKSPACE_MISMATCH" });
    // Preserve the desktop scheduler identity, including the unexpanded material path.
    if (runtime.localDatabasePath && runtime.localRepositoryDir === c.libraryDir) {
      cfg.schedulerIdentity = identity({ ...c, materialDir: runtime.localLibraryDir });
    }
    const allowed = prefsStore.domains;
    cfg.domains = [
      ...new Set(JSON.parse(runtime.radarFollowedDomains || "[]").filter((x) => allowed.includes(x))),
    ];
    cfg.sources = JSON.parse(get("app_settings", "radar-sources-v1", ["sources"]).sources || "[]")
      .filter((s) => s.enabled)
      .map(({ id, name, kind, url, keywords, priority, lastCheckedAt, autoProcess }) => ({
        id,
        name,
        kind,
        url,
        keywords,
        priority,
        lastCheckedAt,
        autoProcess,
      }));
    cfg.watermarks = JSON.parse(
      get("domi_cache", "weekly-news-radar-checkpoint-v1", ["domains"]).domains || "{}",
    );
    cfg.podcasts = JSON.parse(get("domi_cache", "radar-podcast-jobs-v1", ["jobs"]).jobs || "[]").filter(
      (j) => j.status !== "skipped" && j.archive?.status !== "archived",
    );
    return cfg;
  } finally {
    db.close();
  }
}
function radarWindow(cfg, state, now) {
  const previous = Math.min(
    ...cfg.domains.map((d) => Math.max(cfg.watermarks[d] || 0, state.watermarks?.[d] || 0)),
  );
  if (!cfg.domains.length || previous > now - hour || state.radar?.expires > now) return null;
  return {
    followed_domains: cfg.domains,
    checked_after: previous ? new Date(previous).toISOString() : null,
    checked_through: new Date(now).toISOString(),
    discovery_from: new Date(Math.max(previous - 48 * hour, now - 72 * hour)).toISOString(),
    watchlist: cfg.watchlist,
    sources: cfg.sources,
  };
}
function radarPeople(c) {
  return readOnly(c, (r) =>
    r.database.prepare("SELECT name, organization FROM people WHERE rating IN ('A','S')").all(),
  );
}
function verifyScan(lease, receipt, verify) {
  const x = receipt,
    c = x?.coverage,
    fields = ["added", "updated", "unchanged", "failed", "candidates"];
  const count = (n) => Number.isInteger(n) && n >= 0;
  if (
    !x ||
    !c ||
    !fields.every((k) => count(x[k])) ||
    x.failed ||
    x.added > 8 ||
    x.candidates > 12 ||
    x.checked_through !== lease.checked_through ||
    x.discovery_from !== lease.discovery_from ||
    !Array.isArray(c.searched_domains) ||
    !lease.followed_domains.every(
      (d) => c.searched_domains.includes(d) && count(c.queries_by_domain?.[d]) && c.queries_by_domain[d] > 0,
    ) ||
    c.deeptech_checked !== true ||
    c.configured_sources_failed !== 0 ||
    c.configured_sources_attempted !== lease.sourceCount
  )
    throw Error("行业搜索覆盖或时间范围不完整，保留原进度。");
  const rejected = ["duplicate", "not_event", "unverified", "unavailable", "out_of_scope"].map(
    (k) => x.rejected?.[k],
  );
  if (
    !rejected.every(count) ||
    x.candidates !== x.added + x.updated + x.unchanged + rejected.reduce((a, b) => a + b, 0)
  )
    throw Error("候选总数不一致。");
  if (
    !Array.isArray(x.eventIds) ||
    x.eventIds.length !== x.added + x.updated ||
    new Set(x.eventIds).size !== x.eventIds.length ||
    !x.eventIds.every((id) => typeof id === "string" && id && verify(id))
  )
    throw Error("未能核验本次入库事件。");
}
module.exports = { hour, hash, identity, workbench, settings, radarWindow, radarPeople, verifyScan };
