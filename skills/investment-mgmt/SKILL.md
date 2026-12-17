---
name: investment-mgmt
description: |
  管理 domi 投资资料库。新用户与完成安全导入的用户以 SQLite、Markdown 和本地附件目录为权威来源；尚未完成安全导入的旧版飞书主库用户继续沿用既有 Base、Wiki 与本地材料读写，避免客户端与插件分裂。负责分类、项目状态、评级、历史融资、最新估值、投资机构、入库时间、最后更新时间、文档索引、播客归档和数据质量。本地主库下飞书是可选知识外挂与发布平台，完整保留 Base、Wiki、Docs、Drive、IM、Contact 能力。
  当用户提到项目库、人脉库、行业信息库、投资资料库、领域/子领域、分类、项目评级、进展状态、融资、估值、投资机构、入库时间、交流文档、项目文件整理、播客归档、本地资料库、飞书知识库或多维表格搜索、读取飞书资源、创建、编辑或发送飞书内容时触发。
---

# 投资管理

查看本地项目库或人脉库时，默认按 [独立使用](../domi-router/references/standalone.md) 分列展示。单项查询和写入仍遵守下文。

用户明确要求发送、下载或查看资料库中的实际文档或附件时，完整读取并执行[跨客户端真实附件交付](../domi-router/references/artifact-delivery.md)；资料来源引用与 deliverable 附件必须区分，不得用普通路径、source link 或原始内部文件指令冒充已交付文件。

每次运行先完整读取并执行 [references/storage-backends.md](references/storage-backends.md)，再锁定一次任务内的 `repositoryBackend`：

- `local`：所有“研究并入库”“更新项目／人脉／行业动态”“同步待办事项”都写本地资料库；本文件后续规则全部适用。
- `legacy_feishu_primary`：必须完整读取并执行 [references/legacy-feishu-primary.md](references/legacy-feishu-primary.md)。既有 Base／Wiki 继续作为唯一管理主库，禁止调用本地网关写入；后续本地命令、目录和“飞书知识外挂”段仅在该 reference 没有覆盖的业务口径上适用。
- 本地主库连接飞书不切换资料库、不自动迁移结构化表，也不要求用户手工填写 Base Token、Table ID 或固定 Wiki Space ID；但连接授权仍完整保留 Base、Wiki、Docs、Drive、IM、Contact 能力。
- `local` 下飞书已连接时，项目／人物／PLAUD／研究工作流可围绕当前实体窄范围只读搜索 Wiki、Docs、Base 作为参考；执行前完整读取 [references/feishu-knowledge-extension.md](references/feishu-knowledge-extension.md)。创建、编辑或发送仍须本轮用户明确指令；已有 `delivery_only=feishu_doc|feishu_dm` 继续兼容，只有获得该指令时才完整读取 [references/delivery-channels.md](references/delivery-channels.md)。

已有项目的补充信息、第三方评价、客户反馈和后续认知更新，先完整读取[项目补充信息](references/project-updates.md)。直接呈现新增业务内容，按授权维护既有项目摘要及唯一跟踪文档。

## 本机配置

真实路径、飞书账号与文档标识属于用户运行数据，禁止写入 Skill、Git、研究正文、公开日志或诊断包。默认配置路径：

```bash
export DOMI_CONFIG_PATH="${DOMI_CONFIG_PATH:-$HOME/Library/Application Support/domi/domi-plugin-config.json}"
DOMI_REPO="<plugin-root>/scripts/domi-repo.cjs"
node "$DOMI_REPO" config get
```

- `repositoryBackend=local` 只要求 `localRepositoryDir` 和 `localDatabasePath`。缺失时提示用户在 domi“设置 → 资料连接”选择本地工作区上级目录；不得改为索要飞书资料库标识。
- `repositoryBackend=legacy_feishu_primary` 复用本机已有项目／人脉／行业 Base、Wiki 和材料目录映射；缺失时提示恢复原飞书连接配置，不要求在对话中粘贴，也不得自动初始化本地空库。

## 领域与子领域

完整遵循 [references/taxonomy.md](references/taxonomy.md)：

- SQLite 中的 canonical 领域／子领域是客户端筛选、目录与行业动态共用词表。
- 项目 `domain` 为唯一主领域，`subdomains` 可多个；目录只使用第一个主子领域。
- 用户可明确命名新子领域。先做别名归一，确认不能由现有单个或多个子领域表达，再展示“新增子领域 + 所属领域 + 受影响记录”让用户确认。
- 一级领域新增或移动子领域必须确认，不能由模型静默创建。
- 无法分类的项目进入 `3.项目库/_未分类/<项目名称>/`，不得凭文件名猜测。
- `项目名称`／`name` 使用已确认的品牌／项目简称，工商全称进入 `legalName`，旧名和中英文别名进入 `aliases`；创建、改名、归档与查重前读取[项目命名规则](references/project-names.md)。会议日期、产品／技术主题、评级和进展属于文档标题或结构化字段，禁止把 `YYYYMMDD-主体-主题-A` 一类归档标题写成公司名称。旧目录只可提供候选名；没有主页、Base 记录、独立材料或用户确认时必须进入名称审核，不得从目录名自动盖章。

分类优先级：

1. 项目已有结构化字段与用户明确判断；
2. 项目主页、研究与纪要中的主营产品／技术路线证据；
3. 高置信度关键词；
4. `_未分类` 并进入分类审核，不创建近似标签。

## 项目业务字段

| 字段 | 语义 |
|---|---|
| name | 已确认的品牌／项目简称 |
| legalName | 已核实的工商全称 |
| aliases | 已确认的旧名、中英文别名，用于查重 |
| notes | 结构化摘要，不放过程性回执 |
| domain / subdomains | 主领域与多个子领域 |
| status | 待交流、已交流、深度跟踪、已投、Miss、放弃 |
| rating | S / A / B / C；待交流项目可为空 |
| cities | 可多选城市 |
| financingHistory | 历史及进行中融资表格 |
| latestValuationUsd100m | 最新已完成轮次投后估值，单位亿美元 |
| investors | 仅记录有融资／股东证据的关注机构 |
| intakeTime | SQLite 首次创建时间，系统只读 |
| lastUpdatedAt | 最近一次实质业务内容更新的 Asia/Shanghai 日期 |

### 项目主页可读性

`项目主页.md` 是项目的快速决策入口，不是数据库字段转储。首屏必须按“项目名称 → 领域／进展／评级 → 打开项目目录 → 投资摘要 → 项目概览”排列；系统 schema、实体 ID 和同步字段只保留在 frontmatter，由客户端默认隐藏。项目概览使用人类可读日期和空值，不直接展示 ISO 时间、`null` 或内部 ID。

主页默认关联材料只突出会议纪要、投资快评、深度研究、BP／Datapack 和 IC 材料，并提供“打开项目目录”入口。PLAUD 文字稿、录音及其他底层证据继续保留在 `原始材料/`，但不在项目主页常用材料中展示；需要事实核验时再进入目录查看。

`找投资窗口` 是禁用历史值，导入时归一为 `深度跟踪`，不得恢复。评级不使用 5 分的投资快评纪律由 `investment-review` 维护；本 Skill 只保存其最终评级。

### 融资字段

读取或写入融资字段前，完整读取 [references/financing-fields.md](references/financing-fields.md)。优先用：

```bash
node <plugin-root>/skills/investment-mgmt/scripts/financing-fields.js --json-file /tmp/project-financing.json
```

- `financingHistory` 同时记录已完成和进行中融资，包含时间、轮次、投前估值、股东出资、投后估值／状态。
- `latestValuationUsd100m` 只取最新已完成轮次；进行中融资不冒充已完成估值。
- 人民币换算必须有汇率日期与来源；冲突或无法计算时保留缺口，不猜测。
- `investors` 只关注红杉、高瓴、IDG、锦秋、Monolith／励思资本、五源、蓝驰、经纬；机构仅被提及、属于创始人履历、竞品股东、在谈或 drop 均不算本项目投资。

## 进展状态与数据质量

| 状态 | 是否通常有评级 | 是否通常有交流文档 |
|---|---:|---:|
| 待交流 | 否 | 否 |
| 已交流 | 是 | 是 |
| 深度跟踪 | 是 | 是 |
| 已投 / Miss / 放弃 | 是 | 是 |

- 状态为空的新项目默认 `待交流`。
- 非待交流但无评级／无纪要，列入数据质量提示，不自动捏造。
- `lastUpdatedAt` 只在公司、团队、产品、技术、客户、融资、收入、评级、状态、分类或重要材料发生实质变化时刷新；排版、错别字和机械迁移不刷新。
- `intakeTime` 由 SQLite 首次创建自动生成，不允许外部 payload 覆盖。

## 搜索与写入

`repositoryBackend=local` 时，查询、去重和统计只走本地网关，不递归扫描全工作区；旧飞书主库分支改按 `legacy-feishu-primary.md` 查询既有 Base／Wiki：

```bash
node "$DOMI_REPO" project search --query "公司名"
node "$DOMI_REPO" person search --query "姓名"
node "$DOMI_REPO" news list --from <ISO时间> --to <ISO时间>
```

项目搜索匹配名称、工商名和别名，人物搜索只匹配姓名和组织；`searchCoverage` 标明实际匹配范围，`completeScope=pagination` 表示 `complete` 只管分页。空结果不能推出文档正文没有提及；当前网关不提供全文检索，正文未查时须保留这一范围限制。

创建或更新时，先按中英文名、主体名、产品名查重；多匹配先让用户确认。把 JSON 写到权限受控的临时文件，再调用：

```bash
node "$DOMI_REPO" project upsert --json-file /tmp/project.json
node "$DOMI_REPO" person upsert --json-file /tmp/person.json
node "$DOMI_REPO" news upsert --json-file /tmp/event.json
node "$DOMI_REPO" document create --json-file /tmp/document.json
```

### 新项目闭环

1. 用 taxonomy 确定领域、多个子领域和唯一主子领域；不确定则进入 `_未分类`。
2. `project search` 按名称变体查重；多匹配先确认。
3. 把纪要、研究或快评整理为 Markdown 临时文件。已通过asr-notes审核的纪要直接使用原文件，不在归档时重新生成或追加数据库字段说明、审计附录和尽调建议；确需修改事实时，回到asr-notes重新审核并绑定修改后文件的哈希。
4. `project upsert` 同一次写入 SQLite 并创建／更新稳定的 `项目主页.md` 与项目目录。
5. `document create` 把纪要／研究写入项目目录；BP、录音和附件进入 `原始材料/`，同文件跳过、不同版本并存。
6. `project get` 与 `workspace verify` 回读；SQLite、Markdown 与目录都通过才返回 `managed`。

已有项目必须复用同一稳定目录和文档索引，禁止每个任务创建新的工作区域或 `outputs/` 作为最终项目归档。

### 人物闭环

唯一结构化主档为 `4.人脉库/<姓名>/人物主页.md`；完整人物研究进入 `研究/`，真实交流进入 `纪要/`。可在同一次 `person upsert` 中提交 `researchTitle` 和 `researchContentFile`。写后再次 `person search`，确认人物主页和文档索引均存在，否则不能报告“已入库”。

### 播客唯一主归档

先完整遵循 `../investment-radar/references/podcast-ingestion.md`。播客音频只交给 PLAUD 转写，不调用本地 ASR。

- `project_dominant`：主纪要进入唯一项目的 `纪要/`。
- `industry_dominant`：进入 `1.行业研究/<领域>/<主子领域>/播客/<节目名称>/`。
- `ambiguous`：让用户在行业、候选项目或暂不归档中选择。
- 一个单集只有一个 `canonicalDocumentId` 和一份可编辑主纪要；其他入口只保存引用。
- 播客归档不得暗中新建项目，也不自动新增评级或改变投资状态。

## 行业速览（本地主库）

`industry refresh` 按客户端共用的分类词表和已确认的自定义子行业生成 `1.行业研究/行业速览.md` 总索引，以及各一级／子行业目录下的 `行业速览.md`。本地阅读与 domi 打开同一份 Markdown；公司名使用相对链接指向唯一项目主页。跨子行业只引用同一主档，不复制公司目录。

```bash
node "$DOMI_REPO" industry refresh
```

- 上部展示本库实际覆盖、方向分布、已有行业研究摘要与资料缺口；本库样本不冒充全市场份额或竞争排名。下部固定五列：公司／方向、关键业务进展、融资／估值、投资判断、跟进／资料日期。仅摘录现有项目字段与已索引 Markdown，不自动生成评级，不以文件数量冒充业务进展。
- 先补项目 `notes` 中的业务定位、关键进展和投资判断，以及融资、跟进字段；新增研究与纪要通过 `document create` 归档。项目更新与相关文档归档会自动刷新速览；外部编辑后可再执行 `industry refresh`。生成只写内容发生变化的页面，不修改项目日期。
- 人工行业判断放在 `domi:industry-overview` 注释边界之外，自动刷新保留原文。已有研究不被替换。若人工编辑了自动维护区，哈希检查会保留原页并生成隐藏的更新候选，回执 `conflicts` 列出两份路径；必须核对后合并，不能直接覆盖冲突。
- 缺失或实体不匹配的项目主页只显示公司名与“主页待关联”，回执 `warnings` 指明缺口；不得把不可用链接、空行业或待补字段算作研究已完成。未知分类保留待确认，不从目录名创建新公司。
- 旧记录把研究／快评／转写绑定为 `document_path`，或项目缺主页时，先核对唯一项目与历史材料，再调用 `project repair-home --id <稳定ID> --expected-updated-at <回读updatedAt>`。此命令在原项目根目录建立规范主页，把旧材料保留原位并登记索引、记录 SHA-256 和主页链接；不改变 `lastUpdatedAt`、入库时间、评级或状态，仅推进存储并发版本。目标主页实体不明、原文档丢失或并发变化时停止；不能用普通 upsert 覆盖历史研究文档。修复回执的原文哈希、规范主页和索引均应回读验证。
- 日期取实际项目业务字段，不取文件修改时间。融资保留原有轮次、投前／投后口径和进行中状态；公司陈述与内部判断不升级为已核验事实。

## 本地主库的飞书知识外挂

本节只适用于 `repositoryBackend=local`。只读参考与外部写入分开处理：

- 已连接飞书时，项目／人物／PLAUD／研究工作流可按当前规范实体名、主体名、产品名及必要别名设置 `feishu_knowledge_action=search|read`；使用 `lark-base`／`lark-wiki`／`lark-doc`／`lark-drive` 做窄范围只读参考，不改飞书也不改本地。
- 用户明确说“去飞书知识库／多维表格／云盘搜”或提供飞书链接时，同样进入只读分支；只读失败不阻塞本地流程，也不列为未完成。
- “把这份飞书文档保存到项目” → 读取后通过本地 `document create` 导入；没有隐式双向同步。
- 本轮用户明确说“把本地 Markdown 搬到飞书” → `feishu_knowledge_action=create|edit` 或兼容 `delivery_only=feishu_doc`；执行完整 Markdown／图片保真校验。
- 本轮用户明确说“在这个 Base／Wiki／云盘目标中创建或编辑” → 使用对应 `lark-base`／`lark-wiki`／`lark-drive`，只处理用户唯一指定的外部目标，不把它登记为管理后端。
- 本轮用户明确说“发到飞书私聊／发给某人” → 先用 `lark-contact` 唯一解析收件人，再用 `lark-im` 发送用户指定内容。
- “入库／归档”本身只写本地，不创建飞书文档。

任何飞书读写前完整采用 `lark-shared` 和实际使用的 `lark-base`、`lark-wiki`、`lark-doc`、`lark-drive`、`lark-im`、`lark-contact` Skill。连接允许上述窄范围只读参考，但不授权任何写动作；既往消息、旧队列、已有链接、搜索命中或连接状态都不能代替本轮明确写指令。没有写指令时不得调用导出交接，也不得把飞书副本列为未完成。飞书只读失败不影响本地归档，也不触发资料库切换。

## 回执

工作流完成时后台生成并验证 `storage_receipt`：本地主库为 `backend=local`，旧飞书主库兼容分支为 `backend=legacy_feishu_primary`。默认完成报告只展示成功／部分完成／失败、更新内容和必要下一步，不展示项目内部 ID、文档 URI、本机路径、Base／Wiki 标识或逐字段审计明细。出现冲突、部分完成或用户明确要求时才展开必要回执。


## 定向查询与最终归档验证

本地候选查询使用 `project/person list|search --fields id,name,rating,status,createdAt --limit 200`；可加 `--query`、`--rating A,S`、`--created-from <ISO>`、`--created-to <ISO>`（上界不含）。返回 total、hasMore、nextCursor、scope；必须在同一条件下传 `--cursor` 遍历全部页，不把索引投影当完整证据。数据变化导致 `query_snapshot_changed` 时重新取候选并去重，不能沿旧游标继续。

选中对象以 `project get --id`／`person get --id` 读取完整对象；多个对象用 `project batch`／`person batch`，stdin `{ "ids": ["..."], "fields": ["..."] }`（省略 fields 取完整对象，一批最多 200）。核对 missingIds，判断、写作和 QA 仍完整读取必需原始文档。索引日期 createdAt 是真实系统入库时间；不能以 updatedAt 替代。

多阶段入库必须执行 [程序化交接工具](../domi-router/references/programmatic-tools.md) 的 `finalize`；单次 upsert 的旧版 managed 字段仅是兼容局部回执。只有 `domi.storage-receipt.v1` 的真实记录、规范文档、归档材料回读和语义 QA 全部通过，才对客户端报告整体完成。旧飞书仍走既有真实回读，不得调用本地 finalize 冒充验证。

### 已有原始附件

`document create` 可用 `sourceFile` 导入明确提供的项目原件；必须有 `ownerType=project`、`ownerId`、`kind`、`title`，客户端附件 JSON 提供了 `name` 时必须原样传入 `originalName=name`，不能用 `basename(path)` 代替。原件复制到既有项目的 `原始材料/` 并登记索引，返回 `document.sha256` 与真实路径；相同内容幂等跳过，同名不同内容保留版本。不得与 `content/contentFile` 混用，不把 PDF、PPTX、XLSX 当 Markdown 文本传入。导入不会删除来源；任何来源整理均在目标哈希、索引与主页回读验证后按用户范围单独执行。

**物理文件名规则**：归档后的真实文件使用用户原始文件名；旧版导入器添加的 `13 位时间戳-序号-` 仅是临时存储标识，不得带入 `原始材料/`，也不能仅隐藏显示名称。以客户端附件 `name` 为准；它即使本身带日期或数字也须保留。没有原名元数据时保留来源真实文件名；即使位于 `attachments/` 或 `原始材料/`，也不能仅凭路径和数字猜测。怀疑旧版存储编号时先从客户端附件记录或用户确认取得原名，再显式传入 `originalName`。优先使用 `document create --json-file <payload>`，禁止手工 `cp` 后漏掉命名、索引和回读检查。同名不同内容保留带内容哈希后缀的独立版本，不覆盖原件。

已存在的错误归档名使用 `document repair-attachment-name --json-file <payload>`：明确 `documentId`、`expectedPath`、`expectedSha256` 和经附件元数据或用户核实的 `originalName`，默认只预览。核对计划后，以同一 payload 加 `dryRun=false`、预览返回的 `expectedPlanHash` 应用。工具同步修复文档索引、项目主页和项目内已登记 Markdown 的精确路径引用，保留业务日期与原文内容；其他资料库 Markdown 引用可通过 `references=[{path,expectedSha256}]` 明确加入。修复有私有备份与回滚日志，冲突停止，不做全库模糊改名；工作流 manifest、客户端任务历史和缓存若持有旧路径，也须另行按其并发保护规则更新并回读。
