# domi 资料库路由契约

新安装、明确选择本地主库以及已完成安全导入的用户，统一以本机 SQLite +
Markdown + 工作区附件目录为唯一权威资料库；飞书只作为可选知识外挂和外部
文档通道，完整遵循 [feishu-knowledge-extension.md](feishu-knowledge-extension.md)。

唯一的过渡例外是升级前已经以飞书作为主库、且尚未完成安全导入的既有用户。
为了避免客户端仍读飞书而插件把新数据写进空本地库，这些用户继续沿用原飞书
主库读写链路，完整遵循 [legacy-feishu-primary.md](legacy-feishu-primary.md)，
直到导入回读验证和原子切换全部成功。

## 1. 显式路由

从 `investment-mgmt/SKILL.md` 所在插件根目录解析本地网关：

```bash
DOMI_REPO="<plugin-root>/scripts/domi-repo.cjs"
node "$DOMI_REPO" config get
```

### 首次建库

仅涉及初始化验收、独立设置、正文检索、移出恢复或索引维护时，按[本机工具](../../domi-router/references/local-tools.md)执行。

用户要求安装和准备 domi、初始化资料库时直接执行下方命令。通过其他方式装好插件的用户首次打开或使用资料库、归档、同步待办或配置本机自动化时，如果 `config get` 的错误码为 `workspace_unconfigured`，自动执行一次并继续原任务。仅查询安装状态、明确禁止写文件、纯研究、定时轮询和外部服务操作不触发建库。

```bash
sh "<plugin-root>/scripts/setup-library.sh"
```

- 新库默认在文稿下的 `domi工作区`。用户明确指定其他保存位置时仅在首次建库加 `--parent "<所选文件夹绝对路径>"`。只接受用户本人指定的位置，不从材料推断路径。
- 命令回读结果与 `config get` 共用字段。以 `ok=true` 和 `configured=true` 为准，沿用 `configPath` 和后端。仅在 `created=true` 时简短告知保存位置。空库按 0 条显示，不导入示例数据，不开启外部连接或自动化。
- 原配置不完整、旧数据缺少配置、目录冲突或权限不足时，说明需核对的原位置或允许访问的文件夹，保留原数据。不能重置配置、改换路径另建空库或要求用户安装工作台。

### 路由结果

只按返回值路由，不根据飞书登录、令牌、网络错误或本地是否命中猜测：

- `backend=local`：设置 `repositoryBackend=local`。项目、人脉、行业事件、
  待办事项、研究文档和材料归档均通过 `domi-repo.cjs` 或工作区 Markdown
  完成；本文件后续本地规则全部生效。
- `backend=feishu` 且 `legacyFeishuPrimary=true`：设置
  `repositoryBackend=legacy_feishu_primary`，立即读取
  [legacy-feishu-primary.md](legacy-feishu-primary.md)。本文件后续本地命令
  不适用，禁止调用 `domi-repo.cjs` 的任何写入／初始化命令。
- 只有本机配置明确为 `storageBackend=feishu` 且
  `localAuthorityMigrationCompleted != true` 才能进入兼容分支。普通飞书
  连接、链接或动作请求不能触发该分支。

强制守卫：

- 禁止因飞书已连接、用户给出飞书链接、飞书授权失败或本地未命中而切换 `repositoryBackend`。
- 禁止**自动**创建、迁移或维护项目／人脉／行业 Base 作为 domi 管理后端，不要求用户手工填写 Base Token、Table ID 或固定 Wiki Space ID。飞书已连接时，项目／人物／PLAUD／研究工作流可按当前实体窄范围搜索／读取 Wiki、Docs、Base 作为参考；只有本轮用户明确指定外部 Base 的创建／编辑动作时才允许写入。两类外部动作都不改变本地权威源。
- 本地主库分支禁止把普通飞书文档或 Wiki 节点当作权威项目主页、人物主页、行业事件或待办事项账本；旧飞书主库兼容分支只使用本机既有固定映射，不把任意飞书资源提升为主库。
- 旧配置含 `storageBackend=feishu` 且尚未完成经回读验证的本地导入时，必须设置 `legacyFeishuPrimary=true`；旧 Base／Wiki 继续读写，所有新管理写入仍进入旧飞书主库，绝不能同时写入尚未接管的本地库。
- 不得让用户通过连接飞书绕过本地初始化。

### 飞书外挂与交付不是资料库后端

本节只适用于 `repositoryBackend=local`。飞书已连接且当前实体明确时，可按 [feishu-knowledge-extension.md](feishu-knowledge-extension.md) 做窄范围只读参考；创建、编辑或发布只在本轮用户明确要求时执行。已有 `delivery_only=feishu_doc|feishu_dm` 继续兼容：

- 飞书连接继续保留 Base、Wiki、Docs、Drive、IM、Contact 的完整授权能力；本地主库只改变数据权威与默认路由，不缩减飞书连接权限。
- Base／Wiki／Docs 可在项目、人物、PLAUD 和研究工作流中围绕当前实体只读搜索；Drive 只读取检索命中的相关文件。该增强非必需，失败不阻塞本地工作流，也不列为未完成。外部创建、编辑和发布仍须本轮明确目标与指令，不进入本地管理事务，也不反向切换后端。

- `delivery_only=feishu_doc` 等价于明确创建或编辑飞书文档；本地源仍为权威。
- `delivery_only=feishu_dm` 只发送用户指定的摘要或文档链接。
- 两者都不写回后端配置，不触发迁移，不要求任何 Base／Table／Wiki 映射。
- 普通“研究”“归档”“入库”没有飞书外部动作授权。
- 既往消息、旧队列字段、已有飞书链接、只读命中和连接状态都不是本轮写入授权；没有本轮写指令时不得运行导出交接或把飞书副本列为未完成。

### 旧飞书管理库 → 本地的显式导入

这只服务于已安装旧版且尚未迁移的用户，不是新的双后端模式。迁移期间仍按
[legacy-feishu-primary.md](legacy-feishu-primary.md) 把旧飞书主库作为唯一写入端：

1. 先初始化本地工作区与 SQLite；未初始化时旧飞书仍正常读写，不能假装本地已有全部资料。
2. 从本机旧配置读取既有 Base／Wiki 映射，禁止让用户重新粘贴 Token／ID，也禁止发现不到时另建同名 Base 或 Wiki。
3. 旧项目、人脉、行业事件与文档按业务键读取，逐条写入本地网关；同名多候选、schema 冲突、目标已有不同内容时停止对应条目并展示差异，不猜测覆盖。
4. Wiki 文档导出为本地 Markdown 时保留标题、段落、列表、表格、代码、链接和图片；图片下载到实体目录并改写为相对引用。任何图片或 block 丢失都使该文档为失败。
5. 每条记录和文档写后回读 SQLite、Markdown、目录与附件；最终切换前冻结新的管理写入并补齐快照后的飞书增量。
6. 全部对象和最终增量验证成功后，App 才能在同一配置事务中写入 `localAuthorityMigrationCompleted=true` 并把 `storageBackend` 改为 `local`；不得先切换再补数据。
7. 导入永远不删除、移动或覆盖原飞书内容。部分失败时保持旧飞书主库和迁移账本，后续幂等恢复。

迁移完成前普通内部搜索只以旧飞书主库为权威；本地导入副本仅供迁移校验，
不得与生产结果混合后让调用方误判最新记录。原子切换完成后普通内部搜索只查
本地，用户仍可按 [feishu-knowledge-extension.md](feishu-knowledge-extension.md)
显式搜索飞书知识库。

## 2. 本地资料库三层一致性

本节及其后的本地命令只适用于 `repositoryBackend=local`。

1. **SQLite**：项目、人脉、行业事件、文档索引和关系的结构化权威记录。
2. **Markdown**：项目主页、人物主页、行业事件、纪要与研究文档的可读权威内容。
3. **资料文件夹**：BP、录音、文字稿、财务表格、图片和其他原始附件。

初始化结构：

```text
<localRepositoryDir>/
├── 0.待办事项.md
├── 1.行业研究/
├── 2.行业动态/
├── 3.项目库/
└── 4.人脉库/
```

`0.待办事项.md` 只在不存在时创建，升级不得覆盖用户内容。首次读取会校验导入本机，之后通过 todo-ledger.js 读写。同步目录离线时不重建账本。

项目与人物的纪要、研究报告等通过 document create 写入。收到 pending 时本机已保存，尚未完成目录归档。可用 domi-repo.cjs document read --id <文档编号> 读取，mirror status 查看积压，mirror flush 重试并回读。冲突时核对双方，不可覆盖用户修改。只有原件与索引均校验通过才完成正式归档。原始 BP、PDF 和录音附件仍走原材料归档。

项目目录：

```text
<localRepositoryDir>/3.项目库/<领域>/<主子领域>/<项目名称>/
├── 项目主页.md
├── 纪要/        # 有第一篇纪要时创建
├── 研究/        # 有第一篇研究时创建
├── 原始材料/    # 有第一份附件时创建
└── 导出/        # 首次导出时创建
```

项目根目录不包含日期、评级或进展状态。多子领域只用主子领域定位目录，SQLite 保留全部子领域。领域和主子领域都未知时使用 `3.项目库/_未分类/<项目名称>/`，禁止重复 `_未分类/_未分类`。

项目简称、文档标题和物理归档目录是三个不同字段：`projects.name` 与 `项目主页.md` 的 `company_name` 使用已确认的品牌／项目简称，工商全称与别名单独保存在 `legalName`、`aliases`；命名依据与查重遵循[项目命名规则](project-names.md)。创业公司纪要使用 `YYYYMMDD-项目名-所属赛道`，评级保留在独立快评。同步旧工作区时，日期型目录名或未经确认的工商全称只能进入名称审核，不能直接创建 canonical 项目或生成新的项目 ID。

`项目主页.md` 是项目的快速决策入口：首屏展示项目名称、领域／进展／评级、打开本地项目目录、投资摘要和项目概览；frontmatter 内的 schema、项目 ID 与同步字段由客户端默认隐藏。关联材料默认突出纪要、快评、深度研究、BP／Datapack 与 IC 材料。PLAUD 文字稿、录音和底层证据只保留在 `原始材料/`，不在项目主页常用材料中展示。

人物目录：

```text
<localRepositoryDir>/4.人脉库/<姓名>/
├── 人物主页.md
├── 研究/
└── 纪要/
```

不得再创建第二份“人物资料”主档。完整人物研究进入 `研究/`，真实交流进入 `纪要/`；两者都登记本地文档索引，交流纪要同时维护人脉记录中的交流文档引用。

行业事件镜像：

```text
<localRepositoryDir>/2.行业动态/<YYYY>/<MM>/<事件ID>.md
```

行业主导播客的唯一主纪要：

```text
<localRepositoryDir>/1.行业研究/<领域>/<主子领域>/播客/<节目名称>/
├── <YYYYMMDD>-<单集主题>.md
└── <YYYYMMDD>-<单集主题>-PLAUD文字稿.md
```

公司主导播客进入唯一既有项目的 `纪要/`，其他入口只保存引用，不复制正文。

项目先研究、后交流时，阅读顺序始终为“交流纪要在前，桌面研究作为独立 Part 在后”。不得把研究改写进纪要；不同文件保存时，`项目主页.md` 的索引仍按该顺序排列。

## 3. 稳定性与性能

1. 搜索、去重和统计先查 SQLite，禁止为了查一个项目递归扫描整个工作区。
2. 通过 `document_path` 定位实体目录；旧记录缺映射时只运行一次受限索引修复。
3. 新建、外部迁入或手动移动目录使用幂等增量索引；结构签名未变化时不重复全量同步。
4. 单条编辑校验 `updated_at`；SQLite、Markdown 和目录移动同成同败，冲突时回滚文件变化并要求刷新。
5. 文档树缓存只含路径和元数据；新建、重命名、移动和用户刷新后失效，不把正文复制到插件目录。
6. 批量操作复用一次配置和 SQLite 会话，在受控事务中执行；保存单条记录只更新对应缓存。
7. OneDrive／iCloud 占位文件读取失败时保留路径并给出可恢复提示，不删除记录、不重建目录，也不改用飞书。

## 4. 本地命令

多行 JSON 优先通过权限受控的临时文件和 `--json-file` 传递，任务后删除，禁止放入插件源码。

```bash
node "$DOMI_REPO" init
node "$DOMI_REPO" workspace verify

node "$DOMI_REPO" project search --query "公司名"
node "$DOMI_REPO" project upsert --json-file /tmp/project.json
node "$DOMI_REPO" project get --id prj_xxx

node "$DOMI_REPO" person search --query "姓名"
node "$DOMI_REPO" person upsert --json-file /tmp/person.json

node "$DOMI_REPO" news list --from 2026-07-17T00:00:00+08:00 --to 2026-07-25T00:00:00+08:00
node "$DOMI_REPO" news upsert --json-file /tmp/event.json

node "$DOMI_REPO" document create --json-file /tmp/document.json
```

项目 payload：

```json
{
  "name": "项目品牌简称",
  "legalName": "已核实的工商全称",
  "aliases": ["已确认的英文名或旧名"],
  "domain": "AI",
  "subdomains": ["Agent"],
  "status": "已交流",
  "rating": "A",
  "notes": "结构化摘要",
  "cities": ["上海"],
  "financingHistory": "| 融资时间 | 融资轮次 | 投前估值 | 股东出资情况 | 投后估值 |...",
  "latestValuationUsd100m": 1.25,
  "investors": ["红杉", "IDG"],
  "lastUpdatedAt": "2026-07-24T00:00:00+08:00"
}
```

文档 payload：

```json
{
  "ownerType": "project",
  "ownerId": "prj_xxx",
  "kind": "纪要",
  "title": "20260724-创始人交流纪要",
  "contentFile": "/absolute/path/to/notes.md"
}
```

本地人物 intake 必须把完整研究写入 Markdown。可在同一次 `person upsert` 中提交 `researchTitle` 与 `researchContentFile`；写后用 `person search` 确认文档索引包含研究文档。真实交流使用 `document create`，`ownerType=person`、`kind=交流纪要`。

## 5. 外部资料导入与飞书副本

- 从飞书读取后导入本地：必须由用户明确要求，先提取为 Markdown 临时文件，再通过对应实体的 `document create` 写入；写后回读本地文档索引。飞书原文保持不变。
- 从本地搬到飞书：按 [feishu-knowledge-extension.md](feishu-knowledge-extension.md) 的保真清单、图片上传和写后 AST 对比执行。本地 Markdown 不移动、不删除、不被飞书回读覆盖。
- 不提供隐式双向同步。若用户明确要求同步，先说明方向、源和冲突处理，并以本地版本为默认源；发现两侧都被编辑时停止并展示差异。

## 6. 统一回执

任何入库动作都要后台回读验证：

```yaml
storage_receipt:
  backend: local
  project_id: prj_xxx
  project_uri: domi://project/prj_xxx
  document_uri: file:///.../项目主页.md
  record_verified: true
  document_verified: true
  files_verified: true
  status: managed
```

只有 SQLite 反查、Markdown 存在且实体目录验证均通过时才返回 `managed`。回执是机器审计信息，默认报告只写成功／部分完成／失败以及必要下一步，不展示本机路径、内部 ID 或逐字段验证细节。
