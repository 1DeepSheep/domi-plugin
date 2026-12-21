import { configure, alertStatus, queueAlert } from "../wechat-bridge/src/alerts.js";
import { readJson, STATE_DIR, CREDENTIALS_PATH } from "../wechat-bridge/src/state.js";
import { fileURLToPath } from "node:url";
import path from "node:path";
export function status() {
  return alertStatus(STATE_DIR, readJson(CREDENTIALS_PATH, null));
}
export function submit(event) {
  const c = readJson(CREDENTIALS_PATH, null);
  return queueAlert(STATE_DIR, c, event);
}
if (path.resolve(process.argv[1] || "") === fileURLToPath(import.meta.url)) {
  const c = readJson(CREDENTIALS_PATH, null);
  const mode = process.argv[2] || "status";
  if (["enable-owner", "disable"].includes(mode))
    console.log(configure(STATE_DIR, c, mode === "enable-owner"));
  else if (mode === "test-owner")
    console.log(
      submit({
        key: "test:" + new Date().toISOString().slice(0, 10),
        text: "domi 提醒测试 · 此消息仅用于验证本人微信接收，无需回复。",
      }),
    );
  else if (mode === "status") console.log(JSON.stringify(alertStatus(STATE_DIR, c)));
  else throw Error("未知操作");
}
