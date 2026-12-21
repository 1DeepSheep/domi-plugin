import fs from "node:fs";
import { AUTO, modelCommand, preferenceLabel as formatPreference } from "./models.js";
import { control, parseControl, serveLocal } from "./control.js";
import { taskReferenceToken } from "./protocol.js";
import os from "node:os";
import path from "node:path";
import process from "node:process";

import { createCodexClient } from "./codex-client.js";
import { extractInbound, getUpdates, sendText } from "./common.js";
import {
  codexInputFor,
  domiSlidesCorrectionInputFor,
  domiSlidesDeliveryPolicyFor,
  downloadInboundMedia,
  sendLocalAttachment,
  validateDomiSlidesDeliverables,
} from "./media.js";
import { verifyDomiInvestmentSlidesContract } from "./slides-contract.js";
import { isSlidesInputRequest } from "./slides-response-policy.cjs";
import {
  applyDomiWechatPolicyToTask,
} from "./domi-request-policy.js";
import {
  extractLocalAttachments,
  messageIdentity,
  replaceLocalAttachmentLinks,
  redactInternalFileCitations,
  shouldFlushPendingDeliveriesForMessage,
  splitText,
  targetsExistingResult,
  wantsFileDelivery,
} from "./protocol.js";
import {
  CREDENTIALS_PATH,
  METRICS_PATH,
  PREFERENCES_PATH,
  SEEN_PATH,
  SESSIONS_PATH,
  STATE_DIR,
  SYNC_PATH,
  TASKS_PATH,
  migrateLegacyState,
  pruneDirectory,
  readJson,
  writeJsonPrivate,
} from "./state.js";
import {alertPump, alertStatus, retryHeld} from "./alerts.js";
import { TaskManager } from "./task-manager.js";

migrateLegacyState();
pruneDirectory(path.join(STATE_DIR, "inbound"), 7 * 24 * 60 * 60_000);
pruneDirectory(path.join(STATE_DIR, "outbound-pdf"), 7 * 24 * 60 * 60_000);

const credentials = readJson(CREDENTIALS_PATH, null);
if (!credentials?.token || !credentials?.accountId) {
  console.error("尚未绑定微信。请先运行 node src/login.js");
  process.exit(1);
}

const fullAccess = process.env.CODEX_WECHAT_FULL_ACCESS === "1";
const agentWorkspace = path.resolve(
  process.env.CODEX_WECHAT_WORKDIR || path.join(os.homedir(), "Documents", "Codex"),
);
if (!credentials.ownerUserId) {
  console.error("拒绝启动全权限模式：微信凭证缺少绑定用户标识。");
  process.exit(1);
}
fs.mkdirSync(agentWorkspace, { recursive: true });

const menuBySender=new Map();
const pendingChoices=new Map();
const preparing=new Map();
const preferenceState = readJson(PREFERENCES_PATH, { bySender: {} });
const seenState = readJson(SEEN_PATH, { ids: [] });
const seenIds = new Set(seenState.ids || []);
let cursor = readJson(SYNC_PATH, { cursor: "" }).cursor ?? "";
let stopping = false;

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function preferenceFor(senderId) {
  const p=preferenceState.bySender[senderId];
  return p?.mode==="manual"?p:AUTO;
}

async function replyMessage(message, text) {
  if(message.local) return;
  await sendText({
    credentials,
    toUserId: message.from_user_id,
    contextToken: message.context_token,
    runId: message.run_id,
    text,
  });
}

const codexConnection = createCodexClient();
const codex = codexConnection.client;
const taskManager = new TaskManager({
  codex,
  statePath: TASKS_PATH,
  metricsPath: METRICS_PATH,
  preferenceFor,
  log,
  threadOptionsFor: (task,job) => ({
    uid:task.uid,
    guard:taskManager.guardPath(task),
    preference:job?.policy?.preference || task.preference,
    role:job?.policy?.role || task.modelPolicyClass,
    workingDirectory: agentWorkspace,
    skipGitRepoCheck: true,
    sandboxMode: fullAccess ? "danger-full-access" : "workspace-write",
    approvalPolicy: "never",
    networkAccessEnabled: fullAccess,
  }),
  sendTaskText: async (task, text, job) => {
    await sendText({
      credentials,
      toUserId: task.senderId,
      contextToken: job.contextToken || task.lastContextToken,
      runId: job.runId || task.lastRunId,
      text,
    });
  },
  deliverTaskResult: async (task, response, job) => {
    // Slides require HTML + PDF + receipt, plus PPTX on an explicit request.
    const extractedAttachments = extractLocalAttachments(response, job.slidesDeliveryPolicy ? 16 : 3, {
      includeJson: Boolean(job.slidesDeliveryPolicy),
    });
    const awaitingSlidesInput = Boolean(job.slidesDeliveryPolicy) && isSlidesInputRequest(response);
    const slidesValidation = awaitingSlidesInput
      ? { ok: true, error: "" }
      : validateDomiSlidesDeliverables(job.slidesDeliveryPolicy, extractedAttachments);
    if (!slidesValidation.ok) {
      if (Number(job.slidesCorrectionAttempts || 0) < 1) {
        const correctionInput = domiSlidesCorrectionInputFor(
          job.slidesDeliveryPolicy,
          slidesValidation.error,
        );
        taskManager.enqueue(task, {
          local:task.localTurn,
          text: correctionInput,
          attachments: [],
          codexInput: correctionInput,
          contextToken: job.contextToken || task.lastContextToken,
          runId: job.runId || task.lastRunId,
          wantsFiles: true,
          slidesDeliveryPolicy: job.slidesDeliveryPolicy,
          slidesCorrectionAttempts: 1,
        });
        await taskManager.safeSend(task,
          `【${task.id}】Slides 产物未通过 domi 格式门，正在自动修正：${slidesValidation.error}`, job);
        return { status: "correcting", error: slidesValidation.error };
      }
      if (!task.delivery?.formatFailureNotified) {
        await taskManager.safeSend(task,
          `【${task.id}】Slides 自动修正后仍未通过格式门，已停止发送错误文件：${slidesValidation.error}`, job);
        task.delivery ||= {};
        task.delivery.formatFailureNotified = true;
        taskManager.persist();
      }
      return { status: "quality_failed", error: `Slides 格式门未通过：${slidesValidation.error}` };
    }
    if (job.slidesDeliveryPolicy && !awaitingSlidesInput) {
      // Only errors after this exact candidate passes QA are transport-pending.
      task.delivery ||= {};
      task.delivery.slidesQaPassed = true;
      task.progress = "Slides 已通过质量门，正在发送";
      taskManager.persist();
    }
    if(task.localTurn) return;
    // QA receipts/render evidence stay internal after validation, never become user attachments.
    const attachments = job.slidesDeliveryPolicy
      ? extractedAttachments.filter((attachment) => /\.(?:html?|pdf|pptx)$/i.test(attachment.filePath))
      : extractedAttachments;
    const shouldSendFiles = job.wantsFiles && attachments.length > 0;
    let visibleResponse = extractedAttachments.reduce((text, attachment) => (
      attachments.includes(attachment) ? text : text.replace(attachment.fullMatch, "")
    ), response);
    if (attachments.length) {
      visibleResponse = shouldSendFiles
        ? replaceLocalAttachmentLinks(visibleResponse, attachments)
        : attachments.reduce(
            (text, attachment) => text.replace(
              attachment.fullMatch,
              `本机文件：${path.basename(attachment.filePath)}（需要时可让我发送附件）`,
            ),
            visibleResponse,
          );
    }
    visibleResponse = redactInternalFileCitations(visibleResponse);
    task.delivery ||= {};
    task.delivery.files ||= {};
    task.delivery.textChunks ||= {};
    if (!task.delivery.textSent) {
      const chunks = splitText(`【${task.id}】${visibleResponse}`, 5000);
      for (let index = 0; index < chunks.length; index += 1) {
        if (task.delivery.textChunks[index]) continue;
        const prefix = chunks.length > 1 ? `（${index + 1}/${chunks.length}）\n` : "";
        await sendText({
          credentials,
          toUserId: task.senderId,
          contextToken: job.contextToken || task.lastContextToken,
          runId: job.runId || task.lastRunId,
          text: `${prefix}${chunks[index]}`,
        });
        task.delivery.textChunks[index] = true;
        taskManager.persist();
      }
      task.delivery.textSent = true;
      taskManager.persist();
    }
    if (!shouldSendFiles) return;
    for (const attachment of attachments) {
      if (task.delivery.files[attachment.filePath]) continue;
      await sendLocalAttachment({
        credentials,
        toUserId: task.senderId,
        contextToken: job.contextToken || task.lastContextToken,
        runId: job.runId || task.lastRunId,
        filePath: attachment.filePath,
      });
      task.delivery.files[attachment.filePath] = true;
      taskManager.persist();
    }
  },
});
const legacySessions = readJson(SESSIONS_PATH, { threads: {} });
for (const [senderId, threadId] of Object.entries(legacySessions.threads || {})) {
  taskManager.adoptLegacyThread(senderId, threadId);
}

function rememberMessage(message) {
  const identity = messageIdentity(message);
  if (seenIds.has(identity)) return false;
  seenIds.add(identity);
  while (seenIds.size > 500) seenIds.delete(seenIds.values().next().value);
  writeJsonPrivate(SEEN_PATH, { ids: [...seenIds] });
  return true;
}

async function handleBuiltIn(message, text) {
  const senderId = message.from_user_id;
  if (text === "/help") {
    await replyMessage(message, [
      "直接发送任务、截图或文件即可。每项任务会获得独立编号。",
      "/status 查看桥接和最近任务，/状态 W01 查看指定任务",
      "/补发提醒 仅在确认漏收时使用，重发仍有效且结果不明的提醒",
      "/tasks 查看最近任务",
      "/cancel W01 取消任务",
      "/new 让下一条消息创建新任务",
      "引用回执或发 W01 加补充内容，归属不清时我会先问你。",
      "W01 暂停入库 / W01 恢复入库 / W01 加急",
      "对比 W01 和 W02，等两项完成再汇总",
      "/模型 查看或切换，/模型 自动 跟随 Codex",
    ].join("\n"));
    return true;
  }
  if (text === "/new" || text === "新任务") {
    pendingChoices.delete(senderId);
    taskManager.focus(senderId, "");
    taskManager.state.forceNew ||= {};taskManager.state.forceNew[senderId]=true;taskManager.persist();
    await replyMessage(message, "已清除当前任务焦点。下一条消息会创建独立任务。");
    return true;
  }
  if (text.trim() === "/补发提醒") {
    const count = retryHeld(STATE_DIR, credentials);
    await replyMessage(message, count ? "已重新排队 " + count + " 条提醒。" : "没有可补发的提醒。");
    return true;
  }
  if (text === "/tasks") {
    await replyMessage(message, taskManager.statusText(senderId));
    return true;
  }
  const statusMatch = text.match(/^\/(?:status|状态)(?:\s+(.+))?$/i);
  if (statusMatch) {
    const taskId = statusMatch[1] ? taskManager.referenceFromText(statusMatch[1]) : "";
    const tasks = taskManager.statusText(senderId, taskId);
    const { held } = alertStatus(STATE_DIR, credentials);
    const hint = held ? "\n有 " + held + " 条提醒未确认送达。确认漏收后可发送「/补发提醒」。" : "";
    await replyMessage(
      message,
      `微信桥接在线\n模型：${formatPreference(preferenceFor(senderId))}\n权限：${fullAccess ? "全权限" : "受限"}${hint}\n\n${tasks}`,
    );
    return true;
  }
  const cancelMatch = text.match(/^\/(?:cancel|取消)\s+(.+)$/i);
  if (cancelMatch) {
    const taskId = taskManager.referenceFromText(cancelMatch[1]);
    await replyMessage(message,await control(taskManager,senderId,{action:"cancel",id:taskId}).catch(e=>e.message));
    return true;
  }
  if (/^\/(?:model|模型)(?:\s|$)/i.test(text.trim())) {
    try {
      const result=modelCommand(text,await codex.models(agentWorkspace),preferenceFor(senderId),menuBySender.get(senderId));
      if(result.displayed){menuBySender.set(senderId,result.displayed);await replyMessage(message,result.text);}
      else{
        preferenceState.bySender[senderId]=result.preference;
        writeJsonPrivate(PREFERENCES_PATH,preferenceState);
        await replyMessage(message,"已设置为"+formatPreference(result.preference)+"，新任务生效。");
      }
    }catch(e){await replyMessage(message,"模型设置未确认。"+e.message.slice(0,160))}
    return true;
  }
  return false;
}

function prepareTask(message,task,inbound) {
  const before=preparing.get(task.uid) || Promise.resolve();
  const generation=task.cancelGeneration||0;
  const next=before.catch(()=>{}).then(()=>prepareOne(message,task,inbound,generation)).finally(()=>{
    if(preparing.get(task.uid)===next) preparing.delete(task.uid);
  });
  preparing.set(task.uid,next);
  return next;
}

async function prepareOne(message, task, inbound,generation) {
  try {
    const attachments = [];
    for (const item of inbound.mediaItems) {
      const attachment = await downloadInboundMedia(item, { credentials, taskId: task.id });
      if (attachment) attachments.push(attachment);
    }
    if((task.cancelGeneration||0)!==generation)return;
    const inputText = inbound.text || (attachments.length ? "请处理我发送的附件。" : "");
    const previousDeliveryPolicy = task.delivery?.slidesDeliveryPolicy || "";
    const awaitingSlidesInput = task.status === "waiting_user" && task.delivery?.awaitingSlidesInput === true;
    const slidesDeliveryPolicy = domiSlidesDeliveryPolicyFor({
      text: inputText,
      attachments,
      previousDeliveryPolicy,
      awaitingSlidesInput,
    });
    const appliedDomiPolicy = applyDomiWechatPolicyToTask(task, {
      text: inputText,
      attachments,
      slidesDeliveryPolicy,
    });
    if (slidesDeliveryPolicy) {
      const slidesContract = verifyDomiInvestmentSlidesContract();
      if (!slidesContract.ok) {
        const error = new Error(slidesContract.error);
        error.code = "DOMI_SLIDES_CONTRACT_UNAVAILABLE";
        throw error;
      }
    }
    const receipt=await taskManager.submit(task, {
      local:!!message.local,
      text: inputText,
      attachments,
      codexInput: codexInputFor({
        text: inputText,
        attachments,
        routeOverride: appliedDomiPolicy.effectiveRoute,
        previousDeliveryPolicy,
        awaitingSlidesInput,
      }),
      contextToken: message.context_token,
      runId: message.run_id,
      wantsFiles: Boolean(slidesDeliveryPolicy) || wantsFileDelivery(inputText),
      slidesDeliveryPolicy,
      slidesCorrectionAttempts: 0,
    });
    if(inbound.followUp) await replyMessage(message,"【"+task.id+"】"+receipt+"。").catch(()=>{});
    return receipt;
  } catch (error) {
    if((task.cancelGeneration||0)!==generation)return;
    if(!taskManager.activeControllers.has(task.id))taskManager.failPreparation(task,error);
    if(message.local)throw error;
    const label = error?.code === "DOMI_SLIDES_CONTRACT_UNAVAILABLE"
      ? "Slides 任务未启动"
      : inbound.mediaItems.length ? "附件处理失败" : "任务提交未确认";
    await replyMessage(message, `【${task.id}】${label}：${error?.message ?? error}`);
  }
}

async function handleMessage(message) {
  const senderId = message.from_user_id;
  if (!senderId || senderId!==credentials.ownerUserId || !rememberMessage(message)) return;
  const inbound = extractInbound(message);
  if (!inbound.text && !inbound.mediaItems.length) return;
  log(`收到微信消息 id=${messageIdentity(message)} media=${inbound.mediaItems.length}`);
  taskManager.noteInboundContext(senderId, {
    contextToken: message.context_token,
    runId: message.run_id,
  });
  // Recheck the outbox on owner activity even when a built-in command consumes the message.
  if (message.context_token) setImmediate(checkAlerts);
  if (inbound.text && !inbound.mediaItems.length && await handleBuiltIn(message, inbound.text)) return;
  const choice=pendingChoices.get(senderId);
  const selection=inbound.text.trim().match(/^(?:选|回复)?(?:【)?[Ww]?(\d{1,6})(?:】|号任务)?$/);
  if (choice && selection && !inbound.mediaItems.length) {
    const id="W"+selection[1].padStart(2,"0");
    if(Date.now()>choice.expires || !choice.candidates.includes(taskManager.task(id)?.uid)){
      if(Date.now()>choice.expires)pendingChoices.delete(senderId);
      await replyMessage(message,"归属选择已失效或编号不符，请重新引用任务发送。");return;
    }
    Object.assign(inbound,choice.inbound,{quotedText:"【"+id+"】",targetId:id});
    pendingChoices.delete(senderId);
  }
  const refs=[...new Set([...inbound.text.matchAll(/(?<![A-Za-z0-9_])W0*(\d{1,6})(?!\d)/gi)].map(m=>"W"+m[1].padStart(2,"0")))];
  if(refs.length>1){
    if(!inbound.mediaItems.length && /对比|比较/.test(inbound.text)){
      try{
        const compare=taskManager.compare(senderId,refs,inbound.text);
        await replyMessage(message,"【"+compare.id+"】已建立独立对比任务，等待 "+refs.join("、")+" 完成。");
      }catch(e){await replyMessage(message,e.message.slice(0,160))}
    }else await replyMessage(message,"同时提到了多个任务，请分别指定要操作的任务，或明确要求对比。");
    return;
  }
  let op=!inbound.mediaItems.length && parseControl(inbound.text,inbound.quotedText);
  if(!op && !inbound.mediaItems.length){
    const hits=taskManager.recentTasks(senderId,Infinity).filter(t=>t.subject && inbound.text.startsWith(t.subject));
    if(hits.length){
      const named=parseControl(inbound.text.slice(hits[0].subject.length));
      if(named && !named.id){
        if(hits.length!==1){await replyMessage(message,"有多项同名任务，请指定编号。");return;}
        op={...named,id:hits[0].id};
      }
    }
  }
  if(op && (op.id || op.action==="status")){
    try{await replyMessage(message,await control(taskManager,senderId,op))}
    catch(e){await replyMessage(message,e.message.slice(0,160))}
    return;
  }
  if(op&&!op.id) {
    const active=taskManager.recentTasks(senderId,Infinity).filter(t=>["queued","running","waiting_user"].includes(t.status));
    if(active.length===1){
      await replyMessage(message,await control(taskManager,senderId,{...op,id:active[0].id}));
    }else await replyMessage(message,"请引用对应任务或在指令前加任务编号。");
    return;
  }
  const forced=taskManager.state.forceNew?.[senderId] && !taskReferenceToken(inbound.text) && !inbound.targetId;
  if(forced)delete taskManager.state.forceNew[senderId];
  const route=forced ? {task:taskManager.createTask(senderId,inbound.text),isNew:true}
    : inbound.targetId ? {task:taskManager.task(inbound.targetId),isNew:false,routingReason:"explicit_reference"}
    : taskManager.resolveTask({senderId,text:inbound.text,quotedText:inbound.quotedText,hasMedia:!!inbound.mediaItems.length});
  const { task, isNew, routingReason, ambiguousTasks, missingTaskId } = route;
  if (missingTaskId) {
    await replyMessage(message, `没有找到任务【${missingTaskId}】。请发送 /tasks 查看最近任务，或直接描述一个新任务。`);
    return;
  }
  if (ambiguousTasks?.length) {
    if(choice && choice.expires>Date.now() && !selection) {
      await replyMessage(message,"还有一条待确认的补充。请先回复任务编号，再重发本条；也可以直接引用目标任务重新发送。");
      return;
    }
    pendingChoices.set(senderId,{inbound,candidates:ambiguousTasks.map(t=>t.uid),expires:Date.now()+600000});
    await replyMessage(message,"这条补充属于哪个任务？10 分钟内直接回复编号，无需重发。\n"+
      ambiguousTasks.map(t=>"【"+t.id+"】"+t.title).join("\n"));
    return;
  }
  if(task.senderId!==senderId) return;
  if(op && !isNew){
    await replyMessage(message,await control(taskManager,senderId,{...op,id:task.id}));
    return;
  }
  inbound.followUp=!isNew;
  if(/(?:先别|不要|暂停|暂缓|暂不)(?:入库|归档)/.test(inbound.text)){
    taskManager.hold(task,true);
  }
  const shouldFlushPending = !isNew && shouldFlushPendingDeliveriesForMessage(inbound.text);
  const existingResultRequest = targetsExistingResult({
    text: inbound.text,
    routingReason,
    hasFinalResponse: Boolean(task.finalResponse),
  });
  const existingResultWasPending = existingResultRequest && task.delivery?.status === "pending";
  const flushedDeliveries = shouldFlushPending
    ? await taskManager.flushPendingDeliveries(senderId, task.id, 1, { preferredOnly: true })
    : [];
  if (existingResultRequest) {
    if (existingResultWasPending) return;
    if (!flushedDeliveries.includes(task.id)) {task.localTurn=false;await taskManager.redeliver(task, { wantsFiles: true });}
    return;
  }
  try {
    if (isNew) await replyMessage(message,"已收到任务【"+task.id+"】"+task.title+"。");
  } catch (error) {
    log(`任务 ${task.id} 接收回执发送失败，但任务仍会入队：${error?.message ?? error}`);
  }
  void prepareTask(message, task, inbound).catch(()=>log("任务准备回执异常"));
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    stopping = true;
    log(`收到${signal}，正在停止…`);
  });
}

log(`微信桥接已启动。权限=${fullAccess ? "全权限" : "受限"} 并发任务=2 Codex=${codexConnection.managed ? "Domi受管Runtime" : "SDK Runtime"}`);
const poll=serveLocal(taskManager,credentials.ownerUserId,STATE_DIR,(task,text)=>
  prepareTask({local:true},task,{text,mediaItems:[]}));
await poll();
const health={startedAt:Date.now(),pid:process.pid,entry:process.argv[1],lastPollAt:0};
const saveHealth=()=>writeJsonPrivate(path.join(STATE_DIR,"health.json"),health);
saveHealth();
setInterval(()=>poll().catch(()=>log("本地任务更新失败")),1000).unref();
const pump=alertPump(STATE_DIR,credentials,sender=>{
  const current=readJson(CREDENTIALS_PATH,null);
  if(current?.accountId!==credentials.accountId||current?.ownerUserId!==sender)return null;
  return taskManager.state.contextBySender?.[sender];
});
function checkAlerts() {
  if (!stopping) pump().catch(() => log("提醒投递状态待核对"));
}
setInterval(checkAlerts, 15000).unref();
while (!stopping) {
  try {
    const response = await getUpdates({
      baseUrl: credentials.baseUrl,
      token: credentials.token,
      cursor,
    });
    if (response.ret && response.ret !== 0) {
      throw new Error(`getupdates ret=${response.ret}: ${response.errmsg ?? "unknown error"}`);
    }
    if(stopping)break;
    if(Date.now()-health.lastPollAt>15000){health.lastPollAt=Date.now();saveHealth()}
    for (const message of response.msgs ?? []) await handleMessage(message);
    if (typeof response.get_updates_buf === "string") {
      cursor = response.get_updates_buf;
      writeJsonPrivate(SYNC_PATH, { cursor });
    }
  } catch (error) {
    log(`收取微信消息失败：${error?.message ?? error}；5秒后重试。`);
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}
log("微信桥接已停止。");
