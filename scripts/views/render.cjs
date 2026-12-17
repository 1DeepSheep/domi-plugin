"use strict";
const path = require("node:path"),
  fs = require("node:fs"),
  os = require("node:os");
const { clean, time, local, library, todos, news, sourcing, plaud } = require("./data.cjs");
const titles = {
  projects: "项目库",
  people: "人脉库",
  industry: "行业看板",
  news: "行业动态",
  sourcing: "水下项目",
  tasks: "微信任务中心",
  todo: "待办事项",
  recordings: "近期录音",
};
const join = (...items) => items.filter(Boolean).map(clean).join(" · ");
const safeURL = (s) => {
  try {
    const u = new URL(s);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : "";
  } catch {
    return "";
  }
};
function board(mode, offset = 0) {
  if (!Object.hasOwn(titles, mode)) throw Error("请选择 " + Object.keys(titles).join(" / "));
  if (mode === "projects" || mode === "people") return library(local(), mode === "people");
  let rows,
    scope = "本地资料库";
  if (mode === "tasks") {
    const base =
      process.env.CODEX_WECHAT_STATE_DIR ||
      path.join(os.homedir(), "Library/Application Support/domi/wechat-bridge");
    const read = (name) => JSON.parse(fs.readFileSync(path.join(base, name + ".json"), "utf8"));
    const { tasks } = read("view");
    scope = "已登记任务 · 上次快照";
    try {
      const health = read("health");
      process.kill(health.pid, 0);
      if (Date.now() - health.lastPollAt < 90000) scope = "已登记任务 · 最近轮询 " + time(health.lastPollAt);
    } catch {}
    const status = {
      running: "执行中",
      completed: "已完成",
      waiting_user: "待确认",
      queued: "排队中",
      failed: "失败",
      canceled: "已取消",
      canceling: "正在取消",
      interrupted: "已中断",
    };
    rows = tasks.map((t) => ({
      n: join(t.id, t.title),
      g: status[t.status] || clean(t.status),
      m: join(time(t.updatedAt), t.pending && "排队补充 " + t.pending, t.archiveHeld && "已暂停入库"),
      b: clean(t.progress),
    }));
  } else {
    const c = local();
    if (mode === "todo")
      rows = todos(c).map((t) => ({
        n: clean(t.title),
        g: t.priority,
        m: join(t.dueAt ? "截止 " + time(t.dueAt) : "未设截止日期", t.category),
        b: clean(t.reason || t.summary),
      }));
    if (mode === "news" || mode === "industry") {
      const feed = news(c);
      if (mode === "news") {
        scope = "近 30 天 · 最多 2000 条";
        rows = feed.map((e) => ({
          n: clean(e.title),
          g: clean(e.domains[0] || "未分类"),
          m: join(
            time(e.publishedAt).slice(0, 10),
            e.source,
            e.subdomains.join("、"),
            "重要性 " + e.importance,
          ),
          b: clean(e.summary),
          url: safeURL(e.url),
        }));
      } else {
        const groups = new Map();
        for (const p of library(c).p) {
          const key = p.c[0] || "未分类";
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(p);
        }
        rows = [...groups]
          .sort((a, b) => b[1].length - a[1].length)
          .map(([g, items]) => {
            const latest = feed.find((e) => e.domains.includes(g));
            return {
              g,
              n: g + " · " + items.length + " 个项目",
              m: join(
                "A/S 级 " + items.filter((x) => ["A", "S"].includes(x.r)).length,
                "待交流 " + items.filter((x) => x.s === "待交流").length,
              ),
              b:
                [...new Set(items.flatMap((x) => x.b.split(" · ")).filter(Boolean))].join("、") +
                (latest ? "\n" + time(latest.publishedAt).slice(0, 10) + " · " + clean(latest.title) : ""),
            };
          });
      }
    }
    if (mode === "sourcing") {
      scope = "已发现线索 · 不含已排除项";
      rows = sourcing(c)
        .candidates.filter((x) => x.stage !== "excluded")
        .sort((a, b) => b.discoveredAt - a.discoveredAt)
        .map((x) => ({
          n: clean(x.name),
          g: x.stage === "archived" ? "已入库" : "跟踪中",
          m: join(x.domain, x.founders?.join("、"), time(x.discoveredAt).slice(0, 10)),
          b: clean(x.summary || x.signal),
          url: safeURL(x.identityUrl),
        }));
    }
    if (mode === "recordings") {
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000) throw Error("录音起点无效");
      if (!plaud(c, "doctor").ok || !plaud(c, "connection").connected) throw Error("请检查 PLAUD 连接。");
      const recent = plaud(c, "recent", [20, offset]);
      scope =
        "PLAUD · 本页 " +
        recent.items.length +
        " 条" +
        (recent.hasMore ? " · 下一页起点 " + recent.nextOffset : "");
      rows = recent.items.map((x, i) => ({
        n: i + offset + 1 + ". " + clean(x.fileName || "未命名录音"),
        g: x.hasTranscript ? "已有文字稿" : x.processing ? "处理中" : "未标记文字稿",
        m: join(
          time(x.createdAt),
          x.duration && Math.ceil(x.duration / 60000) + " 分钟",
          {
            transcript_ready: "可整理",
            context_pending: "待确认背景",
            context_ready: "背景已确认",
            notes_project: "已生成纪要",
            notes_non_project: "已生成纪要",
            managed: "已归档",
            reviewed: "已快评",
            documented: "已记录",
            generating: "转写中",
            generation_failed: "待核对",
            uploaded: "已上传",
          }[x.localStage],
        ),
      }));
    }
  }
  return { title: titles[mode], at: time(Date.now()), scope, rows };
}
function render(data) {
  const source = fs.readFileSync(path.join(__dirname, data.p ? "library.html" : "board.html"), "utf8");
  const payload = JSON.stringify(data)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replace(/\\(\\|n|")/g, (m, ch) => (ch === "n" ? "\\u000a" : ch === '"' ? "\\u0022" : m));
  if (JSON.stringify(JSON.parse(payload)) !== JSON.stringify(data)) throw Error("字段编码失败");
  const text = source.replace("__PAYLOAD__", () => payload);
  if (Buffer.byteLength(text) >= 1e6) throw Error("视图超过 1 MB，请缩小查询范围。");
  return text;
}
function writeView(mode, file, offset) {
  if (!file || !path.isAbsolute(file) || !file.endsWith(".html"))
    throw Error("需指定本次对话中新的 HTML 文件绝对路径。");
  const data = board(mode, offset);
  let text;
  try {
    text = render(data);
  } catch (err) {
    if (!String(err.message).includes("1 MB")) throw err;
    if (data.p) {
      data.p.forEach((r) => {
        if (r.o.length > 120) r.o = r.o.slice(0, 120) + "…（查阅档案看全文）";
      });
      data.at += " · 长摘要已节选";
    } else {
      data.rows.forEach((r) => {
        if (r.b?.length > 110) r.b = r.b.slice(0, 110) + "…";
      });
      data.scope += " · 正文节选";
    }
    text = render(data);
  }
  fs.writeFileSync(file, text, { mode: 0o600, flag: "wx" });
  return {
    ok: true,
    mode,
    at: data.at,
    projects: data.p?.length,
    people: data.h?.length,
    rows: data.rows?.length,
  };
}
if (require.main === module) {
  try {
    console.log(JSON.stringify(writeView(process.argv[2], process.argv[3], Number(process.argv[4] || 0))));
  } catch (e) {
    console.error(e.message.split("\n")[0].slice(0, 140));
    process.exitCode = 1;
  }
}
module.exports = { board, render, writeView };
