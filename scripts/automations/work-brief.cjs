"use strict";

const { clean, time } = require("../views/data.cjs");
const { hour, hash } = require("./settings.cjs");
const dayMs = 24 * hour;
const clip = (s, limit = 64) => {
  const line = clean(s).replace(/\s+/g, " ");
  return line.length <= limit ? line : line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
};
const nameKey = (s) =>
  String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, "");
const nextStep = (s) => {
  const action = clip(s, 68);
  return /^(?:[-—无]|暂无.*|无须.*|无需.*|待定|执行|查看|关注|观察|跟进|待核验|持续关注|继续观察|保持关注|后续跟进|无具体行动|N\/A)[。.!！]?$/i.test(
    action,
  )
    ? ""
    : action;
};
const dateValue = (s) => (typeof s === "number" ? s : Date.parse(s)) || 0;
function describeTask(t) {
  const title = clip(t.title);
  const label = nextStep(t.suggestedAction?.label);
  const target = clip(t.source?.displayName, 26);
  const subject = target && !nameKey(title).includes(nameKey(target)) ? target + " · " : "";
  const action = label && !title.includes(label) && !label.includes(title) ? " · " + label : "";
  const detail = clip(t.summary, 56);
  const deadline = t.dueAt && time(t.dueAt) ? " · 截止 " + time(t.dueAt).slice(5) : "";
  return subject + title + deadline + (detail && detail !== title ? " · " + detail : action);
}

// Only structured work items may leave the device. Operational notes are
// returned separately, never appended to the message sent to the owner.
function brief({ tasks, events = [], candidates, now, seen = {}, watched = [], counts = {} }) {
  const local = time(now),
    day = local.slice(0, 10);
  const daytime = local.slice(11, 13) >= "09" && local.slice(11, 13) < "22";
  const fresh = (t) => t > now - dayMs && t <= now;
  const batch = [],
    selected = new Set(),
    subjects = new Set();
  const known = (k) => seen[k] !== undefined || selected.has(k);
  const left = { task: 2 - (counts.task || 0), lead: 2 - (counts.lead || 0), news: 3 - (counts.news || 0) };
  let remaining = 0,
    length = 0;
  function add(key, text, { aliases = [], quota, subject } = {}) {
    if (known(key) || (subject && subjects.has(subject))) return;
    if (quota && left[quota] <= 0) return;
    if (batch.length >= 4 || length + text.length > 800) {
      remaining++;
      return;
    }
    length += text.length + 1;
    if (subject) subjects.add(subject);
    if (quota) left[quota]--;
    for (const k of [key, ...aliases]) selected.add(k);
    batch.push({ key, text, aliases, quota });
  }

  const imminent = (t) => dateValue(t.dueAt) > 0 && dateValue(t.dueAt) <= now + dayMs;
  const open = (tasks || [])
    .filter((t) => t.id && clip(t.title) && (!t.status || ["open", "in_progress"].includes(t.status)))
    .sort(
      (a, b) =>
        Number(imminent(b)) - Number(imminent(a)) ||
        (a.priority || "P3").localeCompare(b.priority || "P3") ||
        (dateValue(a.dueAt) || Infinity) - (dateValue(b.dueAt) || Infinity) ||
        dateValue(b.updatedAt) - dateValue(a.updatedAt),
    );
  const dueKey = (t) => hash("due:" + t.id + ":" + t.dueAt);
  const newKey = (t) => hash("task:" + t.id);
  const urgent = (t) => imminent(t) || (t.priority === "P1" && !t.dueAt);
  const dailyKey = hash(day + ":daily");
  if (daytime && !known(dailyKey)) {
    const top = open.filter((t) => time(seen[dueKey(t)]).slice(0, 10) !== day).slice(0, 3);
    if (top.length) {
      add(
        dailyKey,
        ["domi 今日工作 · " + day, ...top.map((t, i) => i + 1 + ". " + describeTask(t))].join("\n"),
        { aliases: top.flatMap((t) => (urgent(t) ? [newKey(t), dueKey(t)] : [newKey(t)])) },
      );
    }
  }
  for (const t of open.filter(urgent)) {
    const due = dateValue(t.dueAt);
    if (!daytime && !(due > now && due <= now + 2 * hour)) continue;
    add(dueKey(t), (due && due < now ? "已到期" : "优先处理") + " · " + describeTask(t), {
      aliases: [newKey(t)],
    });
  }

  if (daytime) {
    const watch = new Set(watched.map(nameKey).filter((n) => n.length >= 2));
    const signals = events
      .filter(
        (e) =>
          e.eventId &&
          fresh(e.publishedAt) &&
          e.confidence >= 6 &&
          !/传闻|未核|待核/.test(e.evidenceStatus) &&
          clip(e.title) &&
          nextStep(e.action),
      )
      .map((e) => ({
        e,
        direct: String(e.companies || "")
          .split(/[、,，;；\n]/)
          .some((n) => watch.has(nameKey(n))),
      }))
      .filter(({ e, direct }) => direct || e.importance >= 8)
      .sort(
        (a, b) =>
          Number(b.direct) - Number(a.direct) ||
          b.e.importance - a.e.importance ||
          b.e.publishedAt - a.e.publishedAt,
      );
    const news = ({ e, direct }) =>
      add(
        hash("event:" + e.eventId),
        (direct ? "跟踪项目" : "重点动态") + " · " + clip(e.title) + "\n下一步 · " + nextStep(e.action),
        { quota: direct ? undefined : "news" },
      );
    signals.filter((x) => x.direct).forEach(news);
    for (const t of open) {
      if (
        t.priority !== "P2" ||
        urgent(t) ||
        t.status !== "open" ||
        !fresh(dateValue(t.createdAt)) ||
        !nextStep(t.suggestedAction?.label)
      )
        continue;
      add(newKey(t), "新待办 · " + describeTask(t), { quota: "task" });
    }
    const planned = new Set(open.map((t) => nameKey(t.source?.displayName)).filter(Boolean));
    const leads = (candidates || [])
      .filter(
        (x) =>
          x.id &&
          clip(x.name) &&
          fresh(x.discoveredAt) &&
          x.confidence === "high" &&
          x.intake?.status === "created" &&
          ["new", "archived"].includes(x.stage) &&
          !planned.has(nameKey(x.name)) &&
          !x.userState?.readAt &&
          x.userState?.disposition !== "not_interested" &&
          ["china_team", "chinese_speaking", "sector_exception"].includes(x.discoveryFit?.basis) &&
          x.discoveryFit.sourceUrl &&
          x.sources?.some((s) => s.url === x.discoveryFit.sourceUrl) &&
          nextStep(x.nextAction),
      )
      .sort((a, b) => b.discoveredAt - a.discoveredAt);
    for (const x of leads) {
      const signal = clip(x.signal || x.summary, 42);
      add(
        hash("lead:" + x.id),
        (x.kind === "person" ? "新入库人脉" : "新入库项目") +
          " · " +
          clip(x.name, 32) +
          (signal ? " · " + signal : "") +
          "\n下一步 · " +
          nextStep(x.nextAction),
        { quota: "lead", subject: nameKey(x.name) },
      );
    }
    signals.filter((x) => !x.direct).forEach(news);
  }
  return { batch, remaining, text: batch.map((i) => i.text).join("\n") };
}

module.exports = { brief };
