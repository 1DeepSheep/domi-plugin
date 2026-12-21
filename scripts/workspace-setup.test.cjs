"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawnSync } = require("node:child_process");
const { promisify } = require("node:util");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");

const gateway = path.join(__dirname, "domi-repo.cjs");
const setup = path.join(__dirname, "setup-library.sh");
const configName = "domi-plugin-config.json";
const databaseName = "domi-repository.sqlite3";

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "domi setup-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH, NODE_NO_WARNINGS: "1" };
  const support = path.join(home, "Library", "Application Support", "domi");
  const legacy = path.join(path.dirname(support), String.fromCodePoint(0x8c46, 0x7c73));
  const root = path.join(home, "Documents", "domi工作区");
  const config = path.join(support, configName);
  const db = path.join(support, databaseName);
  function call(script, ...args) {
    const run = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
    assert.ok(run.stdout, run.stderr);
    const out = JSON.parse(run.stdout);
    assert.equal(run.status, out.ok ? 0 : 1, run.stderr);
    return out;
  }
  return { home, env, support, legacy, root, config, db, call, run: (...args) => call(gateway, ...args) };
}

test("fresh plugin creates the desktop layout and verified SQLite tables without sample records", t => {
  const { run, call, home, config, db, root } = fixture(t);
  assert.equal(run("config", "get").code, "workspace_unconfigured");
  assert.deepEqual(fs.readdirSync(home), []);
  const out = run("setup");
  assert.ok(out.ok && out.configured && out.created);
  assert.equal(out.localRepositoryDir, root);
  assert.equal(out.localDatabasePath, db);
  const cfg = JSON.parse(fs.readFileSync(config));
  assert.equal(cfg.version, 7);
  assert.equal(cfg.storageBackend, "local");
  assert.equal(cfg.plaudConnectionMode, "unconfigured");
  assert.equal(cfg.localDatabasePath, db);
  assert.equal(cfg.localRepositoryDir, root);
  assert.deepEqual(fs.readdirSync(root).sort(), [
    "0.待办事项.md", "1.行业研究", "2.行业动态", "3.项目库", "4.人脉库"
  ]);
  for (const file of [db, config, path.join(root, "0.待办事项.md")]) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  const sql = new DatabaseSync(db, { readOnly: true });
  try {
    assert.equal(sql.prepare("PRAGMA quick_check").get().quick_check, "ok");
    for (const table of ["projects", "people", "documents", "news_events", "custom_taxonomy",
      "classification_reviews", "repository_mutations", "repository_materializations", "document_migrations"]) {
      assert.equal(sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
    }
  } finally { sql.close(); }
  for (const view of ["projects", "people", "news", "industry", "todo"]) {
    const result = call(path.join(__dirname, "views/render.cjs"), view, path.join(home, view + ".html"));
    assert.ok(result.ok);
    assert.equal(result.projects ?? result.rows, 0);
  }
});

test("standalone init supports a selected folder without nesting and reuses data on reinstall", t => {
  const { run, home, config, root } = fixture(t);
  const selected = path.join(home, "资料 归档", "domi工作区");
  fs.mkdirSync(selected, { recursive: true });
  assert.equal(run("init", "--parent", selected).libraryDir, selected);
  assert.equal(fs.existsSync(root), false);
  const todo = path.join(selected, "0.待办事项.md");
  fs.appendFileSync(todo, "\n用户内容");
  const p = run("project", "upsert", "--json", JSON.stringify({ name: "测试企业甲", domain: "AI" }));
  const h = run("person", "upsert", "--json", JSON.stringify({ name: "示例人物乙" }));
  assert.ok(p.ok && h.ok);
  const original = fs.readFileSync(config);
  assert.equal(run("setup").created, false);
  assert.equal(run("setup", "--parent", selected).created, false);
  assert.equal(run("setup", "--parent", home).code, "workspace_conflict");
  assert.deepEqual(fs.readFileSync(config), original);
  assert.equal(fs.readFileSync(todo, "utf8").endsWith("用户内容"), true);
  assert.equal(run("project", "list").total, 1);
  assert.equal(run("person", "list").total, 1);
  assert.ok(fs.existsSync(p.project.documentPath));
  assert.equal(fs.existsSync(path.join(selected, "domi工作区")), false);
});

test("shell entry can use Codex's Node without a system Node and can choose a parent", t => {
  const { env, home } = fixture(t);
  const bin = path.join(home, ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  const tools = path.join(home, "tools");
  fs.mkdirSync(tools);
  fs.symlinkSync("/usr/bin/dirname", path.join(tools, "dirname"));
  const r = spawnSync("/bin/sh", [setup, "--parent", home], { env: { ...env, PATH: tools }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).localRepositoryDir, path.join(home, "domi工作区"));
});

test("concurrent new sessions publish just one complete configuration", async t => {
  const { env, support } = fixture(t);
  const results = await Promise.all(Array.from({ length: 6 }, async () =>
    JSON.parse((await promisify(execFile)(process.execPath, [gateway, "setup"], { env })).stdout)));
  assert.equal(results.filter(r => r.created).length, 1);
  assert.ok(results.every(r => r.configured && r.localDatabasePath === results[0].localDatabasePath));
  assert.equal(fs.readdirSync(support).some(s => s.includes("init")), false);
});

test("setup and init wait for a short exclusive SQLite lock before their first query", async t => {
  const { env, db, run } = fixture(t);
  assert.equal(run("setup").created, true);
  for (const command of ["setup", "init"]) {
    const writer = new DatabaseSync(db);
    writer.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
    const release = setTimeout(() => writer.close(), 350);
    try {
      const result = await promisify(execFile)(process.execPath, [gateway, command], { env, timeout: 8000 });
      assert.equal(JSON.parse(result.stdout).ok, true);
    } finally {
      clearTimeout(release);
      if (writer.isOpen) writer.close();
    }
  }
});

test("old Feishu config is recognized without creating a parallel local database", t => {
  const { run, legacy, config, root } = fixture(t);
  fs.mkdirSync(legacy, { recursive: true });
  const file = path.join(legacy, configName);
  const original = JSON.stringify({ storageBackend: "feishu", localLibraryDir: "legacy" });
  fs.writeFileSync(file, original);
  const result = run("setup");
  assert.equal(result.backend, "feishu");
  assert.equal(result.created, false);
  assert.equal(run("init").code, "legacy_feishu_primary");
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(fs.existsSync(config) || fs.existsSync(root), false);
});

test("missing overrides, corrupt and incomplete configurations never trigger a new library", t => {
  const { env, run, home, config, support, root, db } = fixture(t);
  env.DOMI_CONFIG_PATH = path.join(home, "other.json");
  assert.equal(run("setup").code, "workspace_conflict");
  delete env.DOMI_CONFIG_PATH;
  fs.mkdirSync(support, { recursive: true });
  for (const source of ["{", "{}", JSON.stringify({ localRepositoryDir: root, localDatabasePath: db })]) {
    fs.writeFileSync(config, source);
    assert.equal(run("setup").ok, false);
    assert.equal(fs.readFileSync(config, "utf8"), source);
    assert.equal(fs.existsSync(root) || fs.existsSync(db), false);
  }
});

test("unmatched database, documents and symlinks are never adopted or overwritten", t => {
  const { run, legacy, support, root, config, db, home } = fixture(t);
  for (const file of [path.join(legacy, databaseName), db, path.join(support, "domi.sqlite3"),
    path.join(root, "3.项目库", "原记录.md")]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "原内容");
    assert.equal(run("setup").code, "workspace_conflict");
    assert.equal(fs.readFileSync(file, "utf8"), "原内容");
    assert.equal(fs.existsSync(config), false);
    fs.unlinkSync(file);
  }
  fs.symlinkSync(home, path.join(root, "4.人脉库"));
  assert.equal(run("setup").code, "workspace_conflict");
  assert.equal(fs.existsSync(db), false);
  fs.unlinkSync(path.join(root, "4.人脉库"));
  assert.equal(run("setup").created, true);
});

test("an interrupted publish can be retried without replacing files", t => {
  const { env, home, config, root, db, run } = fixture(t);
  const probe = path.join(home, "simulate-failure.cjs");
  fs.writeFileSync(probe, `
    const fs = require("node:fs");
    const link = fs.linkSync;
    fs.linkSync = (src, dst) => {
      if (dst.endsWith("/domi-plugin-config.json")) throw Object.assign(Error("full"), { code: "ENOSPC" });
      return link(src, dst);
    };
  `);
  const interrupted = spawnSync(process.execPath, ["-r", probe, gateway, "setup"], { env, encoding: "utf8" });
  assert.equal(JSON.parse(interrupted.stdout).code, "ENOSPC");
  assert.equal(fs.existsSync(db) || fs.existsSync(config), false);
  const todo = path.join(root, "0.待办事项.md");
  const before = fs.statSync(todo);
  assert.equal(run("setup").created, true);
  assert.equal(fs.statSync(todo).ino, before.ino);
});

test("a previous local workspace can be reused by legacy path or explicit configuration", t => {
  const { env, legacy, config, root, db, run, home } = fixture(t);
  assert.ok(run("setup").created);
  fs.mkdirSync(legacy, { recursive: true });
  const moved = path.join(legacy, configName);
  fs.renameSync(config, moved);
  for (const override of [false, true]) {
    if (override) {
      env.DOMI_CONFIG_PATH = path.join(home, "custom-config.json");
      fs.renameSync(moved, env.DOMI_CONFIG_PATH);
    }
    const out = run("setup");
    assert.equal(out.created, false);
    assert.equal(out.localDatabasePath, db);
    assert.equal(out.localRepositoryDir, root);
    assert.equal(fs.existsSync(config), false);
  }
});
