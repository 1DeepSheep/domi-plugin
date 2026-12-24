#!/usr/bin/env node

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { DatabaseSync } = require("node:sqlite");
const { installQueryVersion, queryRecords } = require("./repository-query.cjs");
const { checkNotesFormat } = require("./notes-format.cjs");
const { normalizedProjectName, assertProjectBrandName, projectNameAliases } = require("./project-name-policy.cjs");
const { verifyNewsSourceDate, assertNewsSourceDate } = require("./news-source-date.cjs");
const { assertNoDuplicateNews } = require("./news-event-identity.cjs");
const { acquireProcessLock } = require("./process-lock.cjs");

const { refreshRepositoryIndustryOverviews, repairProjectHomepage, projectMaterialLinks, refreshProjectMaterials } = require("./industry-overview.cjs");
const CANONICAL_PROJECT_TAXONOMY = require("./investment-taxonomy.json");

const SCHEMA_VERSION = 7;
const PERSON_INTERACTION_NAME_PATTERN = /(?:交流|纪要|会议|访谈|沟通|会面|电话|路演|聊天)/i;
const PERSON_RESEARCH_NAME_PATTERN = /(?:研究|调研|人物画像|背景|背调|资料|分析|profile)/i;
const {
  defaultConfigPath, ensureLocalWorkspace, LOCAL_TODO_DOCUMENT_NAME, prepareWorkspace, verifyWorkspace, workspaceRoot
} = require("./workspace-setup.cjs");

function fail(message, code = "repository_error", details = {}) {
  process.stdout.write(`${JSON.stringify({ ok: false, code, error: message, ...details })}\n`);
  process.exitCode = 1;
}

function resolveHomePath(value) {
  const raw = String(value || "").trim();
  return raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
}

function readConfig() {
  const configPath = resolveHomePath(process.env.DOMI_CONFIG_PATH || defaultConfigPath());
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      throw Object.assign(new Error("尚未配置资料库。可在 Codex 中说「用 domi 初始化本地资料库」。"),
        { code: "workspace_unconfigured" });
    }
    if (error instanceof SyntaxError) throw new Error("资料库配置格式有误，请检查原配置。未创建新库。");
    throw error;
  }
  const materialDir = resolveHomePath(config.localLibraryDir || config.oneDriveProjectDir);
  const repositoryDir = resolveHomePath(config.localRepositoryDir);
  // New and migrated users use the local repository. Existing users whose
  // explicit backend is still Feishu must keep the original Feishu-primary
  // workflow until a verified import finishes; routing their writes to a new
  // empty local database would split the App UI and the plugin.
  const legacyFeishuPrimary = config.storageBackend === "feishu"
    && config.localAuthorityMigrationCompleted !== true;
  const backend = legacyFeishuPrimary ? "feishu" : "local";
  const libraryDir = legacyFeishuPrimary ? materialDir : repositoryDir;
  const databasePath = resolveHomePath(
    config.localDatabasePath || path.join(path.dirname(configPath), "domi-repository.sqlite3")
  );
  return {
    configPath,
    backend,
    libraryDir,
    materialDir,
    repositoryDir,
    databasePath,
    legacyFeishuPrimary,
    legacyFeishuReadCompatible: legacyFeishuPrimary,
    legacyFeishuConfigured: Boolean(
      config.projectBaseToken
      && config.projectTableId
      && config.peopleBaseToken
      && config.peopleTableId
      && config.radarBaseToken
      && config.radarTableId
      && config.wikiSpaceId
      && materialDir
    )
  };
}

function safeSegment(value, fallback = "_未分类") {
  const cleaned = String(value || "")
    .trim()
    .replace(/\//g, "／")
    .replace(/[<>:"\\|?*\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/\.+$/g, "")
    .slice(0, 96);
  return cleaned || fallback;
}

function normalizedName(value) { return normalizedProjectName(value); }

function archiveStyleProjectName(value) {
  const raw = String(value || "").normalize("NFKC").trim();
  const compact = raw.match(/^((?:19|20)\d{2})(\d{2})(\d{2})\s*[-_—–]\s*.+$/);
  const separated = compact ? null : raw.match(
    /^((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\s*[-_—–]\s*.+$/
  );
  const match = compact || separated;
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsedDate = new Date(Date.UTC(year, month - 1, day));
  return parsedDate.getUTCFullYear() === year
    && parsedDate.getUTCMonth() + 1 === month
    && parsedDate.getUTCDate() === day;
}

function assertCanonicalProjectName(value) {
  if (!archiveStyleProjectName(value)) return;
  const error = new Error(
    "项目写入的 name/companyName 只能是公司或项目主体名，不能使用“日期-主体-主题-评级”格式的文档或目录标题。"
  );
  error.code = "DOMI_PROJECT_NAME_REVIEW_REQUIRED";
  throw error;
}

function markdownTableValue(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

function stableId(prefix, value) {
  return `${prefix}_${crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 16)}`;
}

function toEpochMs(value, fallback = null) {
  if (value === null || value === undefined || value === "") return fallback;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stringList(value) {
  if (Array.isArray(value)) return [...new Set(value.map(String).map((item) => item.trim()).filter(Boolean))];
  if (value === null || value === undefined || value === "") return [];
  return [...new Set(String(value).split(/[，,、]/).map((item) => item.trim()).filter(Boolean))];
}

function jsonList(value) {
  return JSON.stringify(stringList(value));
}

function parseJsonList(value) {
  try {
    return stringList(JSON.parse(value || "[]"));
  } catch {
    return [];
  }
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function projectRecordHash(row) {
  if (!row) return null;
  const canonical = {
    id: String(row.id || ""),
    name: String(row.name || ""),
    normalizedName: String(row.normalized_name || ""),
    domain: String(row.domain || ""),
    subdomains: parseJsonList(row.subdomains_json),
    status: String(row.status || ""),
    rating: String(row.rating || ""),
    notes: String(row.notes || ""),
    cities: parseJsonList(row.cities_json),
    investors: parseJsonList(row.investors_json),
    financingHistory: String(row.financing_history || ""),
    latestValuationUsd100m: row.latest_valuation_usd_100m === null
      || row.latest_valuation_usd_100m === undefined
      ? null
      : Number(row.latest_valuation_usd_100m),
    lastUpdatedAt: row.last_updated_at === null || row.last_updated_at === undefined
      ? null
      : Number(row.last_updated_at),
    documentPath: String(row.document_path || ""),
    createdAt: Number(row.created_at) || 0
  };
  // Empty identity metadata must not invalidate pre-upgrade workflow receipts.
  if (String(row.legal_name || "") || parseJsonList(row.aliases_json).length) {
    canonical.legalName = String(row.legal_name || "");
    canonical.aliases = parseJsonList(row.aliases_json);
  }
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function casError(message) {
  const error = new Error(message);
  error.code = "DOMI_PROJECT_CAS_MISMATCH";
  return error;
}

function documentWriteError(message, storageReceipt, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = "DOMI_PROJECT_DOCUMENT_WRITE_FAILED";
  error.storageReceipt = storageReceipt;
  return error;
}

function yamlValue(value) {
  return JSON.stringify(value === undefined ? "" : value);
}

function readableDate(value) {
  const date = value ? new Date(value) : null;
  if (!date || !Number.isFinite(date.getTime())) return "未填写";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "long",
    day: "numeric"
  }).format(date);
}

function replaceManagedBlock(existing, block) {
  const start = "<!-- domi:managed:start -->";
  const end = "<!-- domi:managed:end -->";
  const managed = `${start}\n${block.trim()}\n${end}`;
  const startIndex = existing.indexOf(start);
  const endIndex = existing.indexOf(end);
  if (startIndex >= 0 && endIndex > startIndex) {
    return `${existing.slice(0, startIndex)}${managed}${existing.slice(endIndex + end.length)}`;
  }
  return existing.trim() ? `${managed}\n\n${existing.trim()}\n` : `${managed}\n`;
}

function writeManagedMarkdown(filePath, block, rollbackFiles) {
  const previous = fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
  const existing = previous ? previous.toString("utf8") : "";
  const next = replaceManagedBlock(existing, block);
  const temporaryPath = rollbackFiles ? `${filePath}.${crypto.randomUUID()}.tmp` : `${filePath}.tmp`;
  rollbackFiles?.push({ filePath, temporaryPath, previous, next: Buffer.from(next),
    mode: previous ? fs.statSync(filePath).mode : undefined });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(temporaryPath, next, "utf8");
  fs.renameSync(temporaryPath, filePath);
}

function parseArguments(argv) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith("--")) {
      positional.push(value);
      continue;
    }
    const key = value.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      index += 1;
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function readPayload(flags) {
  if (flags["json-file"]) return JSON.parse(fs.readFileSync(resolveHomePath(flags["json-file"]), "utf8"));
  if (flags.json) return JSON.parse(String(flags.json));
  if (!process.stdin.isTTY) {
    const input = fs.readFileSync(0, "utf8").trim();
    if (input) return JSON.parse(input);
  }
  return {};
}

class DomiRepository {
  constructor(config) {
    if (!config.libraryDir || !config.databasePath) {
      throw new Error("原资料库配置缺少工作区或数据库路径，请核对原配置。未创建新库。");
    }
    this.config = { ...config, backend: "local" };
    this.libraryDir = path.resolve(config.libraryDir);
    this.databasePath = path.resolve(config.databasePath);
    fs.mkdirSync(path.dirname(this.databasePath), { recursive: true, mode: 0o700 });
    const mirror = require("./local-mirror.cjs");
    // Only initialize a new workspace. A missing sync folder is not an
    // invitation to replace the ledger of an existing database.
    if (!mirror.enabled(this.libraryDir) || !fs.existsSync(this.databasePath)) {
      ensureLocalWorkspace(this.libraryDir);
    }
    this.database = new DatabaseSync(this.databasePath);
    // Setting the journal mode itself needs access to the database.
    this.database.exec("PRAGMA busy_timeout = 5000");
    this.database.function("domi_normalize", { deterministic: true }, normalizedName);
    this.database.exec("PRAGMA journal_mode = WAL");
    this.database.exec("PRAGMA synchronous = NORMAL");
    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS repository_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        normalized_name TEXT NOT NULL UNIQUE,
        legal_name TEXT NOT NULL DEFAULT '',
        aliases_json TEXT NOT NULL DEFAULT '[]',
        domain TEXT NOT NULL DEFAULT '',
        subdomains_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '待交流',
        rating TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        cities_json TEXT NOT NULL DEFAULT '[]',
        investors_json TEXT NOT NULL DEFAULT '[]',
        financing_history TEXT NOT NULL DEFAULT '',
        latest_valuation_usd_100m REAL,
        last_updated_at INTEGER,
        document_path TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_projects_updated ON projects(updated_at DESC, id);
      CREATE TABLE IF NOT EXISTS people (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        normalized_name TEXT NOT NULL UNIQUE,
        types_json TEXT NOT NULL DEFAULT '[]',
        organization TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        rating TEXT NOT NULL DEFAULT '',
        last_contact_at INTEGER,
        cities_json TEXT NOT NULL DEFAULT '[]',
        interaction_documents_json TEXT NOT NULL DEFAULT '[]',
        document_path TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_people_updated ON people(updated_at DESC, id);
      CREATE TABLE IF NOT EXISTS news_events (
        event_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        domains_json TEXT NOT NULL DEFAULT '[]',
        subdomains_json TEXT NOT NULL DEFAULT '[]',
        types_json TEXT NOT NULL DEFAULT '[]',
        published_at INTEGER NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        investment_meaning TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        companies TEXT NOT NULL DEFAULT '',
        institutions TEXT NOT NULL DEFAULT '',
        importance REAL NOT NULL DEFAULT 0,
        confidence REAL NOT NULL DEFAULT 0,
        evidence_status TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL DEFAULT '',
        worth_following INTEGER NOT NULL DEFAULT 1,
        document_path TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_news_events_published
        ON news_events(published_at DESC, event_id);
      CREATE TABLE IF NOT EXISTS news_source_date_evidence (
        evidence_id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        verified_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_news_source_date_evidence_event
        ON news_source_date_evidence(event_id, verified_at DESC);
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        owner_type TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_documents_owner
        ON documents(owner_type, owner_id, kind);
      CREATE TABLE IF NOT EXISTS repository_tombstones (
        entity_type TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        record_id TEXT NOT NULL DEFAULT '',
        source_path TEXT NOT NULL DEFAULT '',
        deleted_at INTEGER NOT NULL,
        PRIMARY KEY (entity_type, entity_key)
      );
      CREATE INDEX IF NOT EXISTS idx_repository_tombstones_source
        ON repository_tombstones(entity_type, source_path);
      -- Keep the desktop v7 tables available on first open, including read-only views.
      CREATE TABLE IF NOT EXISTS custom_taxonomy (
        id TEXT PRIMARY KEY,
        parent_domain TEXT NOT NULL,
        name TEXT NOT NULL,
        normalized_name TEXT NOT NULL UNIQUE,
        source TEXT NOT NULL DEFAULT 'user',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_custom_taxonomy_parent
        ON custom_taxonomy(parent_domain, name);
      CREATE TABLE IF NOT EXISTS classification_reviews (
        project_id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'pending',
        suggested_domain TEXT NOT NULL DEFAULT '',
        suggested_subdomains_json TEXT NOT NULL DEFAULT '[]',
        confidence REAL NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        previous_domain TEXT NOT NULL DEFAULT '',
        previous_subdomains_json TEXT NOT NULL DEFAULT '[]',
        deferred_at INTEGER,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_classification_reviews_status
        ON classification_reviews(status, updated_at DESC);
      CREATE TABLE IF NOT EXISTS repository_mutations (
        mutation_id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        record_id TEXT NOT NULL,
        changes_sha256 TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_repository_mutations_record
        ON repository_mutations(entity_type, record_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS repository_materializations (
        entity_type TEXT NOT NULL,
        record_id TEXT NOT NULL,
        mutation_id TEXT NOT NULL,
        source_path TEXT NOT NULL DEFAULT '',
        target_path TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        enqueued_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (entity_type, record_id)
      );
      CREATE INDEX IF NOT EXISTS idx_repository_materializations_updated
        ON repository_materializations(updated_at ASC, entity_type, record_id);
      CREATE TABLE IF NOT EXISTS document_migrations (
        source_path TEXT NOT NULL,
        target_space_id TEXT NOT NULL,
        source_sha256 TEXT NOT NULL DEFAULT '',
        target_document_id TEXT NOT NULL DEFAULT '',
        target_node_token TEXT NOT NULL DEFAULT '',
        target_url TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT NOT NULL DEFAULT '',
        migrated_at INTEGER NOT NULL,
        PRIMARY KEY (source_path, target_space_id)
      );
      INSERT INTO repository_meta (key, value, updated_at)
        VALUES ('schema_version', '${SCHEMA_VERSION}', unixepoch('now') * 1000)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
        WHERE repository_meta.value <> excluded.value;
    `);
    const projectColumns = new Set(
      this.database.prepare("PRAGMA table_info(projects)").all().map((column) => column.name)
    );
    for (const [column, definition] of [["legal_name", "TEXT NOT NULL DEFAULT ''"], ["aliases_json", "TEXT NOT NULL DEFAULT '[]'"]]) {
      if (projectColumns.has(column)) continue;
      try {
        this.database.exec(`ALTER TABLE projects ADD COLUMN ${column} ${definition}`);
      } catch (error) {
        if (!this.database.prepare("PRAGMA table_info(projects)").all().some(item => item.name === column)) throw error;
      }
    }
    if (!projectColumns.has("revision")) {
      try {
        this.database.exec("ALTER TABLE projects ADD COLUMN revision INTEGER NOT NULL DEFAULT 1");
      } catch (error) {
        const migratedColumns = this.database.prepare("PRAGMA table_info(projects)").all();
        if (!migratedColumns.some((column) => column.name === "revision")) throw error;
      }
    }
    if (!projectColumns.has("financing_history")) {
      this.database.exec("ALTER TABLE projects ADD COLUMN financing_history TEXT NOT NULL DEFAULT ''");
    }
    if (!projectColumns.has("latest_valuation_usd_100m")) {
      this.database.exec("ALTER TABLE projects ADD COLUMN latest_valuation_usd_100m REAL");
    }
    const peopleColumns = new Set(
      this.database.prepare("PRAGMA table_info(people)").all().map((column) => column.name)
    );
    if (!peopleColumns.has("interaction_documents_json")) {
      this.database.exec(
        "ALTER TABLE people ADD COLUMN interaction_documents_json TEXT NOT NULL DEFAULT '[]'"
      );
    }
    installQueryVersion(this.database);
  }

  normalizeQuery(value) { return normalizedName(value); }

  queryProjects(options = {}) { return queryRecords(this, "project", options); }

  queryPeople(options = {}) { return queryRecords(this, "person", options); }

  getPerson(id) { return this.queryPeople({ ids: [id] }).items[0] || null; }

  close() {
    this.database.close();
  }

  summary() {
    const count = (table) => Number(this.database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count || 0);
    return {
      backend: "local",
      databasePath: this.databasePath,
      libraryDir: this.libraryDir,
      schemaVersion: SCHEMA_VERSION,
      counts: {
        projects: count("projects"),
        people: count("people"),
        news: count("news_events"),
        documents: count("documents")
      }
    };
  }

  projectDirectory(project) {
    const domain = safeSegment(project.domain);
    const mainSubdomain = safeSegment(stringList(project.subdomains)[0]);
    const projectName = safeSegment(project.name, "未命名项目");
    const projectRoot = path.join(this.libraryDir, "3.项目库", domain);
    if (domain === "_未分类" && mainSubdomain === "_未分类") {
      const compactPath = path.join(projectRoot, projectName);
      const legacyPath = path.join(projectRoot, "_未分类", projectName);
      if (!fs.existsSync(compactPath) && fs.existsSync(legacyPath)) {
        fs.renameSync(legacyPath, compactPath);
        try {
          fs.rmdirSync(path.dirname(legacyPath));
        } catch {
          // Other legacy projects may still be waiting for an idempotent update.
        }
      }
      return compactPath;
    }
    return path.join(projectRoot, mainSubdomain, projectName);
  }

  projectDocumentPath(project) {
    const domain = safeSegment(project.domain);
    const mainSubdomain = safeSegment(stringList(project.subdomains)[0]);
    const projectName = safeSegment(project.name, "未命名项目");
    const projectRoot = path.join(this.libraryDir, "3.项目库", domain);
    const directory = domain === "_未分类" && mainSubdomain === "_未分类"
      ? path.join(projectRoot, projectName)
      : path.join(projectRoot, mainSubdomain, projectName);
    return path.join(directory, "项目主页.md");
  }

  projectPage(project, id, filePath = this.projectDocumentPath(project)) {
    const directory = path.dirname(filePath);
    const desiredPath = this.projectDocumentPath(project);
    if (filePath === desiredPath) {
      const domain = safeSegment(project.domain);
      const mainSubdomain = safeSegment(stringList(project.subdomains)[0]);
      if (domain === "_未分类" && mainSubdomain === "_未分类") {
        const legacyDirectory = path.join(
          this.libraryDir,
          "3.项目库",
          "_未分类",
          "_未分类",
          safeSegment(project.name, "未命名项目")
        );
        if (!fs.existsSync(directory) && fs.existsSync(legacyDirectory)) {
          fs.mkdirSync(path.dirname(directory), { recursive: true });
          fs.renameSync(legacyDirectory, directory);
          try {
            fs.rmdirSync(path.dirname(legacyDirectory));
          } catch {
            // Other legacy projects may still be waiting for an idempotent update.
          }
        }
      }
    }
    writeManagedMarkdown(filePath, this.projectPageContent(project, id, filePath));
    this.refreshProjectHomepageMaterials(id);
    return filePath;
  }

  refreshProjectHomepageMaterials(id) {
    try {
      const project = this.getProject(id);
      if (!project || path.basename(project.documentPath || "") !== "项目主页.md" || !fs.existsSync(project.documentPath)) {
        return { ok: false, updated: false, conflicts: [], warnings: [{ code: "material_homepage_missing", message: "规范项目主页尚不可用，原资料已保存，材料链接尚未同步。" }] };
      }
      this.lastProjectMaterialsRefresh = refreshProjectMaterials(this, id, project.documentPath);
    } catch (error) {
      this.lastProjectMaterialsRefresh = { ok: false, updated: false, conflicts: [], warnings: [{ code: "material_links_refresh_failed", message: error.message }] };
    }
    return this.lastProjectMaterialsRefresh;
  }

  projectPageContent(project, id, filePath = this.projectDocumentPath(project)) {
    const latestValuation = project.latestValuationUsd100m === null
      ? "未填写"
      : `${project.latestValuationUsd100m} 亿美元`;
    const subdomains = stringList(project.subdomains);
    const domainLabel = [project.domain, ...subdomains].filter(Boolean).join(" · ") || "未分类";
    const statusLabel = project.status || "待交流";
    const ratingLabel = project.rating ? `${project.rating} 级` : "未评级";
    const block = `---
domi_schema: ${SCHEMA_VERSION}
entity_type: "project"
project_id: ${yamlValue(id)}
company_name: ${yamlValue(project.name)}
legal_name: ${yamlValue(project.legalName || "")}
aliases: ${yamlValue(project.aliases || [])}
domain: ${yamlValue(project.domain || "")}
subdomains: ${yamlValue(stringList(project.subdomains))}
status: ${yamlValue(project.status || "待交流")}
rating: ${yamlValue(project.rating || "")}
latest_valuation_usd_100m: ${project.latestValuationUsd100m ?? "null"}
last_updated_at: ${yamlValue(project.lastUpdatedAt ? new Date(project.lastUpdatedAt).toISOString() : "")}
---

# ${project.name}

> ${domainLabel} · ${statusLabel} · ${ratingLabel} · 更新于 ${readableDate(project.lastUpdatedAt)}

[打开项目目录](domi-folder:current)

## 投资摘要

${project.notes || "暂无投资摘要。建议补充项目定位、核心产品、团队、商业进展、投资亮点、主要风险与下一步核实事项。"}

## 项目概览

| 项目字段 | 当前信息 |
| --- | --- |
${project.legalName ? `| 法律主体 | ${markdownTableValue(project.legalName)} |\n` : ""}${project.aliases?.length ? `| 历史名称／别名 | ${markdownTableValue(project.aliases.join("、"))} |\n` : ""}| 领域 | ${project.domain || "未分类"} |
| 子领域 | ${subdomains.join("、") || "未分类"} |
| 进展状态 | ${statusLabel} |
| 项目评级 | ${project.rating || "未评级"} |
| 城市 | ${stringList(project.cities).join("、") || "未填写"} |
| 关注机构 | ${stringList(project.investors).join("、") || "未填写"} |
| 入库时间 | ${readableDate(project.createdAt)} |
| 最后更新 | ${readableDate(project.lastUpdatedAt)} |

## 融资与估值

- 最新已完成轮次投后估值：${latestValuation}

${project.financingHistory || "暂无历史融资信息。"}

## 相关材料

- [在 Finder 中查看项目全部材料](domi-folder:current)
- 会议纪要、投资快评、深度研究、BP / Datapack 与 IC 材料均保留在项目目录中。
`;
    return block;
  }

  repairProjectHomepage(request = {}) {
  require("./archive-guard.cjs").assertArchiveAllowed();
    const result = repairProjectHomepage(this, request, {
      fallbackPath: row => this.projectDocumentPath(this.mapProject(row)),
      render: (row, target) => `<!-- domi:managed:start -->\n${this.projectPageContent(this.mapProject(row), row.id, target)}\n<!-- domi:managed:end -->`
    });
    this.refreshProjectHomepageMaterials(result.projectId);
    return { ...result, industryOverviews: this.maintainIndustryOverviews() };
  }

  upsertProject(input) {
  require("./archive-guard.cjs").assertArchiveAllowed();
    const suppliedName = String(input.name || input.companyName || "").trim();
    if (!suppliedName) throw new Error("项目写入缺少 name/companyName。");
    assertCanonicalProjectName(suppliedName);
    const hasExpectedRevision = Object.prototype.hasOwnProperty.call(input, "expectedRevision");
    const hasExpectedHash = Object.prototype.hasOwnProperty.call(input, "expectedRecordHash");
    const expectedRevision = hasExpectedRevision ? Number(input.expectedRevision) : null;
    const expectedRecordHash = hasExpectedHash && input.expectedRecordHash !== null
      ? String(input.expectedRecordHash).trim().toLowerCase()
      : null;
    if (hasExpectedRevision && (!Number.isInteger(expectedRevision) || expectedRevision < 0)) {
      throw new Error("expectedRevision 必须是大于或等于 0 的整数。");
    }
    if (hasExpectedHash && expectedRecordHash !== null && !/^[a-f0-9]{64}$/.test(expectedRecordHash)) {
      throw new Error("expectedRecordHash 必须是 64 位 SHA-256，或使用 null 表示预期记录不存在。");
    }

    this.database.exec("BEGIN IMMEDIATE");
    let transactionOpen = true;
    try {
      const requestedId = String(input.id || input.projectId || "").trim();
      const existingById = requestedId
        ? this.database.prepare("SELECT * FROM projects WHERE id = ?").get(requestedId)
        : null;
      const matchesFor = keys => {
        if (!keys.length) return [];
        const placeholders = keys.map(() => "?").join(",");
        return this.database.prepare(`
          SELECT * FROM projects p WHERE normalized_name IN (${placeholders})
            OR domi_normalize(legal_name) IN (${placeholders})
            OR EXISTS (SELECT 1 FROM json_each(p.aliases_json) a
              WHERE domi_normalize(a.value) IN (${placeholders}))
        `).all(...keys, ...keys, ...keys);
      };
      const suppliedKeys = [...new Set([suppliedName, input.legalName, ...stringList(input.aliases)]
        .map(normalizedName).filter(Boolean))];
      const identityMatches = existingById ? [] : matchesFor(suppliedKeys);
      if (identityMatches.length > 1) {
        throw casError("项目名称、法律主体或别名匹配多个项目；请核实实体关系，不能自动合并或覆盖。");
      }
      const existingByName = identityMatches[0] || null;
      if (existingByName && requestedId && existingByName.id !== requestedId) {
        throw casError("项目名称、法律主体或别名已绑定其他稳定 projectId；已拒绝创建重复记录或覆盖另一项目。");
      }
      const existing = existingById || existingByName || null;
      const knownAlias = existing && [existing.legal_name, ...parseJsonList(existing.aliases_json)]
        .some(alias => normalizedName(alias) === normalizedName(suppliedName));
      // Ordinary updates through an old name cannot silently undo an established brand.
      const name = existing && (!requestedId || (knownAlias && input.rename !== true))
        ? existing.name : suppliedName;
      assertCanonicalProjectName(name);
      assertProjectBrandName(name, { previousName: existing?.name, allowLegalName: input.allowLegalName });
      const normalized = normalizedName(name);
      const id = requestedId || existing?.id || stableId("prj", normalized);
      const has = key => Object.prototype.hasOwnProperty.call(input, key);
      const legalName = has("legalName") ? String(input.legalName || "").trim()
        : String(existing?.legal_name || "");
      const aliases = projectNameAliases(name, [
        ...parseJsonList(existing?.aliases_json), ...stringList(input.aliases),
        ...(existing && existing.name !== name ? [existing.name] : []),
        ...(existing?.legal_name && existing.legal_name !== legalName ? [existing.legal_name] : [])
      ]);
      const existingKeys = new Set(existing
        ? [existing.name, existing.legal_name, ...parseJsonList(existing.aliases_json)].map(normalizedName).filter(Boolean)
        : []);
      const newKeys = [...new Set([name, legalName, ...aliases].map(normalizedName).filter(Boolean))]
        .filter(key => !existingKeys.has(key) || (name !== existing?.name && key === normalized));
      if (matchesFor(newKeys).some(match => match.id !== id)) {
        throw casError("新的项目名称、法律主体或别名已属于另一个项目；请核实实体关系，不能自动合并。");
      }
      const now = Date.now();
      const hasLastUpdated = Object.prototype.hasOwnProperty.call(input, "lastUpdatedAt")
        || Object.prototype.hasOwnProperty.call(input, "lastFollowup");
      const requestedDomain = has("domain") ? String(input.domain || "").trim() : String(existing?.domain || "");
      const project = {
        name, legalName, aliases,
        domain: requestedDomain === "消费科技" && String(existing?.domain || "").trim() !== "消费科技"
          ? "消费" : requestedDomain,
        subdomains: has("subdomains") ? stringList(input.subdomains) : parseJsonList(existing?.subdomains_json),
        status: has("status") ? String(input.status || "待交流").trim() : String(existing?.status || "待交流"),
        rating: has("rating") ? String(input.rating || "").trim() : String(existing?.rating || ""),
        notes: has("notes") ? String(input.notes || "").trim() : String(existing?.notes || ""),
        cities: has("cities") ? stringList(input.cities) : parseJsonList(existing?.cities_json),
        investors: Object.prototype.hasOwnProperty.call(input, "investors")
          ? stringList(input.investors)
          : parseJsonList(existing?.investors_json),
        financingHistory: Object.prototype.hasOwnProperty.call(input, "financingHistory")
          ? String(input.financingHistory || "").trim()
          : String(existing?.financing_history || ""),
        latestValuationUsd100m: Object.prototype.hasOwnProperty.call(input, "latestValuationUsd100m")
          ? input.latestValuationUsd100m === null
            || input.latestValuationUsd100m === undefined
            || input.latestValuationUsd100m === ""
            ? null
            : Number(input.latestValuationUsd100m)
          : existing?.latest_valuation_usd_100m ?? null,
        createdAt: existing?.created_at ?? now,
        lastUpdatedAt: hasLastUpdated
          ? toEpochMs(has("lastUpdatedAt") ? input.lastUpdatedAt : input.lastFollowup, now)
          : existing?.last_updated_at ?? now
      };
      if (project.latestValuationUsd100m !== null
        && (!Number.isFinite(project.latestValuationUsd100m) || project.latestValuationUsd100m < 0)) {
        throw new Error("latestValuationUsd100m 必须是非负数字，单位为亿美元。");
      }
      // Classification is mutable metadata; once established, the project root is identity-bearing.
      // Reuse it so a taxonomy correction cannot strand user notes, research or source materials.
      const documentPath = existing?.document_path || this.projectDocumentPath(project);
      const candidateRow = {
        id,
        name,
        normalized_name: normalized,
        legal_name: legalName,
        aliases_json: jsonList(aliases),
        domain: project.domain,
        subdomains_json: jsonList(project.subdomains),
        status: project.status,
        rating: project.rating,
        notes: project.notes,
        cities_json: jsonList(project.cities),
        investors_json: jsonList(project.investors),
        financing_history: project.financingHistory,
        latest_valuation_usd_100m: project.latestValuationUsd100m,
        last_updated_at: project.lastUpdatedAt,
        document_path: documentPath,
        created_at: project.createdAt
      };
      const currentRevision = existing ? Number(existing.revision) || 1 : 0;
      const currentHash = projectRecordHash(existing);
      const candidateHash = projectRecordHash(candidateRow);
      const idempotentReplay = Boolean(existing) && currentHash === candidateHash;
      const revisionMatches = !hasExpectedRevision || expectedRevision === currentRevision;
      const hashMatches = !hasExpectedHash || expectedRecordHash === currentHash;
      if ((!revisionMatches || !hashMatches) && !idempotentReplay) {
        throw casError(
          "项目记录已发生并发变化；请重新读取、合并并审核后再提交。"
        );
      }

      if (!idempotentReplay) {
        const nextRevision = existing ? currentRevision + 1 : 1;
        this.database.prepare(`
          INSERT INTO projects (
            id, name, normalized_name, legal_name, aliases_json, domain, subdomains_json, status, rating, notes,
            cities_json, investors_json, financing_history, latest_valuation_usd_100m,
            last_updated_at, document_path, created_at, updated_at, revision
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            normalized_name = excluded.normalized_name,
            legal_name = excluded.legal_name,
            aliases_json = excluded.aliases_json,
            domain = excluded.domain,
            subdomains_json = excluded.subdomains_json,
            status = excluded.status,
            rating = excluded.rating,
            notes = excluded.notes,
            cities_json = excluded.cities_json,
            investors_json = excluded.investors_json,
            financing_history = excluded.financing_history,
            latest_valuation_usd_100m = excluded.latest_valuation_usd_100m,
            last_updated_at = excluded.last_updated_at,
            document_path = excluded.document_path,
            updated_at = excluded.updated_at,
            revision = excluded.revision
        `).run(
          id, name, normalized, legalName, jsonList(aliases), project.domain, jsonList(project.subdomains), project.status,
          project.rating, project.notes, jsonList(project.cities), jsonList(project.investors),
          project.financingHistory, project.latestValuationUsd100m,
          project.lastUpdatedAt, documentPath, project.createdAt, now, nextRevision
        );
        this.database.prepare(
          "DELETE FROM repository_tombstones WHERE entity_type = 'project' AND entity_key = ?"
        ).run(normalized);
      }
      this.database.exec("COMMIT");
      transactionOpen = false;
      const persisted = this.getProject(id);
      try {
        this.projectPage(project, id, documentPath);
      } catch (cause) {
        throw documentWriteError(
          "项目记录已提交，但项目主页写入失败；当前状态可恢复但尚未完成归档，请按同一 projectId 重试。",
          {
            backend: "local",
            projectId: id,
            projectUri: `domi://project/${id}`,
            documentUri: pathToFileURL(documentPath).href,
            libraryPath: path.dirname(documentPath),
            recordVerified: Boolean(persisted),
            documentVerified: false,
            filesVerified: fs.existsSync(path.dirname(documentPath)),
            recordRevision: persisted?.recordRevision,
            recordHash: persisted?.recordHash,
            recoveryRequired: true,
            status: "provisional"
          },
          cause
        );
      }
      return {
        ok: true,
        action: existing ? "updated" : "created",
        idempotentReplay,
        industryOverviews: this.maintainIndustryOverviews(),
        storageReceipt: {
          backend: "local",
          projectId: id,
          projectUri: `domi://project/${id}`,
          documentUri: pathToFileURL(documentPath).href,
          libraryPath: path.dirname(documentPath),
          recordVerified: Boolean(persisted),
          documentVerified: fs.existsSync(documentPath),
          filesVerified: fs.existsSync(path.dirname(documentPath)),
          recordRevision: persisted?.recordRevision,
          recordHash: persisted?.recordHash,
          status: "managed"
        },
        project: persisted
      };
    } catch (error) {
      if (transactionOpen) {
        try {
          this.database.exec("ROLLBACK");
        } catch {
          // Preserve the original transaction/commit failure.
        }
      }
      throw error;
    }
  }

  getProject(id) {
    const row = this.database.prepare("SELECT * FROM projects WHERE id = ?").get(id);
    return row ? this.mapProject(row) : null;
  }

  mapProject(row) {
    return {
      id: row.id,
      name: row.name,
      legalName: String(row.legal_name || ""),
      aliases: parseJsonList(row.aliases_json),
      domain: row.domain,
      subdomains: parseJsonList(row.subdomains_json),
      status: row.status,
      rating: row.rating,
      notes: row.notes,
      cities: parseJsonList(row.cities_json),
      investors: parseJsonList(row.investors_json),
      financingHistory: row.financing_history || "",
      latestValuationUsd100m: row.latest_valuation_usd_100m === null
        || row.latest_valuation_usd_100m === undefined
        ? null
        : Number(row.latest_valuation_usd_100m),
      lastUpdatedAt: row.last_updated_at,
      createdAt: Number(row.created_at) || 0,
      updatedAt: Number(row.updated_at) || 0,
      recordRevision: Number(row.revision) || 1,
      recordHash: projectRecordHash(row),
      documentPath: row.document_path,
      documentUri: row.document_path ? pathToFileURL(row.document_path).href : ""
    };
  }

  listProjects(query = "") {
    return this.queryProjects({ query }).items;
  }

  personPage(person, id) {
    const directory = path.join(this.libraryDir, "4.人脉库", safeSegment(person.name, "未命名人物"));
    fs.mkdirSync(directory, { recursive: true });
    const filePath = path.join(directory, "人物主页.md");
    const block = `---
domi_schema: ${SCHEMA_VERSION}
entity_type: "person"
person_id: ${yamlValue(id)}
name: ${yamlValue(person.name)}
organization: ${yamlValue(person.organization || "")}
types: ${yamlValue(stringList(person.types))}
status: ${yamlValue(person.status || "")}
rating: ${yamlValue(person.rating || "")}
---

# ${person.name}

- 组织与身份：${person.organization || "待补充"}
- 类型：${stringList(person.types).join("、") || "待补充"}
- 进展：${person.status || "待补充"}
- 评级：${person.rating || "未评级"}
`;
    writeManagedMarkdown(filePath, block);
    return filePath;
  }

  upsertPerson(input) {
  require("./archive-guard.cjs").assertArchiveAllowed();
    const name = String(input.name || "").trim();
    if (!name) throw new Error("人物写入缺少 name。");
    const normalized = normalizedName(name);
    const existing = this.database.prepare(
      "SELECT id, created_at FROM people WHERE normalized_name = ?"
    ).get(normalized);
    const id = String(input.id || input.personId || existing?.id || stableId("per", normalized));
    const now = Date.now();
    const person = {
      name,
      types: stringList(input.types),
      organization: String(input.organization || "").trim(),
      status: String(input.status || "").trim(),
      rating: String(input.rating || "").trim(),
      lastContactAt: toEpochMs(input.lastContactAt || input.lastContact, null),
      cities: stringList(input.cities)
    };
    const documentPath = this.personPage(person, id);
    this.database.prepare(`
      INSERT INTO people (
        id, name, normalized_name, types_json, organization, status, rating,
        last_contact_at, cities_json, document_path, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        normalized_name = excluded.normalized_name,
        types_json = excluded.types_json,
        organization = excluded.organization,
        status = excluded.status,
        rating = excluded.rating,
        last_contact_at = excluded.last_contact_at,
        cities_json = excluded.cities_json,
        document_path = excluded.document_path,
        updated_at = excluded.updated_at
    `).run(
      id, name, normalized, jsonList(person.types), person.organization, person.status,
      person.rating, person.lastContactAt, jsonList(person.cities), documentPath,
      existing?.created_at || now, now
    );
    this.database.prepare(
      "DELETE FROM repository_tombstones WHERE entity_type = 'person' AND entity_key = ?"
    ).run(normalized);
    let researchDocument = null;
    if (input.researchContentFile || input.researchContent) {
      const datePrefix = new Date(now).toLocaleDateString("en-CA").replaceAll("-", "");
      researchDocument = this.createDocument({
        ownerType: "person",
        ownerId: id,
        kind: "研究",
        title: String(input.researchTitle || `${datePrefix}-${name}-人物研究`).trim(),
        contentFile: input.researchContentFile,
        content: input.researchContent
      }).document;
    }
    return {
      ok: true,
      action: existing ? "updated" : "created",
      person: this.getPerson(id),
      researchDocument
    };
  }

  listPeople(query = "") {
    return this.queryPeople({ query }).items;
  }

  mapPeopleRows(rows, includeDocuments = true) {
    const documentsByOwner = new Map();
    // Only fetch documents for the selected page; compact indexes do not load them.
    if (includeDocuments && rows.length) {
      for (let offset = 0; offset < rows.length; offset += 200) {
        const ids = rows.slice(offset, offset + 200).map(row => row.id);
        const documents = this.database.prepare(`
          SELECT owner_id, kind, title, path, updated_at FROM documents
          WHERE owner_type = 'person' AND owner_id IN (${ids.map(() => "?").join(",")})
          ORDER BY updated_at DESC, path ASC
        `).all(...ids);
        for (const document of documents) {
          const items = documentsByOwner.get(document.owner_id) || [];
          items.push(document);
          documentsByOwner.set(document.owner_id, items);
        }
      }
    }
    return rows
      .map((row) => {
        const root = row.document_path ? path.dirname(row.document_path) : "";
        const indexedDocuments = parseJsonArray(includeDocuments ? row.interaction_documents_json : "[]").map((document) => {
          if (!document || typeof document !== "object") return null;
          const relativePath = String(document.relativePath || "").trim();
          const targetPath = root && relativePath ? path.resolve(root, relativePath) : "";
          if (!targetPath || (targetPath !== root && !targetPath.startsWith(`${root}${path.sep}`))) {
            return null;
          }
          return {
            title: String(document.title || path.basename(relativePath, path.extname(relativePath))),
            path: targetPath,
            uri: pathToFileURL(targetPath).href,
            kind: String(document.kind || "相关资料"),
            updatedAt: Number(document.updatedAt) || 0
          };
        }).filter(Boolean);
        const persistedDocuments = (documentsByOwner.get(row.id) || []).map((document) => {
          const targetPath = root && document.path ? path.resolve(document.path) : "";
          if (!targetPath || (targetPath !== root && !targetPath.startsWith(`${root}${path.sep}`))) {
            return null;
          }
          return {
            title: String(document.title || path.basename(targetPath, path.extname(targetPath))),
            path: targetPath,
            uri: pathToFileURL(targetPath).href,
            kind: String(document.kind || "相关资料"),
            updatedAt: Number(document.updated_at) || 0
          };
        }).filter(Boolean);
        const documents = [...persistedDocuments, ...indexedDocuments]
          .filter((document, index, all) =>
            all.findIndex((candidate) => candidate.path === document.path) === index
          )
          .sort((left, right) => right.updatedAt - left.updatedAt
            || left.path.localeCompare(right.path, "zh-CN"));
        return {
          id: row.id,
          name: row.name,
          types: parseJsonList(row.types_json),
          organization: row.organization,
          status: row.status,
          rating: row.rating,
          lastContactAt: row.last_contact_at,
          createdAt: Number(row.created_at) || 0,
          updatedAt: Number(row.updated_at) || 0,
          cities: parseJsonList(row.cities_json),
          documentPath: row.document_path,
          documentUri: row.document_path ? pathToFileURL(row.document_path).href : "",
          documents,
          interactionDocuments: documents.filter((document) =>
            PERSON_INTERACTION_NAME_PATTERN.test(`${document.kind} ${document.title} ${document.path}`)
          )
        };
      });
  }

  newsPage(event, rollbackFiles) {
    const published = new Date(event.publishedAt);
    const directory = path.join(
      this.libraryDir,
      "2.行业动态",
      String(published.getFullYear()),
      String(published.getMonth() + 1).padStart(2, "0")
    );
    const filePath = path.join(directory, `${safeSegment(event.eventId, "event")}.md`);
    const block = `---
domi_schema: ${SCHEMA_VERSION}
entity_type: "news_event"
event_id: ${yamlValue(event.eventId)}
title: ${yamlValue(event.title)}
domains: ${yamlValue(event.domains)}
subdomains: ${yamlValue(event.subdomains)}
published_at: ${yamlValue(published.toISOString())}
importance: ${Number(event.importance) || 0}
confidence: ${Number(event.confidence) || 0}
source_url: ${yamlValue(event.url || "")}
---

# ${event.title}

## 核心事实

${event.summary || "暂无摘要。"}

## 投资含义

${event.investmentMeaning || "待研判。"}

## 建议动作

${event.action || "继续关注。"}
`;
    writeManagedMarkdown(filePath, block, rollbackFiles);
    return filePath;
  }

  upsertNews(input, { dateReceipt } = {}) {
  require("./archive-guard.cjs").assertArchiveAllowed();
    // SQLite may automatically roll back (and unlock) on SQLITE_FULL/IOERR.
    // A separate process lock must also cover document compensation.
    const key = crypto.createHash("sha256").update(fs.realpathSync(this.databasePath)).digest("hex");
    // Account home comes from the OS, not per-process HOME/TMPDIR overrides.
    const lockPath = path.join(os.userInfo().homedir, ".domi", "locks", "news", `${key}.lock`);
    const deadline = performance.now() + 5000;
    let release;
    while (!release) {
      try { release = acquireProcessLock(lockPath); }
      catch (error) {
        if (error.code !== "EEXIST") throw error;
        if (performance.now() >= deadline) {
          throw Object.assign(new Error("另一项新闻归档正在写入；本次未修改数据，请稍后重试。"), { code: "DOMI_NEWS_WRITE_BUSY" });
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    try { return this.upsertNewsWithLock(input, { dateReceipt }); }
    finally { release(); }
  }

  upsertNewsWithLock(input, { dateReceipt }) {
    const rollbackFiles = [];
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = this.writeNewsInTransaction(input, { dateReceipt, rollbackFiles });
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try { for (const file of rollbackFiles.reverse()) {
        try {
          if (fs.existsSync(file.temporaryPath)) fs.unlinkSync(file.temporaryPath);
          const current = fs.existsSync(file.filePath) ? fs.readFileSync(file.filePath) : null;
          if (current?.equals(file.next)) {
            if (file.previous) {
              fs.writeFileSync(file.temporaryPath, file.previous, { mode: file.mode });
              fs.renameSync(file.temporaryPath, file.filePath);
            } else fs.unlinkSync(file.filePath);
          } else if (!(current === null && file.previous === null) && !(file.previous && current?.equals(file.previous))) {
            throw new Error("新闻文件在回滚前已被其他操作修改，未覆盖该文件。");
          }
        } catch (rollbackError) {
          error.message += ` ${rollbackError.message}`;
        }
      } } finally {
        // Keep the writer lock until file compensation finishes: a newer writer
        // must not commit its document while this failed operation restores it.
        try { this.database.exec("ROLLBACK"); } catch {}
      }
      throw error;
    }
  }

  writeNewsInTransaction(input, { dateReceipt, rollbackFiles }) {
    const title = String(input.title || "").trim();
    if (!title) throw new Error("行业事件写入缺少 title。");
    const explicitId = String(input.eventId || input.id || "");
    const previous = explicitId ? this.getNews(explicitId) : null;
    const { publishedAt, evidence } = assertNewsSourceDate(input, previous, dateReceipt);
    const eventId = String(
      input.eventId || input.id || stableId("evt", `${normalizedName(title)}:${publishedAt}`)
    );
    assertNoDuplicateNews(this.database, input, eventId, publishedAt);
    const existing = this.database.prepare(
      "SELECT event_id, created_at FROM news_events WHERE event_id = ?"
    ).get(eventId);
    const now = Date.now();
    const event = {
      eventId,
      title,
      domains: stringList(input.domains || input.domain).map((domain) =>
        domain === "消费科技" ? "消费" : domain
      ),
      subdomains: stringList(input.subdomains),
      types: stringList(input.types || input.type),
      publishedAt,
      summary: String(input.summary || "").trim(),
      investmentMeaning: String(input.investmentMeaning || "").trim(),
      url: String(input.url || "").trim(),
      source: String(input.source || "").trim(),
      companies: String(input.companies || "").trim(),
      institutions: String(input.institutions || "").trim(),
      importance: Number(input.importance) || 0,
      confidence: Number(input.confidence) || 0,
      evidenceStatus: String(input.evidenceStatus || "").trim(),
      action: String(input.action || "").trim(),
      worthFollowing: input.worthFollowing === false ? 0 : 1
    };
    const documentPath = this.newsPage(event, rollbackFiles);
    this.database.prepare(`
      INSERT INTO news_events (
        event_id, title, domains_json, subdomains_json, types_json, published_at,
        summary, investment_meaning, url, source, companies, institutions,
        importance, confidence, evidence_status, action, worth_following,
        document_path, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO UPDATE SET
        title = excluded.title,
        domains_json = excluded.domains_json,
        subdomains_json = excluded.subdomains_json,
        types_json = excluded.types_json,
        published_at = excluded.published_at,
        summary = excluded.summary,
        investment_meaning = excluded.investment_meaning,
        url = excluded.url,
        source = excluded.source,
        companies = excluded.companies,
        institutions = excluded.institutions,
        importance = excluded.importance,
        confidence = excluded.confidence,
        evidence_status = excluded.evidence_status,
        action = excluded.action,
        worth_following = excluded.worth_following,
        document_path = excluded.document_path,
        updated_at = excluded.updated_at
    `).run(
      eventId, title, jsonList(event.domains), jsonList(event.subdomains), jsonList(event.types),
      event.publishedAt, event.summary, event.investmentMeaning, event.url, event.source,
      event.companies, event.institutions, event.importance, event.confidence,
      event.evidenceStatus, event.action, event.worthFollowing, documentPath,
      existing?.created_at || now, now
    );
    this.database.prepare(
      "DELETE FROM repository_tombstones WHERE entity_type = 'news' AND entity_key = ?"
    ).run(eventId);
    if (evidence) {
      const evidenceId = stableId("news_date", `${eventId}:${evidence.url}:${evidence.contentHash}:${evidence.publishedAt}`);
      this.database.prepare(`
        INSERT OR IGNORE INTO news_source_date_evidence (evidence_id, event_id, evidence_json, verified_at)
        VALUES (?, ?, ?, ?)
      `).run(evidenceId, eventId, JSON.stringify(evidence), evidence.verifiedAt);
    }
    const publicationEvidence = this.database.prepare(`
      SELECT evidence_id, evidence_json FROM news_source_date_evidence
      WHERE event_id = ? ORDER BY verified_at DESC, evidence_id DESC LIMIT 1
    `).get(eventId);
    return {
      ok: true,
      action: existing ? "updated" : "created",
      storageReceipt: {
        backend: "local",
        eventId,
        eventUri: `domi://news/${eventId}`,
        documentUri: pathToFileURL(documentPath).href,
        recordVerified: Boolean(this.getNews(eventId)),
        documentVerified: fs.existsSync(documentPath),
        publicationDateEvidence: publicationEvidence
          ? { evidenceId: publicationEvidence.evidence_id, ...JSON.parse(publicationEvidence.evidence_json) }
          : null,
        status: "archived"
      },
      event: this.getNews(eventId)
    };
  }

  getNews(eventId) {
    const row = this.database.prepare("SELECT * FROM news_events WHERE event_id = ?").get(eventId);
    if (!row) return null;
    return {
      eventId: row.event_id,
      title: row.title,
      domains: parseJsonList(row.domains_json),
      subdomains: parseJsonList(row.subdomains_json),
      types: parseJsonList(row.types_json),
      publishedAt: row.published_at,
      summary: row.summary,
      investmentMeaning: row.investment_meaning,
      url: row.url,
      source: row.source,
      companies: row.companies,
      institutions: row.institutions,
      importance: Number(row.importance) || 0,
      confidence: Number(row.confidence) || 0,
      evidenceStatus: row.evidence_status,
      action: row.action,
      worthFollowing: Boolean(row.worth_following),
      documentPath: row.document_path,
      documentUri: row.document_path ? pathToFileURL(row.document_path).href : ""
    };
  }

  listNews({ from = 0, to = Date.now() + 1, limit = 500 } = {}) {
    return this.database.prepare(`
      SELECT event_id FROM news_events
      WHERE published_at >= ? AND published_at < ?
      ORDER BY published_at DESC, importance DESC, event_id
      LIMIT ?
    `).all(from, to, Math.min(Math.max(Number(limit) || 500, 1), 2000))
      .map((row) => this.getNews(row.event_id));
  }

  refreshIndustryOverviews() {
  require("./archive-guard.cjs").assertArchiveAllowed();
    return refreshRepositoryIndustryOverviews(this, CANONICAL_PROJECT_TAXONOMY);
  }

  maintainIndustryOverviews() {
    try {
      const { entries, ...receipt } = this.refreshIndustryOverviews();
      return receipt;
    }
    catch (error) { return { ok: false, entries: [], conflicts: [], warnings: [{ code: "overview_refresh_failed", message: error.message }] }; }
  }

  createDocument(input) {
  require("./archive-guard.cjs").assertArchiveAllowed();
    if (input.sourceFile) return require("./repository-attachment.cjs").importProjectAttachment(this, input);
    const ownerType = ["project", "person", "news", "industry"].includes(input.ownerType)
      ? input.ownerType
      : "project";
    const ownerId = String(input.ownerId || "").trim();
    const kind = safeSegment(input.kind || "文档", "文档");
    const title = String(input.title || kind).trim();
    if (!ownerId) throw new Error("文档写入缺少 ownerId。");
    const content = input.contentFile
      ? fs.readFileSync(resolveHomePath(input.contentFile), "utf8")
      : String(input.content || `# ${title}\n`);
    const structuredNotes = /纪要/.test(kind) && !/文字稿|逐字稿|转写|精修稿/.test(`${kind} ${title}`);
    if (structuredNotes || input.formatProfile === "structured-notes") {
      const format = checkNotesFormat(content, { profile: "structured-notes", mode: input.notesMode || "auto" });
      if (!format.ok) {
        const error = new Error(format.code === "DOMI_NOTES_DELIVERY_INVALID"
          ? `${format.error} 尚未写入。${JSON.stringify(format.issues)}`
          : `纪要格式未通过，尚未写入。请先运行 notes-format.cjs format --input <草稿> --output <格式化纪要> --profile structured-notes，再校验并归档。${format.error || JSON.stringify(format.issues || [])}`);
        error.code = format.code === "DOMI_NOTES_DELIVERY_INVALID" ? format.code : "DOMI_NOTES_FORMAT_INVALID";
        error.issues = format.issues;
        throw error;
      }
    }
    let root;
    if (ownerType === "project") {
      const project = this.getProject(ownerId);
      if (!project) throw new Error(`没有找到项目 ${ownerId}。`);
      root = path.dirname(project.documentPath);
    } else if (ownerType === "person") {
      const person = this.getPerson(ownerId);
      if (!person) throw new Error(`没有找到人物 ${ownerId}。`);
      root = path.dirname(person.documentPath);
    } else if (ownerType === "industry") {
      if (!input.domain || !input.subdomain || !input.program) throw new Error("行业播客文档需要 domain、subdomain、program");
      root = path.join(this.libraryDir, "1.行业研究", safeSegment(input.domain), safeSegment(input.subdomain), "播客", safeSegment(input.program));
    } else {
      const event = this.getNews(ownerId);
      if (!event) throw new Error(`没有找到行业事件 ${ownerId}。`);
      root = path.dirname(event.documentPath);
    }
    const personInteraction = ownerType === "person"
      && PERSON_INTERACTION_NAME_PATTERN.test(`${kind} ${title}`);
    const personResearch = ownerType === "person"
      && PERSON_RESEARCH_NAME_PATTERN.test(`${kind} ${title}`);
    const targetDirectory = ownerType === "project"
      ? path.join(root, kind)
      : personInteraction
        ? path.join(root, "纪要")
        : personResearch
          ? path.join(root, "研究")
          : root;
    const mirror = require("./local-mirror.cjs");
    const generated = (ownerType === "project" || ownerType === "person")
      && !/原始材料|文字稿|逐字稿|转写|精修稿/.test(kind)
      && (/纪要|研究|快评|分析报告/.test(kind) || personInteraction || personResearch)
      && mirror.enabled(this.libraryDir);
    if (!generated) fs.mkdirSync(targetDirectory, { recursive: true });
    let filePath = path.join(targetDirectory, `${safeSegment(title, kind)}.md`);
    const canonicalDocumentId = String(input.canonicalDocumentId || "").trim();
    if (canonicalDocumentId && (canonicalDocumentId.length > 240 || !/^[A-Za-z0-9:_-]+$/.test(canonicalDocumentId))) throw new Error("Invalid canonicalDocumentId");
    const existingDocument = canonicalDocumentId ? this.database.prepare("SELECT * FROM documents WHERE id=?").get(canonicalDocumentId) : null;
    if (existingDocument) {
      if (existingDocument.owner_type !== ownerType || existingDocument.owner_id !== ownerId) throw new Error("Canonical document belongs to a different entity");
      filePath = existingDocument.path;
      if (!path.resolve(filePath).startsWith(`${path.resolve(root)}${path.sep}`)) throw new Error("Canonical document directory changed; explicit migration required");
    }
    const pathOwner = this.database.prepare("SELECT id FROM documents WHERE path=?").get(filePath);
    if (canonicalDocumentId && pathOwner && pathOwner.id !== canonicalDocumentId) throw new Error("Document path already belongs to a different canonical ID");
    let saved;
    if (generated) {
      const previous = mirror.read(this.libraryDir,filePath,null,{create:!pathOwner});
      const bytes = content.endsWith("\n") ? content : content + "\n";
      saved = mirror.save(this.libraryDir,filePath,bytes,previous?.digest ?? null,null,true);
      if (mirror.lookup(this.libraryDir,filePath)?.digest !== mirror.hash(bytes)) throw Error("本机文档回读不一致。");
    } else if (!fs.existsSync(filePath) || fs.readFileSync(filePath, "utf8") !== content) {
      const temporary = `${filePath}.tmp-${crypto.randomUUID()}`;
      try {
        fs.writeFileSync(temporary, content.endsWith("\n") ? content : `${content}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
        fs.renameSync(temporary, filePath);
      } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
    }
    const now = Date.now();
    const id = canonicalDocumentId || stableId("doc", `${ownerType}:${ownerId}:${filePath}`);
    this.database.prepare(`
      INSERT INTO documents (id, owner_type, owner_id, kind, title, path, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        title = excluded.title,
        path = excluded.path,
        updated_at = excluded.updated_at
    `).run(id, ownerType, ownerId, kind, title, filePath, now, now);
    if (ownerType === "person") {
      const documents = this.database.prepare(`
        SELECT kind, title, path, updated_at
        FROM documents
        WHERE owner_type = 'person' AND owner_id = ?
        ORDER BY updated_at DESC, path ASC
      `).all(ownerId).map((document) => ({
        title: document.title,
        relativePath: path.relative(root, document.path),
        kind: document.kind,
        updatedAt: document.updated_at
      })).slice(0, 50);
      this.database.prepare(`
        UPDATE people
        SET interaction_documents_json = ?, updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(documents), now, ownerId);
    }
    const queued = saved && saved.state !== "synced";
    if (queued) mirror.kick(this.libraryDir);
    const homepageRefresh = ownerType === "project" && !queued ? this.refreshProjectHomepageMaterials(ownerId) : undefined;
    return {
      ok: true,
      ...(homepageRefresh ? { homepageRefresh } : {}),
      document: { id, ownerType, ownerId, kind, title, path: filePath, uri: pathToFileURL(filePath).href },
      ...(!queued && ["project", "industry"].includes(ownerType) ? { industryOverviews: this.maintainIndustryOverviews() } : {}),
      storageReceipt: {
        backend: "local",
        documentUri: pathToFileURL(filePath).href,
        ...(saved ? { localVerified:true, exportState:saved.state, sha256:saved.digest } : {}),
        documentVerified: saved ? !queued : fs.existsSync(filePath),
        status: queued ? "pending" : "archived"
      }
    };
  }
}

function queryFlags(flags) {
  return { query: flags.query, fields: flags.fields, limit: flags.limit, cursor: flags.cursor,
    createdFrom: flags["created-from"], createdTo: flags["created-to"], rating: flags.rating, status: flags.status };
}

async function main() {
  const { positional, flags } = parseArguments(process.argv.slice(2));
  const [resource = "config", action = "get"] = positional;
  const setup = resource === "setup";
  const initialize = resource === "init";
  const parent = resolveHomePath(flags.parent);
  let created = false;
  if (setup || initialize) {
    if (positional.length !== 1 || Object.keys(flags).some(key => key !== "parent")
      || (flags.parent !== undefined && !path.isAbsolute(parent))) {
      throw new Error("初次建库可用 --parent 指定已有文件夹的绝对路径。");
    }
    created = prepareWorkspace({
      configPath: resolveHomePath(process.env.DOMI_CONFIG_PATH || defaultConfigPath()),
      parent, DomiRepository, schemaVersion: SCHEMA_VERSION
    });
  }
  const config = readConfig();
  if ((setup || initialize) && parent && (config.legacyFeishuPrimary || config.libraryDir !== workspaceRoot(parent))) {
    throw Object.assign(new Error("已有资料库配置，首次建库不能更改原保存位置。"), { code: "workspace_conflict" });
  }
  if (setup || (resource === "config" && action === "get")) {
    let standalone;
    if (setup && !config.legacyFeishuPrimary) {
      verifyWorkspace(config, SCHEMA_VERSION);
      // Optional settings must not prevent opening a verified investment library.
      try {
        const cfg = require("./automations/settings.cjs").settings(config, {});
        standalone = { prepared: true, followed: cfg.domains.length, sources: cfg.sources.length,
          recordings: cfg.recordings, suggestedDomains: cfg.suggestedDomains };
      } catch {
        standalone = { prepared: false, issue: "请检查行业设置和原信源文件，资料库已保留。" };
      }
    }
    process.stdout.write(`${JSON.stringify({
      ok: true,
      ...(setup ? { created, standalone } : {}),
      backend: config.backend,
      configPath: config.configPath,
      localLibraryDir: config.materialDir,
      localRepositoryDir: config.repositoryDir,
      localDatabasePath: config.databasePath,
      configured: config.legacyFeishuPrimary
        ? config.legacyFeishuConfigured
        : Boolean(config.libraryDir && config.databasePath),
      legacyFeishuPrimary: config.legacyFeishuPrimary,
      legacyFeishuReadCompatible: config.legacyFeishuReadCompatible
    })}\n`);
    return;
  }

  if (config.legacyFeishuPrimary) {
    throw Object.assign(
      new Error("当前仍是旧版飞书主库模式；本地 domi-repo 命令已停止，必须按 legacy-feishu-primary 契约读写既有 Base／Wiki。完成安全导入并切换为本地主库后再运行本地命令。"),
      { code: "legacy_feishu_primary" }
    );
  }

  let repository;
  try {
    repository = new DomiRepository(config);
    if (resource !== "mirror") require("./local-mirror.cjs").kick(repository.libraryDir);
    let result;
    if (resource === "init") {
      result = { ok: true, ...repository.summary() };
    } else if (resource === "status" || (resource === "workspace" && action === "verify")) {
      result = {
        ok: fs.existsSync(repository.databasePath) && fs.existsSync(repository.libraryDir),
        ...repository.summary()
      };
    } else if (resource === "mirror" && ["status","flush"].includes(action)) {
      const mirror = require("./local-mirror.cjs");
      const root = repository.libraryDir;
      if (action === "flush") mirror.flush(root,true,content =>
        require("../skills/todo/scripts/todo-ledger.js").parseLedgerDocument(content).found);
      result = { ok:true, ...mirror.status(root) };
    } else if (resource === "document" && action === "read") {
      const entry = repository.database.prepare("SELECT path FROM documents WHERE id=?").get(flags.id || positional[2]);
      const mirror = require("./local-mirror.cjs");
      const row = entry && mirror.lookup(repository.libraryDir,entry.path);
      if (!row) throw Error("文档尚无本机版本，请读取资料库原件。");
      result = {ok:true, content:row.content, sha256:row.digest, exportState:row.state};
    } else if (resource === "industry" && action === "refresh") {
      result = repository.refreshIndustryOverviews();
    } else if (resource === "project" && ["list", "search"].includes(action)) {
      result = { ok: true, ...repository.queryProjects(queryFlags(flags)) };
    } else if (resource === "project" && action === "get") {
      result = { ok: true, project: repository.getProject(flags.id || positional[2]) };
    } else if (resource === "project" && action === "repair-home") {
      result = repository.repairProjectHomepage({ id: flags.id || positional[2], ...(flags["expected-updated-at"] ? { expectedUpdatedAt: flags["expected-updated-at"] } : {}) });
    } else if (resource === "project" && action === "upsert") {
      result = repository.upsertProject(readPayload(flags));
    } else if (resource === "person" && ["list", "search"].includes(action)) {
      result = { ok: true, ...repository.queryPeople(queryFlags(flags)) };
    } else if (resource === "person" && action === "get") {
      result = { ok: true, person: repository.getPerson(flags.id || positional[2]) };
    } else if (["project", "person"].includes(resource) && action === "batch") {
      const input = readPayload(flags);
      if (!Array.isArray(input.ids) || !input.ids.length) throw new Error("batch requires nonempty ids");
      result = { ok: true, ...queryRecords(repository, resource, { ids: input.ids, fields: input.fields }) };
    } else if (resource === "person" && action === "upsert") {
      result = repository.upsertPerson(readPayload(flags));
    } else if (resource === "news" && action === "list") {
      const items = repository.listNews({
        from: toEpochMs(flags.from, 0),
        to: toEpochMs(flags.to, Date.now() + 1),
        limit: flags.limit
      });
      result = { ok: true, total: items.length, items };
    } else if (resource === "news" && action === "get") {
      result = { ok: true, event: repository.getNews(flags.id || positional[2]) };
    } else if (resource === "news" && action === "upsert") {
      const input = readPayload(flags);
      const existing = input.eventId || input.id ? repository.getNews(input.eventId || input.id) : null;
      const dateReceipt = await verifyNewsSourceDate(input, existing);
      result = repository.upsertNews(input, { dateReceipt });
    } else if (resource === "document" && action === "repair-attachment-name") {
      result = require("./attachment-name-repair.cjs").repairAttachmentName(repository, readPayload(flags));
    } else if (resource === "document" && action === "create") {
      result = repository.createDocument(readPayload(flags));
    } else {
      throw new Error(`未知命令：${resource} ${action}`);
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    repository?.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    fail(
      error instanceof Error ? error.message : String(error),
      error?.code || "repository_error",
      { ...(error?.storageReceipt ? { storageReceipt: error.storageReceipt } : {}), ...(error?.repairJournalPath ? { repairJournalPath: error.repairJournalPath } : {}), ...(error?.duplicateCandidates ? { duplicateCandidates: error.duplicateCandidates } : {}) }
    );
  });
}

module.exports = {
  defaultConfigPath,
  DomiRepository,
  ensureLocalWorkspace,
  LOCAL_TODO_DOCUMENT_NAME,
  SCHEMA_VERSION,
  normalizedName,
  readConfig,
  safeSegment
};
