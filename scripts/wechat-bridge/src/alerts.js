// The recipient is always the bound owner. No message, model or queued file can
// override it. Unknown outcomes are held for inspection instead of replayed.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { ensurePrivateDir, readJson } from "./state.js";
import { sendMessageItem, MessageItemType } from "./common.js";

const digest = (s) => createHash("sha256").update(s).digest("hex");
const ownerKey = (c) =>
  c?.accountId && c.ownerUserId ? digest(JSON.stringify([c.accountId, c.ownerUserId])) : null;
const dirFor = (root) => path.join(root, "alerts");
function atomic(file, value) {
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
}
function permission(root, credentials) {
  const state = readJson(path.join(dirFor(root), "consent.json"), {});
  return state.key && state.key === ownerKey(credentials) ? state : null;
}
export function configure(root, credentials, enabled) {
  const dir = dirFor(root);
  ensurePrivateDir(dir);
  if (enabled && !ownerKey(credentials)) throw Error("请先绑定本人微信。");
  const prior = permission(root, credentials);
  if (!enabled || !prior)
    atomic(
      path.join(dir, "consent.json"),
      enabled ? { key: ownerKey(credentials), epoch: randomUUID() } : {},
    );
  return { enabled };
}
export function queueAlert(root, credentials, event, now = Date.now()) {
  const consent = permission(root, credentials);
  if (!consent) return { state: "disabled" };
  if (!event?.key || typeof event.text !== "string" || !event.text.trim() || event.text.length > 800)
    throw Error("提醒内容无效。");
  const id = digest(consent.epoch + ":" + event.key);
  const file = path.join(dirFor(root), id + ".json");
  const tmp = file + "." + randomUUID();
  const item = {
    id,
    epoch: consent.epoch,
    state: "pending",
    text: event.text,
    created: now,
    expires: Math.min(now + 12 * 3600000, Number.isFinite(event.expires) ? event.expires : Infinity),
  };
  try {
    fs.writeFileSync(tmp, JSON.stringify(item), { flag: "wx", mode: 0o600 });
    fs.linkSync(tmp, file);
    return { state: "pending", id };
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    return { state: readJson(file, {}).state, id, duplicate: true };
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
const minute = 60000;
const retryAfter = [minute, 5 * minute, 15 * minute, 30 * minute, 60 * minute];
function entries(root) {
  const dir = dirFor(root);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => /^[a-f0-9]{64}\.json$/.test(n))
    .map((name) => {
      const file = path.join(dir, name);
      return { file, job: readJson(file, {}) };
    })
    .filter(({ file, job }) => job?.id && file === path.join(dir, job.id + ".json"))
    .sort((a, b) => a.job.created - b.job.created);
}
export function alertStatus(root, credentials, now = Date.now()) {
  const consent = permission(root, credentials);
  if (!consent) return { enabled: false };
  const states = {},
    reasons = {};
  let held = 0,
    waiting = 0,
    stalled = 0,
    rejected = 0;
  for (const { job } of entries(root)) {
    if (job.epoch !== consent.epoch) continue;
    states[job.state] = (states[job.state] || 0) + 1;
    if (job.expires <= now) continue;
    if (job.reason) reasons[job.reason] = (reasons[job.reason] || 0) + 1;
    if (job.state === "waiting_session") waiting++;
    if (job.state === "rejected" || job.state === "exhausted") rejected++;
    if (job.state === "unconfirmed" && job.text && now - job.checked >= minute) held++;
    if (job.state === "pending" && now - job.created >= 15 * minute) stalled++;
  }
  return { enabled: true, states, reasons, held, waiting, stalled, rejected };
}

// Only an explicit owner command can replay an ambiguous outcome. Never
// reconstruct old, body-less receipts or enqueue a second copy on disk.
export function retryHeld(root, credentials, now = Date.now()) {
  const consent = permission(root, credentials);
  if (!consent) return 0;
  let queued = 0;
  for (const { file, job } of entries(root)) {
    if (
      job.epoch !== consent.epoch ||
      job.state !== "unconfirmed" ||
      !job.text ||
      now - job.checked < minute ||
      job.expires <= now
    )
      continue;
    if (permission(root, credentials)?.epoch !== job.epoch) break;
    atomic(file, { ...job, state: "pending", next: now, reason: undefined, checked: now, failures: 0 });
    queued++;
  }
  return queued;
}

function failure(error, job, contextKey, now) {
  const code = error?.ilinkCode,
    status = error?.httpStatus;
  const network = error?.cause?.code ?? error?.code;
  const reason = Number.isSafeInteger(code)
    ? "ilink_" + code
    : Number.isSafeInteger(status)
      ? "http_" + status
      : "unknown";
  if (error?.contextRejected || code === -2 || code === -14 || status === 401 || status === 403) {
    return { state: "waiting_session", reason, contextKey };
  }
  // DNS and TCP connect failures happen before a request can be delivered.
  // Timeout after dispatch, invalid receipts and gateway errors are ambiguous.
  const beforeSend = [
    "ENOTFOUND",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ECONNREFUSED",
    "UND_ERR_CONNECT_TIMEOUT",
  ].includes(network);
  if (beforeSend || status === 429 || code === 429) {
    const failures = (job.failures || 0) + 1;
    const delay = retryAfter[failures - 1];
    return {
      state: delay ? "pending" : "exhausted",
      reason: beforeSend ? network : reason,
      failures,
      next: delay ? now + delay : undefined,
    };
  }
  if (Number.isSafeInteger(code) || (status >= 400 && status < 500 && status !== 408))
    return { state: "rejected", reason };
  return { state: "unconfirmed", reason: error?.name === "AbortError" ? "timeout" : reason };
}

export function alertPump(root, credentials, getContext, send = sendMessageItem, clock = Date.now) {
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try {
      const consent = permission(root, credentials);
      for (const { file, job } of entries(root)) {
        const now = clock();
        if (job.created < now - 31 * 86400000) {
          fs.rmSync(file, { force: true });
          continue;
        }
        const save = (update) =>
          atomic(file, {
            ...job,
            checked: clock(),
            next: undefined,
            contextKey: undefined,
            reason: undefined,
            ...update,
          });
        if (!consent || job.epoch !== consent.epoch || job.expires <= now) {
          if (job.text || ["pending", "waiting_session"].includes(job.state))
            save({ state: "expired", text: undefined });
          continue;
        }
        if (!["pending", "waiting_session"].includes(job.state) || job.next > now) continue;
        if (typeof job.text !== "string" || !job.text.trim() || job.text.length > 800) {
          save({ state: "rejected", reason: "invalid_text", text: undefined });
          continue;
        }
        const context = getContext(credentials.ownerUserId);
        if (!context?.contextToken || permission(root, credentials)?.epoch !== job.epoch) return;
        const contextKey = digest(JSON.stringify([context.contextToken, context.updatedAt]));
        if (job.state === "waiting_session" && contextKey === job.contextKey) continue;
        // A crash after writing intent is indistinguishable from a lost reply.
        // Keep the private payload until acknowledgement or expiry.
        const attempts = (job.attempts || 0) + 1;
        save({ state: "unconfirmed", attempts, reason: "no_receipt" });
        try {
          await send({
            credentials,
            toUserId: credentials.ownerUserId,
            contextToken: context.contextToken,
            runId: context.runId,
            clientId: "domi-wechat-" + job.id.slice(0, 32),
            requireReceipt: true,
            item: { type: MessageItemType.TEXT, text_item: { text: job.text } },
            retryDelaysMs: [],
          });
        } catch (error) {
          const update = failure(error, job, contextKey, clock());
          if (["rejected", "exhausted"].includes(update.state)) update.text = undefined;
          save({ ...update, attempts });
          return;
        }
        save({ state: "accepted", attempts, text: undefined });
        return;
      }
    } finally {
      busy = false;
    }
  };
}
