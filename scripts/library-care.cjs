"use strict";
// Maintenance is explicit. No directory walk or full-text copy during ordinary queries.
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createHash, randomUUID } = require("node:crypto");
const { local } = require("./views/data.cjs");
const { verifyWorkspace } = require("./workspace-setup.cjs");
const mirror = require("./local-mirror.cjs");
const { SCHEMA_VERSION } = require("./domi-repo.cjs");
const { key, location, publish, read } = require("./automations/preferences.cjs");
const { acquireProcessLock } = require("./process-lock.cjs");

function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}
function regular(dir, file) {
  if (!inside(dir, file)) return false;
  let current = dir;
  for (const part of path.relative(dir, file).split(path.sep)) {
    current = path.join(current, part);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  }
  return !!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile();
}
function searchable(dir, file) {
  if (!regular(dir, file)) return false;
  const st = fs.statSync(file);
  return st.size <= 8 * 1024 * 1024 && !(st.size && st.blocks === 0);
}
function digest(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
function search(c, query, cursor = 0) {
  const needle = String(query || "")
    .normalize("NFKC")
    .trim()
    .toLowerCase();
  if (!needle || !Number.isSafeInteger(cursor) || cursor < 0) throw Error("请提供检索词及有效起点。");
  const db = new DatabaseSync(c.databasePath, { readOnly: true });
  const hits = [];
  let skipped = 0,
    scanned = 0,
    bytes = 0;
  try {
    db.exec("PRAGMA busy_timeout=5000");
    const rows = db
      .prepare(
        "SELECT path FROM documents UNION SELECT document_path FROM projects UNION SELECT document_path FROM people UNION SELECT document_path FROM news_events ORDER BY 1 LIMIT 401 OFFSET ?",
      )
      .all(cursor);
    for (const { path: file } of rows) {
      if (scanned >= 400 || hits.length >= 30 || bytes >= 32 * 1024 * 1024) break;
      scanned++;
      try {
        const cached = file && /\.md$/i.test(file) && mirror.enabled(c.libraryDir)
          ? mirror.lookup(c.libraryDir,file) : null;
        if (!cached && (!file || !/\.(md|markdown|txt)$/i.test(file) || !searchable(c.libraryDir, file))) {
          skipped++;
          continue;
        }
        const text = (cached?.content ?? fs.readFileSync(file, "utf8")).normalize("NFKC");
        bytes += Buffer.byteLength(text);
        const pos = text.toLowerCase().indexOf(needle);
        if (pos >= 0)
          hits.push({
            file,
            line: text.slice(0, pos).split("\n").length,
            excerpt: text.slice(Math.max(0, pos - 45), pos + 100),
          });
      } catch {
        skipped++;
      }
    }
    return { hits, skipped, scanned, next: scanned < rows.length ? cursor + scanned : null };
  } finally {
    db.close();
  }
}
function duplicates(c, type, id) {
  preview(c, type, id);
  const db = new DatabaseSync(c.databasePath, { readOnly: true });
  const groups = new Map();
  let skipped = 0,
    bytes = 0;
  try {
    for (const { path: file } of db
      .prepare("SELECT path FROM documents WHERE owner_type=? AND owner_id=?")
      .all(type, id)) {
      try {
        if (!regular(c.libraryDir, file)) {
          skipped++;
          continue;
        }
        const st = fs.statSync(file);
        if (!st.blocks || st.size > 64 * 1024 * 1024 || bytes + st.size > 512 * 1024 * 1024) {
          skipped++;
          continue;
        }
        bytes += st.size;
        const k = digest(file);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(file);
      } catch {
        skipped++;
      }
    }
    return { identical: [...groups.values()].filter((files) => files.length > 1), skipped };
  } finally {
    db.close();
  }
}
function directory(c) {
  const dir = path.join(path.dirname(location(c)), "backups-" + key(c));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw Error("备份目录异常。");
  return dir;
}
function backup(c, daily = false) {
  const dir = directory(c),
    release = acquireProcessLock(path.join(dir, "backup.lock"));
  const prefix = daily ? "daily-" : "manual-";
  const name = prefix + new Date().toISOString().replace(/[:.]/g, "-") + "-" + randomUUID();
  const dest = path.join(dir, name),
    stage = dest + ".tmp";
  try {
    const old = fs
      .readdirSync(dir)
      .filter((x) => /^daily-.*[a-f0-9]$/.test(x) && fs.lstatSync(path.join(dir, x)).isDirectory())
      .sort()
      .reverse();
    if (daily && old.length && Date.now() - fs.statSync(path.join(dir, old[0])).mtimeMs < 23 * 3600000)
      return { skipped: true };
    fs.mkdirSync(stage, { mode: 0o700 });
    const target = path.join(stage, "repository.sqlite3");
    const db = new DatabaseSync(c.databasePath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.prepare("VACUUM INTO ?").run(target);
    } finally {
      db.close();
    }
    fs.chmodSync(target, 0o600);
    const verify = new DatabaseSync(target, { readOnly: true });
    try {
      if (verify.prepare("PRAGMA quick_check").get().quick_check !== "ok")
        throw Error("数据库备份未通过校验。");
    } finally {
      verify.close();
    }
    const files = { "repository.sqlite3": digest(target) };
    const documents = path.join(stage,"documents.sqlite3");
    if (mirror.snapshot(c.libraryDir,documents)) files["documents.sqlite3"] = digest(documents);
    for (const file of [path.join(c.libraryDir, "0.待办事项.md"), location(c)]) {
      const local = path.basename(file) === mirror.TODO && mirror.enabled(c.libraryDir) ? mirror.lookup(c.libraryDir,file) : null;
      if (!local && !fs.existsSync(file)) continue;
      if (!local && !fs.lstatSync(file).isFile()) throw Error("备份对象异常。");
      const copy = path.join(stage, path.basename(file));
      if (local) fs.writeFileSync(copy, local.content, {flag:"wx",mode:0o600});
      else fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(copy, 0o600);
      files[path.basename(file)] = digest(copy);
    }
    publish(path.join(stage, "manifest.json"), { database: key(c), files });
    fs.renameSync(stage, dest);
    // Delete only known files of our own verified, rotated daily snapshots.
    if (daily)
      for (const stale of old.slice(2)) {
        const folder = path.join(dir, stale);
        const data = read(path.join(folder, "manifest.json"));
        if (data?.database !== key(c)) continue;
        for (const file of [
          "repository.sqlite3",
          "documents.sqlite3",
          "0.待办事项.md",
          path.basename(location(c)),
          "manifest.json",
        ]) {
          const item = path.join(folder, file);
          if (regular(folder, item) && (file === "manifest.json" || digest(item) === data.files[file]))
            fs.unlinkSync(item);
        }
        if (!fs.readdirSync(folder).length) fs.rmdirSync(folder);
      }
    return { backup: name, verified: true };
  } finally {
    fs.rmSync(stage, { force: true, recursive: true });
    release();
  }
}
// Recovery never replaces a live database or its WAL. Export a checked snapshot
// for inspection, then migrate explicitly while clients are idle.
function recoverSnapshot(c, name, dest) {
  if (
    !/^(daily|manual)-[0-9TZ-]+-[a-f0-9-]+$/.test(name) ||
    !path.isAbsolute(dest) ||
    !fs.statSync(path.dirname(dest)).isDirectory()
  )
    throw Error("请提供备份编号与新的绝对路径。");
  const dir = path.join(directory(c), name);
  if (!fs.lstatSync(dir).isDirectory()) throw Error("备份目录异常。");
  const manifest = read(path.join(dir, "manifest.json"));
  if (manifest?.database !== key(c) || !manifest.files?.["repository.sqlite3"]) throw Error("备份归属不符。");
  for (const [file, hash] of Object.entries(manifest.files)) {
    if (
      !["repository.sqlite3", "documents.sqlite3", "0.待办事项.md", path.basename(location(c))].includes(file) ||
      !regular(dir, path.join(dir, file)) ||
      digest(path.join(dir, file)) !== hash
    )
      throw Error("备份校验失败。");
  }
  fs.mkdirSync(dest, { mode: 0o700 });
  for (const [file, hash] of Object.entries(manifest.files)) {
    const copy = path.join(dest, file);
    fs.copyFileSync(path.join(dir, file), copy, fs.constants.COPYFILE_EXCL);
    if (digest(copy) !== hash) throw Error("回读校验失败。");
  }
  return { verified: true, exported: dest, liveReplaced: false };
}
function preview(c, type, id) {
  const db = new DatabaseSync(c.databasePath, { readOnly: true });
  try {
    const table = entity(type);
    const row = db.prepare("SELECT name,updated_at,document_path FROM " + table + " WHERE id=?").get(id);
    if (!row) throw Error("未找到记录。");
    return {
      ...row,
      documents: db
        .prepare("SELECT count(*) n FROM documents WHERE owner_type=? AND owner_id=?")
        .get(type, id).n,
    };
  } finally {
    db.close();
  }
}
function entity(type) {
  if (type === "project") return "projects";
  if (type === "person") return "people";
  throw Error("仅支持 project 或 person。");
}
function verifyHome(c, type, id, file) {
  const dir = path.join(c.libraryDir, type === "project" ? "3.项目库" : "4.人脉库");
  if (
    !path.isAbsolute(file) ||
    !inside(dir, file) ||
    !searchable(c.libraryDir, file) ||
    path.basename(file) !== (type === "project" ? "项目主页.md" : "人物主页.md")
  )
    throw Error("请核对档案主页路径。");
  const front = fs.readFileSync(file, "utf8").split(/^---\s*$/m)[1];
  const matches = [...(front || "").matchAll(/^(project|person)_id:\s*"?([a-zA-Z0-9_-]+)"?\s*$/gm)];
  if (matches.length !== 1 || matches[0][1] !== type || matches[0][2] !== id) throw Error("主页标识不匹配。");
}
function relink(c, db, type, row, target, now) {
  const old = row.document_path,
    from = path.dirname(old),
    to = path.dirname(target);
  if (
    !old ||
    !path.isAbsolute(old) ||
    !inside(c.libraryDir, from) ||
    fs.lstatSync(old, { throwIfNoEntry: false })
  )
    throw Error("原位置仍存在或路径异常，未调整索引。");
  verifyHome(c, type, row.id, target);
  const links = new Map();
  for (const { id, path: file } of db
    .prepare("SELECT id,path FROM documents WHERE owner_type=? AND owner_id=?")
    .all(type, row.id)) {
    if (!inside(from, file)) continue;
    const dest = path.join(to, path.relative(from, file));
    if (!regular(c.libraryDir, dest) || fs.existsSync(file))
      throw Error("附件不完整或有同名副本，未调整索引。");
    db.prepare("UPDATE documents SET path=?,updated_at=? WHERE id=?").run(dest, now, id);
    links.set(file, dest);
  }
  if (type === "person") {
    const docs = JSON.parse(row.interaction_documents_json, (k, v) =>
      k === "path" && links.has(v) ? links.get(v) : v,
    );
    db.prepare("UPDATE people SET interaction_documents_json=? WHERE id=?").run(JSON.stringify(docs), row.id);
  }
  db.prepare(
    "UPDATE " +
      entity(type) +
      " SET document_path=?,updated_at=?" +
      (type === "project" ? ",revision=revision+1" : "") +
      " WHERE id=?",
  ).run(target, now, row.id);
  return { linked: links.size };
}
function mutate(c, action, type, id, expected, target) {
  require("./archive-guard.cjs").assertArchiveAllowed();
  const table = entity(type);
  if (!["remove", "restore", "relink"].includes(action) || !id || !Number.isSafeInteger(Number(expected)))
    throw Error("请提供操作、记录标识和核对时间。");
  const db = new DatabaseSync(c.databasePath);
  const bin = path.join(
    directory(c),
    "removed-" + key({ databasePath: type + ":" + id + ":" + expected }) + ".json",
  );
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
    const row = db.prepare("SELECT * FROM " + table + " WHERE id=?").get(id);
    const now = Math.max(Date.now(), Number(expected) + 1);
    if (
      db
        .prepare("SELECT 1 FROM repository_materializations WHERE entity_type=? AND record_id=?")
        .get(type, id)
    )
      throw Error("请先完成待处理的档案写入。");
    let result;
    if (action === "restore") {
      const data = read(bin);
      if (
        row ||
        !data ||
        data.row?.id !== id ||
        data.row.updated_at !== Number(expected) ||
        !db
          .prepare("SELECT 1 FROM repository_tombstones WHERE entity_type=? AND record_id=? AND deleted_at=?")
          .get(type, id, data.removed)
      )
        throw Error("原记录已变化，未覆盖。");
      verifyHome(c, type, id, data.row.document_path);
      if (type === "project" && data.review && data.review.project_id !== id)
        throw Error("分类信息归属不符。");
      function insert(name, original) {
        const names = db
          .prepare("PRAGMA table_info(" + name + ")")
          .all()
          .map((x) => x.name);
        if (Object.keys(original).length !== names.length || names.some((k) => !Object.hasOwn(original, k)))
          throw Error("备份结构已变化。");
        db.prepare("INSERT INTO " + name + " VALUES (" + names.map(() => "?").join(",") + ")").run(
          ...names.map((k) => original[k]),
        );
      }
      insert(table, {
        ...data.row,
        updated_at: now,
        ...(type === "project" ? { revision: data.row.revision + 1 } : {}),
      });
      for (const doc of data.docs) {
        if (doc.owner_type !== type || doc.owner_id !== id || !regular(c.libraryDir, doc.path))
          throw Error("文档归属或路径已变化。");
        insert("documents", doc);
      }
      if (type === "project" && data.review) insert("classification_reviews", data.review);
      db.prepare("DELETE FROM repository_tombstones WHERE entity_type=? AND record_id=?").run(type, id);
      result = { restored: true };
    } else {
      if (!row || row.updated_at !== Number(expected)) throw Error("记录已变化，请重新核对。");
      if (action === "relink") result = relink(c, db, type, row, target, now);
      else {
        verifyHome(c, type, id, row.document_path);
        const docs = db.prepare("SELECT * FROM documents WHERE owner_type=? AND owner_id=?").all(type, id);
        const review =
          type === "project"
            ? db.prepare("SELECT * FROM classification_reviews WHERE project_id=?").get(id)
            : null;
        if (docs.some((doc) => !regular(c.libraryDir, doc.path)))
          throw Error("文档路径不完整，请先核对原文件。");
        if (
          db.prepare("SELECT 1 FROM repository_tombstones WHERE entity_type=? AND record_id=?").get(type, id)
        )
          throw Error("已有移出记录，请核对归属。");
        publish(bin, { row, docs, review, removed: now });
        db.prepare("INSERT INTO repository_tombstones VALUES (?,?,?,?,?)").run(
          type,
          row.normalized_name,
          id,
          row.document_path,
          now,
        );
        db.prepare("DELETE FROM documents WHERE owner_type=? AND owner_id=?").run(type, id);
        db.prepare("DELETE FROM " + table + " WHERE id=?").run(id);
        result = { removed: true, filesPreserved: true, restoreKey: expected };
      }
    }
    const after = db.prepare("SELECT updated_at FROM " + table + " WHERE id=?").get(id);
    if (action === "remove" ? after : after?.updated_at !== now) throw Error("回读失败。");
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
function run(c, [cmd, ...args]) {
  if (cmd === "recover") return recoverSnapshot(c, ...args);
  verifyWorkspace(c, SCHEMA_VERSION);
  if (cmd === "search") return search(c, args[0], Number(args[1] || 0));
  if (cmd === "backup") return backup(c);
  if (cmd === "duplicates") return duplicates(c, ...args);
  if (cmd === "preview") return preview(c, ...args);
  return mutate(c, cmd, ...args);
}
module.exports = { run, backup };
if (require.main === module) {
  try {
    console.log(JSON.stringify({ ok: true, ...run(local(), process.argv.slice(2)) }));
  } catch (e) {
    console.error(e.message.split("\n")[0]);
    process.exitCode = 1;
  }
}
