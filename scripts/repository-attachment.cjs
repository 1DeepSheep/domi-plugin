const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { attachmentArchiveName, stripLegacyStoragePrefix } = require("./attachment-names.cjs");

const { lockArchive } = require("./archive-lock.cjs");

function digest(file, noFollow = false) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (noFollow ? fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK : 0));
  try {
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let length;
    while ((length = fs.readSync(fd, buffer, 0, buffer.length)) > 0) hash.update(buffer.subarray(0, length));
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}
const inside = (root, target) => {
  const relative = path.relative(root, target);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
};

// Import an explicitly supplied original without changing its bytes or deleting the source.
function importProjectAttachment(repository, input) {
  if (input.ownerType !== "project") throw new Error("原始附件导入目前仅支持已有项目。");
  if (input.content || input.contentFile) throw new Error("原始附件与 Markdown 正文不能同时提交。");
  const project = repository.getProject(String(input.ownerId || ""));
  if (!project?.documentPath || path.basename(project.documentPath) !== "项目主页.md") {
    throw new Error("请先为已有项目修复规范主页，再导入附件。");
  }
  const source = path.resolve(String(input.sourceFile || ""));
  if (!fs.statSync(source).isFile()) throw new Error("附件来源不是普通文件。");
  const name = attachmentArchiveName(source, { originalName: input.originalName });
  const projectRoot = path.dirname(project.documentPath);
  const libraryRoot = fs.realpathSync(repository.libraryDir);
  if (!inside(libraryRoot, fs.realpathSync(projectRoot))) throw new Error("项目目录越过资料库边界。");
  const targetRoot = path.join(projectRoot, "原始材料");
  fs.mkdirSync(targetRoot, { recursive: true });
  if (!inside(libraryRoot, fs.realpathSync(targetRoot))) throw new Error("附件目录越过资料库边界。");
  const release = lockArchive(targetRoot, true);
  try { return importUnderLock(repository, input, project, source, targetRoot, name); }
  finally { release(); }
}

function importUnderLock(repository, input, project, source, targetRoot, name) {
  require("./archive-guard.cjs").assertArchiveAllowed();
  const sha256 = digest(source);
  const { size } = fs.statSync(source);
  const requestedPath = path.join(targetRoot, name);
  const requested = fs.lstatSync(requestedPath, { throwIfNoEntry: false });
  if (requested && !requested.isFile()) throw new Error("附件目标不是普通文件。");
  let target = requestedPath;
  if (!requested || requested.size !== size || digest(requestedPath, true) !== sha256) {
    const candidates = fs.readdirSync(targetRoot, { withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.name.startsWith(".") && entry.name !== name)
      .map(entry => path.join(targetRoot, entry.name)).sort();
    const existing = candidates.find(file => fs.lstatSync(file).size === size && digest(file, true) === sha256);
    if (existing) target = existing;
    else if (requested) {
      const extension = path.extname(name);
      target = path.join(targetRoot, `${path.basename(name, extension)}-${sha256.slice(0, 12)}${extension}`);
      if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("附件版本路径冲突，未覆盖已有文件。");
    }
  }
  // Content reuse must not reintroduce a proven staging prefix. Only repair a
  // registered copy when the *separate* incoming source has the exact wrapper
  // and an authoritative original name. Never rename the incoming file.
  let repair;
  if (target !== requestedPath && input.originalName === name &&
      stripLegacyStoragePrefix(path.basename(target)) === name) {
    const row = repository.database.prepare("SELECT id FROM documents WHERE path=? AND owner_type='project' AND owner_id=?").get(target, project.id);
    if (!row || path.basename(source) !== path.basename(target) ||
        inside(fs.realpathSync(targetRoot), fs.realpathSync(source)) || digest(source) !== sha256) {
      throw new Error("发现同内容的旧编号附件，请先核对原名并修复索引，未重复归档。");
    }
    const { repairAttachmentName } = require("./attachment-name-repair.cjs");
    const request = { documentId: row.id, expectedPath: target, expectedSha256: sha256, originalName: name };
    const preview = repairAttachmentName(repository, request);
    repair = repairAttachmentName(repository, { ...request, expectedPlanHash: preview.planHash, dryRun: false });
    target = repair.targetPath;
  }
  let copied = false;
  const temporary = path.join(targetRoot, `.attachment-${crypto.randomUUID()}.tmp`);
  let transaction = false;
  try {
    repository.database.exec("BEGIN IMMEDIATE");
    transaction = true;
    const current = repository.getProject(project.id);
    if (current?.documentPath !== project.documentPath) throw new Error("项目目录已改变，请重新读取后导入。");
    const existing = repository.database.prepare("SELECT * FROM documents WHERE path=?").get(target);
    if (existing && (existing.owner_type !== "project" || existing.owner_id !== project.id)) {
      throw new Error("附件路径已关联其他项目。");
    }
    if (!fs.existsSync(target)) {
      fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
      if (digest(temporary) !== sha256 || digest(source) !== sha256) throw new Error("附件读取期间发生变化，未完成导入。");
      // Exclusive link publishes the complete copy without replacing a concurrent file.
      fs.linkSync(temporary, target);
      copied = true;
    }
    if (digest(target, true) !== sha256 || digest(source) !== sha256) throw new Error("附件回读校验失败。");
    const id = existing?.id || `doc_${crypto.createHash("sha256").update(`project:${project.id}:${target}`).digest("hex").slice(0, 16)}`;
    const kind = String(input.kind || "原始材料");
    const suppliedTitle = String(input.title || "");
    const title = !suppliedTitle || suppliedTitle === path.basename(source) ? (copied ? name : path.basename(target)) : suppliedTitle;
    if (!existing) repository.database.prepare(
      "INSERT INTO documents (id,owner_type,owner_id,kind,title,path,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)"
    ).run(id, "project", project.id, kind, title, target, Date.now(), Date.now());
    repository.database.exec("COMMIT");
    transaction = false;
    const stored = repository.database.prepare("SELECT * FROM documents WHERE id=?").get(id);
    if (stored?.path !== target || digest(target) !== sha256) throw new Error("附件索引回读失败。");
    const homepageRefresh = repository.refreshProjectHomepageMaterials(current.id);
    return {
      ok: true,
      action: repair ? "repaired" : copied ? "imported" : "unchanged",
      ...(repair ? { repairJournalPath: repair.journalPath } : {}),
      homepageRefresh,
      document: { id, ownerType: "project", ownerId: project.id, kind: stored.kind, title: stored.title, path: target, uri: pathToFileURL(target).href, sha256 },
      industryOverviews: repository.maintainIndustryOverviews(),
      storageReceipt: { backend: "local", documentUri: pathToFileURL(target).href, documentVerified: true, recordVerified: true, filesVerified: true, sha256, status: "archived" }
    };
  } catch (error) {
    if (transaction) {
      repository.database.exec("ROLLBACK");
      if (copied && fs.existsSync(target) && digest(target) === sha256) fs.unlinkSync(target);
    }
    throw error;
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

module.exports = { importProjectAttachment };
