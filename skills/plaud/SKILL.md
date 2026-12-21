---
name: plaud
description: 安全访问本机 PLAUD 录音，上传用户明确提供的本地音频或已获授权的公开播客音频，查询文件状态，触发生成，等待并下载 transcript，并维护 domi 的可恢复处理队列。当用户提到 PLAUD、上传已有录音、未生成录音、生成文字稿、下载 transcript、同步 PLAUD、播客纪要或运行 domi 录音整理工作流时使用。使用插件内置的安全 CLI，不输出鉴权头，也不调用旧版自动写飞书 pipeline。
---

# PLAUD

使用插件自带的安全 CLI 访问 PLAUD。鉴权来自用户在 domi 专用 Chrome／Tabbit Profile 中亲自登录的 PLAUD 账号；不得读取或复制用户日常浏览器 Profile。任何授权头、Cookie 或浏览器 Profile 都不得写入插件、工作产物或消息。

用户明确要求发送、下载或查看已取得的实际 transcript／音频文件时，完整读取并执行[跨客户端真实附件交付](../domi-router/references/artifact-delivery.md)；复用经验证的现有 artifact，不得以普通路径、source link、原始内部文件指令或重新运行 PLAUD 流程代替附件交付。

## 入口

从本 `SKILL.md` 所在目录解析脚本绝对路径：

```text
scripts/plaud.js
```

使用 `node <resolved-script-path> <command> ...` 调用。需要完整参数说明时读取 [references/commands.md](references/commands.md)。

## 插件独立使用

首次连接或变更开关，按[本机工具](../domi-router/references/local-tools.md)执行。未配置时先引导本人登录。仅当本人明确要求改名时，刷新列表核对账号、唯一 fileId 和原标题，再调用 `rename <fileId> <原标题> <新标题>`。参数独立传递，回读未确认先刷新，禁止重放。

## 用户设置守卫

运行任何 PLAUD 命令前，先读取环境变量 `DOMI_CONFIG_PATH` 指向的 JSON 配置（只读取，不在输出中打印配置内容）：

- `plaudConnectionMode: "disabled"`：立即停止，不运行 `doctor`、`queue`、上传、生成、下载或任何其他 PLAUD 命令；告诉用户可在 domi“设置 → 录音转写”中开启。
- `plaudConnectionMode: "enabled"`：继续本 Skill。
- `plaudBrowser`：只接受 `chrome` 或 `tabbit`；CLI 使用同一配置目录下权限为 `0700` 的 domi 专用 Profile，不得改读浏览器 `Default` Profile。
- 配置文件或该字段不存在：仅视为旧版本兼容状态；仍须遵循下方授权与安全边界，不得把缺失配置解释为新的上传授权。

用户选择“暂时不用”后，任何通用工作流都不得为了健康检查、诊断或恢复队列而探测浏览器或 PLAUD。

## 只查看最近录音

用户只要求查看最近录音或翻页时，先按配置检查设置，使用 doctor 和 connection 验证，再运行 `recent 20 0`。需要翻页时使用上一页返回的 nextOffset。展示简短编号、标题、录音日期、时长、转写状态和本地处理阶段。编号只在本次清单有效，后续按绑定的 fileId 操作，不能根据刷新后的排序重选。列表不触发下载、生成、改名或归档。连接失败、授权失效、列表为空应明确区分。用户指明单条录音时遵循精确 ID 流程，不扩展到其他录音。

## 账户内已有录音的标准流程

**已验证本地文字稿／客户端会议信息卡片优先**：客户端已经绑定精确 `fileId`，并通过纯本地 `context-prepare` 校验文字稿时，先在同一张卡片展示基于该文字稿的回忆提示和背景填写区。此分支不运行 `doctor`、`connection`、`pending`、浏览器或重新下载，不为询问固定背景问题启动完整 Router／ASR 任务。回忆提示只帮助辨认录音，提及或疑似姓名不等于已确认参会人。用户提交或明确“直接处理”后，由 `context-submit` 原子保存 `provided|skipped`、原始回答和来源 turn；详见 [本地会议信息交接](references/meeting-context.md)。已 `context_ready` 直接复用，后续／完成阶段不得回退。

以下 1–5 步只适用于 PLAUD 账户里已经存在、但尚未生成或整理的录音。若用户明确提供精确本地 `audioPath` 并要求上传／生成，直接走“本地录音上传与转写”分支；不得先运行 `queue`、`pending` 或 `sync-pending`。旧版遗留的 `workflowKind=quick-discussion` 只用于恢复同一既有录音，不得启动新录音。

1. 只有确需远端读取、生成或下载时，先运行 `doctor` 检查 Node、用户所选 Chrome／Tabbit 和内置依赖，再运行 `connection` 发起一次只读远端验证；未验证登录时停止并让用户回到 domi 设置完成登录。已校验本地文字稿按上方本地分支继续。
2. 运行 `queue`，优先恢复之前已生成但尚未完成纪要、评分、文档归档或入库的项目；对 `notes_project`、`reviewed`、`documented` 项先运行 `verify <fileId>` 只读核验审计与文件哈希。
3. 运行 `pending 100` 查询最近未生成文字稿的录音。
4. 用户明确要求生成或运行 domi 主工作流时，运行 `sync-pending <count> <outDir> [timeoutSec] [pollSec]`。
5. 使用返回的 `transcriptPath` 生成简短回忆提示，在运行下游 Skill 前确认对话背景和参会人；每完成一阶段就调用 `mark` 更新队列。

批量同步会在提交前持久化状态，确认成功后记录回执。短暂网络错误只重试读取；已提交、提交结果不明或旧版失败记录，均先用原 `fileId` 检查与下载，不因远端列表尚未更新而重复生成。等待超过本轮预算表示仍需后续读取，不代表远端转写失败。恢复成功后保留已经完成的背景确认、纪要与归档阶段。

只恢复上述已有任务时使用 `recover-pending <count> <outDir> [timeoutSec] [pollSec]`。它只检查本地队列中保存的精确录音 ID 并下载已有文字稿，不提交生成，也不会把账户内的新录音带入后台处理。

## 本地录音上传与转写

用户明确提供已经存在、经过音频校验的 `audioPath` 并要求上传／生成后，运行：

```text
transcribe-local <audioPath> [outDir] [timeoutSec] [pollSec] [title] [--workflow-id ID] [--adopt-file-id ID] [--retry-upload] [--retry-generation]
```

- 该命令按源音频 SHA-256 去重，使用稳定远端标题上传，只对返回的精确 `fileId` 触发一次生成，再等待并下载 transcript；不得改用 `pending` 或 `sync-pending` 猜测刚上传的文件。
- `--workflow-id` 仅用于恢复旧版已经存在的 `quick-discussion` 状态，必须复用原 16 位 ID；新请求不得创建该 ID。不带该参数的普通本地转写标记为 `local_transcription`，不得进入快速讨论终态。
- `transcript_ready`、`generating`、`generation_submitting`、`generation_unknown`、`generation_timeout` 或 `download_failed` 重试时复用既有 `fileId`，优先下载，不得重新上传或盲目重新生成。
- `upload_unknown` 表示 PLAUD 可能已确认上传但响应丢失。命令会先多次按稳定标题恢复；远端仍不可见时必须保留该阶段并稍后重试。只有用户明确同意可能重复上传时才追加 `--retry-upload`。
- `upload_recovery_ambiguous` 会在队列中列出候选 `uploadCandidateFileIds`。用户明确选定其中一条后，用 `--adopt-file-id <fileId>` 恢复；CLI 仍会验证该 ID 的远端标题与本地音频的稳定标题完全一致，不接受任意 ID。
- `generation_submitting`、`generation_unknown` 或 `generation_timeout` 长时间仍无文字稿时，报告生成请求结果不确定并暂停。只有用户明确同意可能重复提交生成请求后，才可用同一命令追加 `--retry-generation`；该选项只接受上述三个阶段，并在重提前再下载检查一次，仍无文字稿才提交并记录确认时间。
- 输出只使用白名单字段，不得返回预签名 URL、`uploadId`、`objectName`、API 原始响应、Cookie 或鉴权头。

### 公开播客音频交接

当上游 `domi-router`／`investment-radar` 已按播客契约提供经过校验的 `audioPath`、`episodeUrl`、`episodeId` 和上传授权时，也使用同一 `transcribe-local` 命令，但必须遵守：

- 只接受公开、免费、无 DRM 的直接音频文件；下载规则和授权状态由 `investment-radar/references/podcast-ingestion.md` 决定。本 Skill 不自行抓网页、不读取浏览器 Cookie，也不尝试平台私有 API。
- 单次用户操作或信源 `autoProcess=true` 才构成上传授权。仅“添加播客信源”不授权上传。
- 不带 `--workflow-id`，保留为 `local_transcription`；稳定标题包含节目短名、发布日期和单集 ID 短哈希，但不得包含用户私人标签。
- PLAUD transcript 成功后，把 `sourceKind=podcast`、`transcriptProvider=plaud` 与公开 episode 元数据交回 Router。下游 `asr-notes` 只能读取 `transcriptPath`，不得重新对音频运行本地 ASR。
- PLAUD 关闭、登录失效、连接失败或生成超时时，保留精确 `fileId`／阶段并暂停；不得回退到 Qwen、Whisper 或其他转写服务。
- 上传确认后是否删除临时播客音频由上游保留策略决定；上传或生成结果不确定时不得删除。

## 安全边界

- 禁止调用全局 CLI 的 `plaud auth`；它会输出鉴权头。
- 禁止调用旧版 `plaud pipeline ...`；该流程会自行启动 Codex 并写飞书，不属于 domi 的受控链路。
- `connection`、`status`、`pending`、`queue`、`verify` 和 `doctor` 是只读操作。
- `capabilities` 只返回本地命令能力，不访问浏览器或 PLAUD；`recover-pending` 只读取远端并保存已有文字稿，不上传音频或提交生成。
- `context-prepare`、`context-submit` 只处理当前连接范围内指定 `fileId` 的本地文字稿及背景；客户端主进程须先验证该 ID 属于当前连接的成功列表。缺稿返回 `PLAUD_CONTEXT_TRANSCRIPT_REQUIRED`，不能自动下载。只读准备或关闭卡片不表示用户选择跳过。
- `login` 只打开 domi 专用浏览器 Profile 并等待用户亲自登录；不得代填账号密码。`logout` 只删除所选 domi 专用 Profile。
- 除用户明确触发 `login` 外，CLI 必须通过 macOS 的隐藏后台启动模式运行专用浏览器，不得激活 Chrome／Tabbit 的日常窗口；同一专用 Profile 的命令必须串行执行，禁止通过重复启动生成多个 `Plaud Web` 标签页。
- `sync-pending` 会在 PLAUD 中触发生成。只有用户明确要求生成、同步或运行 domi 主工作流时才能执行。
- `transcribe-local` 会把本地音频上传到 PLAUD 并触发生成。只有用户本轮明确提供已有音频并要求上传／生成，或恢复旧版已经取得授权且绑定精确工作流 ID 的遗留项时才能执行；历史消息、录音停止或文件存在本身不构成上传授权。
- 对公开播客，用户为单集点击“生成纪要”或为信源明确开启“自动处理”视为对应范围的上传／生成授权；默认关闭，停用后不再处理新单集。
- `--retry-upload` 与 `--retry-generation` 都是结果不确定后的显式风险恢复选项；必须分别取得用户对“可能重复上传”或“可能重复提交生成”的明确同意，不得自动追加。
- 用户在 domi 中点击“同步 PLAUD 并生成文字稿”即明确授权处理当前读取到的全部待生成录音；不得再按数量追加二次确认。登录、网络、旧缓存和结果不确定时仍须按本节其他边界停止或恢复。
- 默认把下载文件写到当前工作区的 `work/domi/plaud/<run-id>/`；不要写入插件目录。
- 不得把 `~/.plaud-cli`、`~/.domi`、domi 专用浏览器 Profile、Cookies 或鉴权信息复制进输出目录。

## 队列阶段

`queue` 保存于 `~/.domi/plaud-workflow.json`，只包含文件标识、产物路径、处理阶段，以及用户提供的必要对话背景和参会人摘要；不得保存完整文字稿、无关聊天内容或任何认证信息。

- `generating`：已触发 PLAUD 生成。
- `uploading` / `uploaded`：本地录音正在上传，或已取得精确 PLAUD `fileId`。
- `upload_failed`：上传在确认前明确失败，可在用户原有上传授权范围内恢复。
- `upload_unknown` / `upload_recovery_ambiguous`：上传确认结果不明，或稳定标题匹配到多个远端文件；不得自动重复上传。歧义项只可用用户选定且经精确标题校验的 `--adopt-file-id` 恢复。
- `generation_submitting` / `generation_unknown`：生成请求正在提交，或请求结果不明；优先轮询下载。持续无结果时只能在用户明确同意后用 `--retry-generation` 恢复。
- `download_failed`：文字稿下载异常；复用同一 `fileId` 重试下载。
- `transcript_ready`：文字稿已下载，尚未向用户询问对话背景和参会人。
- `context_pending`：已发送文字稿回忆提示，等待用户补充或明确跳过。
- `context_ready`：用户已提供具体信息，或未提供具体信息并选择继续；等待整理纪要。
- `notes_project`：项目纪要已完成实体、数字、学历、履历、模型归因、完整性和编辑审查，等待投资评分。新标记必须提交`notesAudit`与`notesQuality:{evidenceIndexPath,qaReceiptPath}`；CLI检查当前队列文字稿的全源覆盖、实际正文摘录和哈希绑定。它不能代替模型判断事实与语义。详见[命令与示例](references/commands.md)。
- `notes_non_project`：非项目纪要，流程结束；新标记同样必须提供`notesQuality`，不因非项目分类跳过内容质量检查。
- `reviewed`：投资快评已完成，评分/评级及学历、履历、模型归因一致性声明已绑定到快评文件哈希，等待写入当前锁定资料库后端的结构化记录、主文档与材料目录。
- `documented`：当前锁定后端的主文档、材料目录和结构化项目记录已写后验证，等待最终闭环标记；`storageReceipt.backend` 必须保持 `local` 或 `legacy_feishu_primary`，历史队列沿用原始后端恢复，不能顺带迁移。
- `managed`：当前锁定资料库后端的结构化记录、主文档与材料目录闭环完成。本地主库下，飞书已连接时可由 Router 围绕当前实体做非阻塞只读参考；飞书副本只有本轮用户明确要求且受控导出成功时才另行记录，不影响本阶段。没有本轮飞书写指令时不得调用导出交接，也不得把副本缺失列为待处理或未完成。
- `discussion_notes_ready`：快速讨论的完整纪要已生成，并绑定文字稿、上下文和纪要哈希；等待讨论摘要。
- `discussion_complete`：完整纪要与讨论摘要均已生成并绑定哈希，快速讨论流程结束。
- `generation_timeout`：本轮等待已结束，远端仍可能继续处理；稍后只检查和下载，不重新生成。
- `generation_failed`：新记录表示明确拒绝；旧版本也曾把读取失败写成此阶段，没有确定拒绝证据时按结果不明恢复。
- `failed`：按具体错误恢复，不得直接标记完成。

禁止把失败项目直接标为完成。账户内已有录音的批处理在重新运行时先处理 `queue`；旧版快速讨论恢复时按其精确 `workflowId` 和音频继续，不先处理无关队列项，也不得启动新录音。

## 依赖

- macOS 与 Node.js。
- domi 安装包内置、仅处理本地文件且关闭网络能力的 LGPL FFmpeg/ffprobe（把 `mac-recording` 的 M4A 等格式转为 PLAUD 可接收的 Opus）；在客户端外单独调用 Skill 时可回退到用户 PATH 中的版本。
- 用户选择的 Google Chrome 或 Tabbit；PLAUD 登录只存在于 domi 专用 Profile。
- 插件内置的 `playwright` 依赖和 PLAUD 客户端代码。
