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
const { hour, hash, verifyScan, radarWindow } = require("./automations/settings.cjs");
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
const morning = Date.parse("2026-10-15T09:10:00+08:00");
const night = Date.parse("2026-10-16T00:14:00+08:00");
const todo = { id: "t", priority: "P1", title: "约见项目甲", status: "open" };
const event = {
  eventId: "e",
  title: "首批样机交付",
  action: "核实客户验收时间",
  importance: 8,
  confidence: 7,
  publishedAt: morning - hour,
  companies: "项目乙",
  evidenceStatus: "可观察动作",
};
test("only fresh, supported events with a next step; exact tracked names take priority", () => {
  const inputs = {
    now: morning,
    watched: ["项目甲"],
    events: [
      event,
      event,
      { ...event, eventId: "old", publishedAt: morning - 25 * hour },
      { ...event, eventId: "future", publishedAt: morning + 1 },
      { ...event, eventId: "weak", confidence: 5 },
      { ...event, eventId: "rumor", evidenceStatus: "传闻／待核验" },
      { ...event, eventId: "noop", action: "持续关注" },
      { ...event, eventId: "missing", action: "" },
      { ...event, eventId: "related", importance: 6, companies: "项目甲公司" },
      { ...event, eventId: "direct", importance: 6, companies: "项目丙、 项目甲 " },
    ],
  };
  const result = brief(inputs);
  assert.equal(result.batch.length, 2);
  assert.match(result.text, /^跟踪项目.*\n下一步 · 核实客户验收时间\n重点动态/);
  assert.equal(brief({ ...inputs, counts: { news: 3 } }).batch.length, 1);
  assert.equal(brief({ ...inputs, now: night }).text, "");
});
test("both operational notices stay local, including midnight, mixed batches and subsequent checks", (t) => {
  const { task, c, doc } = fixture(t);
  const ledger = new SourcingLedger({ ...c, now: () => now });
  ledger.configure({ settings: { enabled: true, localHour: 0 } });
  const { token, runId } = task(["claim", "sourcing"]);
  task(["fail", "sourcing", token, runId]);
  assert.throws(() => task(["recordings"], { cli: () => ({ items: [{ stage: "generating" }], ok: false }) }));
  const out = [];
  const submit = (e) => {
    out.push(e);
    return { state: "pending" };
  };
  for (const when of [night, night + 24 * hour, night + 33 * hour]) {
    const res = task(["brief"], { now: when, submit, active: true });
    const check = task(["preview"], { now: when, active: true });
    assert.match(check.issues.join(" "), /部分录音待核对.*水下项目部分来源尚未完成/);
    assert.equal(res.issues, undefined);
    assert.equal(res.text, "");
  }
  assert.equal(out.length, 0);
  fs.writeFileSync(doc, renderLedger({ tasks: [todo] }));
  const opts = { now: night + 34 * hour, submit };
  const preview = task(["preview"], opts);
  assert.equal(preview.count, 1);
  assert.equal(out.length, 0);
  assert.equal(task(["brief"], opts).text, preview.text);
  assert.equal(task(["brief"], opts).text, "");
  assert.equal(out.length, 1);
  assert.equal(out[0].text.match(/约见项目甲/g).length, 1);
  assert.doesNotMatch(JSON.stringify(out), /PLAUD|来源|待核对|未完成/);
});
test("new actionable P2 items between briefings, imminent deadlines, and daily dedupe", (t) => {
  const { task, doc } = fixture(t);
  const out = [],
    submit = (msg) => {
      out.push(msg.text);
      return { state: "pending" };
    };
  const opts = { now: morning, submit };
  fs.writeFileSync(doc, renderLedger({ tasks: [todo] }));
  assert.match(task(["brief"], opts).text, /今日工作/);
  const createdAt = new Date(morning + 1000).toISOString();
  const second = {
    ...todo,
    priority: "P2",
    id: "s",
    title: "复核试点客户",
    createdAt,
    suggestedAction: { kind: "review", label: "核实回款", prompt: "私人提示词不可发" },
  };
  const tasks = [
    todo,
    second,
    { ...second, id: "old", title: "过往事项", createdAt: new Date(morning - 26 * hour).toISOString() },
    { ...second, id: "ignored", status: "ignored" },
    { ...second, id: "done", status: "done" },
  ];
  fs.writeFileSync(doc, renderLedger({ tasks }));
  opts.now += hour;
  const msg = task(["brief"], opts);
  assert.match(msg.text, /新待办 · 复核试点客户 · 核实回款/);
  assert.doesNotMatch(msg.text, /约见|私人|过往/);
  assert.equal(task(["brief"], opts).text, "");
  second.dueAt = new Date(night + hour).toISOString();
  fs.writeFileSync(doc, renderLedger({ tasks }));
  assert.match(task(["brief"], { now: night, submit }).text, /优先处理.*截止/);
  assert.equal(task(["brief"], { now: night + 1000, submit }).text, "");
  assert.equal(out.length, 3);
});
test("only unread, verified new records with a concrete next step become leads", () => {
  const url = "https://example.org/team";
  const x = {
    id: "x",
    name: "团队甲",
    kind: "team",
    discoveredAt: morning - 1,
    stage: "archived",
    confidence: "high",
    sources: [{ url }],
    discoveryFit: { basis: "china_team", sourceUrl: url },
    intake: { status: "created" },
    signal: "开放内测",
    nextAction: "核验试用客户列表",
  };
  const candidates = [
    x,
    ...[
      { stage: "excluded" },
      { confidence: "medium" },
      { userState: { readAt: morning } },
      { userState: { disposition: "not_interested" } },
      { intake: { status: "matched" } },
      { discoveryFit: { basis: "unverified" } },
      { nextAction: "待定" },
      { sources: [] },
      { discoveredAt: morning - 25 * hour },
    ].map((extra, i) => ({ ...x, id: String(i), name: "其他" + i, ...extra })),
  ];
  const result = brief({ now: morning, candidates });
  assert.equal(result.batch.length, 1);
  assert.match(result.text, /新入库项目 · 团队甲 · 开放内测\n下一步 · 核验试用客户列表/);
  assert.equal(brief({ now: morning, candidates, seen: { [result.batch[0].key]: morning } }).text, "");
  assert.equal(brief({ now: morning, candidates, counts: { lead: 2 } }).text, "");
  assert.doesNotMatch(
    brief({ now: morning, candidates, tasks: [{ ...todo, source: { displayName: x.name } }] }).text,
    /新入库项目/,
  );
});
test("no hidden prompts or personal contacts, and no truncated item marked as seen", () => {
  const tasks = Array.from({ length: 8 }, (_, i) => ({
    ...todo,
    id: String(i),
    title: "核验第" + i + "项" + "进度".repeat(40),
    summary: "test@example.org 13912345678 /tmp/example/private " + "目标".repeat(30),
    source: { displayName: "示例企业".repeat(8) + i },
    dueAt: new Date(morning + hour).toISOString(),
  }));
  const b = brief({ now: morning, tasks, events: [event] });
  assert.ok(b.text.length <= 800);
  assert.doesNotMatch(b.text, /13912345678|test@example|example\/private/);
  assert.ok(b.remaining > 0);
  assert.equal(b.text, b.batch.map((x) => x.text).join("\n"));
  assert.equal(b.batch[0].key, hash("2026-10-15:daily"));
});
test("bounded daily notifications defer excess work and keep owner messages free of diagnostics", async (t) => {
  const { configure, queueAlert, alertPump, alertStatus } = await import("./wechat-bridge/src/alerts.js");
  const { root, task, doc } = fixture(t);
  const owner = { accountId: "fixture", ownerUserId: "self" };
  configure(root, owner, true);
  const submit = (e) => queueAlert(root, owner, e, morning);
  const opts = { now: morning, submit, active: true };
  const cases = Array.from({ length: 7 }, (_, i) => ({
    ...todo,
    id: String(i),
    priority: "P2",
    title: "约见团队" + i,
    suggestedAction: { label: "核对演示" },
    createdAt: new Date(morning - hour).toISOString(),
  }));
  fs.writeFileSync(doc, renderLedger({ tasks: cases }));
  assert.throws(() =>
    task(["recordings"], {
      cli: () => {
        throw Error("fixture");
      },
    }),
  );
  const first = task(["brief"], opts);
  assert.equal(first.channel, "pending");
  assert.equal(first.text.match(/约见团队/g).length, 5);
  assert.equal(task(["brief"], { ...opts, now: morning + hour }).text, "");
  const sent = [];
  const pump = alertPump(
    root,
    owner,
    () => ({ contextToken: "fixture" }),
    async (req) => sent.push(req),
    () => morning,
  );
  await pump();
  await pump();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].toUserId, "self");
  assert.equal(sent[0].item.text_item.text, first.text);
  assert.doesNotMatch(first.text, /PLAUD|待核对/);
  assert.equal(alertStatus(root, owner).states.accepted, 1);
  assert.match(task(["brief"], { ...opts, now: morning + 24 * hour }).text, /今日工作/);
});
test("a failed enqueue does not mark the brief as delivered", (t) => {
  const { task, doc } = fixture(t);
  fs.writeFileSync(doc, renderLedger({ tasks: [todo] }));
  const request = () => task(["preview"], { now: morning }).text;
  const before = request();
  assert.ok(before);
  assert.throws(
    () =>
      task(["brief"], {
        now: morning,
        submit() {
          throw Error("offline");
        },
      }),
    /offline/,
  );
  assert.equal(request(), before);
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
  const { text, issues } = task(["preview"]);
  assert.doesNotMatch(text, /没有未完成待办|新增线索 0/);
  assert.match(issues.join(" "), /待办文件暂时不可读/);
});

test("Codex warns once per delivery issue, without leaking it into owner alerts or counting it as work", (t) => {
  const { task, doc } = fixture(t);
  const out = [];
  let status = { enabled: true, waiting: 1 };
  const opts = {
    now: morning,
    submit: (event) => {
      out.push(event);
      return { state: "pending" };
    },
    channelStatus: () => status,
  };
  assert.match(task(["preview"], opts).text, /状态/);
  assert.match(task(["brief"], opts).text, /状态/);
  assert.equal(out.length, 0);
  assert.equal(task(["brief"], opts).text, "");
  status = { enabled: true, held: 1 };
  fs.writeFileSync(doc, renderLedger({ tasks: [todo] }));
  const res = task(["brief"], opts);
  assert.match(res.text, /补发提醒/);
  assert.equal(res.channel, "pending");
  assert.equal(res.count, 1);
  assert.equal(out.length, 1);
  assert.match(out[0].text, /今日工作/);
  assert.doesNotMatch(out[0].text, /微信|补发|状态/);
  assert.equal(out[0].expires, Date.parse("2026-10-15T22:00:00+08:00"));
  assert.equal(task(["brief"], opts).text, "");
  assert.equal(task(["brief"], { ...opts, now: night }).text, "");
});
test("legacy Codex dedupe survives an upgrade and is independent of delivery", (t) => {
  const { task, c, doc } = fixture(t);
  fs.writeFileSync(doc, renderLedger({ tasks: [todo] }));
  const statePath = path.join(path.dirname(c.configPath), "standalone", hash(c.databasePath) + ".json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const day = "2026-10-15";
  const [stored] = d.todos(c);
  assert.equal(stored.dueAt, null);
  const keys = [
    hash(day + ":daily"),
    hash("task:" + stored.id),
    hash("due:" + stored.id + ":" + stored.dueAt),
  ];
  fs.writeFileSync(
    statePath,
    JSON.stringify({ seen: Object.fromEntries(keys.map((k) => [k, morning])), watermarks: {} }),
  );
  const opts = {
    now: morning + hour,
    channelStatus: () => ({ waiting: 1 }),
    submit: () => assert.fail("duplicate"),
  };
  assert.match(task(["brief"], opts).text, /会话/);
  assert.equal(task(["brief"], opts).text, "");
  const saved = JSON.parse(fs.readFileSync(statePath));
  assert.ok(keys.every((k) => saved.codexSeen[k] === morning));
});
