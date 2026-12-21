"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"),
  os = require("node:os"),
  p = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { DomiRepository } = require("./domi-repo.cjs");
const { settings } = require("./automations/settings.cjs");
const { run } = require("./automations/run.cjs");
const { location } = require("./automations/preferences.cjs");
const { verifyWrite } = require("./standalone.cjs");
const care = require("./library-care.cjs");
const source = { id: "src_demo", kind: "rss", url: "https://example.org/feed", name: "示例", enabled: true };
function fixture(t) {
  const root = fs.mkdtempSync(p.join(os.tmpdir(), "domi-only-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c = {
    configPath: p.join(root, "config.json"),
    libraryDir: p.join(root, "library"),
    databasePath: p.join(root, "repo.db"),
    backend: "local",
  };
  fs.writeFileSync(
    c.configPath,
    JSON.stringify({ localDatabasePath: c.databasePath, plaudConnectionMode: "unconfigured" }),
  );
  const r = new DomiRepository(c);
  const project = r.upsertProject({ name: "示例项目", domain: "AI" }).project;
  const person = r.upsertPerson({ name: "示例人物", organization: "样本机构" }).person;
  const doc = r.createDocument({
    ownerType: "project",
    ownerId: project.id,
    title: "样本",
    kind: "研究",
    content: "# 内部示例\nABC 特殊信息",
  }).document;
  r.close();
  return { c, root, project, person, doc };
}
test("fresh profile does not grant permissions, standalone sources and domains work without desktop", (t) => {
  const { c, root } = fixture(t);
  const before = fs.readFileSync(c.configPath);
  const first = settings(c, {});
  assert.equal(first.initialized, true);
  assert.equal(first.recordings, false);
  assert.deepEqual(first.domains, []);
  assert.equal(first.suggestedDomains.length, 5);
  fs.mkdirSync(p.join(root, "investment-radar"));
  fs.writeFileSync(
    p.join(root, "investment-radar/sources.json"),
    JSON.stringify({ version: 1, sources: [source] }),
  );
  const updated = settings(c, { domains: ["AI", "AI", "消费"] });
  assert.equal(updated.sources.length, 1);
  assert.deepEqual(updated.domains, ["AI", "消费"]);
  assert.equal(run(c, ["plan"], { active: false }).due.includes("radar"), true);
  assert.equal(run(c, ["claim", "radar"], { active: true }).claimed, false);
  const next = run(c, ["claim", "radar"], { active: false });
  assert.equal(next.claimed, true);
  assert.equal(next.sources[0].id, source.id);
  assert.equal(run(c, ["claim", "radar"], { active: false }).claimed, false);
  assert.equal(fs.existsSync(p.join(root, "domi.sqlite3")), false);
  assert.deepEqual(fs.readFileSync(c.configPath), before);
  assert.equal(fs.statSync(location(c)).mode & 0o777, 0o600);
});
test("domain, private URL, duplicated source, and unrelated permission edits fail without changing the profile", (t) => {
  const { c } = fixture(t);
  settings(c, { domains: ["AI"] });
  const before = fs.readFileSync(location(c));
  for (const x of [
    { domains: ["unsupported"] },
    { sources: [source, source] },
    { sources: [{ ...source, url: "file:///x" }] },
    { sources: [{ ...source, url: "http://localhost/x" }] },
    { enabled: true },
    { wechat: true },
  ])
    assert.throws(() => settings(c, x));
  assert.deepEqual(before, fs.readFileSync(location(c)));
});
test("existing desktop scope survives a desktop-free run; no copied upload permission", (t) => {
  const { c, root } = fixture(t);
  const file = p.join(root, "domi.sqlite3");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE app_settings(key TEXT, value TEXT); CREATE TABLE domi_cache(key TEXT,value TEXT)");
  const put = db.prepare("INSERT INTO app_settings VALUES (?,?)");
  put.run(
    "runtime",
    JSON.stringify({
      localDatabasePath: c.databasePath,
      radarFollowedDomains: ["AI"],
      secret: "do-not-copy",
    }),
  );
  put.run("radar-sources-v1", JSON.stringify({ sources: [{ ...source, autoProcess: true }] }));
  db.close();
  assert.deepEqual(settings(c, {}).domains, ["AI"]);
  fs.renameSync(file, file + ".saved");
  const standalone = settings(c);
  assert.deepEqual(standalone.domains, ["AI"]);
  assert.equal(standalone.sources[0].autoProcess, false);
  assert.ok(!fs.readFileSync(location(c), "utf8").includes("do-not-copy"));
  assert.equal(settings(c, { radar: false }).domains.length, 0);
  assert.equal(settings(c, { radar: true }).domains.length, 1);
});
test("probe rolls back, indexed full-text search ignores links and matches content", (t) => {
  const { c, doc, root } = fixture(t);
  verifyWrite(c);
  const found = care.run(c, ["search", "abc 特殊"]);
  assert.equal(found.hits[0].line, 2);
  assert.equal(found.hits[0].file, doc.path);
  fs.renameSync(doc.path, p.join(root, "external.md"));
  fs.symlinkSync(p.join(root, "external.md"), doc.path);
  assert.equal(care.run(c, ["search", "abc 特殊"]).hits.length, 0);
});
test("snapshot is valid, daily rotation skips duplicate work", (t) => {
  const { c } = fixture(t);
  assert.equal(care.backup(c, true).verified, true);
  assert.equal(care.backup(c, true).skipped, true);
});
for (const type of ["project", "person"])
  test("reversible " + type + " removal requires matching revision and keeps originals", (t) => {
    const f = fixture(t),
      { c } = f,
      { id, documentPath } = f[type];
    const before = care.run(c, ["preview", type, id]);
    assert.throws(() => care.run(c, ["remove", type, id, 0]));
    const { restoreKey } = care.run(c, ["remove", type, id, before.updated_at]);
    assert.ok(fs.existsSync(documentPath));
    assert.throws(() => care.run(c, ["preview", type, id]));
    assert.ok(care.run(c, ["restore", type, id, restoreKey]).restored);
    assert.throws(() => care.run(c, ["restore", type, id, restoreKey]));
    assert.equal(care.run(c, ["preview", type, id]).documents, before.documents);
  });
test("repair a moved project by ID and verify every document path", (t) => {
  const { c, project, doc } = fixture(t);
  const before = care.run(c, ["preview", "project", project.id]);
  const dir = p.dirname(project.documentPath),
    dest = dir + "-moved",
    home = p.join(dest, p.basename(project.documentPath));
  fs.renameSync(dir, dest);
  const bytes = fs.readFileSync(home, "utf8");
  fs.writeFileSync(home, bytes.replaceAll(project.id, "unrelated"));
  const move = () => care.run(c, ["relink", "project", project.id, before.updated_at, home]);
  assert.throws(move);
  fs.writeFileSync(home, bytes);
  assert.ok(move().linked >= 1);
  assert.equal(care.run(c, ["search", "特殊"]).hits[0].file, doc.path.replace(dir, dest));
});
test("new recording baseline, no duplicates, no write calls, opt-in only", (t) => {
  const { c } = fixture(t);
  let ids = ["a"],
    calls = [];
  const cli = (_, cmd) => {
    calls.push(cmd);
    if (cmd === "queue") return { items: [] };
    if (cmd === "doctor") return { ok: true };
    if (cmd === "connection") return { connected: true, accountFingerprint: "account" };
    if (cmd === "recent") return { ok: true, items: ids.map((fileId) => ({ fileId })) };
    throw Error("unexpected operation");
  };
  let now = Date.now();
  const cfg = { ...settings(c), recordings: true };
  const tick = () => run(c, ["recordings"], { cfg, cli, active: false, now: (now += 3600000) });
  tick();
  assert.deepEqual(calls, ["queue"]);
  cfg.discover = true;
  assert.equal(tick().baseline, true);
  ids.unshift("b");
  assert.equal(tick().newRecordings, 1);
  assert.equal(tick().newRecordings, 0);
  const alert = (cmd) =>
    run(c, [cmd], {
      cfg,
      active: false,
      now,
      submit: () => {
        throw Error("unexpected outbound");
      },
    });
  assert.match(alert("preview").text, /1 条新录音/);
  assert.match(alert("brief").text, /1 条新录音/);
  assert.equal(alert("brief").text, "");
  cfg.recordings = false;
  assert.equal(tick().skipped, true);
});
test("background snapshot obeys the switch, workbench guard and daily limit", (t) => {
  const { c } = fixture(t);
  assert.equal(run(c, ["backup"], { active: false }).skipped, true);
  settings(c, { backup: true });
  assert.equal(run(c, ["backup"], { active: true }).claimed, false);
  assert.ok(run(c, ["backup"], { active: false }).verified);
  assert.equal(run(c, ["backup"], { active: false }).skipped, true);
});
test("PLAUD rename handles ambiguous replies without re-submitting or accepting stale titles", async () => {
  const { rename } = require("../skills/plaud/scripts/rename.cjs");
  let count = 0,
    name = "A";
  const file_id = "test_record_0001";
  const client = {
    recordingListPath: "/file-app/v4/recordings/all",
    api: async (_, req) => {
      if (req) {
        count++;
        assert.equal(req.data.origin_version, 5);
        name = req.data.name;
        throw Error("timeout");
      }
      return {
        status: 200,
        body: { status: 0, data: { meta: { file_id }, node: { name, node_id: "one", version_ms: 5 } } },
      };
    },
  };
  await assert.rejects(rename(client, file_id, "stale", "B"));
  assert.equal((await rename(client, file_id, "A", "B")).changed, true);
  assert.equal((await rename(client, file_id, "A", "B")).changed, false);
  assert.equal(count, 1);
  await assert.rejects(
    rename(
      {
        getFileDetail: async () => ({ file_id, file_name: "A" }),
        api: async () => ({ status: 200, body: { status: -1 } }),
      },
      file_id,
      "A",
      "C",
    ),
    /未确认/,
  );
});
test("restore exports a verified snapshot without overwriting or switching repositories", (t) => {
  const { c, root } = fixture(t);
  const { backup } = care.backup(c);
  const dest = p.join(root, "export");
  const before = fs.statSync(c.databasePath);
  assert.equal(care.run(c, ["recover", backup, dest]).liveReplaced, false);
  assert.equal(before.ino, fs.statSync(c.databasePath).ino);
  assert.throws(() => care.run(c, ["recover", backup, dest]));
  const copy = new DatabaseSync(p.join(dest, "repository.sqlite3"), { readOnly: true });
  try {
    assert.equal(copy.prepare("select count(*) n from projects").get().n, 1);
  } finally {
    copy.close();
  }
});
test("missing or bad signature cannot authorize an update", () => {
  const { metadata } = require("./plugin-update.cjs");
  assert.throws(() => metadata(Buffer.from("{}"), Buffer.alloc(64), "invalid"), /签名/);
});
test("checkpoints stay unchanged on mid-scan scope changes", (t) => {
  const { c } = fixture(t);
  settings(c, { domains: ["AI"] });
  const claim = run(c, ["claim", "radar"], { active: false });
  settings(c, { domains: ["消费"] });
  assert.throws(() => run(c, ["finish", "radar", claim.token, "missing"], { active: false }), /已变化/);
  assert.equal(run(c, ["fail", "radar", claim.token], { active: false }).success, false);
});
test("unreadable optional runtime does not disable existing standalone scope", (t) => {
  const { root, c } = fixture(t);
  settings(c, { domains: ["AI"] });
  fs.writeFileSync(p.join(root, "domi.sqlite3"), "not a sqlite file");
  assert.equal(settings(c).unavailable, true);
  assert.deepEqual(settings(c).domains, ["AI"]);
  assert.deepEqual(settings(c).podcasts, []);
});
test("per-entity content comparison never removes either indexed document", (t) => {
  const { c, project, doc } = fixture(t);
  const repo = new DomiRepository(c);
  const other = repo.createDocument({
    ownerType: "project",
    ownerId: project.id,
    kind: "研究",
    title: "另一份",
    content: fs.readFileSync(doc.path, "utf8"),
  }).document;
  repo.close();
  const result = care.run(c, ["duplicates", "project", project.id]);
  assert.ok(result.identical.some((g) => g.includes(doc.path) && g.includes(other.path)));
  assert.ok(fs.existsSync(doc.path) && fs.existsSync(other.path));
});
