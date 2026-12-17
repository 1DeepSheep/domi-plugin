"use strict";
// Called by Codex on a local schedule. One invocation never owns a daemon.
const fs = require("node:fs"),
  path = require("node:path"),
  { randomUUID } = require("node:crypto");
const db = require("../views/data.cjs");
const {
  hour,
  hash,
  identity,
  workbench,
  settings,
  radarWindow,
  radarPeople,
  verifyScan,
} = require("./settings.cjs");
const { TodoDailyScheduler } = require("./todo-daily-scheduler.cjs");
const { acquireProcessLock } = require("../process-lock.cjs");
const { SourcingLedger } = require("../sourcing-ledger.cjs");
const { LOCAL_DOCUMENT_NAME, readRunReceipt } = require("../../skills/todo/scripts/todo-ledger.js");

const podcast = require("./podcast.cjs");
const generation = new Set([
  "generation_submitting",
  "generation_unknown",
  "generating",
  "generation_failed",
  "generation_timeout",
  "download_failed",
  "failed",
  "uploaded",
]);
const clip = (s) => db.clean(s).replace(/\s+/g, " ").slice(0, 78);
function brief({ tasks, events, candidates, now, seen, issues = [], watched = [] }) {
  const day = db.time(now).slice(0, 10),
    items = [];
  const push = (key, text) => {
    if (!seen[hash(key)]) items.push({ key: hash(key), text });
  };
  const important = events.filter(
    (e) =>
      e.publishedAt <= now &&
      e.publishedAt > now - 24 * hour &&
      e.confidence >= 6 &&
      !/传闻|未核|待核/.test(e.evidenceStatus) &&
      (e.importance >= 9 ||
        watched.some(
          (n) =>
            n.length >= 2 &&
            String(e.companies)
              .split(/[、,，;；\n]/)
              .includes(n),
        )),
  );
  for (const t of (tasks || []).filter(
    (t) => t.priority === "P1" && (!t.dueAt || Date.parse(t.dueAt) <= now + 24 * hour),
  )) {
    push("due:" + t.id + ":" + t.dueAt, "优先处理 · " + clip(t.title));
  }
  for (const e of important) push("event:" + e.eventId, "重点动态 · " + clip(e.title));
  for (const msg of issues) push(day + ":issue:" + msg, clip(msg));
  if (db.time(now).slice(11, 13) >= "09") {
    const recent = candidates?.filter((x) => x.discoveredAt > now - 24 * hour && x.stage !== "excluded");
    const lines = tasks
      ?.slice(0, 3)
      .map(
        (t, i) => i + 1 + ". " + clip(t.title) + (t.dueAt ? " · 截止 " + db.time(t.dueAt).slice(0, 10) : ""),
      );
    push(
      day + ":daily",
      [
        "domi 今日工作 · " + day,
        lines ? lines.join("\n") || "当前没有未完成待办" : "待办暂时无法读取",
        (recent ? "近 24 小时新增线索 " + recent.length + " 条，" : "") +
          "重点动态 " +
          important.length +
          " 条",
      ].join("\n"),
    );
  }
  return items;
}
function recover(c, cli = db.plaud) {
  const q = cli(c, "queue");
  if (!q.items.some((x) => generation.has(x.stage))) return { ready: 0, submitted: 0, checked: 0 };
  if (!cli(c, "doctor").ok || !cli(c, "connection").connected) throw Error("录音登录或连接需核对。");
  const r = cli(c, "recover-pending", [
    20,
    path.join(path.dirname(c.configPath), "standalone", "transcripts"),
    25,
    3,
  ]);
  if (r.submitted !== 0 || !Array.isArray(r.results) || r.discovery?.error) throw Error("恢复回执不完整。");
  const ready = r.results.filter((x) => x.outcome === "ready" || x.status === "ready").length;
  return {
    ready,
    submitted: 0,
    checked: r.results.length,
    needsAttention: r.results.some((x) => x.errorCode && x.errorCode !== "PLAUD_TRANSCRIPT_PENDING"),
  };
}
function save(file, state) {
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}
function run(c, args, { now = Date.now(), active = workbench(), cfg = settings(c), submit, cli } = {}) {
  const [cmd = "plan", job, token, file] = args,
    repositoryIdentity = cfg.schedulerIdentity || identity(c);
  const dir = path.join(path.dirname(c.configPath), "standalone");
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  const release = acquireProcessLock(path.join(dir, "jobs.lock"));
  try {
    const statePath = path.join(dir, hash(c.databasePath) + ".json");
    const state = fs.existsSync(statePath)
      ? JSON.parse(fs.readFileSync(statePath, "utf8"))
      : { seen: {}, watermarks: {} };
    const write = () => save(statePath, state);
    const scheduler = new TodoDailyScheduler({
      filePath: path.join(path.dirname(c.configPath), "todo-daily-schedule.json"),
      now: () => now,
    });
    const ledger = new SourcingLedger({ ...c, now: () => now });
    const doc = path.join(c.libraryDir, LOCAL_DOCUMENT_NAME);
    const radar = radarWindow(cfg, state, now);
    const nextPodcast = cfg.podcasts.find(
      (p) =>
        p.status === "transcript_ready" &&
        p.archive?.status !== "running" &&
        !(p.archive?.nextRetryAt > now) &&
        !state.podcasts?.[hash(p.id)] &&
        cfg.sources.some((x) => x.id === p.sourceId && x.autoProcess),
    );
    const dueRecording = cfg.recordings && (!state.checked || now - state.checked >= hour - 60000);
    if (cmd === "plan") {
      const due = [],
        issues = [];
      let todo = { state: "unavailable" },
        s;
      try {
        todo = scheduler.status({ repositoryIdentity });
      } catch {
        issues.push("待办进度不可读，未重置。");
      }
      try {
        s = ledger.snapshot();
      } catch {
        issues.push("水下项目账本不可读，未重置。");
      }
      if (!active) {
        if (todo.due) due.push("todo");
        if (dueRecording) due.push("recordings");
        if (radar) due.push("radar");
        if (s?.settings.enabled && s.run.nextRunAt && s.run.nextRunAt <= now) due.push("sourcing");
        if (nextPodcast && !(state.podcast?.expires > now)) due.push("podcasts");
      }
      return {
        workbench: active,
        due,
        todo: todo.state,
        issues,
        sourcingEnabled: s?.settings.enabled ?? null,
        followed: cfg.domains.length,
        recordingEnabled: cfg.recordings,
        pendingPodcasts: cfg.podcasts.length,
        finalStep: "brief",
      };
    }
    if (cmd === "brief" || cmd === "preview") {
      const issues = [];
      if (state.recordingProblem && cfg.recordings)
        issues.push("部分录音待核对，请查看 PLAUD 连接或转写队列。");
      if (state.checked && state.ready && now - state.checked < hour)
        issues.push("已有 " + state.ready + " 份转写恢复，可查看近期录音。");
      if (state.radarFailure) issues.push("行业动态有未核验的范围，保留上次进度。");
      let candidates = [],
        tasks = [];
      try {
        const s = ledger.snapshot();
        candidates = s.candidates;
        if (s.settings.enabled && ["failed", "partial"].includes(s.run.status))
          issues.push("水下项目部分来源尚未完成，已保留已核实线索。");
      } catch {
        issues.push("水下项目账本不可读，未重置。");
        candidates = null;
      }
      try {
        tasks = db.todos(c);
      } catch {
        issues.push("待办文件暂时不可读。");
        tasks = null;
      }
      try {
        if (scheduler.status({ repositoryIdentity }).state === "exhausted")
          issues.push("今日待办更新未完成，请查看资料库连接。");
      } catch {
        issues.push("待办进度不可读，未重置。");
      }
      const watched = db.readOnly(c, (r) =>
        r.database
          .prepare("SELECT name FROM projects WHERE rating IN ('A','S') AND status='深度跟踪'")
          .all()
          .map((x) => x.name),
      );
      const items = brief({
        issues,
        tasks,
        events: db.news(c, now),
        candidates,
        now,
        seen: state.seen,
        watched,
      });
      const daily = items.filter((i) => i.text.startsWith("domi 今日工作"));
      const batch = [...daily, ...items.filter((i) => !daily.includes(i)).slice(0, 4)];
      const text = batch
        .map((x) => x.text)
        .join("\n")
        .slice(0, 800);
      if (cmd === "preview" || !batch.length)
        return { text, preview: cmd === "preview", count: batch.length };
      const delivery = submit({ key: hash(repositoryIdentity + batch.map((x) => x.key).join("")), text });
      for (const entry of batch) state.seen[entry.key] = now;
      for (const [k, t] of Object.entries(state.seen)) if (t < now - 31 * 24 * hour) delete state.seen[k];
      write();
      return { text, channel: delivery.state, remaining: items.length - batch.length };
    }
    if (active && cmd !== "finish" && cmd !== "fail") return { claimed: false, reason: "workbench_active" };
    if (cmd === "recordings") {
      if (!dueRecording) return { skipped: true };
      state.checked = now;
      state.ready = 0;
      write();
      try {
        const result = recover(c, cli);
        state.recordingProblem = !!result.needsAttention;
        state.ready = result.ready;
        write();
        return result;
      } catch (e) {
        state.recordingProblem = true;
        write();
        throw e;
      }
    }
    if (cmd === "claim") {
      if (job === "todo") {
        const lock = scheduler.claim({ repositoryIdentity });
        return {
          claimed: lock.claimed,
          token: lock.token,
          reason: lock.reason,
          doc,
          expires: lock.leaseExpiresAt,
        };
      }
      if (job === "sourcing") {
        const { started, runId, leaseToken, ledgerPath, reason } = ledger.begin({ force: false });
        return { claimed: started, token: leaseToken, runId, ledgerPath, reason };
      }
      if (job === "radar") {
        if (!radar) return { claimed: false };
        const people = radarPeople(c);
        state.radar = {
          token: randomUUID(),
          expires: now + hour,
          followed_domains: cfg.domains,
          sourceCount: cfg.sources.length,
          checked_through: radar.checked_through,
          discovery_from: radar.discovery_from,
        };
        write();
        return { claimed: true, token: state.radar.token, ...radar, people };
      }
      if (job === "podcasts") {
        if (state.podcast?.expires > now) return { claimed: false };
        const p = nextPodcast;
        if (!p) return { claimed: false };
        const { workflowDir, workflowRunId, canonicalDocumentId, transcriptPath } = podcast.context(c, p);
        fs.mkdirSync(workflowDir, { mode: 0o700, recursive: true });
        state.podcast = { id: hash(p.id), token: randomUUID(), expires: now + hour };
        write();
        return {
          claimed: true,
          token: state.podcast.token,
          id: p.id,
          title: p.title,
          episodeUrl: p.episodeUrl,
          workflowDir,
          workflowRunId,
          canonicalDocumentId,
          transcriptPath,
          plaudFileId: p.plaudFileId,
        };
      }
    }
    if (["finish", "fail"].includes(cmd) && token) {
      const success = cmd === "finish";
      if (job === "todo") {
        if (success) readRunReceipt(doc, token);
        return scheduler.finish({ repositoryIdentity, token, success });
      }
      if (job === "sourcing") {
        const result = ledger[success ? "complete" : "fail"]({ runId: file, leaseToken: token });
        return { accepted: true, status: result.snapshot.run.status };
      }
      if (job === "radar" || job === "podcasts") {
        const key = job === "radar" ? "radar" : "podcast",
          lease = state[key];
        if (!lease || lease.token !== token || lease.expires <= now) throw Error("批次已失效。");
        if (job === "radar") {
          if (success) {
            const x = JSON.parse(fs.readFileSync(file, "utf8"));
            db.readOnly(c, (r) =>
              verifyScan(lease, x, (id) => {
                const e = r.getNews(id);
                return (
                  e &&
                  e.domains.some((d) => lease.followed_domains.includes(d)) &&
                  e.documentPath &&
                  fs.statSync(e.documentPath).size > 0
                );
              }),
            );
            for (const d of lease.followed_domains) state.watermarks[d] = Date.parse(lease.checked_through);
          }
          state.radarFailure = !success;
        } else if (success) {
          const p = cfg.podcasts.find((x) => hash(x.id) === lease.id);
          if (!p || !cfg.sources.some((s) => s.id === p.sourceId && s.autoProcess))
            throw Error("播客处理范围已变更。");
          podcast.verifyStorageReceipt({ ...podcast.context(c, p), receiptPath: file, runId: token });
          (state.podcasts ??= {})[lease.id] = now;
        }
        delete state[key];
        write();
        return { accepted: true, success };
      }
    }
    throw Error("请指定有效的定时任务命令、阶段和批次。");
  } finally {
    release();
  }
}
if (require.main === module)
  (async () => {
    const args = process.argv.slice(2);
    const submit = args[0] === "brief" ? (await import("../notifications/channel.mjs")).submit : null;
    const result = run(db.local(), args, { submit });
    console.log(JSON.stringify(result));
  })().catch((e) => {
    console.error(db.clean(e.message.split("\n")[0]).slice(0, 130));
    process.exitCode = 1;
  });
module.exports = { run, brief, recover };
