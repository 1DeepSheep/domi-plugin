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
    expires: now + 12 * 3600000,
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
export function alertStatus(root, credentials) {
  const consent = permission(root, credentials);
  if (!consent) return { enabled: false };
  const states = {};
  for (const file of fs.readdirSync(dirFor(root)).filter((x) => /^[a-f0-9]{64}\.json$/.test(x))) {
    const event = readJson(path.join(dirFor(root), file), {});
    if (event.epoch === consent.epoch) states[event.state] = (states[event.state] || 0) + 1;
  }
  return { enabled: true, states };
}
export function alertPump(root, credentials, getContext, send = sendMessageItem, clock = Date.now) {
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    try {
      const dir = dirFor(root);
      if (!fs.existsSync(dir)) return;
      const consent = permission(root, credentials),
        now = clock();
      for (const name of fs.readdirSync(dir).filter((n) => /^[a-f0-9]{64}\.json$/.test(n))) {
        const file = path.join(dir, name),
          job = readJson(file, {});
        if (job.created < now - 31 * 86400000) {
          fs.rmSync(file, { force: true });
          continue;
        }
        if (job.state !== "pending") continue;
        const save = (state) => atomic(file, { ...job, text: undefined, state, checked: clock() });
        if (job.epoch !== consent?.epoch || job.expires <= now) {
          save("expired");
          continue;
        }
        const context = getContext(credentials.ownerUserId);
        if (!context?.contextToken || permission(root, credentials)?.epoch !== job.epoch) return;
        if (typeof job.text !== "string" || !job.text.trim() || job.text.length > 800) {
          save("rejected");
          continue;
        }
        // One launch-agent process consumes the outbox. Persist intent before I/O.
        save("unconfirmed");
        try {
          await send({
            credentials,
            toUserId: credentials.ownerUserId,
            contextToken: context.contextToken,
            runId: context.runId,
            item: { type: MessageItemType.TEXT, text_item: { text: job.text } },
            retryDelaysMs: [],
          });
          save("accepted");
        } catch {
          /* request may have reached the service */
        }
        return;
      }
    } finally {
      busy = false;
    }
  };
}
