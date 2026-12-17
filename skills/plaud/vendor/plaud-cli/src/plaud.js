const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
function resolvePlaywright() {
  try { return require.resolve("playwright"); }
  catch {
    return require.resolve(path.join(os.homedir(),".cache","codex-runtimes","codex-primary-runtime","dependencies","node","node_modules","playwright"));
  }
}
const { chromium } = require(resolvePlaywright());

const TABBIT_EXECUTABLE = '/Applications/Tabbit.app/Contents/MacOS/Tabbit';
const CHROME_EXECUTABLE = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BROWSER_SPECS = Object.freeze({
  chrome: Object.freeze({
    kind: 'chrome',
    label: 'Google Chrome',
    executable: CHROME_EXECUTABLE,
    userExecutable: path.join(os.homedir(), 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
  }),
  tabbit: Object.freeze({
    kind: 'tabbit',
    label: 'Tabbit',
    executable: TABBIT_EXECUTABLE,
    userExecutable: path.join(os.homedir(), 'Applications', 'Tabbit.app', 'Contents', 'MacOS', 'Tabbit'),
  }),
});
const PLAUD_LOGIN_URL = 'https://web.plaud.ai';
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1'];
const API_BASE = 'https://api-apne1.plaud.ai';
const STATE_DIR = path.join(os.homedir(), '.plaud-cli');
const STATE_FILE = path.join(STATE_DIR, 'generated-history.json');
const CAPTURED_HEADER_KEYS = [
  'x-device-id',
  'x-pld-tag',
  'x-pld-user',
  'timezone',
  'app-language',
  'app-platform',
  'edit-from',
];
const LEGACY_RECORDING_LIST = '/file/simple/web';
const WORKSPACE_RECORDING_LIST = '/file-app/v4/recordings/all';

function validRecordingListResponse(pathname, body) {
  if (body?.status !== 0) return false;
  if (pathname === LEGACY_RECORDING_LIST) return Array.isArray(body.data_file_list);
  if (pathname !== WORKSPACE_RECORDING_LIST) return false;
  const items = body.data?.items;
  return Array.isArray(items) && items.every(file => typeof file?.file_id === 'string' && file.file_id.length > 0
    && typeof file.name === 'string');
}

const API_HOST_RE = /^api(?:[-.][a-z0-9-]+)?\.plaud\.ai$/i;
const API_DIAGNOSTIC_ROUTE_SEGMENTS = new Set([
  'api', 'v1', 'v2', 'v3', 'v4', 'auth', 'account', 'user', 'users', 'file', 'files', 'ai',
  'web', 'simple', 'list', 'me', 'info', 'profile', 'settings', 'login', 'token', 'refresh',
  'session', 'status', 'sync', 'page', 'permission', 'workspace', 'workspaces', 'team',
  'folder', 'folders', 'member', 'subscription', 'plan', 'detail', 'get', 'config',
]);

function diagnosticApiRoute(rawUrl) {
  try {
    return '/' + new URL(rawUrl).pathname.split('/').filter(Boolean).slice(0, 5)
      .map(segment => API_DIAGNOSTIC_ROUTE_SEGMENTS.has(segment) ? segment : '[other]').join('/');
  } catch { return '/[other]'; }
}
const DIRECT_OPUS_EXTS = new Set(['.asr', '.opus']);
const TRANSCODABLE_EXTS = new Set([
  '.aac',
  '.amr',
  '.avi',
  '.f4v',
  '.flac',
  '.m2ts',
  '.m4a',
  '.m4v',
  '.mkv',
  '.mov',
  '.mp4',
  '.mpeg',
  '.mpg',
  '.ogg',
  '.ts',
  '.wav',
  '.webm',
  '.wma',
  '.wmv',
  '.3gp',
]);
const UPLOAD_CHUNK_SIZE = 5 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 3;
const BROWSER_CLOSE_BUDGET_MS = 10000;
const BROWSER_GRACEFUL_EXIT_BUDGET_MS = 10000;
const BROWSER_TERM_EXIT_BUDGET_MS = 5000;
const SIGNAL_SHUTDOWN_BUDGET_MS = 35000;
const MAX_PRIOR_SHUTDOWN_WAIT_MS = 30000;
const MANAGED_SHUTDOWN_MARKER = '.domi-browser-shutdown.json';

function normalizeBrowserKind(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === 'chrome' || normalized === 'tabbit') return normalized;
  throw new Error('PLAUD_BROWSER_CONFIG_REQUIRED: 请在 domi“设置 → 录音转写”中明确选择 Chrome 或 Tabbit。');
}

function configuredBrowserKind(explicitValue) {
  if (explicitValue != null && String(explicitValue).trim()) return normalizeBrowserKind(explicitValue);
  const environmentValue = String(process.env.DOMI_PLAUD_BROWSER || '').trim();
  if (environmentValue) return normalizeBrowserKind(environmentValue);
  const configPath = String(process.env.DOMI_CONFIG_PATH || '').trim();
  try {
    const config = configPath ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
    if (config.plaudBrowser != null && String(config.plaudBrowser).trim()) {
      return normalizeBrowserKind(config.plaudBrowser);
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }

  // Older standalone installations may not have a config file. Reuse a sole
  // existing managed profile, but never guess between profiles or silently
  // switch to a new, unsigned-in Chrome profile.
  const root = managedProfileRoot();
  const existing = ['chrome', 'tabbit'].filter((kind) => {
    try {
      return fs.lstatSync(path.join(root, kind)).isDirectory();
    } catch {
      return false;
    }
  });
  if (existing.length === 1) return existing[0];
  throw new Error('PLAUD_BROWSER_CONFIG_REQUIRED: 未找到明确的 PLAUD 浏览器配置；为避免切换到未登录的 Profile，已停止连接。');
}

function managedProfileRoot() {
  const configuredRoot = String(process.env.DOMI_PLAUD_PROFILE_ROOT || '').trim();
  if (configuredRoot) return path.resolve(configuredRoot);
  const configPath = String(process.env.DOMI_CONFIG_PATH || '').trim();
  if (configPath && path.isAbsolute(configPath)) {
    return path.join(path.dirname(configPath), 'plaud-browser');
  }
  return path.join(os.homedir(), 'Library', 'Application Support', 'domi', 'plaud-browser');
}

function managedProfilePath(browserKind) {
  return path.join(managedProfileRoot(), normalizeBrowserKind(browserKind));
}

function ensurePrivateDirectory(directory, label) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} must be a private local directory, not a symbolic link.`);
  }
  fs.chmodSync(directory, 0o700);
}

function managedSessionLockPath(profileDir) {
  return path.join(profileDir, '.domi-browser-session.lock');
}

function managedShutdownMarkerPath(profileDir) {
  return path.join(profileDir, MANAGED_SHUTDOWN_MARKER);
}

function writeManagedShutdownMarker(profileDir, options = {}) {
  ensurePrivateDirectory(profileDir, 'PLAUD browser profile');
  const markerPath = managedShutdownMarkerPath(profileDir);
  const safeForMs = Math.min(
    MAX_PRIOR_SHUTDOWN_WAIT_MS,
    Math.max(1000, Number(options.safeForMs)
      || (BROWSER_CLOSE_BUDGET_MS
        + BROWSER_GRACEFUL_EXIT_BUDGET_MS
        + BROWSER_TERM_EXIT_BUDGET_MS
        + 5000)),
  );
  const now = Number(options.now?.() ?? Date.now());
  const tempPath = `${markerPath}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, `${JSON.stringify({
    pid: process.pid,
    startedAt: new Date(now).toISOString(),
    safeUntil: now + safeForMs,
  })}\n`, { mode: 0o600 });
  fs.chmodSync(tempPath, 0o600);
  fs.renameSync(tempPath, markerPath);
  fs.chmodSync(markerPath, 0o600);
  return markerPath;
}

function readManagedShutdownMarker(profileDir) {
  const markerPath = managedShutdownMarkerPath(profileDir);
  try {
    const stat = fs.lstatSync(markerPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Invalid PLAUD browser shutdown marker.');
    }
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    return {
      markerPath,
      safeUntil: Number(marker?.safeUntil) || 0,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) {
      fs.rmSync(markerPath, { force: true });
      return null;
    }
    throw error;
  }
}

function clearManagedShutdownMarker(profileDir) {
  const markerPath = managedShutdownMarkerPath(profileDir);
  try {
    const stat = fs.lstatSync(markerPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Invalid PLAUD browser shutdown marker.');
    }
    fs.unlinkSync(markerPath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function acquireManagedSessionLock(profileDir, options = {}) {
  ensurePrivateDirectory(profileDir, 'PLAUD browser profile');
  const lockPath = managedSessionLockPath(profileDir);
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || 30000);
  const retryMs = Math.max(10, Number(options.retryMs) || 100);
  const ownerPid = Number(options.ownerPid) || process.pid;
  const token = options.token || crypto.randomBytes(16).toString('hex');
  const sleep = options.pause || pause;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify({
          pid: ownerPid,
          token,
          startedAt: new Date().toISOString(),
        })}\n`);
      } finally {
        fs.closeSync(fd);
      }
      fs.chmodSync(lockPath, 0o600);
      return { lockPath, token };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }

    let stale = false;
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      stale = !processIsAlive(Number(current?.pid));
    } catch {
      stale = true;
    }
    if (stale) {
      try {
        const stat = fs.lstatSync(lockPath);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          throw new Error('Invalid PLAUD browser session lock.');
        }
        fs.unlinkSync(lockPath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error('PLAUD 专用浏览器正在被另一个任务使用，请稍后重试。');
    }
    await sleep(Math.min(retryMs, Math.max(1, deadline - Date.now())));
  }
}

function releaseManagedSessionLock(lock) {
  if (!lock?.lockPath || !lock?.token) return false;
  try {
    const stat = fs.lstatSync(lock.lockPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Invalid PLAUD browser session lock.');
    }
    const current = JSON.parse(fs.readFileSync(lock.lockPath, 'utf8'));
    if (current?.token !== lock.token) return false;
    fs.unlinkSync(lock.lockPath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function managedProfileDir(browserKind) {
  const root = managedProfileRoot();
  ensurePrivateDirectory(root, 'PLAUD browser profile root');
  const profileDir = managedProfilePath(browserKind);
  ensurePrivateDirectory(profileDir, 'PLAUD browser profile');
  return profileDir;
}

function removeManagedProfile(browserKind) {
  const root = path.resolve(managedProfileRoot());
  const profileDir = path.resolve(managedProfilePath(browserKind));
  if (path.dirname(profileDir) !== root) throw new Error('Refusing to remove an unexpected PLAUD profile path.');
  if (fs.existsSync(root) && fs.lstatSync(root).isSymbolicLink()) {
    throw new Error('Refusing to remove a PLAUD profile through a symbolic-link root.');
  }
  if (!fs.existsSync(profileDir)) return false;
  if (fs.lstatSync(profileDir).isSymbolicLink()) {
    throw new Error('Refusing to remove a symbolic-link PLAUD profile.');
  }
  fs.rmSync(profileDir, { recursive: true, force: true });
  return true;
}

function browserSpec(browserKind, executableOverride = '') {
  const spec = BROWSER_SPECS[normalizeBrowserKind(browserKind)];
  const explicitExecutable = String(executableOverride || '').trim();
  if (explicitExecutable) return { ...spec, executable: explicitExecutable };
  const executable = [spec.executable, spec.userExecutable].find((candidate) => fs.existsSync(candidate));
  if (!executable) throw new Error(`未找到 ${spec.label}。请安装后重试，或在 domi 中选择另一种浏览器。`);
  return { ...spec, executable };
}

function safeName(name) {
  return name.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
}

function fmtMs(ms) {
  if (ms == null) return '';
  const total = Math.floor(Number(ms) / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((v, i) => (i === 0 ? String(v) : String(v).padStart(2, '0'))).join(':');
}

function utf8Prefix(value, maxBytes) {
  let result = '', bytes = 0;
  for (const character of String(value)) {
    const size = Buffer.byteLength(character, 'utf8');
    if (bytes + size > maxBytes) break;
    result += character; bytes += size;
  }
  return result;
}

function renderTranscript(items, title) {
  const lines = ['# ' + title, ''];
  for (const item of items) {
    const speaker = item.speaker || item.speaker_name || item.role || item.channel || 'Speaker';
    const content = (item.content || item.text || item.transcript || '').trim();
    if (!content) continue;
    lines.push('## ' + speaker);
    lines.push('');
    lines.push('[' + fmtMs(item.start_time) + ' - ' + fmtMs(item.end_time) + '] ' + content);
    lines.push('');
  }
  return lines.join('\n');
}

function collectUrls(value, urls = []) {
  if (typeof value === 'string' && /^https?:\/\//.test(value)) {
    urls.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectUrls(item, urls);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectUrls(item, urls);
  }
  return urls;
}

function extensionFromAudioUrl(url, fallback = '.mp3') {
  if (/\.mp3(?:[?#]|$)/i.test(url)) return '.mp3';
  if (/\.m4a(?:[?#]|$)/i.test(url)) return '.m4a';
  if (/\.wav(?:[?#]|$)/i.test(url)) return '.wav';
  if (/\.opus(?:[?#]|$)/i.test(url)) return '.opus';
  return fallback;
}

function isPlaudApiUrl(url) {
  try {
    return API_HOST_RE.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

function plaudApiOrigin(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function stripKnownAudioExtension(name) {
  return String(name || '').replace(/\.(mp3|m4a|mp4|wav|ogg|webm|amr|mov|aac|flac|mkv|wma|avi|wmv|m4v|mpeg|mpg|ts|m2ts|3gp|f4v|asr|opus)$/i, '');
}

function expandHome(inputPath) {
  const value = String(inputPath || '');
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

function timezoneHours() {
  return -new Date().getTimezoneOffset() / 60;
}

function serialNumber() {
  return `web_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

function commandExists(cmd) {
  const result = spawnSync('sh', ['-lc', `command -v ${cmd}`], { encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim();
}

function mediaExecutable(name) {
  const environmentKey = name === 'ffprobe' ? 'DOMI_FFPROBE_PATH' : 'DOMI_FFMPEG_PATH';
  const configured = String(process.env[environmentKey] || '').trim();
  if (configured) {
    if (!path.isAbsolute(configured)) return '';
    try {
      const stat = fs.lstatSync(configured);
      if (!stat.isFile() || stat.isSymbolicLink()) return '';
      fs.accessSync(configured, fs.constants.X_OK);
      return configured;
    } catch {
      return '';
    }
  }
  return commandExists(name) || '';
}

function runProcess(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], ...options });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} failed with exit code ${code}: ${stderr.trim()}`));
      }
    });
  });
}

function managedBrowserArgs(profileDir, options = {}) {
  const headless = options.headless !== false;
  return [
    ...(headless ? ['--headless=new', '--no-startup-window'] : []),
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-extensions',
    '--disable-session-crashed-bubble',
    '--disable-sync',
    '--hide-crash-restore-bubble',
    '--hide-scrollbars',
    '--mute-audio',
    '--noerrdialogs',
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    '--use-mock-keychain',
    '--profile-directory=Default',
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0',
  ];
}

function backgroundTabbitArgs(profileDir) {
  return managedBrowserArgs(profileDir, { headless: true });
}

function managedBrowserLaunchSpec(spec, browserArgs, options = {}) {
  return {
    command: spec.executable,
    args: browserArgs,
    launcherOnly: false,
  };
}

function pause(delayMs) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function settleWithin(promise, timeoutMs) {
  let timer;
  const guarded = Promise.resolve(promise).catch(() => undefined);
  try {
    return await Promise.race([
      guarded,
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function compactManagedPages(context, options = {}) {
  const pauseImpl = options.pause || pause;
  const now = options.now || (() => Date.now());
  const quietPassesRequired = Math.max(2, Number(options.quietPasses) || 3);
  const pollMs = Math.max(1, Number(options.pollMs) || 100);
  const deadline = now() + Math.max(250, Number(options.timeoutMs) || 3000);
  let page = null;
  let closedPageCount = 0;
  let quietPasses = 0;

  // Chromium restores tabs asynchronously after the CDP connection becomes
  // available. A one-shot pages() snapshot can therefore miss dozens of late
  // restored tabs and leave the managed PLAUD profile consuming every core.
  while (true) {
    const pages = context.pages().filter((candidate) => !candidate.isClosed());
    if (!page || page.isClosed() || !pages.includes(page)) {
      page = pages.at(-1) || (await context.newPage());
    }
    const extras = pages.filter((candidate) => candidate !== page);
    if (extras.length > 0) {
      quietPasses = 0;
      await Promise.allSettled(
        extras.map((candidate) =>
          settleWithin(candidate.close({ runBeforeUnload: false }), 2000)),
      );
      closedPageCount += extras.length;
    }

    const remaining = context.pages().filter((candidate) => !candidate.isClosed());
    if (remaining.length <= 1) quietPasses += 1;
    else quietPasses = 0;
    if (quietPasses >= quietPassesRequired) {
      return { page, closedPageCount };
    }
    if (now() >= deadline) {
      throw new Error(`PLAUD browser restored ${remaining.length} tabs and could not be compacted safely.`);
    }
    await pauseImpl(pollMs);
  }
}

function clearDevToolsActivePort(profileDir) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  try {
    const stat = fs.lstatSync(portFile);
    if (!stat.isFile() && !stat.isSymbolicLink()) {
      throw new Error('PLAUD browser DevTools endpoint is not a regular file.');
    }
    fs.unlinkSync(portFile);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function clearManagedSessionRestoreState(profileDir) {
  const defaultProfile = path.join(profileDir, 'Default');
  const targets = [
    path.join(defaultProfile, 'Sessions'),
    path.join(defaultProfile, 'Current Session'),
    path.join(defaultProfile, 'Current Tabs'),
    path.join(defaultProfile, 'Last Session'),
    path.join(defaultProfile, 'Last Tabs'),
  ];
  let removed = 0;
  for (const target of targets) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      removed += 1;
    } catch {
      // A missing or concurrently removed session-restore artifact is harmless.
    }
  }
  return removed;
}

function managedProfileNeedsSessionRecovery(profileDir) {
  const preferencesPath = path.join(profileDir, 'Default', 'Preferences');
  try {
    const preferences = JSON.parse(fs.readFileSync(preferencesPath, 'utf8'));
    const exitType = String(preferences?.profile?.exit_type || '').toLowerCase();
    return Boolean(exitType && exitType !== 'normal');
  } catch {
    return false;
  }
}

async function waitForDevToolsEndpoint(profileDir, timeoutMs = 10000) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const stat = fs.lstatSync(portFile);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error('Invalid DevToolsActivePort file.');
      }
      const [port, socketPath] = fs.readFileSync(portFile, 'utf8').trim().split(/\s+/);
      if (/^\d{2,5}$/.test(port) && /^\/devtools\/browser\/[A-Za-z0-9-]+$/.test(socketPath || '')) {
        return `ws://127.0.0.1:${port}${socketPath}`;
      }
    } catch {
      // Tabbit writes this file after its background DevTools endpoint is ready.
    }
    await pause(50);
  }
  throw new Error('Timed out while starting the background PLAUD browser session.');
}

async function withLoopbackNoProxy(callback) {
  const previous = new Map();
  for (const key of ['NO_PROXY', 'no_proxy']) {
    previous.set(key, process.env[key]);
    const entries = String(process.env[key] || '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (const host of LOOPBACK_HOSTS) {
      if (!entries.includes(host)) entries.push(host);
    }
    process.env[key] = entries.join(',');
  }
  try {
    return await callback();
  } finally {
    for (const [key, value] of previous) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function connectToDevToolsWithRetry(connect, endpoint, options = {}) {
  const timeoutMs = Math.max(500, Number(options.timeoutMs) || 10000);
  const pauseImpl = options.pause || pause;
  const deadline = Math.min(Date.now() + timeoutMs, Number(options.deadlineAt) || Infinity);
  let attempt = 0;
  let lastError;
  while (Date.now() < deadline) {
    try {
      return await beforeDeadline(() => withLoopbackNoProxy(() => connect(endpoint, { timeout: Math.max(1, deadline - Date.now()) })), deadline, timeoutMs);
    } catch (error) {
      lastError = error;
      if (!/ECONNREFUSED|ECONNRESET|WebSocket error|socket hang up/i.test(String(error?.message || error))) {
        throw error;
      }
      attempt += 1;
      await beforeDeadline(() => pauseImpl(Math.min(100 * attempt, 500, Math.max(1, deadline - Date.now()))), deadline, timeoutMs);
    }
  }
  throw lastError || new Error('Timed out while connecting to the PLAUD browser session.');
}

function isTransientPlaudNavigationError(error) {
  return /page\.goto|ERR_CONNECTION_(?:CLOSED|RESET|REFUSED)|ERR_NETWORK_CHANGED|ERR_TIMED_OUT|ERR_NAME_NOT_RESOLVED|socket hang up/i
    .test(error instanceof Error ? error.message : String(error));
}

async function navigatePlaudWithRetry(page, url = PLAUD_LOGIN_URL, options = {}) {
  const attempts = Math.min(Math.max(Number(options.attempts) || 3, 1), 5);
  const pauseImpl = options.pause || pause;
  let lastError;
  const deadlineAt = Number(options.deadlineAt) || Infinity;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    assertBeforeDeadline(deadlineAt);
    try {
      const timeout = Math.max(1, Math.min(Number(options.timeout) || 30000, deadlineAt - Date.now()));
      await beforeDeadline(() => page.goto(url, {
        waitUntil: options.waitUntil || 'commit', timeout,
      }), Math.min(deadlineAt, Date.now() + timeout), timeout);
      return;
    } catch (error) {
      lastError = error;
      if (
        page.isClosed?.()
        || !isTransientPlaudNavigationError(error)
        || attempt + 1 >= attempts
      ) {
        throw error;
      }
      await beforeDeadline(() => pauseImpl(Math.min(400 * (attempt + 1), Math.max(1, deadlineAt - Date.now()))), deadlineAt);
    }
  }
  throw lastError || new Error('PLAUD 页面暂时无法连接。');
}

function backgroundTabbitPids(profileDir) {
  const result = spawnSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  if (result.status !== 0) return [];
  const profileArg = `--user-data-dir=${profileDir}`;
  return result.stdout
    .split('\n')
    .filter((line) => line.includes(TABBIT_EXECUTABLE) && line.includes(profileArg))
    .map((line) => Number(line.trim().match(/^\d+/)?.[0]))
    .filter((pid) => Number.isInteger(pid) && pid > 1);
}

function managedBrowserPids(profileDir, executable) {
  const result = spawnSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  if (result.status !== 0) return [];
  const profileArg = `--user-data-dir=${profileDir}`;
  return result.stdout
    .split('\n')
    .filter((line) => line.includes(executable) && line.includes(profileArg))
    .map((line) => Number(line.trim().match(/^\d+/)?.[0]))
    .filter((pid) => Number.isInteger(pid) && pid > 1);
}

async function waitForPriorManagedShutdown(profileDir, executable, options = {}) {
  const marker = readManagedShutdownMarker(profileDir);
  if (!marker) return false;
  const now = options.now || Date.now;
  const pauseImpl = options.pause || pause;
  const listPids = options.listPids || managedBrowserPids;
  const startedAt = now();
  const deadline = Math.min(
    marker.safeUntil || startedAt,
    startedAt + MAX_PRIOR_SHUTDOWN_WAIT_MS,
    Number(options.deadlineAt) || Infinity,
  );
  while (now() < deadline) {
    if (!listPids(profileDir, executable).length) {
      clearManagedShutdownMarker(profileDir);
      clearDevToolsActivePort(profileDir);
      return false;
    }
    await pauseImpl(Math.min(100, Math.max(1, deadline - now())));
  }
  return listPids(profileDir, executable).length > 0;
}

async function terminateManagedBrowser(profileDir, browserProcess = null, browserKind = 'chrome', options = {}) {
  const spec = BROWSER_SPECS[normalizeBrowserKind(browserKind)];
  const executable = [spec.executable, spec.userExecutable].find((candidate) => fs.existsSync(candidate))
    || spec.executable;
  const gracefulWaitMs = Math.max(0, Number(options.gracefulWaitMs) || 0);
  const pauseImpl = options.pause || pause;
  const gracefulDeadline = Date.now() + gracefulWaitMs;
  while (gracefulWaitMs > 0 && Date.now() < gracefulDeadline) {
    const remaining = managedBrowserPids(profileDir, executable);
    const childAlive = Number.isInteger(browserProcess?.pid)
      && browserProcess.pid > 1
      && processIsAlive(browserProcess.pid);
    if (!remaining.length && !childAlive) {
      clearDevToolsActivePort(profileDir);
      return;
    }
    await pauseImpl(Math.min(100, Math.max(1, gracefulDeadline - Date.now())));
  }
  const pids = new Set(managedBrowserPids(profileDir, executable));
  if (
    Number.isInteger(browserProcess?.pid)
    && browserProcess.pid > 1
    && processIsAlive(browserProcess.pid)
  ) {
    pids.add(browserProcess.pid);
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // The managed browser may already have exited after Browser.close.
    }
  }
  const termWaitMs = Math.max(0, Number(options.termWaitMs) || BROWSER_TERM_EXIT_BUDGET_MS);
  const termDeadline = Date.now() + termWaitMs;
  while (Date.now() < termDeadline && managedBrowserPids(profileDir, executable).length) {
    await pauseImpl(Math.min(100, Math.max(1, termDeadline - Date.now())));
  }
  for (const pid of managedBrowserPids(profileDir, executable)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // The process exited during the final cleanup pass.
    }
  }
  clearDevToolsActivePort(profileDir);
}

async function launchManagedBrowser(profileDir, options = {}) {
  const spec = browserSpec(options.browserKind, options.browserExecutable);
  const spawnProcess = options.spawnProcess || spawn;
  const waitForEndpoint = options.waitForDevToolsEndpoint || waitForDevToolsEndpoint;
  const connect = options.connectOverCDP || chromium.connectOverCDP.bind(chromium);
  const terminate = options.terminateBrowser
    || ((targetProfileDir, processHandle, terminateOptions = {}) =>
      terminateManagedBrowser(targetProfileDir, processHandle, spec.kind, terminateOptions));
  let browser = null;
  let child = null;
  let stderr = '';
  const deadlineAt = Number(options.deadlineAt) || Infinity;

  try {
    assertBeforeDeadline(deadlineAt);
    // A timed-out parent process may have been terminated before PlaudClient.close()
    // could stop its dedicated browser. The profile lock is acquired by the caller
    // before launch, so removing exact-profile orphans here cannot interrupt another
    // healthy domi PLAUD operation.
    await waitForPriorManagedShutdown(profileDir, spec.executable, {
      pause: options.pause,
      listPids: options.listPids,
      now: options.now,
      deadlineAt,
    });
    assertBeforeDeadline(deadlineAt);
    await terminate(profileDir, null);
    assertBeforeDeadline(deadlineAt);
    clearManagedShutdownMarker(profileDir);
    // This is a dedicated managed profile. Tab restoration is never useful,
    // even after a normal exit, and can race with CDP initialization. Remove
    // only the session/tab restore files; cookies and site storage stay intact.
    clearManagedSessionRestoreState(profileDir);
    clearDevToolsActivePort(profileDir);
    const headless = options.headless !== false;
    const browserArgs = managedBrowserArgs(profileDir, {
      headless: options.headless !== false,
      url: options.url
    });
    const launchSpec = managedBrowserLaunchSpec(spec, browserArgs, {
      headless,
      platform: options.platform,
    });
    child = spawnProcess(launchSpec.command, launchSpec.args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      detached: false,
      windowsHide: true,
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 12000) stderr = stderr.slice(-12000);
    });
    const exitedBeforeReady = new Promise((_, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (launchSpec.launcherOnly && code === 0 && !signal) return;
        const reason = signal ? `signal ${signal}` : `exit code ${code}`;
        const details = stderr.trim() ? `: ${stderr.trim()}` : '';
        reject(new Error(`${spec.label} stopped before PLAUD login was ready (${reason})${details}`));
      });
    });
    const endpoint = await beforeDeadline(() => Promise.race([waitForEndpoint(profileDir, Math.max(1, Math.min(10000, deadlineAt - Date.now()))), exitedBeforeReady]), deadlineAt);
    browser = await connectToDevToolsWithRetry(connect, endpoint, { deadlineAt });
    const context = browser.contexts()[0];
    if (!context) throw plaudError('PLAUD_BROWSER_UNAVAILABLE', `${spec.label} did not create a usable PLAUD context.`, { retryable: true });
    return {
      browser,
      context,
      process: launchSpec.launcherOnly ? null : child,
      browserKind: spec.kind,
      browserLabel: spec.label,
    };
  } catch (error) {
    if (!error.code) Object.assign(error, { code: 'PLAUD_BROWSER_UNAVAILABLE', retryable: true });
    let shutdownMarked = false;
    let terminated = false;
    if (browser || child) {
      try {
        writeManagedShutdownMarker(profileDir);
        shutdownMarked = true;
      } catch {
        // The exact-profile termination below remains the fallback.
      }
    }
    if (browser) {
      try {
        const session = await browser.newBrowserCDPSession();
        await settleWithin(session.send('Browser.close'), BROWSER_CLOSE_BUDGET_MS);
      } catch {
        await settleWithin(browser.close(), BROWSER_CLOSE_BUDGET_MS);
      }
    }
    try {
      await terminate(profileDir, child, {
        gracefulWaitMs: BROWSER_GRACEFUL_EXIT_BUDGET_MS,
        termWaitMs: BROWSER_TERM_EXIT_BUDGET_MS,
      });
      terminated = true;
    } catch {}
    if (shutdownMarked && terminated) {
      try { clearManagedShutdownMarker(profileDir); } catch {}
    }
    throw error;
  }
}

async function terminateBackgroundTabbit(profileDir, browserProcess = null) {
  const pids = new Set(backgroundTabbitPids(profileDir));
  if (Number.isInteger(browserProcess?.pid) && browserProcess.pid > 1) {
    pids.add(browserProcess.pid);
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // The browser may already have exited after Browser.close.
    }
  }
  for (let attempt = 0; attempt < 20 && backgroundTabbitPids(profileDir).length; attempt += 1) {
    await pause(50);
  }
  for (const pid of backgroundTabbitPids(profileDir)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // The browser exited while the final cleanup pass was running.
    }
  }
  clearDevToolsActivePort(profileDir);
}

async function launchBackgroundTabbit(profileDir, options = {}) {
  return launchManagedBrowser(profileDir, {
    ...options,
    browserKind: 'tabbit',
    headless: true,
    terminateBrowser: options.terminateBrowser || terminateBackgroundTabbit,
  });
}

function probeDurationMs(filePath) {
  const ffprobe = mediaExecutable('ffprobe');
  if (!ffprobe) return null;
  const result = spawnSync(
    ffprobe,
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath],
    { encoding: 'utf8' }
  );
  if (result.status !== 0) return null;
  const seconds = Number(result.stdout.trim());
  return Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds * 1000) : null;
}

async function transcodeToOpus(inputPath, outputPath) {
  const ffmpeg = mediaExecutable('ffmpeg');
  if (!ffmpeg) {
    throw new Error('domi audio runtime is missing. Reinstall the latest domi or upload an .mp3/.asr/.opus file directly.');
  }
  await runProcess(ffmpeg, [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-c:a',
    'opus',
    '-strict',
    'experimental',
    '-ar',
    '48000',
    '-ac',
    '1',
    '-b:a',
    '32000',
    '-f',
    'opus',
    '-ignore_unknown',
    outputPath,
  ]);
}

function unwrapPlaudData(response, label) {
  if (response.status < 200 || response.status >= 300) {
    throw plaudApiError(label, response);
  }
  const body = response.body;
  if (body && typeof body === 'object') {
    if (typeof body.status === 'number' && body.status !== 0) {
      throw plaudApiError(label, response);
    }
    return body.data || body;
  }
  return body;
}

function plaudApiError(label, response) {
  const httpStatus = Number.isInteger(response && response.status) ? response.status : 'unknown';
  const body = response && response.body;
  const rawApiStatus = body && typeof body === 'object' ? body.status : null;
  const apiStatusText = typeof rawApiStatus === 'number' || typeof rawApiStatus === 'string'
    ? String(rawApiStatus)
    : '';
  const apiStatus = /^[A-Za-z0-9_.-]{1,32}$/.test(apiStatusText) ? apiStatusText : null;
  return Object.assign(new Error(`${label}: HTTP ${httpStatus}${apiStatus ? `; API status ${apiStatus}` : ''}`), { httpStatus, status: httpStatus, ...(apiStatus ? { apiStatus } : {}) });
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { generated: {} };
  }
}

function saveState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(STATE_DIR, 0o700);
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.chmodSync(STATE_FILE, 0o600);
}

function plaudError(code, message, details = {}) {
  const error = new Error(`${code}: ${message}`);
  return Object.assign(error, { code }, details);
}

function requestTimeoutError(timeoutMs) {
  return plaudError('PLAUD_NETWORK_TIMEOUT', `PLAUD 接口读取超时（${Math.max(1, Math.ceil(timeoutMs / 1000))} 秒）。`, { retryable: true });
}

function chromiumNetworkErrorCode(error) {
  // Preserve only Chromium's machine code, never its URL or other request data.
  const message = typeof error === 'string' ? error : String(error?.message || '');
  return message.match(/\b(?:net::)?(ERR_[A-Z0-9_]{1,64})\b/)?.[1] || '';
}

function boundedDeadline(client, options = {}, fallbackMs = 30000, now = Date.now) {
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || fallbackMs);
  return Math.min(now() + timeoutMs, Number(options.deadlineAt) || Infinity,
    Number(client?.operationDeadlineAt) || Infinity);
}

function assertBeforeDeadline(deadlineAt, timeoutMs = 30000) {
  if (Date.now() >= deadlineAt) throw requestTimeoutError(timeoutMs);
}

// The renderer may stop responding before its own AbortController timer runs.
// Keep the deadline in Node too; late completion cannot resume the API loop.
async function beforeDeadline(operation, deadlineAt, timeoutMs = 30000) {
  assertBeforeDeadline(deadlineAt, timeoutMs);
  if (!Number.isFinite(deadlineAt)) return operation();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(() => {
        assertBeforeDeadline(deadlineAt, timeoutMs);
        return operation();
      }),
      new Promise((_, reject) => {
        const expire = () => {
          const remaining = deadlineAt - Date.now();
          if (remaining > 0) timer = setTimeout(expire, remaining);
          else reject(requestTimeoutError(timeoutMs));
        };
        timer = setTimeout(expire, Math.max(1, deadlineAt - Date.now()));
      }),
    ]);
  } finally { clearTimeout(timer); }
}

function transientReadError(error) {
  if (error?.code && ['PLAUD_AUTH_REQUIRED', 'PLAUD_UNAUTHORIZED', 'PLAUD_ACCESS_DENIED', 'PLAUD_RATE_LIMITED'].includes(error.code)) return false;
  if (['PLAUD_READ_TRANSIENT', 'PLAUD_NETWORK_TIMEOUT', 'PLAUD_SESSION_PROBE_INCOMPLETE'].includes(error?.code)) return true;
  return /Failed to fetch|fetch failed|PLAUD_NETWORK_TIMEOUT|PLAUD_SESSION_PROBE_INCOMPLETE|timed?\s*out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|ENETUNREACH|socket hang up|ERR_CONNECTION|ERR_NETWORK|Target page, context or browser has been closed|Execution context was destroyed|HTTP 5\d\d/i.test(String(error?.message || error));
}

function retryAfterMilliseconds(value) {
  if (value == null || value === '') return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(String(value));
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

async function pageShowsPlaudLogin(page, options = {}) {
  // Playwright keeps the last committed URL locally. At the end of an auth
  // budget, an evaluate() round-trip may have only 1 ms left and incorrectly
  // turn a visible /login page into a generic network/probe failure.
  try {
    const current = new URL(page.url?.() || '');
    if (current.origin === PLAUD_LOGIN_URL
      && /\/(?:login|sign-in|signin)(?:\/|$)/i.test(current.pathname)) return true;
  } catch {}
  try {
    return Boolean(await beforeDeadline(() => page.evaluate(() => {
      const pathname = String(window.location?.pathname || '').toLowerCase();
      if (/\/(?:login|sign-in|signin|auth)(?:\/|$)/.test(pathname)) return true;
      if (document.querySelector('input[type="password"]')) return true;
      const bodyText = String(document.body?.innerText || '').slice(0, 12000);
      const hasLoginCopy = /(?:登录|登入|log\s*in|sign\s*in)/i.test(bodyText);
      const hasLoginControl = Array.from(document.querySelectorAll('button,a,[role="button"]'))
        .some((element) => /(?:登录|登入|log\s*in|sign\s*in)/i.test(String(element.textContent || '')));
      return hasLoginCopy && hasLoginControl;
    }), boundedDeadline(null, options, 2000), options.timeoutMs || 2000));
  } catch {
    return false;
  }
}

async function waitForPlaudAuthorization(client, options = {}) {
  const attempts = client.headless ? 2 : 1;
  const totalTimeoutMs = Math.max(1000, Number(client.loginTimeoutMs) || 30000);
  const attemptTimeoutMs = Math.max(
    1000,
    Number(options.attemptTimeoutMs) || totalTimeoutMs,
  );
  const now = options.now || Date.now;
  const pauseImpl = options.pause || pause;
  const hardDeadline = Math.min(Number(options.deadlineAt) || Infinity,
    Number(client.operationDeadlineAt) || Infinity);
  const totalDeadline = Math.min(now() + totalTimeoutMs, hardDeadline);

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // A cold PLAUD page may need more than half of the authorization budget.
    // Let it finish before reloading; a reload restarts its pending renewal.
    // Explicit shorter probes may retry, but navigation shares the same budget.
    const deadline = Math.min(totalDeadline, now() + attemptTimeoutMs);
    while (!(client.authorization && client.recordingAuthorizationReady) && now() < deadline) {
      if (client.recordingAuthorizationError) throw client.recordingAuthorizationError;
      if (client.page.isClosed()) {
        throw plaudError('PLAUD_BROWSER_UNAVAILABLE', `${client.browserLabel} PLAUD login window was closed.`, { retryable: true });
      }
      await pauseImpl(Math.min(500, Math.max(1, deadline - now())));
    }
    if (client.recordingAuthorizationError) throw client.recordingAuthorizationError;
    if (client.authorization && client.recordingAuthorizationReady && now() < totalDeadline) return true;
    // The soft auth wait must not starve the final local DOM classification.
    // Give its CDP round-trip up to a second, while preserving a caller's hard
    // operation deadline. At zero remaining time only the cached URL fast path
    // can classify login; no new IPC or remote request is started.
    const inspectionMs = Math.max(0, Math.min(1000, hardDeadline - now()));
    const loginShown = await pageShowsPlaudLogin(client.page, {
      timeoutMs: 1000, deadlineAt: Date.now() + inspectionMs,
    });
    if (client.recordingAuthorizationError) throw client.recordingAuthorizationError;
    // A valid native response may finish while the local snapshot is pending.
    // That proof wins over a stale login snapshot, within the hard deadline.
    if (client.authorization && client.recordingAuthorizationReady && now() < hardDeadline) return true;
    if (loginShown) {
      throw plaudError('PLAUD_AUTH_REQUIRED', `PLAUD account sign-in is required in ${client.browserLabel}.`, { retryable: false });
    }
    if (attempt + 1 < attempts && now() < totalDeadline) {
      try {
        await beforeDeadline(() => client.page.reload({
          waitUntil: 'commit',
          timeout: Math.max(1, totalDeadline - now()),
        }), Date.now() + Math.max(1, totalDeadline - now()));
      } catch (error) {
        if (!isTransientPlaudNavigationError(error)) throw error;
        if (now() >= totalDeadline) break;
        await navigatePlaudWithRetry(client.page, PLAUD_LOGIN_URL, {
          attempts: 1,
          timeout: Math.max(1, totalDeadline - now()),
          deadlineAt: Date.now() + Math.max(1, totalDeadline - now()),
        });
      }
    }
    if (now() >= totalDeadline) break;
  }
  throw plaudError('PLAUD_SESSION_PROBE_INCOMPLETE', 'PLAUD account page opened, but a successful recording-list authorization response was not observed.', { retryable: true });
}

class PlaudClient {
  constructor(options = {}) {
    this.browserKind = configuredBrowserKind(options.browserKind);
    this.browserLabel = BROWSER_SPECS[this.browserKind].label;
    this.ownsProfileDir = Boolean(options.profileDirFactory) && !options.profileDir;
    this.profileDir = options.profileDir
      || (options.profileDirFactory ? options.profileDirFactory() : managedProfileDir(this.browserKind));
    this.headless = options.headless !== false;
    this.loginTimeoutMs = Number(options.loginTimeoutMs)
      || (this.headless ? 30000 : 10 * 60 * 1000);
    this.apiTimeoutMs = Math.max(1000, Number(options.apiTimeoutMs) || 15000);
    this.readTimeoutMs = Math.max(1000, Number(options.readTimeoutMs) || 30000);
    this.operationDeadlineAt = Number(options.operationDeadlineAt) || null;
    this.apiCooldownUntil = 0;
    this.authorizationRefreshPromise = null;
    this.recordingAuthorizationReady = false;
    this.recordingAuthorizationError = null;
    this.recordingCredentialEpoch = 0;
    this.recordingCredentialRevision = 0;
    this.recordingRequestSequence = 0;
    this.acceptedRecordingRequestSequence = 0;
    this.recordingRequests = new WeakMap();
    this.sessionProbe = { apiRequests: 0, recordingRequests: 0, recordingResponses: 0, routes: [] };
    this.nativeApiDiagnosticRequests = new WeakMap();
    this.apiRequestPrefix = crypto.randomBytes(8).toString('hex');
    this.context = null;
    this.browser = null;
    this.browserProcess = null;
    this.page = null;
    this.sessionLock = null;
    this.closePromise = null;
    this.onInitializationError = typeof options.onInitializationError === 'function' ? options.onInitializationError : null;
    this.apiBase = options.apiBase || API_BASE;
    this.authorization = null;
    this.headers = {};
    this.launchBrowser = options.launchBrowser
      || ((profileDir, launchOptions = {}) => launchManagedBrowser(profileDir, {
        browserKind: this.browserKind,
        headless: this.headless,
        url: PLAUD_LOGIN_URL,
        deadlineAt: launchOptions.deadlineAt,
      }));
    this.terminateBrowser = options.terminateBrowser
      || ((profileDir, browserProcess, terminateOptions = {}) =>
        terminateManagedBrowser(profileDir, browserProcess, this.browserKind, terminateOptions));
  }

  async init() {
    let errorStage = 'browser-lock';
    try {
      const deadlineAt = Number(this.operationDeadlineAt) || Infinity;
      assertBeforeDeadline(deadlineAt);
      this.sessionLock = await acquireManagedSessionLock(this.profileDir, { timeoutMs: Math.max(1, Math.min(30000, deadlineAt - Date.now())) });
      assertBeforeDeadline(deadlineAt);
      errorStage = 'browser-start';
      const launched = await this.launchBrowser(this.profileDir, { deadlineAt });
      this.browser = launched.browser;
      this.context = launched.context;
      this.browserProcess = launched.process || null;
      assertBeforeDeadline(deadlineAt);
      this.context.on('request', (req) => this.observeRecordingRequest(req));
      this.context.on('requestfailed', (req) => this.observeRecordingRequestFailure(req));
      this.context.on('response', (response) => {
        // Event listeners must not surface response bodies or unhandled failures.
        this.observeRecordingResponse(response).catch(() => {});
      });
      const compacted = await beforeDeadline(() => compactManagedPages(this.context), deadlineAt);
      this.page = compacted.page;
      errorStage = 'page-navigation';
      await navigatePlaudWithRetry(this.page, PLAUD_LOGIN_URL, {
        attempts: this.headless ? 2 : 3,
        timeout: this.headless ? 15000 : 30000,
        deadlineAt,
      });
      errorStage = 'recording-authorization';
      await waitForPlaudAuthorization(this, { deadlineAt });
      assertBeforeDeadline(deadlineAt);
      return this;
    } catch (error) {
      if (!error.errorStage) error.errorStage = errorStage;
      const networkErrorCode = chromiumNetworkErrorCode(error);
      if (networkErrorCode && !error.networkErrorCode) error.networkErrorCode = networkErrorCode;
      error.sessionProbe = { ...this.sessionProbe };
      // The parent must receive the cause before a slow graceful browser exit
      // consumes its own command timeout. Diagnostics cannot delay cleanup.
      try { this.onInitializationError?.(error); } catch {}
      await this.close();
      throw error;
    }
  }

  observeRecordingRequest(request) {
    if (!isPlaudApiUrl(request.url())) return;
    const headers = request.headers();
    // Our own fetches must never establish their own authentication readiness.
    if (this.apiRequestPrefix && String(headers['x-request-id'] || '').startsWith(this.apiRequestPrefix)) return;
    this.sessionProbe.apiRequests += 1;
    const method = ['GET', 'POST', 'HEAD', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'].includes(request.method()) ? request.method() : 'OTHER';
    const route = diagnosticApiRoute(request.url());
    let diagnostic = this.sessionProbe.routes.find(entry => entry.method === method && entry.route === route);
    if (!diagnostic && this.sessionProbe.routes.length < 8) {
      diagnostic = { method, route, requests: 0 };
      this.sessionProbe.routes.push(diagnostic);
    }
    if (diagnostic) {
      diagnostic.requests += 1;
      this.nativeApiDiagnosticRequests.set(request, diagnostic);
    }
    const pathname = new URL(request.url()).pathname;
    if (request.method() !== 'GET' || (pathname !== LEGACY_RECORDING_LIST && pathname !== WORKSPACE_RECORDING_LIST)) return;
    this.sessionProbe.recordingRequests += 1;
    if (!headers.authorization) return;
    const snapshot = { authorization: headers.authorization };
    for (const key of CAPTURED_HEADER_KEYS) {
      if (headers[key]) snapshot[key] = headers[key];
    }
    this.recordingRequests.set(request, { headers: snapshot, origin: plaudApiOrigin(request.url()),
      epoch: this.recordingCredentialEpoch, sequence: ++this.recordingRequestSequence });
    if (this.recordingAuthorizationError?.code === 'PLAUD_READ_TRANSIENT'
      || this.recordingAuthorizationError?.code === 'PLAUD_NETWORK_TIMEOUT') {
      this.recordingAuthorizationError = null;
    }
  }

  observeRecordingRequestFailure(request) {
    const diagnostic = this.nativeApiDiagnosticRequests.get(request);
    this.nativeApiDiagnosticRequests.delete(request);
    const networkErrorCode = chromiumNetworkErrorCode(request.failure?.()?.errorText);
    if (diagnostic && networkErrorCode) diagnostic.networkErrorCode = networkErrorCode;
    const candidate = this.recordingRequests.get(request);
    this.recordingRequests.delete(request);
    if (!candidate || this.closePromise || candidate.epoch !== this.recordingCredentialEpoch
      || candidate.sequence < this.recordingRequestSequence) return;
    // Page renewal cancels old requests. A cancellation cannot prove a network
    // outage, and an older failure cannot reject a newer native login renewal.
    if (!networkErrorCode || networkErrorCode === 'ERR_ABORTED') return;
    this.recordingAuthorizationError = plaudError(
      /TIMED_OUT|TIMEOUT/.test(networkErrorCode) ? 'PLAUD_NETWORK_TIMEOUT' : 'PLAUD_READ_TRANSIENT',
      `PLAUD 录音列表请求未完成（${networkErrorCode}）；将保留登录并重试读取。`,
      { retryable: true, networkErrorCode, errorStage: 'recording-authorization' },
    );
  }

  async observeRecordingResponse(response) {
    const request = response.request();
    const diagnostic = this.nativeApiDiagnosticRequests.get(request);
    this.nativeApiDiagnosticRequests.delete(request);
    if (diagnostic) diagnostic.httpStatus = response.status();
    const candidate = this.recordingRequests.get(request);
    this.recordingRequests.delete(request);
    if (!candidate || this.closePromise || candidate.epoch !== this.recordingCredentialEpoch) return;
    this.sessionProbe.recordingResponses += 1;
    this.sessionProbe.httpStatus = response.status();
    if (response.status() === 429) {
      const retryAfterMs = retryAfterMilliseconds(response.headers()['retry-after']) ?? 30000;
      this.apiCooldownUntil = Math.max(Number(this.apiCooldownUntil) || 0, Date.now() + retryAfterMs);
      this.recordingAuthorizationError = plaudError('PLAUD_RATE_LIMITED',
        'PLAUD 服务暂时限流；请稍后自动重试，无需重新登录。',
        { httpStatus: 429, status: 429, retryable: true, retryAfterMs: Math.max(0, this.apiCooldownUntil - Date.now()) });
      return;
    }
    // Service cooldown applies to every request in this session, including an
    // older in-flight request that completes after a newer credential succeeds.
    if (candidate.sequence < this.acceptedRecordingRequestSequence) return;
    if (response.status() >= 500 && response.status() <= 599) {
      if (candidate.sequence < this.recordingRequestSequence) return;
      this.recordingAuthorizationError = plaudError('PLAUD_READ_TRANSIENT',
        `PLAUD 录音列表服务暂时不可用（HTTP ${response.status()}）。`,
        { retryable: true, httpStatus: response.status(), status: response.status(), errorStage: 'recording-authorization' });
      return;
    }
    if (response.status() === 403) {
      if (candidate.sequence < this.recordingRequestSequence) return;
      this.recordingAuthorizationError = plaudError('PLAUD_ACCESS_DENIED',
        'PLAUD 暂时拒绝了本次访问；这不代表登录已失效。', { httpStatus: 403, status: 403, retryable: false });
      return;
    }
    if (response.status() !== 200) return;
    const deadlineAt = boundedDeadline(this, {}, this.apiTimeoutMs || 15000);
    const body = await beforeDeadline(() => response.json(), deadlineAt);
    if (Number.isSafeInteger(body?.status)) this.sessionProbe.apiStatus = body.status;
    if (diagnostic && Number.isSafeInteger(body?.status)) diagnostic.apiStatus = body.status;
    if (!validRecordingListResponse(new URL(request.url()).pathname, body)
      || this.closePromise || candidate.epoch !== this.recordingCredentialEpoch
      || candidate.sequence < this.acceptedRecordingRequestSequence) return;
    assertBeforeDeadline(deadlineAt);
    // A successful native recording response proves this exact credential,
    // origin and header context. Generic account requests cannot overwrite it.
    this.recordingListPath = new URL(request.url()).pathname;
    this.headers = candidate.headers;
    this.authorization = candidate.headers.authorization;
    this.apiBase = candidate.origin;
    this.recordingAuthorizationReady = true;
    this.recordingAuthorizationError = null;
    this.acceptedRecordingRequestSequence = candidate.sequence;
    this.recordingCredentialRevision += 1;
  }

  accountFingerprint() {
    const identity = String(this.headers['x-pld-user'] || this.authorization || '');
    return identity ? crypto.createHash('sha256').update(identity).digest('hex').slice(0, 12) : '';
  }

  async refreshAuthorizationAfterUnauthorized(options = {}) {
    const deadlineAt = boundedDeadline(this, options, this.loginTimeoutMs || 30000);
    assertBeforeDeadline(deadlineAt);
    if (!this.authorizationRefreshPromise) {
      const refresh = this.refreshAuthorizationOnce({ deadlineAt });
      const shared = refresh.finally(() => {
        if (this.authorizationRefreshPromise === shared) this.authorizationRefreshPromise = null;
      });
      this.authorizationRefreshPromise = shared;
    }
    const shared = this.authorizationRefreshPromise;
    return beforeDeadline(() => shared, deadlineAt);
  }

  async refreshAuthorizationOnce({ deadlineAt }) {
    if (await pageShowsPlaudLogin(this.page, { deadlineAt })) {
      throw plaudError('PLAUD_AUTH_REQUIRED', `PLAUD account sign-in is required in ${this.browserLabel}.`, { retryable: false });
    }
    assertBeforeDeadline(deadlineAt);
    this.authorization = null;
    this.headers = {};
    this.recordingAuthorizationReady = false;
    this.recordingAuthorizationError = null;
    this.recordingCredentialEpoch = (this.recordingCredentialEpoch || 0) + 1;
    try {
      await beforeDeadline(() => this.page.reload({ waitUntil: 'commit', timeout: Math.min(15000, Math.max(1, deadlineAt - Date.now())) }), deadlineAt);
    } catch (error) {
      assertBeforeDeadline(deadlineAt);
      if (!isTransientPlaudNavigationError(error)) throw error;
      await navigatePlaudWithRetry(this.page, PLAUD_LOGIN_URL, { attempts: 2, timeout: 15000, deadlineAt });
    }
    assertBeforeDeadline(deadlineAt);
    await waitForPlaudAuthorization(this, { deadlineAt });
    assertBeforeDeadline(deadlineAt);
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.closeOnce();
    return this.closePromise;
  }

  async closeOnce() {
    const hasManagedBrowser = Boolean(this.browser || this.context || this.browserProcess);
    let shutdownMarked = false;
    let terminated = false;
    if (hasManagedBrowser) {
      try {
        writeManagedShutdownMarker(this.profileDir);
        shutdownMarked = true;
      } catch {
        // Exact-profile termination below remains the fallback.
      }
    }
    try {
      if (this.browser) {
        try {
          const session = await this.browser.newBrowserCDPSession();
          await settleWithin(session.send('Browser.close'), BROWSER_CLOSE_BUDGET_MS);
        } catch {
          await settleWithin(this.browser.close(), BROWSER_CLOSE_BUDGET_MS);
        }
      } else if (this.context) {
        await settleWithin(this.context.close(), BROWSER_CLOSE_BUDGET_MS);
      }
    } finally {
      try {
        if (hasManagedBrowser) {
          await this.terminateBrowser(this.profileDir, this.browserProcess, {
            gracefulWaitMs: BROWSER_GRACEFUL_EXIT_BUDGET_MS,
            termWaitMs: BROWSER_TERM_EXIT_BUDGET_MS,
          });
        }
        terminated = true;
      } catch {}
      if (shutdownMarked && terminated) {
        try { clearManagedShutdownMarker(this.profileDir); } catch {}
      }
      try {
        releaseManagedSessionLock(this.sessionLock);
      } catch {
        // A malformed lock is handled on the next guarded session start.
      }
      this.sessionLock = null;
      this.browser = null;
      this.browserProcess = null;
      this.context = null;
      this.page = null;
      if (this.ownsProfileDir && this.profileDir) {
        fs.rmSync(this.profileDir, { recursive: true, force: true });
      }
    }
  }

  async apiOnce(pathname, options = {}) {
    const method = options.method || 'GET';
    const data = options.data;
    const deadlineAt = boundedDeadline(this, options, this.apiTimeoutMs || 15000);
    const timeoutMs = Math.max(1, Math.min(this.apiTimeoutMs || 15000, deadlineAt - Date.now()));
    const attemptDeadline = Math.min(deadlineAt, Date.now() + timeoutMs);
    const url = pathname.startsWith('http') ? pathname : `${this.apiBase}${pathname}`;
    if (!this.apiRequestPrefix) this.apiRequestPrefix = crypto.randomBytes(8).toString('hex');
    const requestId = this.apiRequestPrefix + crypto.randomBytes(8).toString('hex');
    const headers = { accept: 'application/json, text/plain, */*', ...this.headers,
      ...(options.headers || {}), 'x-request-id': requestId };
    if (data) headers['content-type'] = headers['content-type'] || 'application/json;charset=UTF-8';
    try {
      return await beforeDeadline(() => this.page.evaluate(
        async ({ url, method, headers, data, timeoutMs }) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const res = await fetch(url, { method, headers, body: data ? JSON.stringify(data) : undefined, signal: controller.signal });
            const text = await res.text();
            let body = text;
            try { body = JSON.parse(text); } catch {}
            return { status: res.status, body, retryAfter: res.headers?.get('retry-after') || null };
          } catch (error) {
            if (error && error.name === 'AbortError') throw new Error(`PLAUD API request timed out after ${timeoutMs} ms`);
            throw error;
          } finally { clearTimeout(timer); }
        }, { url, method, headers, data, timeoutMs }
      ), attemptDeadline, timeoutMs);
    } catch (error) {
      if (/PLAUD API request timed out/i.test(String(error?.message || error))) throw requestTimeoutError(timeoutMs);
      throw error;
    }
  }

  async api(pathname, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const readOnly = method === 'GET' || method === 'HEAD';
    const deadlineAt = boundedDeadline(this, options, readOnly ? this.readTimeoutMs || 30000 : this.apiTimeoutMs || 15000);
    const pauseImpl = this.readRetryPause || pause;
    let readFailures = 0;
    let refreshed = false;
    for (;;) {
      assertBeforeDeadline(deadlineAt);
      if (readOnly && this.authorizationRefreshPromise) await beforeDeadline(() => this.authorizationRefreshPromise, deadlineAt);
      const retryAfterMs = Number(this.apiCooldownUntil) - Date.now();
      if (retryAfterMs > 0) {
        throw plaudError('PLAUD_RATE_LIMITED', 'PLAUD 服务仍在限流等待时间内；请稍后自动重试，无需重新登录。',
          { httpStatus: 429, status: 429, retryable: true, retryAfterMs });
      }
      const authorizationAtRequest = this.authorization;
      const credentialRevisionAtRequest = this.recordingCredentialRevision;
      let response;
      try {
        response = await beforeDeadline(() => this.apiOnce(pathname, { ...options, method, deadlineAt }), deadlineAt);
        assertBeforeDeadline(deadlineAt);
        if (readOnly && response?.status >= 500 && response.status <= 599) {
          throw plaudError('PLAUD_READ_TRANSIENT', `PLAUD read failed: HTTP ${response.status}`, { retryable: true, httpStatus: response.status, status: response.status });
        }
      } catch (error) {
        if (!readOnly || !transientReadError(error)) throw error;
        if (!error.code) Object.assign(error, { code: 'PLAUD_READ_TRANSIENT', retryable: true });
        if (++readFailures >= 3) throw error;
        assertBeforeDeadline(deadlineAt);
        await beforeDeadline(() => pauseImpl(Math.min(250 * readFailures, Math.max(1, deadlineAt - Date.now()))), deadlineAt);
        continue;
      }
      const contextMismatch = response?.status === 200 && String(response.body?.status) === '-3901';
      if (response?.status === 401 || contextMismatch) {
        const contextError = () => plaudError('PLAUD_AUTH_CONTEXT_MISMATCH',
          'PLAUD recording authorization context was rejected; no write was replayed.',
          { httpStatus: 200, status: 200, apiStatus: -3901, retryable: false });
        if (contextMismatch && (!readOnly || refreshed)) throw contextError();
        if (!readOnly) throw plaudError('PLAUD_UNAUTHORIZED', 'PLAUD 拒绝了本次写入；domi 未重放该操作，请先重新验证连接。', { httpStatus: 401, status: 401, retryable: false });
        // Another in-flight read may have established a service cooldown.
        // Re-enter its guard before any renewal can reload the remote page.
        if (Number(this.apiCooldownUntil) > Date.now()) continue;
        if (refreshed) throw plaudError('PLAUD_AUTH_REQUIRED', `PLAUD session was rejected after a silent refresh in ${this.browserLabel}.`, { httpStatus: 401, status: 401, retryable: false });
        // A concurrent read may have already refreshed the rejected token.
        if (!this.recordingAuthorizationReady || (this.authorization === authorizationAtRequest
          && this.recordingCredentialRevision === credentialRevisionAtRequest)) {
          try { await this.refreshAuthorizationAfterUnauthorized({ deadlineAt }); }
          catch (error) {
            if (contextMismatch && error?.code === 'PLAUD_SESSION_PROBE_INCOMPLETE') throw contextError();
            throw error;
          }
        }
        refreshed = true;
        continue;
      }
      if (response?.status === 403) {
        if (await pageShowsPlaudLogin(this.page, { deadlineAt })) throw plaudError('PLAUD_AUTH_REQUIRED', `PLAUD account sign-in is required in ${this.browserLabel}.`, { httpStatus: 403, status: 403, retryable: false });
        assertBeforeDeadline(deadlineAt);
        throw plaudError('PLAUD_ACCESS_DENIED', 'PLAUD 暂时拒绝了本次访问；这不代表登录已失效。', { httpStatus: 403, status: 403, retryable: false });
      }
      if (response?.status === 429) {
        const retryAfterMs = retryAfterMilliseconds(response.retryAfter) ?? 30000;
        this.apiCooldownUntil = Math.max(Number(this.apiCooldownUntil) || 0, Date.now() + retryAfterMs);
        throw plaudError('PLAUD_RATE_LIMITED', 'PLAUD 服务暂时限流；请稍后自动重试，无需重新登录。',
          { httpStatus: 429, status: 429, retryable: true, retryAfterMs: Math.max(0, this.apiCooldownUntil - Date.now()) });
      }
      return response;
    }
  }

  async getUploadPresignedUrl({ filesize, fileType }) {
    const res = await this.api('/file/get_upload_presigned_url', {
      method: 'POST',
      data: {
        filesize,
        file_type: fileType,
      },
    });
    const data = unwrapPlaudData(res, 'Get upload presigned URL failed');
    if (!data.upload_id || !data.object_name || !Array.isArray(data.part_urls)) {
      throw new Error('Unexpected upload presign response: required fields are missing');
    }
    return data;
  }

  async mergeMultipart({ uploadId, objectName, parts }) {
    const res = await this.api('/file/merge_multipart', {
      method: 'POST',
      data: {
        upload_id: uploadId,
        object_name: objectName,
        parts,
      },
    });
    return unwrapPlaudData(res, 'Merge multipart upload failed');
  }

  async confirmUpload(payload) {
    const res = await this.api('/file/confirm_upload', {
      method: 'POST',
      data: payload,
    });
    const data = unwrapPlaudData(res, 'Confirm upload failed');
    return data.data_file || data.data || data;
  }

  async readChunk(fileHandle, start, end) {
    const length = end - start;
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await fileHandle.read(buffer, 0, length, start);
    return bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
  }

  async uploadPresignedParts(filePath, partUrls, options = {}) {
    const stat = fs.statSync(filePath);
    if (!Array.isArray(partUrls) || partUrls.length === 0) {
      throw new Error('Upload presign response did not include part URLs');
    }
    const expectedParts = Math.ceil(stat.size / UPLOAD_CHUNK_SIZE);
    if (partUrls.length !== expectedParts) {
      throw new Error(`Upload part count mismatch: expected ${expectedParts}, got ${partUrls.length}`);
    }
    const fileHandle = await fs.promises.open(filePath, 'r');
    const parts = new Array(partUrls.length);
    let nextIndex = 0;
    let uploadedBytes = 0;

    const uploadOne = async (index) => {
      const start = index * UPLOAD_CHUNK_SIZE;
      const end = Math.min(stat.size, start + UPLOAD_CHUNK_SIZE);
      const chunk = await this.readChunk(fileHandle, start, end);
      const response = await fetch(partUrls[index], {
        method: 'PUT',
        body: chunk,
      });
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        throw new Error(`Chunk ${index + 1}/${partUrls.length} upload failed: HTTP ${response.status}`);
      }
      const etag = response.headers.get('etag');
      if (!etag) {
        throw new Error(`Chunk ${index + 1}/${partUrls.length} upload did not return an ETag`);
      }
      uploadedBytes += chunk.length;
      if (options.onProgress) {
        options.onProgress({
          stage: 'upload',
          percent: Math.floor((uploadedBytes / stat.size) * 100),
          uploadedBytes,
          totalBytes: stat.size,
          part: index + 1,
          totalParts: partUrls.length,
        });
      }
      parts[index] = {
        Etag: etag.replace(/"/g, ''),
        PartNumber: index + 1,
      };
    };

    const worker = async () => {
      while (nextIndex < partUrls.length) {
        const index = nextIndex;
        nextIndex += 1;
        await uploadOne(index);
      }
    };

    try {
      const concurrency = Math.min(UPLOAD_CONCURRENCY, partUrls.length);
      await Promise.all(Array.from({ length: concurrency }, worker));
    } finally {
      await fileHandle.close();
    }

    return parts;
  }

  async prepareUploadAudio(sourcePath, options = {}) {
    const resolved = path.resolve(expandHome(sourcePath));
    if (!fs.existsSync(resolved)) {
      throw new Error(`Audio file not found: ${resolved}`);
    }
    const sourceStat = fs.statSync(resolved);
    if (!sourceStat.isFile()) {
      throw new Error(`Audio path is not a file: ${resolved}`);
    }
    if (sourceStat.size <= 0) {
      throw new Error(`Audio file is empty: ${resolved}`);
    }
    const ext = path.extname(resolved).toLowerCase();
    const fileName = safeName(stripKnownAudioExtension(options.fileName || path.basename(resolved))) || safeName(path.basename(resolved)) || 'Untitled';
    const startTime = Math.floor(sourceStat.mtimeMs || Date.now());

    if (ext === '.mp3') {
      return {
        sourcePath: resolved,
        uploadPath: resolved,
        fileName,
        fileType: 'MP3',
        startTime,
        transcode: false,
        tempPath: null,
        duration: null,
      };
    }

    if (DIRECT_OPUS_EXTS.has(ext)) {
      return {
        sourcePath: resolved,
        uploadPath: resolved,
        fileName,
        fileType: 'OPUS',
        startTime,
        transcode: false,
        tempPath: null,
        duration: probeDurationMs(resolved) || Math.floor(sourceStat.size / 80 * 20),
      };
    }

    if (!TRANSCODABLE_EXTS.has(ext)) {
      throw new Error(`Unsupported audio format: ${ext || '(no extension)'}. Supported direct formats: .mp3, .asr, .opus; transcodable formats: ${Array.from(TRANSCODABLE_EXTS).join(', ')}`);
    }

    const tempPath = path.join(os.tmpdir(), `plaud-upload-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.opus`);
    if (options.onProgress) {
      options.onProgress({ stage: 'transcode', message: `Transcoding ${path.basename(resolved)} to Opus` });
    }
    await transcodeToOpus(resolved, tempPath);

    return {
      sourcePath: resolved,
      uploadPath: tempPath,
      fileName,
      fileType: 'OPUS',
      startTime,
      transcode: true,
      tempPath,
      duration: probeDurationMs(tempPath) || Math.floor(fs.statSync(tempPath).size / 80 * 20),
    };
  }

  async uploadAudioFile(sourcePath, options = {}) {
    const prepared = await this.prepareUploadAudio(sourcePath, options);
    const uploadStat = fs.statSync(prepared.uploadPath);
    const sourceStat = fs.statSync(prepared.sourcePath);
    try {
      if (options.onProgress) {
        options.onProgress({ stage: 'presign', message: 'Requesting upload URLs' });
      }
      const presigned = await this.getUploadPresignedUrl({
        filesize: uploadStat.size,
        fileType: prepared.fileType,
      });

      if (options.onProgress) {
        options.onProgress({
          stage: 'upload',
          percent: 0,
          uploadedBytes: 0,
          totalBytes: uploadStat.size,
          totalParts: presigned.part_urls.length,
        });
      }
      const parts = await this.uploadPresignedParts(prepared.uploadPath, presigned.part_urls, options);

      if (options.onProgress) {
        options.onProgress({ stage: 'merge', message: 'Merging uploaded chunks' });
      }
      await this.mergeMultipart({
        uploadId: presigned.upload_id,
        objectName: presigned.object_name,
        parts,
      });

      const payload = {
        upload_id: presigned.upload_id,
        object_name: presigned.object_name,
        scene: 101,
        is_tmp: 0,
        support_mul_summ: true,
        file_type: prepared.fileType,
        filename: prepared.fileName,
        start_time: prepared.startTime,
        session_id: Math.floor(prepared.startTime / 1000),
        serial_number: serialNumber(),
        timezone: timezoneHours(),
      };
      if (prepared.fileType === 'OPUS') {
        payload.duration = parseInt(prepared.duration, 10);
      }

      if (options.onProgress) {
        options.onProgress({ stage: 'confirm', message: 'Confirming upload' });
      }
      const dataFile = await this.confirmUpload(payload);
      return {
        fileId: dataFile.id || dataFile.file_id || null,
        fileName: dataFile.filename || dataFile.file_name || prepared.fileName,
        sourcePath: prepared.sourcePath,
        originalBytes: sourceStat.size,
        uploadedBytes: uploadStat.size,
        fileType: prepared.fileType,
        transcode: prepared.transcode,
        parts: parts.length,
        uploadId: presigned.upload_id,
        objectName: presigned.object_name,
        dataFile,
      };
    } finally {
      if (prepared.tempPath && !options.keepTemp) {
        fs.rmSync(prepared.tempPath, { force: true });
      }
    }
  }

  async listWorkspaceRecordings(limit, skip, sortBy, desc, options) {
    const deadlineAt = boundedDeadline(this, options, this.readTimeoutMs || 30000);
    const files = new Map();
    const cursors = new Set();
    let cursor = '';
    do {
      assertBeforeDeadline(deadlineAt);
      const query = new URLSearchParams({
        sort_by: sortBy,
        sort_order: desc ? 'desc' : 'asc',
        page_size: '300',
      });
      if (cursor) query.set('cursor', cursor);
      const res = await this.api(WORKSPACE_RECORDING_LIST + '?' + query, { ...options, deadlineAt });
      if (res.status !== 200 || res.body?.status !== 0) throw plaudApiError('List recordings failed', res);
      if (!validRecordingListResponse(WORKSPACE_RECORDING_LIST, res.body)) {
        throw plaudError('PLAUD_RESPONSE_INVALID', 'PLAUD 录音列表格式未能确认。', { retryable: false });
      }
      for (const file of res.body.data.items) {
        files.set(file.file_id, {
          id: file.file_id,
          filename: file.name,
          duration: file.duration_ms,
          start_time: file.created_at_show_ms,
          edit_time: Number.isFinite(file.updated_at_show_ms) ? Math.floor(file.updated_at_show_ms / 1000) : null,
          is_trans: file.file_transcription_status === 1,
          is_summary: file.is_summary === true,
          wait_pull: file.file_transcription_status === 0,
        });
      }
      cursor = res.body.data.next_cursor;
      if (!cursor || files.size >= skip + limit) break;
      if (typeof cursor !== 'string' || cursors.has(cursor)) {
        throw plaudError('PLAUD_RESPONSE_INVALID', 'PLAUD 录音列表翻页未前进。', { retryable: false });
      }
      cursors.add(cursor);
    } while (cursor);
    return [...files.values()].slice(skip, skip + limit);
  }

  async listFiles({ limit = 20, skip = 0, sortBy, desc = true, isTrash = 0, ...options } = {}) {
    if (this.recordingListPath === WORKSPACE_RECORDING_LIST && !isTrash) {
      // The workspace's recent-recordings view defaults to recording date.
      const workspaceSort = ({ edit_time: 'updated', start_time: 'created', create_time: 'created' })[sortBy] || sortBy || 'created';
      return this.listWorkspaceRecordings(limit, skip, workspaceSort, desc, options);
    }
    const query = `?skip=${skip}&limit=${limit}&is_trash=${isTrash}&sort_by=${encodeURIComponent(sortBy || 'edit_time')}&is_desc=${desc ? 'true' : 'false'}`;
    const res = await this.api(`/file/simple/web${query}`, options);
    if (res.status !== 200 || !res.body || res.body.status !== 0) {
      throw plaudApiError('List files failed', res);
    }
    if (!Array.isArray(res.body.data_file_list)) throw plaudError('PLAUD_RESPONSE_INVALID', 'PLAUD file list has an unsupported structure.', { retryable: false, httpStatus: res.status });
    return res.body.data_file_list;
  }

  async getFileDetail(fileId, options = {}) {
    const workspace = this.recordingListPath === WORKSPACE_RECORDING_LIST;
    const endpoint = workspace ? '/file-app/v4/files/detail/' : '/file/detail/';
    const res = await this.api(endpoint + encodeURIComponent(fileId), options);
    if (res.status !== 200 || !res.body || res.body.status !== 0) {
      if (workspace && res.status === 200 && String(res.body?.status) === '-1800311') {
        throw plaudError('PLAUD_RECORDING_NOT_FOUND', '当前 PLAUD 工作区找不到这条录音（业务码 -1800311）。', {
          httpStatus: 200, apiStatus: -1800311, retryable: false,
        });
      }
      throw plaudApiError('Get file detail failed', res);
    }
    const detail = res.body.data;
    if (!workspace) return detail;
    if (detail?.meta?.file_id !== fileId || typeof detail.node?.name !== 'string' || !Array.isArray(detail.objects)) {
      throw plaudError('PLAUD_RESPONSE_INVALID', 'PLAUD 录音详情与请求的录音不匹配或格式不完整。', { retryable: false });
    }
    const types = { TRANSCRIPT: 'transaction', SUMMARY: 'auto_sum_note' };
    return {
      file_id: fileId,
      file_name: detail.node.name,
      duration: detail.meta.duration,
      wait_pull: detail.task?.in_progress_tasks?.length ? 1 : 0,
      content_list: detail.objects.filter(o => o && Object.hasOwn(types, o.object_type)).map(o => ({
        data_type: types[o.object_type],
        data_link: o.content_url,
        task_status: o.task_status,
        extra: o.extra,
      })),
    };
  }

  async listTags(options = {}) {
    const res = await this.api('/filetag/', options);
    if (res.status !== 200 || !res.body || res.body.status !== 0) {
      throw plaudApiError('List tags failed', res);
    }
    return res.body.data_filetag_list || [];
  }

  async getFileTaskStatus(options = {}) {
    const res = await this.api('/ai/file-task-status', options);
    if (res.status !== 200 || !res.body || res.body.status !== 0) {
      throw plaudApiError('Get file task status failed', res);
    }
    return (res.body.data && res.body.data.file_status_list) || [];
  }

  async generateFile(
    fileId,
    options = {}
  ) {
    const workspace = this.recordingListPath === WORKSPACE_RECORDING_LIST;
    const language = options.language || 'zh-0';
    const model = options.llm || (workspace ? 'auto' : 'gpt-5.5');
    const diarization = options.diarization !== false;
    const template = options.template || (workspace ? null : 'REASONING-NOTE');
    const templateType = template ? options.templateType || 'system' : null;
    const timezone = options.timezone ?? 9;
    // The workspace uses server-selected templates and models for Smart Generate.
    // post_id identifies this submission. Only an explicit user action can submit.
    const payload = workspace ? {
      file_id: fileId, post_id: Date.now(), ppc_status: 1, force_reload: Boolean(options.reload),
      language, summary_language: 'auto', summary_ai_model: model, summary_verbosity: 'medium',
      ...(!diarization ? { diarization: 0 } : {}),
      ...(template ? { template_id: template, template_type: templateType } : {}),
    } : {
      is_reload: options.reload ? 1 : 0, summ_type: template, summ_type_type: templateType,
      info: JSON.stringify({ language, timezone, diarization: diarization ? 1 : 0, llm: model }),
      support_mul_summ: options.supportMultiSummary !== false,
    };
    const res = await this.api(workspace ? '/file-app/v4/tasks/trans-sum' : `/ai/transsumm/${fileId}`, {
      method: 'POST',
      data: payload,
    });
    if (res.status !== 200 || !res.body || res.body.status !== 0) {
      throw plaudApiError('Generate file failed', res);
    }
    const taskId = res.body?.data?.task_id;
    if (workspace && !(typeof taskId === 'string' && taskId.trim() || Number.isSafeInteger(taskId) && taskId > 0)) {
      throw plaudError('PLAUD_GENERATION_UNCONFIRMED', '转写请求已发送，PLAUD 尚未返回任务编号。将回读文字稿。');
    }
    const state = loadState();
    state.generated[fileId] = {
      updatedAt: new Date().toISOString(),
      template, templateType, language, diarization, model, timezone, ...(workspace ? { taskId } : {}),
    };
    saveState(state);
    return { fileId, payload, apiStatus: res.body.status };
  }

  async listPendingFiles({ limit = 20, scanLimit } = {}) {
    const max = scanLimit || Math.max(limit * 10, 100);
    const files = await this.listFiles({ limit: max });
    return files.filter((file) => !file.is_trans && !file.is_summary).slice(0, limit);
  }

  summarizeStatus(detail, taskList = [], tagMap = new Map()) {
    const state = loadState();
    const recorded = state.generated[detail.file_id] || null;
    const transcriptItem = detail.content_list.find((x) => x.data_type === 'transaction');
    const summaryItem = detail.content_list.find((x) => x.data_type === 'auto_sum_note');
    const usedTemplate = summaryItem && summaryItem.extra && summaryItem.extra.used_template;
    const activeTask = taskList.find((task) => task.task_status === 0) || null;
    const isProcessing = !!activeTask || detail.wait_pull === 1 || (summaryItem && summaryItem.task_status !== 1);

    return {
      fileId: detail.file_id,
      fileName: detail.file_name,
      tags: (detail.filetag_id_list || []).map((id) => tagMap.get(id) || id),
      waitPull: detail.wait_pull,
      hasTranscript: !!transcriptItem,
      hasSummary: !!summaryItem && summaryItem.task_status === 1,
      status: isProcessing
        ? 'processing'
        : transcriptItem && summaryItem && summaryItem.task_status === 1
          ? 'generated'
          : transcriptItem
            ? 'transcribed'
            : 'new',
      template:
        (usedTemplate && (usedTemplate.template_id || usedTemplate.template_name)) ||
        (summaryItem && summaryItem.extra && summaryItem.extra.summ_type) ||
        (recorded && recorded.template) ||
        (activeTask && activeTask.sum_type) ||
        null,
      model: (recorded && recorded.model) || null,
      language: (recorded && recorded.language) || null,
      diarization: recorded ? recorded.diarization : null,
      tasks: taskList.map((task) => ({
        type: task.task_type,
        status: task.task_status,
        template: task.sum_type || null,
        templateType: task.sum_type_type || null,
      })),
    };
  }

  async listStatuses({ limit = 20, skip = 0 } = {}) {
    if (this.recordingListPath === WORKSPACE_RECORDING_LIST) {
      const files = await this.listFiles({ limit, skip });
      const statuses = [];
      for (const file of files) statuses.push(this.summarizeStatus(await this.getFileDetail(file.id)));
      return statuses;
    }
    const [files, tags, tasks] = await Promise.all([
      this.listFiles({ limit, skip }),
      this.listTags(),
      this.getFileTaskStatus(),
    ]);
    const tagMap = new Map(tags.map((tag) => [tag.id, tag.name]));
    const tasksByFile = new Map();
    for (const task of tasks) {
      if (!tasksByFile.has(task.file_id)) tasksByFile.set(task.file_id, []);
      tasksByFile.get(task.file_id).push(task);
    }
    const details = await Promise.all(files.map((file) => this.getFileDetail(file.id)));
    return details.map((detail) => this.summarizeStatus(detail, tasksByFile.get(detail.file_id) || [], tagMap));
  }

  async generatePending({ limit = 3, options } = {}) {
    const pendingFiles = await this.listPendingFiles({ limit });
    const results = [];
    for (const file of pendingFiles) {
      results.push(await this.generateFile(file.id, options));
    }
    return {
      count: results.length,
      files: pendingFiles.map((file) => ({ id: file.id, filename: file.filename })),
      results,
    };
  }

  async downloadTranscript(fileId, outDir, options = {}) {
    const timeoutMs = Math.max(1, Math.min(this.apiTimeoutMs || 15000, Number(options.timeoutMs) || this.apiTimeoutMs || 15000));
    const deadline = boundedDeadline(this, options, timeoutMs);
    const detail = await beforeDeadline(() => this.getFileDetail(fileId, { timeoutMs, deadlineAt: deadline }), deadline, timeoutMs);
    assertBeforeDeadline(deadline, timeoutMs);
    const transcriptMeta = detail.content_list.find((x) => x.data_type === 'transaction');
    if (!transcriptMeta) {
      const error = new Error(`Transcript not found for file ${fileId}`);
      error.code = 'PLAUD_TRANSCRIPT_NOT_READY';
      error.remoteProcessing = Boolean(detail.wait_pull || detail.content_list.some(item => item.task_status === 0));
      throw error;
    }
    if (!transcriptMeta.data_link) {
      throw plaudError('PLAUD_TRANSCRIPT_EMPTY', 'PLAUD 已列出文字稿，下载链接尚未就绪。', { retryable: true });
    }
    // The same budget covers headers and the complete response body. A
    // stalled external transcript URL must not outlive the sync deadline.
    const controller = new AbortController();
    const remaining = Math.max(1, deadline - Date.now());
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(plaudError('PLAUD_NETWORK_TIMEOUT', 'Transcript download timed out', { retryable: true }));
      }, remaining);
    });
    let rawText;
    try {
      rawText = await Promise.race([timeout, (async () => {
        const resp = await fetch(transcriptMeta.data_link, { signal: controller.signal });
        if (!resp.ok) throw new Error(`Transcript download failed: ${resp.status} ${resp.statusText}`);
        return resp.text();
      })()]);
    } finally { clearTimeout(timer); }
    assertBeforeDeadline(deadline, timeoutMs);
    let items;
    try { items = JSON.parse(rawText); } catch {
      const error = new Error('PLAUD_TRANSCRIPT_INVALID: Transcript response is not complete valid JSON');
      error.code = 'PLAUD_TRANSCRIPT_INVALID'; throw error;
    }
    if (!Array.isArray(items) || items.some(item => !item || typeof item !== 'object' || Array.isArray(item)
      || typeof (item.content || item.text || item.transcript || '') !== 'string')) {
      const error = new Error('PLAUD_TRANSCRIPT_INVALID: Transcript response has an unsupported structure');
      error.code = 'PLAUD_TRANSCRIPT_INVALID'; throw error;
    }
    if (!items.some(item => (item.content || item.text || item.transcript || '').trim())) {
      const error = new Error('PLAUD_TRANSCRIPT_EMPTY: Transcript has no usable text yet');
      error.code = 'PLAUD_TRANSCRIPT_EMPTY'; throw error;
    }

    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(outDir, 0o700);
    // New downloads are immutable. Same-title recordings and simultaneous
    // recoverers must never overwrite an artifact already bound to notes QA.
    const suffix = `-${utf8Prefix(safeName(fileId), 64)}-${crypto.randomBytes(8).toString('hex')}`;
    const titleBudget = 240 - Buffer.byteLength(`${suffix}-transcript.json`, 'utf8');
    const base = `${utf8Prefix(safeName(detail.file_name), titleBudget)}${suffix}`;
    const rawPath = path.join(outDir, `${base}-transcript.json`);
    const mdPath = path.join(outDir, `${base}-transcript.md`);
    fs.writeFileSync(rawPath, rawText, { mode: 0o600, flag: 'wx' });
    try {
      fs.writeFileSync(mdPath, renderTranscript(items, detail.file_name), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      fs.rmSync(rawPath, { force: true });
      throw error;
    }
    return { fileId, fileName: detail.file_name, rawPath, mdPath };
  }

  async getAudioTempUrl(fileId) {
    const res = await this.api(`/file/temp-url/${fileId}`);
    if (res.status !== 200 || !res.body || res.body.status !== 0) {
      throw plaudApiError('Get audio temp URL failed', res);
    }
    const urls = collectUrls(res.body);
    const audioUrl =
      res.body.temp_url ||
      urls.find((url) => /\.mp3(?:[?#]|$)/i.test(url)) ||
      urls.find((url) => /\.(m4a|wav|opus)(?:[?#]|$)/i.test(url)) ||
      urls[0];
    if (!audioUrl) {
      throw new Error(`Audio temp URL not found for file ${fileId}`);
    }
    return audioUrl;
  }

  async downloadAudio(fileId, outDir) {
    const detail = await this.getFileDetail(fileId);
    const audioUrl = await this.getAudioTempUrl(fileId);
    const resp = await fetch(audioUrl);
    if (!resp.ok) {
      throw new Error(`Audio download failed: ${resp.status} ${resp.statusText}`);
    }
    const buffer = Buffer.from(await resp.arrayBuffer());

    fs.mkdirSync(outDir, { recursive: true });
    const base = safeName(detail.file_name || fileId);
    const ext = extensionFromAudioUrl(audioUrl);
    const audioPath = path.join(outDir, `${base}-plaud-audio${ext}`);
    fs.writeFileSync(audioPath, buffer);

    return {
      fileId,
      fileName: detail.file_name,
      duration: detail.duration,
      audioPath,
      bytes: buffer.length,
      format: ext.replace(/^\./, ''),
    };
  }

  async exportSummaryMarkdown(fileId, outDir) {
    const detail = await this.getFileDetail(fileId);
    const summaryItem = (detail.pre_download_content_list || []).find((x) => x.data_id.startsWith('auto_sum:'));
    if (!summaryItem || !summaryItem.data_content) {
      throw new Error(`Summary not found for file ${fileId}`);
    }
    const parsed = JSON.parse(summaryItem.data_content);
    fs.mkdirSync(outDir, { recursive: true });
    const base = safeName(detail.file_name);
    const summaryPath = path.join(outDir, `${base}-summary.md`);
    fs.writeFileSync(summaryPath, parsed.ai_content || '');
    return { fileId, fileName: detail.file_name, summaryPath };
  }
}

module.exports = {
  resolvePlaywright,
  API_BASE,
  BROWSER_CLOSE_BUDGET_MS,
  BROWSER_GRACEFUL_EXIT_BUDGET_MS,
  BROWSER_SPECS,
  BROWSER_TERM_EXIT_BUDGET_MS,
  SIGNAL_SHUTDOWN_BUDGET_MS,
  PLAUD_LOGIN_URL,
  PlaudClient,
  acquireManagedSessionLock,
  backgroundTabbitArgs,
  browserSpec,
  clearDevToolsActivePort,
  clearManagedShutdownMarker,
  clearManagedSessionRestoreState,
  compactManagedPages,
  connectToDevToolsWithRetry,
  configuredBrowserKind,
  diagnosticApiRoute,
  fmtMs,
  isTransientPlaudNavigationError,
  launchBackgroundTabbit,
  launchManagedBrowser,
  managedBrowserArgs,
  managedBrowserLaunchSpec,
  managedProfileNeedsSessionRecovery,
  managedProfileDir,
  managedProfilePath,
  managedProfileRoot,
  managedSessionLockPath,
  managedShutdownMarkerPath,
  mediaExecutable,
  navigatePlaudWithRetry,
  normalizeBrowserKind,
  pageShowsPlaudLogin,
  releaseManagedSessionLock,
  removeManagedProfile,
  renderTranscript,
  safeName,
  waitForDevToolsEndpoint,
  waitForPriorManagedShutdown,
  waitForPlaudAuthorization,
  writeManagedShutdownMarker,
  withLoopbackNoProxy,
};
