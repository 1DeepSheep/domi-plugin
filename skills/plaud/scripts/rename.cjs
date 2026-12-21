"use strict";
function receipt(response) {
  const status = response?.body?.status;
  if (
    !(response?.status >= 200 && response.status < 300) ||
    !(status === 0 || status === "0") ||
    response.body.data?.failed?.length
  ) {
    throw Object.assign(Error("PLAUD 未确认修改，请刷新并核对原录音。"), { code: "PLAUD_OPERATION_FAILED" });
  }
  return response.body.data;
}
async function rename(client, id, expected, title, pause = (ms) => new Promise((r) => setTimeout(r, ms))) {
  if (
    !/^[A-Za-z0-9_-]{12,80}$/.test(id || "") ||
    typeof expected !== "string" ||
    !expected.trim() ||
    !title?.trim() ||
    title.length > 255 ||
    /[\r\n\0]/.test(title)
  )
    throw Error("请核对录音标识、原标题和新标题。");
  title = title.trim();
  const workspace = client.recordingListPath === "/file-app/v4/recordings/all";
  async function detail() {
    if (workspace) {
      const data = receipt(await client.api("/file-app/v4/files/detail/" + id));
      if (
        data?.meta?.file_id !== id ||
        typeof data?.node?.node_id !== "string" ||
        !data.node.node_id ||
        !Number.isSafeInteger(data.node.version_ms) ||
        data.node.version_ms < 0
      )
        throw Error("录音版本不明确。");
      return data.node;
    }
    const data = await client.getFileDetail(id);
    if ((data?.file_id || data?.id) !== id) throw Error("无法确认录音标识。");
    return { name: data.file_name || data.filename };
  }
  const node = await detail();
  if (node.name === title) return { ok: true, fileId: id, fileName: title, changed: false };
  if (node.name !== expected) throw Error("原标题已变化，请重新确认录音。");
  const route = workspace ? "/file-app/v4/nodes/rename/" + encodeURIComponent(node.node_id) : "/file/" + id;
  const data = workspace
    ? { name: title, origin_version: node.version_ms }
    : { filename: title, extra_data: { actionData: { hasTitleEdit: true } } };
  // Never replay a mutation after an ambiguous timeout. Confirm by reading the same node.
  let response;
  try {
    response = await client.api(route, { method: "PATCH", data });
  } catch {}
  if (response && response.status < 500) receipt(response);
  for (let i = 0; i < 3; i++) {
    if (i) await pause(350);
    try {
      const after = await detail();
      if (after.node_id === node.node_id && after.name === title)
        return { ok: true, fileId: id, fileName: title, changed: true };
    } catch {}
  }
  throw Object.assign(Error("已请求修改，未能确认云端新标题，请先刷新核对。"), {
    code: "PLAUD_EDIT_UNCONFIRMED",
  });
}
module.exports = { rename };
