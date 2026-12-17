"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict");
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { DomiRepository } = require("./domi-repo.cjs");
const { SourcingLedger } = require("./sourcing-ledger.cjs");
const {
  renderLedger,
  mergeLocalLedger,
  readLocalLedger,
  LOCAL_DOCUMENT_NAME,
} = require("../skills/todo/scripts/todo-ledger.js");
const d = require("./views/data.cjs"),
  { render } = require("./views/render.cjs");
const { run, brief, recover } = require("./automations/run.cjs");
const { hour, verifyScan, radarWindow } = require("./automations/settings.cjs");
const now = new Date(2026, 9, 15, 12, 30).getTime();
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "domi-standalone-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const c = {
    libraryDir: path.join(root, "library"),
    databasePath: path.join(root, "repo.db"),
    configPath: path.join(root, "config.json"),
    materialDir: root,
    backend: "local",
  };
  const repo = new DomiRepository(c);
  repo.upsertProject({
    name: "测试标的",
    domain: "AI",
    rating: "A",
    cities: ["上海"],
    investors: ["示例机构"],
    latestValuationUsd100m: 2,
    notes: "a@example.org",
  });
  repo.upsertPerson({ name: "测试人物", organization: "示例机构", cities: ["北京"] });
  repo.close();
  fs.writeFileSync(c.configPath, "{}");
  const doc = path.join(c.libraryDir, LOCAL_DOCUMENT_NAME);
  fs.writeFileSync(doc, renderLedger({ tasks: [] }));
  const cfg = { domains: ["AI"], sources: [], watermarks: {}, recordings: true, podcasts: [] };
  const task = (args, opts = {}) => run(c, args, { now, active: false, cfg, ...opts });
  return { root, c, cfg, task, doc };
}
test("full fields, read-only connection and safe widget payload", (t) => {
  const { c } = fixture(t);
  const data = d.library(c, true);
  assert.equal(data.tab, 1);
  assert.equal(data.p[0].i, "示例机构");
  assert.equal(data.p[0].city, "上海");
  assert.equal(data.p[0].v, 2);
  assert.equal(data.h[0].b, "示例机构");
  assert.ok(!render(data).includes("a@example.org"));
  assert.throws(() => d.readOnly(c, (r) => r.database.exec("DELETE FROM people")), /readonly/i);
  const input = { rows: [{ n: '</script><script>alert("oops")</script>\n\\next\\\\"' }] };
  const text = render(input);
  assert.ok(!text.includes("</script><script>alert"));
  assert.deepEqual(JSON.parse(text.match(/application\/json"[^>]*>(.*?)<\/script>/s)[1]), input);
});
test("desktop yields no background refresh, local plan can resume", (t) => {
  const { task } = fixture(t);
  assert.deepEqual(task(["plan"], { active: true }).due, []);
  assert.equal(task(["claim", "todo"], { active: true }).claimed, false);
  assert.deepEqual(task(["plan"]).due, ["todo", "recordings", "radar"]);
});
test("daily todo needs an actual readback and never runs twice on success", (t) => {
  const { task, doc } = fixture(t);
  const { token } = task(["claim", "todo"]);
  assert.ok(token);
  assert.equal(task(["claim", "todo"]).claimed, false);
  assert.throws(() => task(["finish", "todo", token]));
  mergeLocalLedger(doc, {
    runId: token,
    expectedLedgerHash: readLocalLedger(doc).ledgerSha256,
    now: new Date(now).toISOString(),
    candidates: [],
  });
  assert.ok(task(["finish", "todo", token]).accepted);
  assert.equal(task(["plan"]).todo, "completed");
  assert.equal(task(["claim", "todo"]).claimed, false);
  assert.ok(task(["claim", "todo"], { now: now + 24 * hour }).claimed);
});
test("abandoned leases expire, stale finishes are rejected, corrupt checkpoint stays intact", (t) => {
  const { task, root } = fixture(t);
  const { token } = task(["claim", "todo"]);
  assert.equal(task(["fail", "todo", token], { now: now + hour }).accepted, false);
  const checkpoint = path.join(root, "todo-daily-schedule.json");
  fs.writeFileSync(checkpoint, "broken");
  assert.throws(() => task(["claim", "todo"]));
  assert.equal(fs.readFileSync(checkpoint, "utf8"), "broken");
});
test("discovery claims share desktop lock and cannot complete without saved coverage", (t) => {
  const { task, c } = fixture(t);
  const ledger = new SourcingLedger({ ...c, now: () => now });
  ledger.configure({ settings: { enabled: true, localHour: 0 } });
  const { token, runId, claimed } = task(["claim", "sourcing"]);
  assert.ok(claimed);
  assert.equal(ledger.begin().started, false);
  assert.throws(() => task(["finish", "sourcing", token, runId]), /回执/);
  assert.equal(task(["fail", "sourcing", token, runId]).status, "failed");
});
function scan(x) {
  return {
    added: 0,
    updated: 0,
    unchanged: 0,
    failed: 0,
    candidates: 0,
    eventIds: [],
    checked_through: x.checked_through,
    discovery_from: x.discovery_from,
    rejected: { duplicate: 0, not_event: 0, unverified: 0, unavailable: 0, out_of_scope: 0 },
    coverage: {
      searched_domains: ["AI"],
      queries_by_domain: { AI: 2 },
      deeptech_checked: true,
      configured_sources_attempted: 0,
      configured_sources_failed: 0,
    },
  };
}
test("radar scope, incomplete coverage, missing events and zero-result checkpoints", (t) => {
  const { task, cfg, root } = fixture(t);
  assert.equal(radarWindow({ ...cfg, domains: [] }, {}, now), null);
  const claim = task(["claim", "radar"]);
  assert.ok(claim.claimed);
  assert.equal(task(["claim", "radar"]).claimed, false);
  const receipt = scan(claim);
  const lease = { ...claim, sourceCount: 0 };
  assert.throws(() => verifyScan(lease, { ...receipt, coverage: {} }));
  assert.throws(
    () => verifyScan(lease, { ...receipt, candidates: 1, added: 1, eventIds: ["missing"] }, () => false),
    /核验/,
  );
  const file = path.join(root, "receipt.json");
  fs.writeFileSync(file, JSON.stringify(receipt));
  assert.throws(() => task(["finish", "radar", "stale", file]));
  assert.ok(task(["finish", "radar", claim.token, file]).accepted);
  assert.ok(!task(["plan"]).due.includes("radar"));
  assert.ok(task(["plan"], { now: now + hour }).due.includes("radar"));
});
test("no PLAUD call on disabled connection, no repeat or submission on failed read", (t) => {
  const { task, cfg } = fixture(t);
  const calls = [];
  const cli = (_, cmd) => {
    calls.push(cmd);
    return { ok: true, items: [{ stage: "generating" }], connected: false };
  };
  assert.ok(task(["recordings"], { cfg: { ...cfg, recordings: false }, cli }).skipped);
  assert.deepEqual(calls, []);
  assert.throws(() => task(["recordings"], { cli }));
  assert.ok(task(["recordings"], { cli }).skipped);
  assert.deepEqual(calls, ["queue", "doctor", "connection"]);
});
test("recover only submitted jobs, never generate", () => {
  const calls = [];
  const result = recover({ configPath: "/example/config" }, (_, cmd) => {
    calls.push(cmd);
    return {
      ok: true,
      connected: true,
      items: [{ stage: "generation_unknown" }],
      results: [{ outcome: "ready" }],
      submitted: 0,
    };
  });
  assert.equal(result.ready, 1);
  assert.deepEqual(calls, ["queue", "doctor", "connection", "recover-pending"]);
});
test("podcast requires opted-in source and verified archive", (t) => {
  const { task, cfg, doc } = fixture(t);
  cfg.podcasts = [{ id: "p", sourceId: "s", status: "transcript_ready", transcriptPath: doc }];
  assert.equal(task(["claim", "podcasts"]).claimed, false);
  cfg.sources = [{ id: "s", autoProcess: true }];
  const { token } = task(["claim", "podcasts"]);
  assert.ok(token);
  assert.throws(() => task(["finish", "podcasts", token, "missing"]));
  assert.ok(task(["fail", "podcasts", token]).accepted);
});
test("only timely, supported alerts and imminent tasks", () => {
  const event = { title: "已核实", confidence: 8, importance: 9, publishedAt: now - 1000, eventId: "1" };
  const items = brief({
    now,
    seen: {},
    events: [
      event,
      { ...event, publishedAt: now - 48 * hour },
      { ...event, confidence: 2 },
      { ...event, evidenceStatus: "传闻" },
    ],
    tasks: [{ priority: "P1", id: "t", title: "回访" }],
    candidates: [],
  });
  assert.equal(items.length, 3);
});
test("preview is non-consuming and daily briefing is idempotent", (t) => {
  const { task } = fixture(t);
  const out = [];
  const submit = (e) => {
    out.push(e);
    return { state: "disabled" };
  };
  assert.ok(task(["preview"]).count);
  assert.ok(task(["brief"], { submit }).text);
  assert.equal(task(["brief"], { submit }).text, "");
  assert.equal(out.length, 1);
});
test("WeChat requires current owner consent, deduplicates, never replays uncertain sends", async (t) => {
  const { configure, queueAlert, alertPump, alertStatus } = await import("./wechat-bridge/src/alerts.js");
  const { root } = fixture(t),
    c = { accountId: "a", ownerUserId: "owner" },
    event = { key: "notice", text: "hello", toUserId: "other" };
  assert.equal(queueAlert(root, c, event).state, "disabled");
  configure(root, c, true);
  assert.equal(queueAlert(root, { ...c, accountId: "new" }, event).state, "disabled");
  queueAlert(root, c, event);
  assert.ok(queueAlert(root, c, event).duplicate);
  const sent = [],
    pump = alertPump(
      root,
      c,
      () => ({ contextToken: "test" }),
      async (x) => {
        sent.push(x);
        throw Error("timeout");
      },
    );
  await Promise.all([pump(), pump()]);
  await pump();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].toUserId, "owner");
  assert.deepEqual(sent[0].retryDelaysMs, []);
  assert.equal(alertStatus(root, c).states.unconfirmed, 1);
  queueAlert(root, c, { key: "2", text: "blocked" });
  configure(root, c, false);
  configure(root, c, true);
  await pump();
  assert.equal(sent.length, 1);
  queueAlert(root, c, { key: "3", text: "accepted" });
  await alertPump(
    root,
    c,
    () => ({ contextToken: "test" }),
    async (x) => sent.push(x),
  )();
  assert.equal(alertStatus(root, c).states.accepted, 1);
});
test("podcast archive verifies actual canonical document, transcript and evidence hashes", (t) => {
  const { c, cfg, task } = fixture(t);
  function write(name, text) {
    const file = path.join(c.libraryDir, name);
    fs.writeFileSync(file, typeof text === "string" ? text : JSON.stringify(text));
    return {
      path: file,
      sha256: require("node:crypto").createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
    };
  }
  const transcript = write("transcript.md", "发言内容");
  cfg.podcasts = [
    { id: "episode", sourceId: "s", status: "transcript_ready", transcriptPath: transcript.path },
  ];
  cfg.sources = [{ id: "s", autoProcess: true }];
  const { token, workflowRunId, canonicalDocumentId } = task(["claim", "podcasts"]);
  const notes = write("notes.md", "交流讨论");
  const evidenceIndex = write("evidence.json", {
    schema: "asr.evidence-index.v1",
    workflowRunId,
    transcript,
    sources: [{ sourceId: "s1", ...transcript }],
    claims: [{ statement: "讨论", sourceRefs: [{ sourceId: "s1", lines: [1, 1] }] }],
  });
  const keys = [
    "transcript_traceability",
    "entity_verification",
    "number_audit",
    "completeness",
    "attribution",
    "markdown_rendering",
    "source_manifest",
    "education",
    "career_model_work",
    "material_verification",
    "pending_items",
  ];
  const qaReceipt = write("qa.json", {
    schema: "asr.qa-receipt.v1",
    workflowRunId,
    overall: "passed",
    checks: Object.fromEntries(keys.map((k) => [k, "passed"])),
    notes,
    evidenceIndex,
  });
  const storage = write("storage.json", {
    schema: "domi.storage-receipt.v1",
    backend: "local",
    status: "managed",
    recordVerified: true,
    documentVerified: true,
    filesVerified: true,
    verifiedAt: now,
    workflowRunId,
    executionRunId: token,
    canonicalDocumentId,
    artifacts: [notes],
    documentPath: notes.path,
    entityType: "industry",
    industryId: "AI",
    quality: { schema: "domi.podcast-quality.v1", notes, transcript, evidenceIndex, qaReceipt },
  });
  const args = ["finish", "podcasts", token, storage.path];
  assert.throws(() => task(args), /索引/);
  const repo = new DomiRepository(c);
  repo.database
    .prepare("INSERT INTO documents VALUES (?,?,?,?,?,?,?,?)")
    .run(canonicalDocumentId, "industry", "AI", "notes", "test", notes.path, now, now);
  repo.close();
  fs.appendFileSync(transcript.path, "changed");
  assert.throws(() => task(args), /变化/);
  write("transcript.md", "发言内容");
  assert.ok(task(args).accepted);
  assert.equal(task(["claim", "podcasts"]).claimed, false);
});
test("WeChat does not send after expiry or before owner context is available", async (t) => {
  const { configure, queueAlert, alertPump, alertStatus } = await import("./wechat-bridge/src/alerts.js");
  const { root } = fixture(t),
    c = { accountId: "a", ownerUserId: "owner" },
    event = { key: "notice", text: "hello" };
  configure(root, c, true);
  queueAlert(root, c, event, now);
  const sent = [];
  await alertPump(
    root,
    c,
    () => null,
    async (x) => sent.push(x),
    () => now,
  )();
  assert.equal(alertStatus(root, c).states.pending, 1);
  await alertPump(
    root,
    c,
    () => ({ contextToken: "test" }),
    async (x) => sent.push(x),
    () => now + 13 * hour,
  )();
  assert.equal(alertStatus(root, c).states.expired, 1);
  assert.equal(sent.length, 0);
});
test("sourcing can commit verified coverage and suppress a duplicate claim", (t) => {
  const { task, c } = fixture(t);
  const ledger = new SourcingLedger({ ...c, now: () => now });
  ledger.configure({ settings: { enabled: true, localHour: 0 } });
  const { token, runId } = task(["claim", "sourcing"]);
  ledger.merge({
    runId,
    leaseToken: token,
    candidates: [],
    sources: [{ name: "Source", type: "lab", url: "https://example.org/lab", status: "checked" }],
    completed: true,
    coverage: { checked: 1, failed: 0, pending: 0 },
  });
  assert.equal(task(["finish", "sourcing", token, runId]).status, "idle");
  assert.ok(!task(["claim", "sourcing"]).claimed);
});
test("an unreadable optional ledger does not stop radar or imply zero tasks", (t) => {
  const { task, c, doc } = fixture(t);
  fs.mkdirSync(path.join(c.libraryDir, ".domi"), { recursive: true });
  fs.writeFileSync(path.join(c.libraryDir, ".domi/sourcing-ledger.json"), "broken");
  fs.writeFileSync(doc, "not a valid ledger");
  const plan = task(["plan"]);
  assert.ok(plan.due.includes("radar"));
  assert.ok(plan.issues.length);
  const { text } = task(["preview"]);
  assert.doesNotMatch(text, /没有未完成待办|新增线索 0/);
  assert.match(text, /无法读取/);
});
