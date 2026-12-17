"use strict";
const path = require("node:path");
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const { readConfig, DomiRepository, normalizedName } = require("../domi-repo.cjs");
const { SourcingLedger } = require("../sourcing-ledger.cjs");
const { readLocalLedger, LOCAL_DOCUMENT_NAME } = require("../../skills/todo/scripts/todo-ledger.js");
const { execFileSync } = require("node:child_process");

function time(t) {
  if (!t) return "";
  const value = Number(t) || Date.parse(t);
  if (!Number.isFinite(value)) return "";
  const ms = value < 1e11 ? value * 1000 : value;
  return new Date(ms + 28800000).toISOString().slice(0, 16).replace("T", " ");
}
function clean(value) {
  return String(value ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\[([^\]\n]+)\]\((?:https?:\/\/|file:|\/)[^\s)]+\)/gi, "$1")
    .replace(/(?:https?:\/\/|www\.)[^\s\u3000-\u303f\u3400-\u9fff，：；！？（）【】《》“”|]*/gi, (s) => {
      try {
        return new URL(s.startsWith("www.") ? "https://" + s : s).hostname;
      } catch {
        return "〔链接〕";
      }
    })
    .replace(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, "〔邮箱已隐藏〕")
    .replace(/(?<!\d)(?:\+?86[-. ]?)?1[3-9](?:[ -]?\d){9}(?!\d)/g, "〔号码已隐藏〕")
    .replace(
      /(?:微信号|微信ID|WeChat|电话|手机|联系方式|联系微信|微信)\s*[:：]\s*[-\w+.@]{5,}/gi,
      "〔联系方式已隐藏〕",
    )
    .replace(/(?:file:\/\/)?\/(?:Users|var|tmp|Volumes)\/[^\s，。；、）\]\u0060]+/g, "〔本地路径〕")
    .replace(/(?:prj|per|doc)_[0-9a-f]{12,}/gi, "〔档案〕")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
}
function local() {
  const c = readConfig();
  if (c.backend !== "local" || !c.libraryDir || !c.databasePath)
    throw Error("请先核对 domi 本地资料库连接，未切换主库。");
  return c;
}
function readOnly(c, fn) {
  const repo = Object.create(DomiRepository.prototype);
  repo.libraryDir = c.libraryDir;
  repo.database = new DatabaseSync(c.databasePath, { readOnly: true });
  try {
    repo.database.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=3000");
    repo.database.function("domi_normalize", { deterministic: true }, normalizedName);
    return fn(repo);
  } finally {
    repo.close();
  }
}
function library(c, people = false) {
  return readOnly(c, (repo) => {
    let version;
    function pages(method, fields) {
      const all = [];
      let cursor = null;
      do {
        const page = repo[method]({ fields, limit: 200, cursor });
        version ??= page.snapshotVersion;
        if (version !== page.snapshotVersion) throw Error("资料库已变更，请重新读取。");
        all.push(...page.items);
        cursor = page.nextCursor;
        if (
          !cursor &&
          (!page.complete || page.total !== all.length || new Set(all.map((x) => x.id)).size !== page.total)
        )
          throw Error("资料库分页不完整。");
      } while (cursor);
      return all.sort((a, b) => b.createdAt - a.createdAt);
    }
    const basic = ["name", "status", "rating", "cities", "createdAt"];
    const both = (r) => ({
      n: clean(r.name),
      s: clean(r.status),
      r: clean(r.rating),
      city: r.cities.map(clean).join("、"),
      t: time(r.createdAt).slice(0, 10),
    });
    const p = pages("queryProjects", [
      ...basic,
      "legalName",
      "aliases",
      "domain",
      "subdomains",
      "lastUpdatedAt",
      "latestValuationUsd100m",
      "investors",
      "notes",
      "financingHistory",
    ]).map((x) => ({
      ...both(x),
      c: [clean(x.domain).replace(/^_未分类$/, "未分类")].filter(Boolean),
      b: x.subdomains.map(clean).join(" · "),
      a: x.aliases.map(clean).join("、"),
      l: clean(x.legalName),
      d: time(x.lastUpdatedAt).slice(0, 10),
      m: time(x.createdAt).slice(11),
      v: x.latestValuationUsd100m,
      i: x.investors.map(clean).join("、"),
      o: clean(x.notes),
      f: clean(x.financingHistory),
    }));
    const h = pages("queryPeople", [...basic, "types", "organization", "documents", "lastContactAt"]).map(
      (x) => ({
        ...both(x),
        b: clean(x.organization),
        d: time(x.lastContactAt).slice(0, 10),
        c: x.types.map(clean),
        docs: x.documents.length,
      }),
    );
    return { p, h, tab: Number(people), at: time(Date.now()) };
  });
}
function todos(c) {
  return readLocalLedger(path.join(c.libraryDir, LOCAL_DOCUMENT_NAME))
    .ledger.tasks.filter((t) => !["done", "ignored"].includes(t.status))
    .sort((a, b) => a.priority.localeCompare(b.priority) || (a.dueAt || "~").localeCompare(b.dueAt || "~"));
}
function news(c, now = Date.now()) {
  return readOnly(c, (repo) => repo.listNews({ from: now - 30 * 86400000, to: now + 1, limit: 2000 }));
}
function sourcing(c) {
  return new SourcingLedger(c).snapshot();
}
function plaud(c, cmd, args = []) {
  if (JSON.parse(fs.readFileSync(c.configPath, "utf8")).plaudConnectionMode === "disabled")
    throw Error("录音连接已关闭。");
  if (!["recent", "queue", "recover-pending", "doctor", "connection"].includes(cmd))
    throw Error("仅限查询和恢复已有提交。");
  const file = path.resolve(__dirname, "../../skills/plaud/scripts/plaud.js");
  const result = JSON.parse(
    execFileSync(process.execPath, [file, cmd, ...args.map(String)], {
      encoding: "utf8",
      timeout: 90000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
  if (result.ok === false) throw Error("录音读取未完成");
  return result;
}
module.exports = { clean, time, local, library, todos, news, sourcing, plaud, readOnly };
