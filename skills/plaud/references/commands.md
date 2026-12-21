# PLAUD 安全 CLI

从 `skills/plaud/SKILL.md` 所在目录解析 `scripts/plaud.js` 的绝对路径，以下以 `<plaud-cli>` 代替。

## 命令

```bash
node <plaud-cli> doctor [chrome|tabbit]
node <plaud-cli> login [chrome|tabbit]
node <plaud-cli> connection [chrome|tabbit]
node <plaud-cli> logout [chrome|tabbit]
node <plaud-cli> recent [limit] [offset]
node <plaud-cli> status [limit]
node <plaud-cli> pending [limit]
node <plaud-cli> rename <fileId> <expectedTitle> <newTitle>
node <plaud-cli> queue
node <plaud-cli> verify <fileId>
node <plaud-cli> sync-pending [count] [outDir] [timeoutSec] [pollSec]
node <plaud-cli> recover-pending [count] [outDir] [timeoutSec] [pollSec]
node <plaud-cli> capabilities
node <plaud-cli> transcribe-local <audioPath> [outDir] [timeoutSec] [pollSec] [title] [--workflow-id ID] [--adopt-file-id ID] [--retry-upload] [--retry-generation]
node <plaud-cli> download <fileId> [outDir]
node <plaud-cli> mark <fileId> <stage> [artifactPath|-] [metadataJson]
```

## 行为

- `doctor`：不登录 PLAUD，只检查运行环境、所选浏览器、Playwright，以及 domi 内置 FFmpeg/ffprobe；客户端外单独调用时可使用 PATH 中的音频工具。
- `login`：打开 domi 专用 Chrome／Tabbit Profile，等待用户亲自登录，并通过一次只读远端请求验证账号；不读取日常浏览器 Profile。
- `connection`：用当前 domi 专用 Profile 发起只读远端验证，返回浏览器类型和不可逆账号指纹，不返回账号标识或鉴权信息。
- `logout`：只删除所选 domi 专用浏览器 Profile；不影响用户日常 Chrome／Tabbit Profile。
- `recent` 只读近期录音，包括已转写和未转写项。每页 1–99 条。按返回的 nextOffset 继续原顺序，不逐条请求详情。
- `status`：读取最近文件的聚合状态。
- `pending`：只返回尚无文字稿且无摘要的录音，字段经过清理，不包含鉴权信息。
- `queue`：读取 `~/.domi/plaud-workflow.json` 中尚未结束的 domi 处理项。
- `verify`：只读校验指定队列项的 `notesAudit`、`notesQuality`、`reviewAudit`、评分/评级和已绑定文件SHA-256；新纪要还检查全源分段覆盖与实际正文摘录。旧记录缺少覆盖凭据时显示`legacy-unverified`，不冒充新版内容验证通过；不改写旧记录。失败时输出`ok:false`并以非零状态退出。
- `sync-pending`：触发最多 `count` 条未生成录音，同时恢复已有提交记录，轮询等待 transcript，下载 JSON 和 Markdown，并写出 manifest。提交前持久化状态，已提交或提交结果不明的录音只检查与下载，短暂网络错误有界重试读取，不重复生成。
- `recover-pending`：只读取本地队列中的未完成录音 ID，补下载已有文字稿，不列举或生成新录音；默认最多 100 条、本轮等待 30 秒、间隔 3 秒。后台恢复使用此命令，不得替换成 `sync-pending`。
- `capabilities`：只返回命令与结果格式能力，不启动浏览器或访问远端。
- `transcribe-local`：对一条已校验的本地音频计算 SHA-256；MP3/ASR/Opus 直接上传，其余受支持格式用 domi 内置的离线 FFmpeg 转为单声道 Opus，再按稳定标题去重上传。只针对上传返回的精确 `fileId` 触发生成并下载 transcript。`--workflow-id` 把该音频绑定到快速讨论；不带时为普通 `local_transcription`，也用于上游已校验、已取得单集／信源授权的公开播客临时音频。播客成功后必须把 `transcriptPath` 与 `transcriptProvider=plaud` 交给下游，禁止本地 ASR。`--adopt-file-id` 只用于用户从歧义候选中明确选择一条且远端稳定标题校验通过的恢复。`--retry-upload` 仅用于用户明确接受 `upload_unknown` 可能导致重复上传的情况；`--retry-generation` 仅用于用户明确接受 `generation_submitting/generation_unknown/generation_timeout` 可能导致重复提交生成请求的情况。
- `download`：下载指定 fileId 的 transcript，不重新触发生成。
- `mark`：更新 domi 工作流阶段。`metadataJson` 必须是 JSON 对象。
  - 新标记／修订`notes_project`和`notes_non_project`都必须带`notesQuality:{evidenceIndexPath,qaReceiptPath}`；两条路径为绝对路径，索引中的transcript必须与当前队列文字稿一致，QA必须绑定本次纪要与索引。先执行[纪要全源覆盖检查](../../asr-notes/references/source-coverage.md)，完成模型完整性与编辑审查。程序拒绝未审源段、无真实正文落点、过期哈希或仅手写布尔通过的结果。
  - `notes_project` 只能从 `context_ready` 进入（已生成项目纪要的重试、纠正分类、旧队列回补审计，或显式重开已完成记录除外），必须提供实际存在的纪要文件和新的 `notesAudit`。除原有实体/数字/学历字段外，还必须包含：`careerLedgerComplete=true`、`modelWorkLedgerComplete=true`、`attributionConsistency=true`、非负整数 `careerClaimCount/modelWorkClaimCount`、`unresolvedDefinitiveCareerClaims=0`、`unresolvedDefinitiveModelWorkClaims=0`。CLI 自动计算并保存纪要 SHA-256，不接受继承旧审计来批准另一份文件。
  - `reviewed` 只能从 `notes_project` 进入或同阶段重试，必须提供实际存在的快评文件、新的 `score`/`rating` 和 `reviewAudit`：`status=passed`、`educationConsistency=true`、`careerModelConsistency=true`。`score` 必须为 1-10 的整数且禁用 5，`rating` 必须为 B/A/S。CLI 自动绑定快评 SHA-256，并在进入 `documented`、`managed` 前重新校验纪要与快评文件未变化。
  - `documented` 只能从 `reviewed` 进入或同阶段重试。新流程按本轮锁定后端要求经过回读的 `storageReceipt`：本地主库使用 `backend=local`、`projectId`、`documentUri/libraryPath`；旧飞书主库兼容分支使用 `backend=legacy_feishu_primary`、`recordId`、`documentUri/libraryPath`。两者都要求记录、文档、材料三项验证。旧队列无 `storageReceipt` 时仍识别原有 Wiki token，用于恢复原始后端；不得暗中迁移或另建第二套记录。
  - `managed` 只能从 `documented` 进入或同阶段重试：本地主库要求 `projectId`，旧飞书主库兼容分支要求 `recordId`；CLI 会拒绝从 `reviewed` 直接跳过归档。
  - `discussion_notes_ready` 只能从 `context_ready` 进入或同阶段重试，且记录必须有 `workflow=quick_discussion`、合法 `workflowId` 与非空 `discussionTopic`；CLI 自动把工作流身份、主题、文字稿、规范化上下文与纪要 SHA-256 绑定。`mark` metadata 不得覆盖 `workflow/workflowId`、源音频身份、文字稿路径或讨论审计字段。
  - `discussion_complete` 只能从 `discussion_notes_ready` 进入或同阶段重试，必须提供讨论摘要文件；CLI 会重新校验纪要输入指纹并绑定摘要 SHA-256。

## mark 示例

原生客户端会议信息卡片使用纯本地 `context-prepare <fileId> <JSON|->` 与 `context-submit <fileId> <JSON|->`；重登录后的明确确认使用 `context-rebind <fileId> <JSON|->`，保留阶段与原始回答。`-` 从 stdin 读取 JSON，避免在进程参数中暴露背景原文。完整字段、CAS、幂等和上下文 artifact 合同见 [本地会议信息交接](meeting-context.md)。不要用无条件 `mark context_ready` 代替该接口。

```bash
node <plaud-cli> mark FILE_ID notes_project /absolute/path/to/notes.md '{"notesQuality":{"evidenceIndexPath":"/absolute/path/to/evidence-index.json","qaReceiptPath":"/absolute/path/to/qa-receipt.json"},"notesAudit":{"status":"passed","evidenceLedgerComplete":true,"degreeIsolation":true,"claimConsistency":true,"careerLedgerComplete":true,"modelWorkLedgerComplete":true,"attributionConsistency":true,"educationClaimCount":3,"careerClaimCount":8,"modelWorkClaimCount":6,"unresolvedDefinitiveEducationClaims":0,"unresolvedDefinitiveCareerClaims":0,"unresolvedDefinitiveModelWorkClaims":0}}'
node <plaud-cli> mark FILE_ID notes_non_project /absolute/path/to/notes.md '{"notesQuality":{"evidenceIndexPath":"/absolute/path/to/evidence-index.json","qaReceiptPath":"/absolute/path/to/qa-receipt.json"}}'
node <plaud-cli> mark FILE_ID context_pending - '{"contextPromptedAt":"2026-07-12T12:00:00Z","recallSummary":"AI Agent项目交流，提到融资和客户试点"}'
node <plaud-cli> mark FILE_ID context_ready - '{"discussionTopic":"产品路线讨论","contextStatus":"provided","conversationType":"创始人项目交流","participants":["某公司创始人张三","某基金李四"]}'
node <plaud-cli> mark FILE_ID context_ready - '{"contextStatus":"skipped"}'
node <plaud-cli> mark FILE_ID discussion_notes_ready /absolute/path/to/notes.md
node <plaud-cli> mark FILE_ID discussion_complete /absolute/path/to/discussion-brief.md
node <plaud-cli> mark FILE_ID reviewed /absolute/path/to/review.md '{"score":8,"rating":"A","reviewAudit":{"status":"passed","educationConsistency":true,"careerModelConsistency":true}}'
node <plaud-cli> mark FILE_ID documented - '{"projectId":"prj_xxx","storageReceipt":{"backend":"local","projectId":"prj_xxx","documentUri":"file:///.../项目主页.md","libraryPath":"/absolute/project/path","recordVerified":true,"documentVerified":true,"filesVerified":true,"status":"managed"}}'
node <plaud-cli> mark FILE_ID managed - '{"action":"updated","projectId":"prj_xxx","storageReceipt":{"backend":"local","projectId":"prj_xxx","documentUri":"file:///.../项目主页.md","libraryPath":"/absolute/project/path","recordVerified":true,"documentVerified":true,"filesVerified":true,"status":"managed"}}'
node <plaud-cli> mark FILE_ID documented - '{"storageReceipt":{"backend":"legacy_feishu_primary","recordId":"rec_xxx","documentUri":"https://.../wiki/...","libraryPath":"/absolute/project/path","recordVerified":true,"documentVerified":true,"filesVerified":true,"status":"managed"}}'
node <plaud-cli> mark FILE_ID managed - '{"action":"updated","storageReceipt":{"backend":"legacy_feishu_primary","recordId":"rec_xxx","documentUri":"https://.../wiki/...","libraryPath":"/absolute/project/path","recordVerified":true,"documentVerified":true,"filesVerified":true,"status":"managed"}}'
node <plaud-cli> mark FILE_ID failed - '{"error":"reason"}'
```

允许阶段：`uploading`、`uploaded`、`upload_failed`、`upload_unknown`、`upload_recovery_ambiguous`、`generation_submitting`、`generating`、`generation_unknown`、`generation_failed`、`generation_timeout`、`download_failed`、`transcript_ready`、`context_pending`、`context_ready`、`notes_project`、`notes_non_project`、`reviewed`、`documented`、`managed`、`discussion_notes_ready`、`discussion_complete`、`failed`。

## 输出约定

所有命令将机器可读 JSON 写到 stdout。`sync-pending` 同时在输出目录写入 `domi-plaud-manifest-<timestamp>.json`。调用方必须从 JSON 字段读取 `fileId`、`fileName`、`transcriptPath` 和 `manifestPath`，不要从人类可读日志猜测路径。

批量结果保留 `ok`、`stage` 和 `error`，并提供 `outcome`：`ready` 表示已有本地文字稿，`waiting` 表示等待远端结果，`retryable` 表示读取暂时受阻，`failed` 表示需要处理的错误。`retryable` 只允许恢复读取，不授权重新提交生成。只有 `ready` 的 `ok` 为 `true`；不得把其他三类全部解释成“生成失败”或“需要重新生成”。

## 恢复规则

- `transcript_ready`：先展示文字稿回忆提示并确认背景；客户端卡片可程序化完成，提交后直接从 `context_ready` 进入 `asr-notes`。尚未回答不得直接调用 `asr-notes`。
- `context_pending`：等待用户补充；用户提供具体信息或表示不知道、跳过、直接处理后，标记为 `context_ready`。
- `context_ready`：从文字稿和已保存的上下文继续调用 `asr-notes`。
- `notes_project`：先运行 `verify <fileId>`；通过后从纪要继续调用 `investment-review`，旧记录缺审计时先重做事实审计并重新标记 `notes_project`。
- `reviewed`：先运行 `verify <fileId>`；通过后从快评继续完成当前锁定后端的结构化记录、主文档和项目材料目录归档，旧记录缺审计时回退重做审计。
- `documented`：复用已保存的 `storageReceipt`，按其中锁定的 `local` 或 `legacy_feishu_primary` 后端核验记录、主文档与材料目录后进入 `managed`；不得重复创建文档、目录或第二套项目。没有新式回执的历史队列沿用其原始 Wiki／本地材料字段恢复，不得顺带迁移。
- `notes_non_project` 和 `managed` 是结束状态，不出现在 `queue`。
- `generation_timeout` 不代表 PLAUD 已停止处理。稍后先尝试 `download <fileId>`；成功后标记为 `transcript_ready`，不要再次生成。
- `PLAUD_GENERATION_NOT_SUBMITTED` 表示本轮尚未提交这一条，不能称为“正在生成”；后台恢复不补交 POST，下一次用户主动同步时处理。
- 新版记录带有匹配当前尝试的明确拒绝回执时，下一次用户主动 `sync-pending` 可以重新提交；仍会先检查已有文字稿。后台 `recover-pending` 和旧版模糊失败不会重交。
- `upload_unknown` 先重新运行同一 `transcribe-local` 等待稳定标题出现，不得默认追加 `--retry-upload`。
- `upload_recovery_ambiguous`：从 `queue` 读取 `uploadCandidateFileIds`，让用户明确选择后，用同一命令追加 `--adopt-file-id <所选ID>`；CLI 校验不通过时继续暂停，不得猜测。
- `generation_unknown`、`generation_timeout` 和 `download_failed` 都复用已保存的精确 `fileId` 继续下载，不重新上传或重复生成。
- `generation_submitting`、`generation_unknown` 或 `generation_timeout` 长时间仍无文字稿时，先报告不确定性；用户明确同意潜在重复生成请求后，才用同一 `transcribe-local` 命令追加 `--retry-generation`。CLI 仍会在重提前再下载检查一次，已就绪则不重提；`download_failed` 只重试下载，不使用该选项。
- `discussion_notes_ready`：校验通过后只补讨论摘要并标记 `discussion_complete`，不得重做 PLAUD 生成或 ASR Notes。
- `discussion_complete` 是快速讨论终态，不出现在 `queue`。
