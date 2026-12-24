"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { acquireProcessLock } = require("./process-lock.cjs");

const WORKSPACE = "domi工作区";
const DATABASE = "domi-repository.sqlite3";
const LOCAL_TODO_DOCUMENT_NAME = "0.待办事项.md";
const LOCAL_TODO_DOCUMENT_CONTENT = `# 待办事项

> 本文档用于 domi 本地待办事项维护。初始化和升级不会覆盖已有内容。

## 关键节点

## 新入库约见

## 人脉跟进

## 项目跟踪

<pre lang="json" caption="domi-task-board-v1"><code>{
  "schemaVersion": 1,
  "updatedAt": "1970-01-01T00:00:00.000Z",
  "tasks": []
}</code></pre>
`;
const LOCAL_LIBRARY_DIRECTORIES = Object.freeze([
  "1.行业研究",
  "2.行业动态",
  "3.项目库",
  "4.人脉库"
]);

function ensureLocalWorkspace(libraryDir) {
  const mirror = require("./local-mirror.cjs");
  const file = path.join(libraryDir, LOCAL_TODO_DOCUMENT_NAME);
  if (mirror.enabled(libraryDir) && mirror.lookup(libraryDir,file)) return file;
  fs.mkdirSync(libraryDir, { recursive: true });
  const todoDocumentPath = path.join(libraryDir, LOCAL_TODO_DOCUMENT_NAME);
  try {
    fs.writeFileSync(todoDocumentPath, LOCAL_TODO_DOCUMENT_CONTENT, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600
    });
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const stat = fs.lstatSync(todoDocumentPath);
    if (!stat.isFile()) {
      throw new Error(`${LOCAL_TODO_DOCUMENT_NAME} 已存在，但不是普通文件。`);
    }
  }
  for (const directory of LOCAL_LIBRARY_DIRECTORIES) {
    fs.mkdirSync(path.join(libraryDir, directory), { recursive: true });
  }
  return todoDocumentPath;
}

function configPaths(homeDir = os.homedir()) {
  const applicationSupport = path.join(homeDir, "Library", "Application Support");
  const current = path.join(applicationSupport, "domi", "domi-plugin-config.json");
  const legacy = path.join(
    applicationSupport,
    String.fromCodePoint(0x8c46, 0x7c73),
    "domi-plugin-config.json"
  );
  return { current, legacy };
}

function defaultConfigPath(homeDir = os.homedir(), exists = fs.existsSync) {
  const { current, legacy } = configPaths(homeDir);
  return !exists(current) && exists(legacy) ? legacy : current;
}

function conflict(message) {
  throw Object.assign(new Error(message), { code: "workspace_conflict" });
}

function stat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

// Only an empty scaffold from an interrupted setup is safe to resume.
// Never pair existing documents with a new empty index.
function checkEmptyRoot(root) {
  const existing = stat(root);
  if (!existing) return;
  if (!existing.isDirectory()) conflict("工作区路径已被占用，请选择其他保存位置。");
  for (const name of fs.readdirSync(root)) {
    const file = path.join(root, name);
    const entry = fs.lstatSync(file);
    if (name === ".DS_Store" && entry.isFile()) continue;
    if (name === LOCAL_TODO_DOCUMENT_NAME && entry.isFile()
        && entry.size === Buffer.byteLength(LOCAL_TODO_DOCUMENT_CONTENT)
        && fs.readFileSync(file, "utf8") === LOCAL_TODO_DOCUMENT_CONTENT) continue;
    if (LOCAL_LIBRARY_DIRECTORIES.includes(name) && entry.isDirectory() && !fs.readdirSync(file).length) continue;
    conflict("发现已有工作区内容，但缺少对应配置。请先核对原资料库的位置，未创建空库。");
  }
}

function verifyWorkspace({ libraryDir, databasePath }, expectedVersion) {
  const mirror = require("./local-mirror.cjs");
  const seeded = mirror.enabled(libraryDir) && mirror.lookup(libraryDir,path.join(libraryDir,LOCAL_TODO_DOCUMENT_NAME));
  if (!path.isAbsolute(libraryDir) || !path.isAbsolute(databasePath)
      || !stat(databasePath)?.isFile() || (!seeded && (!stat(path.join(libraryDir, LOCAL_TODO_DOCUMENT_NAME))?.isFile()
      || !LOCAL_LIBRARY_DIRECTORIES.every(name => stat(path.join(libraryDir, name))?.isDirectory())))) {
    conflict("资料库配置或文件不完整，请核对原工作区和数据库是否可访问。未切换资料库。");
  }
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    // The first WAL reader can briefly hold the recovery lock after publication.
    db.exec("PRAGMA busy_timeout = 5000");
    const schema = db.prepare("SELECT value FROM repository_meta WHERE key = 'schema_version'").get();
    if (Number(schema?.value) !== expectedVersion) conflict("资料库版本与当前插件不匹配，请核对插件和资料库版本。");
    for (const table of ["projects", "people", "news_events", "documents"]) {
      db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get();
    }
  } finally {
    db.close();
  }
}

function setupLock(file) {
  const until = Date.now() + 5000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try { return acquireProcessLock(file); }
    catch (error) {
      if (error.code !== "EEXIST" || Date.now() >= until) throw error;
      Atomics.wait(wait, 0, 0, 40);
    }
  }
}

function workspaceRoot(parent) {
  const selected = path.resolve(parent || path.join(os.homedir(), "Documents"));
  return path.basename(selected) === WORKSPACE ? selected : path.join(selected, WORKSPACE);
}

function prepareWorkspace({ configPath, parent, DomiRepository, schemaVersion }) {
  const { current, legacy } = configPaths();
  if (stat(configPath)) return false;
  if (configPath !== current || stat(legacy)) {
    conflict("指定的配置不存在或检测到旧配置，请核对原资料库位置。未创建新库。");
  }
  const support = path.dirname(current);
  const databasePath = path.join(support, DATABASE);
  const libraryDir = workspaceRoot(parent);
  if (parent && !fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
    conflict("请选择一个已存在的上级文件夹。");
  }
  if (parent && path.resolve(parent) !== libraryDir && [LOCAL_TODO_DOCUMENT_NAME, ...LOCAL_LIBRARY_DIRECTORIES]
      .some(name => stat(path.join(parent, name)))) {
    conflict("所选文件夹可能已是资料库，请先核对原配置。未嵌套创建工作区。");
  }
  const release = setupLock(current + ".init.lock");
  try {
    if (stat(current)) return false;
    for (const dir of [support, path.dirname(legacy)]) {
      if (stat(legacy) || [DATABASE, DATABASE + "-wal", DATABASE + "-shm", "domi.sqlite3"]
          .some(name => stat(path.join(dir, name)))) {
        conflict("检测到旧资料库或工作台数据，缺少对应配置。请核对原配置，未新建或覆盖资料库。");
      }
    }
    checkEmptyRoot(libraryDir);
    const stage = fs.mkdtempSync(path.join(support, ".domi-init-"));
    try {
      const stagedDB = path.join(stage, DATABASE);
      const stagedConfig = path.join(stage, "config.json");
      const config = {
        version: 7, storageBackend: "local", localRepositoryDir: libraryDir, localDatabasePath: databasePath,
        localLibraryDir: "", oneDriveProjectDir: "", plaudConnectionMode: "unconfigured", plaudBrowser: "chrome"
      };
      fs.writeFileSync(stagedConfig, JSON.stringify(config, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      fs.mkdirSync(libraryDir, { recursive: true, mode: 0o700 });
      const repo = new DomiRepository({ libraryDir, databasePath: stagedDB });
      repo.close();
      fs.chmodSync(stagedDB, 0o600);
      verifyWorkspace({ libraryDir, databasePath: stagedDB }, schemaVersion);
      checkEmptyRoot(libraryDir);
      // Publish complete files on the same volume without replacing a
      // configuration or database created concurrently by the desktop app.
      if (stat(current) || stat(legacy)) conflict("资料库配置已变化，请重新检查。");
      fs.linkSync(stagedDB, databasePath);
      try {
        fs.linkSync(stagedConfig, current);
      } catch (error) {
        // Roll back only the new, still-unclaimed link. Never remove a
        // database if another client has opened it or published settings.
        const staged = stat(stagedDB);
        const published = stat(databasePath);
        if (!stat(current) && !stat(legacy) && !stat(databasePath + "-wal") && !stat(databasePath + "-shm")
            && staged.dev === published?.dev && staged.ino === published.ino) fs.unlinkSync(databasePath);
        throw error;
      }
      return true;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  } finally {
    release();
  }
}

module.exports = {
  defaultConfigPath, ensureLocalWorkspace, LOCAL_TODO_DOCUMENT_NAME, prepareWorkspace, verifyWorkspace, workspaceRoot
};
