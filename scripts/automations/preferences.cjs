"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { acquireProcessLock } = require("../process-lock.cjs");
const domains = ["AI", "半导体", "智能出行", "前沿科技", "具身智能&机器人", "消费", "生物医药"];
const key = (c) => createHash("sha256").update(c.databasePath).digest("hex");
function location(c) {
  const dir = path.join(path.dirname(c.configPath), "standalone");
  if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("请核对独立设置目录。");
  return path.join(dir, "preferences-" + key(c) + ".json");
}
function read(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile() || st.size > 8 * 1024 * 1024) throw Error("请核对设置文件。");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
function publish(file, value) {
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
function cleanDomains(input) {
  if (!Array.isArray(input) || input.some((d) => !domains.includes(d))) throw Error("请使用支持的行业分类。");
  return [...new Set(input)];
}
function sources(list) {
  const ids = new Set(),
    urls = new Set();
  if (!Array.isArray(list)) throw Error("需要信源列表。");
  return list.map((s) => {
    const u = s.url ? new URL(s.url) : null;
    if (
      !["website", "rss", "wechat_official", "podcast"].includes(s.kind) ||
      !s.name?.trim() ||
      typeof s.enabled !== "boolean" ||
      (!u && s.kind !== "wechat_official") ||
      (u &&
        (!["https:", "http:"].includes(u.protocol) ||
          u.username ||
          u.password ||
          /^(localhost|127\.|0\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[)/i.test(u.hostname)))
    ) {
      throw Error("请检查信源名称、类型、启用状态和公开网址。");
    }
    const url = u?.href || "",
      fingerprint = url || s.kind + ":" + s.name.trim();
    const id = s.id || "src_" + createHash("sha256").update(fingerprint).digest("hex").slice(0, 20);
    if (typeof id !== "string" || !/^[\w.-]{1,160}$/.test(id) || ids.has(id) || urls.has(fingerprint))
      throw Error("请核对信源编号及重复项。");
    ids.add(id);
    urls.add(fingerprint);
    const keywords = s.keywords ?? [];
    if (!Array.isArray(keywords) || keywords.some((w) => typeof w !== "string"))
      throw Error("请核对关键词。");
    return {
      id,
      name: s.name.trim(),
      kind: s.kind,
      url,
      keywords,
      enabled: s.enabled,
      priority: s.priority === "important" ? "important" : "normal",
      autoProcess: false,
    };
  });
}
function registry(c) {
  const file = path.join(path.dirname(c.configPath), "investment-radar", "sources.json");
  const data = read(file);
  if (data === undefined) return [];
  if (data?.version !== 1) throw Error("无法确认信源文件版本。");
  return sources(data.sources);
}
function preferences(c) {
  const data = read(location(c));
  if (data === undefined) return;
  if (
    data?.version !== 1 ||
    data.database !== key(c) ||
    !data.base ||
    !data.options ||
    !Array.isArray(data.base.sources) ||
    !Array.isArray(data.base.domains)
  )
    throw Error("独立配置与资料库不匹配，已保留原文件。");
  return data;
}
// Only explicitly selected fields override desktop settings. Credentials, private
// sessions and podcast jobs never enter this file.
function effective(c, desktop) {
  const p = preferences(c);
  const base = desktop || p?.base || { domains: [], sources: [], watermarks: {} };
  const options = p?.options || {};
  const followed = cleanDomains(options.domains ?? base.domains);
  const extra = options.sources ?? registry(c);
  const disabled = new Set(options.excludedIds || []);
  const all = new Map();
  for (const s of [...base.sources, ...extra]) {
    if (s.enabled === false) {
      disabled.add(s.id);
      continue;
    }
    const k = s.url ? s.url.replace(/\/$/, "") : s.id;
    if (!all.has(k)) all.set(k, s);
  }
  return {
    ...base,
    podcasts: desktop?.podcasts || [],
    watermarks: base.watermarks || {},
    domains: options.radar === false ? [] : followed,
    sources: [...all.values()].filter((s) => !disabled.has(s.id)),
    discover: options.discover === true,
    backup: options.backup === true,
    initialized: !!p,
    suggestedDomains: domains.slice(0, 5),
    followed,
  };
}
function configure(c, desktop, patch = {}) {
  const file = location(c);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let release;
  const deadline = Date.now() + 5000;
  while (!release) {
    try {
      release = acquireProcessLock(file + ".lock");
    } catch (e) {
      if (e.code !== "EEXIST" || Date.now() > deadline) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 35);
    }
  }
  try {
    const current = preferences(c);
    const base = desktop
      ? {
          domains: desktop.domains,
          sources: desktop.sources.map((s) => ({ ...s, autoProcess: false })),
          schedulerIdentity: desktop.schedulerIdentity,
          watermarks: desktop.watermarks,
        }
      : current?.base || { domains: [], sources: [], watermarks: {} };
    const options = { ...current?.options };
    if (!patch || Array.isArray(patch) || typeof patch !== "object") throw Error("请提供设置对象。");
    for (const [field, value] of Object.entries(patch)) {
      if (!["domains", "sources", "excludedIds", "radar", "discover", "backup"].includes(field))
        throw Error("未知设置项。");
      if (value === null) delete options[field];
      else if (field === "domains") options.domains = cleanDomains(value);
      else if (field === "sources") options.sources = sources(value);
      else if (field === "excludedIds" && Array.isArray(value) && value.every((id) => typeof id === "string"))
        options.excludedIds = [...new Set(value)];
      else if (["radar", "discover", "backup"].includes(field) && typeof value === "boolean")
        options[field] = value;
      else throw Error("设置值不正确。");
    }
    if (!options.sources) registry(c);
    const data = { version: 1, database: key(c), base, options };
    if (JSON.stringify(current) !== JSON.stringify(data)) publish(file, data);
    return effective(c, desktop);
  } finally {
    release();
  }
}
module.exports = { configure, effective, location, publish, read, domains, key };
