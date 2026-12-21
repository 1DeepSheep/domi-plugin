import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { configure, queueAlert, alertPump, alertStatus, retryHeld } from "../src/alerts.js";
import { TaskManager } from "../src/task-manager.js";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "domi-pump-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const credentials = {
    accountId: "account",
    ownerUserId: "owner",
    baseUrl: "https://example.invalid",
    token: "fixture",
  };
  let now = Date.now(),
    context = { contextToken: "old-session", updatedAt: "first" };
  configure(root, credentials, true);
  const event = { key: "batch", text: "private work" };
  const { id } = queueAlert(root, credentials, event, now);
  const file = path.join(root, "alerts", id + ".json");
  const requests = [],
    replies = [];
  const old = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    requests.push(JSON.parse(opts.body).msg);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply ?? { ret: 0 });
  };
  t.after(() => {
    globalThis.fetch = old;
  });
  return {
    root,
    credentials,
    file,
    event,
    requests,
    replies,
    read: () => JSON.parse(fs.readFileSync(file)),
    refresh: () => {
      context = { contextToken: "new-session", updatedAt: "next" };
    },
    pump: () =>
      alertPump(
        root,
        credentials,
        () => context,
        undefined,
        () => now,
      ),
    retry: () => retryHeld(root, credentials, now),
    status: () => alertStatus(root, credentials, now),
    advance: (minutes) => {
      now += minutes * 60000;
    },
  };
}

test("session rejection survives restart, waits for inbound owner context then sends once", async (t) => {
  const f = fixture(t);
  f.replies.push({ ret: 0, errcode: -2, errmsg: "sensitive upstream data" });
  await f.pump()();
  assert.equal(f.read().state, "waiting_session");
  assert.equal(f.status().waiting, 1);
  assert.equal(f.read().reason, "ilink_-2");
  assert.doesNotMatch(JSON.stringify(f.read()), /sensitive|old-session/);
  const pump = f.pump();
  f.advance(65);
  await pump();
  assert.equal(f.requests.length, 1);
  f.refresh();
  await Promise.all([pump(), pump()]);
  await pump();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].to_user_id, "owner");
  assert.equal(f.requests[1].context_token, "new-session");
  assert.equal(f.requests[1].client_id, f.requests[0].client_id);
  assert.equal(f.read().state, "accepted");
  assert.equal(f.read().text, undefined);
  assert.equal(queueAlert(f.root, f.credentials, f.event).state, "accepted");
  assert.equal(f.retry(), 0);
});
test("pre-dispatch connection failure and explicit throttling use durable bounded backoff", async (t) => {
  const f = fixture(t);
  f.replies.push(
    new Error("fetch failed", { cause: { code: "ECONNREFUSED" } }),
    new Response("limited", { status: 429 }),
  );
  await f.pump()();
  assert.equal(f.read().reason, "ECONNREFUSED");
  await f.pump()();
  assert.equal(f.requests.length, 1);
  f.advance(1);
  await f.pump()();
  assert.equal(f.read().reason, "http_429");
  f.advance(4);
  await f.pump()();
  assert.equal(f.requests.length, 2);
  f.advance(1);
  await f.pump()();
  assert.equal(f.read().state, "accepted");
  assert.equal(new Set(f.requests.map((x) => x.client_id)).size, 1);
  assert.equal(f.requests.length, 3);
});
test("repeated connection errors eventually stop", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 8; i++) {
    f.replies.push(Object.assign(Error("dns"), { code: "ENOTFOUND" }));
    await f.pump()();
    f.advance(61);
  }
  assert.equal(f.requests.length, 6);
  assert.equal(f.read().state, "exhausted");
});
for (const [label, response] of [
  ["lost reply", () => new DOMException("timeout", "AbortError")],
  ["ambiguous gateway", () => new Response("bad", { status: 502 })],
  ["missing receipt", () => ({})],
  ["invalid receipt", () => ({ ret: null })],
  ["connection reset", () => Object.assign(Error("lost"), { code: "ECONNRESET" })],
])
  test(label + " stays private and cannot auto-replay even on owner activity", async (t) => {
    const f = fixture(t);
    f.replies.push(response());
    await f.pump()();
    f.advance(2);
    f.refresh();
    await f.pump()();
    assert.equal(f.requests.length, 1);
    assert.equal(f.status().held, 1);
    assert.equal(f.read().text, f.event.text);
    assert.doesNotMatch(JSON.stringify(f.status()), /private work|old-session/);
    assert.equal(retryHeld(f.root, { ...f.credentials, ownerUserId: "other" }), 0);
    assert.equal(f.retry(), 1);
    assert.equal(f.retry(), 0);
    await f.pump()();
    assert.equal(f.requests.length, 2);
    assert.equal(f.read().state, "accepted");
    assert.equal(f.read().text, undefined);
  });
test("revocation and expiry scrub retry payloads and legacy receipts never replay", async (t) => {
  const f = fixture(t);
  f.replies.push({ ret: -2 });
  await f.pump()();
  configure(f.root, f.credentials, false);
  configure(f.root, f.credentials, true);
  f.refresh();
  await f.pump()();
  assert.equal(f.read().text, undefined);
  assert.equal(f.requests.length, 1);
  const g = fixture(t);
  g.replies.push({ ret: -2 });
  await g.pump()();
  g.advance(721);
  g.refresh();
  await g.pump()();
  assert.equal(g.requests.length, 1);
  assert.equal(g.read().state, "expired");
  assert.equal(g.read().text, undefined);
  const h = fixture(t);
  fs.writeFileSync(
    h.file,
    JSON.stringify({ ...h.read(), text: undefined, state: "unconfirmed", checked: Date.now() - 120000 }),
  );
  assert.equal(h.status().held, 0);
  assert.equal(h.retry(), 0);
  await h.pump()();
  assert.equal(h.requests.length, 0);
});
test("interrupted tasks never crowd out active work, but remain addressable", (t) => {
  const { root } = fixture(t);
  const m = new TaskManager({ statePath: path.join(root, "tasks.json") });
  const make = (id, status) => ({
    id,
    status,
    senderId: "owner",
    title: id,
    progress: "进度",
    updatedAt: new Date().toISOString(),
  });
  m.state.tasks = {
    W01: make("W01", "interrupted"),
    W02: make("W02", "completed"),
    W03: make("W03", "running"),
  };
  const text = m.statusText("owner");
  assert.doesNotMatch(text, /W01/);
  assert.match(text, /W03[\s\S]*W02/);
  assert.match(m.statusText("owner", "W01"), /W01.*已中断/);
});

test("explicit permanent rejection is not accepted or retried and retains only a safe code", async (t) => {
  const f = fixture(t);
  f.replies.push({ ret: 400, errmsg: "sensitive remote text" });
  await f.pump()();
  f.refresh();
  await f.pump()();
  assert.equal(f.status().rejected, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(f.read().reason, "ilink_400");
  assert.doesNotMatch(JSON.stringify(f.read()), /private work|sensitive remote text/);
});
test("older waiting alert does not block the queue, and late work expires before delivery", async (t) => {
  const f = fixture(t);
  f.replies.push({ ret: -2 });
  await f.pump()();
  const time = f.read().checked;
  queueAlert(f.root, f.credentials, { key: "second", text: "follow-up" }, time);
  queueAlert(f.root, f.credentials, { key: "late", text: "expired", expires: time + 60000 }, time);
  f.advance(1);
  await f.pump()();
  await f.pump()();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].item_list[0].text_item.text, "follow-up");
  assert.deepEqual(f.status().states, { waiting_session: 1, accepted: 1, expired: 1 });
});
