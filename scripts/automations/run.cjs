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
const { brief } = require("./work-brief.cjs");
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
// Discovery is separately opt-in. Keep only fingerprints; first read is a baseline.
function discover(c, state, cli = db.plaud) {
  if (!cli(c, "doctor").ok) throw Error("录音运行组件需检查。");
  const conn = cli(c, "connection");
  if (!conn.connected || !conn.accountFingerprint) throw Error("请核对录音账号。");
  const page = cli(c, "recent", [50, 0]);
  if (!page.ok || !Array.isArray(page.items) || page.items.some((x) => !x.fileId))
    throw Error("录音列表未能核实。");
  const account = hash(conn.accountFingerprint);
  const ids = [...new Set(page.items.map((item) => hash(item.fileId)))];
  const before = state.recent?.account === account ? state.recent.ids : null;
  state.recent = { account, ids: [...new Set([...ids, ...(before || [])])].slice(0, 500) };
  return {
    newRecordings: before ? ids.filter((id) => !before.includes(id)).length : 0,
    baseline: !before,
    recentLimit: 50,
  };
}
function save(file, state) {
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}
function run(
  c,
  args,
  { now = Date.now(), active = workbench(), cfg = settings(c), submit, channelStatus, cli } = {},
) {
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
    const dueBackup = cfg.backup && (!state.backedUp || now - state.backedUp >= 24 * hour);
    const dueRecording = cfg.recordings && (!state.checked || now - state.checked >= hour - 60000);
    if (cmd === "plan") {
      const mirror = require("../local-mirror.cjs");
      if (mirror.enabled(c.libraryDir)) mirror.kick(c.libraryDir,true);
      const due = [],
        issues = [];
      if (cfg.unavailable) issues.push("工作台设置暂不可读，沿用独立配置，暂停续办播客。");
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
        if (dueBackup) due.push("backup");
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
        candidates = s.settings.enabled ? s.candidates : [];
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
      const day = db.time(now).slice(0, 10);
      const counts = state.alertCounts?.day === day ? state.alertCounts : { day };
      // Legacy seen records refer to Codex display, never a WeChat delivery receipt.
      const announced = state.codexSeen ?? state.seen ?? {};
      const { batch, text, remaining } = brief({
        tasks,
        events: db.news(c, now),
        candidates,
        now,
        seen: announced,
        watched,
        counts,
      });
      // Diagnostics stay local even in a mixed batch, and never consume work slots.
      const result = { text, preview: cmd === "preview", count: batch.length, remaining };
      if (result.preview && issues.length) result.issues = issues;
      const localHour = Number(db.time(now).slice(11, 13));
      const daytime = localHour >= 9 && localHour < 22;
      if (daytime && channelStatus) {
        // Never append channel diagnostics to the outbound payload. Only surface
        // an actionable failure once per day, even when no new work is due.
        let status;
        try {
          status = channelStatus();
        } catch {
          status = { stalled: true };
        }
        const action = status.held
          ? "有微信提醒未确认送达。请先核对微信，确认漏收后再向机器人发送「/补发提醒」。"
          : status.waiting
            ? "微信会话需要刷新。请向机器人发送「/状态」，仍有效的提醒会自动补发。"
            : status.rejected
              ? "微信未受理工作提醒，请在 Codex 查看工作内容并检查微信连接。"
              : status.stalled
                ? "微信提醒仍未发出，请向机器人发送「/状态」检查连接。"
                : "";
        if (action) {
          const key = hash(day + ":wechat:" + action);
          if (!announced[key]) {
            result.text = [text, action].filter(Boolean).join("\n");
            result.wechatAction = true;
            if (!result.preview) announced[key] = now;
          }
        }
      }
      // Only an explicitly requested new-recording alert reaches Codex. Keep titles off WeChat.
      if (cfg.discover && cfg.recordings && state.unreadRecordings && now - state.checked < 24 * hour) {
        result.text = [
          result.text,
          "PLAUD 有 " + state.unreadRecordings + " 条新录音，可查看列表并选择需要整理的会议。",
        ]
          .filter(Boolean)
          .join("\n");
        result.count++;
        if (!result.preview) delete state.unreadRecordings;
      }
      if (result.preview || (!result.count && !result.wechatAction)) return result;
      if (batch.length) {
        // Do not catch up daytime work after quiet hours, or stale night reminders next morning.
        const expires = daytime ? Date.parse(day + "T22:00:00+08:00") : now + 2 * hour;
        const delivery = submit({
          key: hash(repositoryIdentity + batch.map((x) => x.key).join("")),
          text,
          expires,
        });
        result.channel = delivery.state;
      }
      // The daily display budget is separate from the durable WeChat outbox.
      // Only the bridge can mark an alert accepted, after a positive receipt.
      for (const { key, aliases, quota } of batch) {
        for (const k of [key, ...aliases]) announced[k] = now;
        if (quota) counts[quota] = (counts[quota] || 0) + 1;
      }
      state.alertCounts = counts;
      for (const [k, t] of Object.entries(announced)) if (t < now - 31 * 24 * hour) delete announced[k];
      state.codexSeen = announced;
      delete state.seen;
      write();
      return result;
    }
    if (active && cmd !== "finish" && cmd !== "fail") return { claimed: false, reason: "workbench_active" };
    if (cmd === "backup") {
      if (!dueBackup) return { skipped: true };
      const result = require("../library-care.cjs").backup(c, true);
      if (result.verified || result.skipped) {
        state.backedUp = now;
        write();
      }
      return result;
    }
    if (cmd === "recordings") {
      if (!dueRecording) return { skipped: true };
      state.checked = now;
      state.ready = 0;
      write();
      try {
        const result = recover(c, cli);
        state.recordingProblem = !!result.needsAttention;
        state.ready = result.ready;
        if (cfg.discover) {
          const found = discover(c, state, cli);
          if (found.baseline) delete state.unreadRecordings;
          if (found.newRecordings)
            state.unreadRecordings = (state.unreadRecordings || 0) + found.newRecordings;
          Object.assign(result, found);
        }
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
          scope: hash(JSON.stringify([cfg.domains, cfg.sources])),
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
            if (lease.scope && lease.scope !== hash(JSON.stringify([cfg.domains, cfg.sources])))
              throw Error("本轮关注领域或信源已变化，未推进进度。");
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
    const channel = ["brief", "preview"].includes(args[0])
      ? await import("../notifications/channel.mjs")
      : {};
    const result = run(db.local(), args, { submit: channel.submit, channelStatus: channel.status });
    console.log(JSON.stringify(result));
  })().catch((e) => {
    console.error(db.clean(e.message.split("\n")[0]).slice(0, 130));
    process.exitCode = 1;
  });
module.exports = { run, brief, recover };
