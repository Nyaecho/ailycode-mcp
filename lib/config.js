'use strict';
/**
 * 集中配置 — 三层合并：内置默认值 < 配置文件 < 环境变量
 *
 * 配置文件查找顺序：
 *   1. $AILYCODE_CONFIG 指定的路径（指定了但不存在 → 直接报错，避免静默回落）
 *   2. ./ailycode.config.json（支持 // 与 /* *\/ 注释）
 *   3. ./ailycode.config.js（导出对象或返回对象的函数）
 *   都找不到时使用默认值 + 环境变量。
 *
 * DEFAULTS 同时充当配置文件的 schema：未在其中声明的键会被记入 warnings，
 * 由 server.js 启动时通过 logger 打出（配置加载早于 logger，故不能直接打日志）。
 */

const fs = require('fs');
const path = require('path');

const VERSION = require('../package.json').version;

const DEFAULTS = {
  server: {
    host: '0.0.0.0',
    port: 9527,
    maxBodyBytes: 16 * 1024 * 1024,
  },
  debug: {
    enabled: false,
    capturePort: 0,
  },
  compatibility: {
    errorMode: 'result',   // 'result' | 'throw' | 'message'
  },
  auth: {
    mode: 'pin',                 // pin：调 auth 工具验 PIN / header：信任上游身份头 / none：不鉴权
    pin: null,                   // null = 启动时随机生成 32 字符
    userHeader: 'x-aily-user',   // 承载用户标识的请求头（大小写不敏感）
    emailHeader: 'x-aily-email', // 可选，仅用于日志
    userQueryParam: null,        // 无法设置请求头的平台可改用 query 参数，如 "user"
    multiUser: false,            // false = 单用户（新认证顶替旧的）
    maxUsers: 8,                 // multiUser=true 时的同时在线上限（超出按最久未活跃淘汰）
  },
  log: {
    level: 'info',               // error | warn | info | debug | trace
    format: 'pretty',            // pretty（人读）| json（结构化，供采集）
    file: null,                  // 追加写入的日志文件路径，null = 仅 stderr
    color: true,                 // 非 TTY 或 NO_COLOR 时自动关闭
    maxFieldLength: 300,         // 单个字段值渲染上限，超出截断
  },
  concurrency: {
    maxConcurrentTools: 8,       // 全局同时执行的工具数上限
    maxConcurrentBash: 4,        // local_bash 子进程数上限（是全局上限的子集）
    queueTimeoutMs: 30_000,      // 排队等待槽位的超时，0 = 无限等
  },
  security: {
    // 调用方传入绝对路径时的处置：confirm 终端确认 / allow 放行 / deny 直接拒绝
    // 工作目录内的操作应当使用相对路径，绝对路径视为需要人工过目的异常用法
    absolutePath: 'confirm',
    // 命中敏感文件模式（.env / *.pem / id_rsa / *secret* 等）时的处置
    sensitiveFile: 'confirm',
    // 没有 TTY（systemd / nohup / pm2 等）时无法交互，此时的兜底：deny 拒绝 / allow 放行
    nonInteractive: 'deny',
    // local_webfetch 访问网络时的处置。本服务在你的机器上，能打到 localhost 与内网
    webfetch: 'confirm',
    // 终端确认的等待上限，超时按拒绝处理，避免远端调用被无限挂起
    confirmTimeoutMs: 60_000,
    // local_ask_user 等待操作者作答的时长（人思考需要时间，比确认宽松）
    // 正整数 = 限时；null = 无限等待，此时后到的提问/确认会抢占当前未作答的提问
    questionTimeoutMs: 120_000,
    // local_search_files 跳过敏感文件——逐个确认不现实，且搜索结果会带出文件内容
    searchSkipSensitive: true,
  },
  tools: {
    pwd: null,                   // 安全边界目录，null = process.cwd()
    bashTimeoutMs: 30_000,
    bashMaxTimeoutMs: 120_000,
    bashMaxOutput: 256 * 1024,
    fileMaxSize: 10 * 1024 * 1024,
    listMaxEntries: 20_000,      // local_list_dir 递归时的条目上限
    searchMaxFiles: 50_000,
    searchMaxDepth: 20,
    searchConcurrency: 8,        // 搜索时并发读取的文件数
    searchTimeoutMs: 20_000,     // 搜索时间预算，超出返回已有结果并标记 timedOut
    globMaxResults: 200,         // local_glob 默认返回条数上限
    webfetchTimeoutMs: 15_000,
    webfetchMaxTimeoutMs: 60_000,
    webfetchMaxBytes: 2 * 1024 * 1024,
  },
};

const AUTH_MODES = ['pin', 'header', 'none'];
const LOG_LEVELS = ['error', 'warn', 'info', 'debug', 'trace'];
const LOG_FORMATS = ['pretty', 'json'];
const GUARD_POLICIES = ['confirm', 'allow', 'deny'];
const FALLBACK_POLICIES = ['deny', 'allow'];
const COMPATIBILITY_MODES = ['result', 'throw', 'message'];

const warnings = [];

// ── JSONC：剥离注释（配置文件供人手写，允许注释）───────────────

function stripJsonComments(src) {
  let out = '';
  let inStr = false, esc = false, inLine = false, inBlock = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (inLine) {
      if (c === '\n') { inLine = false; out += c; }
      continue;
    }
    if (inBlock) {
      if (c === '*' && n === '/') { inBlock = false; i++; }
      else if (c === '\n') out += c;   // 保留行号，便于报错定位
      continue;
    }
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && n === '/') { inLine = true; i++; continue; }
    if (c === '/' && n === '*') { inBlock = true; i++; continue; }
    out += c;
  }
  return out;
}

// ── 配置文件加载 ───────────────────────────────────────────────

const CONFIG_CANDIDATES = ['ailycode.config.json', 'ailycode.config.js'];

function readConfigFile(p) {
  if (p.endsWith('.js')) {
    const mod = require(p);
    const data = typeof mod === 'function' ? mod() : mod;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`配置文件必须导出对象（或返回对象的函数）: ${p}`);
    }
    return data;
  }
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf-8');
  } catch (e) {
    throw new Error(`配置文件读取失败: ${p} — ${e.message}`);
  }
  let data;
  try {
    data = JSON.parse(stripJsonComments(raw));
  } catch (e) {
    throw new Error(`配置文件 JSON 解析失败: ${p} — ${e.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error(`配置文件顶层必须是对象: ${p}`);
  }
  return data;
}

function locateConfigFile() {
  const explicit = process.env.AILYCODE_CONFIG;
  if (explicit) {
    const p = path.resolve(explicit);
    if (!fs.existsSync(p)) {
      throw new Error(`AILYCODE_CONFIG 指定的配置文件不存在: ${p}`);
    }
    return p;
  }
  for (const name of CONFIG_CANDIDATES) {
    const p = path.resolve(process.cwd(), name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// ── 合并：以 DEFAULTS 为 schema，未声明的键记入 warnings ────────

function mergeSection(base, override, prefix) {
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    const full = `${prefix}${k}`;
    if (!(k in base)) {
      warnings.push(`配置文件存在未知键 ${full}，已忽略`);
      continue;
    }
    const isPlain = (x) => x && typeof x === 'object' && !Array.isArray(x);
    if (isPlain(base[k]) && isPlain(v)) out[k] = mergeSection(base[k], v, `${full}.`);
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

// ── 环境变量覆盖（保留 v2.x 旧变量名，新增细粒度变量）──────────

function envInt(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) {
    warnings.push(`环境变量 ${name}="${raw}" 不是合法整数，已忽略`);
    return undefined;
  }
  return n;
}

/**
 * 整数或 null：'null'/'none'（不区分大小写）→ null；纯数字 → 数字；
 * 未设置/空 → undefined（不覆盖）；其它 → 警告并忽略
 */
function envIntOrNull(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  if (['null', 'none'].includes(raw.toLowerCase())) return null;
  const n = parseInt(raw, 10);
  if (Number.isNaN(n)) {
    warnings.push(`环境变量 ${name}="${raw}" 不是合法整数或 null，已忽略`);
    return undefined;
  }
  return n;
}

function envBool(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  if (['true', '1', 'yes', 'on'].includes(raw.toLowerCase())) return true;
  if (['false', '0', 'no', 'off'].includes(raw.toLowerCase())) return false;
  warnings.push(`环境变量 ${name}="${raw}" 不是合法布尔值，已忽略`);
  return undefined;
}

function envStr(name) {
  const raw = process.env[name];
  return raw === undefined || raw === '' ? undefined : raw;
}

function applyEnv(cfg) {
  const set = (obj, key, v) => { if (v !== undefined) obj[key] = v; };

  set(cfg.server, 'host', envStr('AILYCODE_HOST'));
  set(cfg.server, 'port', envInt('AILYCODE_PORT'));
  // 旧变量 AILYCODE_DISABLE_AUTH 先应用，再让新变量 AILYCODE_AUTH_MODE 覆盖
  if (envBool('AILYCODE_DISABLE_AUTH') === true) cfg.auth.mode = 'none';
  set(cfg.auth, 'mode', envStr('AILYCODE_AUTH_MODE'));
  set(cfg.auth, 'pin', envStr('AILYCODE_PIN'));
  set(cfg.auth, 'userHeader', envStr('AILYCODE_USER_HEADER'));
  set(cfg.auth, 'emailHeader', envStr('AILYCODE_EMAIL_HEADER'));
  set(cfg.auth, 'userQueryParam', envStr('AILYCODE_USER_QUERY_PARAM'));
  set(cfg.auth, 'multiUser', envBool('AILYCODE_MULTI_USER'));
  set(cfg.auth, 'maxUsers', envInt('AILYCODE_MAX_USERS'));

  set(cfg.log, 'level', envStr('AILYCODE_LOG_LEVEL'));
  set(cfg.log, 'format', envStr('AILYCODE_LOG_FORMAT'));
  set(cfg.log, 'file', envStr('AILYCODE_LOG_FILE'));
  set(cfg.log, 'color', envBool('AILYCODE_LOG_COLOR'));

  if (envBool('AILYCODE_DEBUG') === true) {
    cfg.debug.enabled = true;
    cfg.debug.capturePort = cfg.server.port + 1;
  }

  set(cfg.compatibility, 'errorMode', envStr('AILYCODE_ERROR_MODE'));

  set(cfg.concurrency, 'maxConcurrentTools', envInt('AILYCODE_MAX_CONCURRENT_TOOLS'));
  set(cfg.concurrency, 'maxConcurrentBash', envInt('AILYCODE_MAX_CONCURRENT_BASH'));
  set(cfg.concurrency, 'queueTimeoutMs', envInt('AILYCODE_QUEUE_TIMEOUT_MS'));

  set(cfg.security, 'absolutePath', envStr('AILYCODE_ABSOLUTE_PATH'));
  set(cfg.security, 'sensitiveFile', envStr('AILYCODE_SENSITIVE_FILE'));
  set(cfg.security, 'webfetch', envStr('AILYCODE_WEBFETCH'));
  set(cfg.security, 'nonInteractive', envStr('AILYCODE_NON_INTERACTIVE'));
  set(cfg.security, 'confirmTimeoutMs', envInt('AILYCODE_CONFIRM_TIMEOUT_MS'));
  set(cfg.security, 'questionTimeoutMs', envIntOrNull('AILYCODE_QUESTION_TIMEOUT_MS'));
  set(cfg.security, 'searchSkipSensitive', envBool('AILYCODE_SEARCH_SKIP_SENSITIVE'));

  set(cfg.tools, 'pwd', envStr('AILYCODE_PWD'));
  set(cfg.tools, 'bashTimeoutMs', envInt('AILYCODE_BASH_TIMEOUT_MS'));
  set(cfg.tools, 'searchTimeoutMs', envInt('AILYCODE_SEARCH_TIMEOUT_MS'));

  // NO_COLOR 通用约定：存在即关闭颜色
  if (process.env.NO_COLOR !== undefined) cfg.log.color = false;

  return cfg;
}

// ── 校验：非法值直接抛错，不静默回落 ──────────────────────────

const posInt = (v) => Number.isInteger(v) && v > 0;
const nonNegInt = (v) => Number.isInteger(v) && v >= 0;
const posIntOrNull = (v) => v === null || posInt(v);
const nullOrStr = (v) => v === null || (typeof v === 'string' && v.length > 0);

const CHECKS = [
  ['server.host', (v) => typeof v === 'string' && v.length > 0, '非空字符串'],
  ['server.port', (v) => Number.isInteger(v) && v > 0 && v < 65536, '1-65535 的整数'],
  ['server.maxBodyBytes', posInt, '正整数'],
  ['auth.mode', (v) => AUTH_MODES.includes(v), AUTH_MODES.join(' / ')],
  ['auth.pin', (v) => v === null || (typeof v === 'string' && v.length >= 8), 'null 或长度 ≥8 的字符串'],
  ['auth.userHeader', (v) => typeof v === 'string' && v.length > 0, '非空字符串'],
  ['auth.emailHeader', (v) => v === null || typeof v === 'string', 'null 或字符串'],
  ['auth.userQueryParam', nullOrStr, 'null 或非空字符串'],
  ['auth.multiUser', (v) => typeof v === 'boolean', 'true / false'],
  ['auth.maxUsers', posInt, '正整数'],
  ['log.level', (v) => LOG_LEVELS.includes(v), LOG_LEVELS.join(' / ')],
  ['log.format', (v) => LOG_FORMATS.includes(v), LOG_FORMATS.join(' / ')],
  ['log.file', nullOrStr, 'null 或文件路径'],
  ['log.color', (v) => typeof v === 'boolean', 'true / false'],
  ['log.maxFieldLength', (v) => Number.isInteger(v) && v >= 20, '≥20 的整数'],
  ['concurrency.maxConcurrentTools', posInt, '正整数'],
  ['concurrency.maxConcurrentBash', posInt, '正整数'],
  ['concurrency.queueTimeoutMs', nonNegInt, '≥0 的整数'],
  ['security.absolutePath', (v) => GUARD_POLICIES.includes(v), GUARD_POLICIES.join(' / ')],
  ['security.sensitiveFile', (v) => GUARD_POLICIES.includes(v), GUARD_POLICIES.join(' / ')],
  ['security.webfetch', (v) => GUARD_POLICIES.includes(v), GUARD_POLICIES.join(' / ')],
  ['security.nonInteractive', (v) => FALLBACK_POLICIES.includes(v), FALLBACK_POLICIES.join(' / ')],
  ['security.confirmTimeoutMs', posInt, '正整数'],
  ['security.questionTimeoutMs', posIntOrNull, 'null 或正整数'],
  ['security.searchSkipSensitive', (v) => typeof v === 'boolean', 'true / false'],
  ['compatibility.errorMode', (v) => COMPATIBILITY_MODES.includes(v), COMPATIBILITY_MODES.join(' / ')],
  ['tools.pwd', nullOrStr, 'null 或目录路径'],
  ['tools.bashTimeoutMs', posInt, '正整数'],
  ['tools.bashMaxTimeoutMs', posInt, '正整数'],
  ['tools.bashMaxOutput', posInt, '正整数'],
  ['tools.fileMaxSize', posInt, '正整数'],
  ['tools.listMaxEntries', posInt, '正整数'],
  ['tools.searchMaxFiles', posInt, '正整数'],
  ['tools.searchMaxDepth', posInt, '正整数'],
  ['tools.searchConcurrency', posInt, '正整数'],
  ['tools.searchTimeoutMs', nonNegInt, '≥0 的整数'],
  ['tools.globMaxResults', posInt, '正整数'],
  ['tools.webfetchTimeoutMs', posInt, '正整数'],
  ['tools.webfetchMaxTimeoutMs', posInt, '正整数'],
  ['tools.webfetchMaxBytes', posInt, '正整数'],
];

function validate(cfg) {
  const errors = [];
  for (const [key, ok, expect] of CHECKS) {
    const [section, field] = key.split('.');
    const value = cfg[section][field];
    if (!ok(value)) errors.push(`${key} 期望 ${expect}，实际 ${JSON.stringify(value)}`);
  }

  if (cfg.auth.mode !== 'none' && !cfg.auth.userHeader && !cfg.auth.userQueryParam) {
    errors.push(`auth.mode="${cfg.auth.mode}" 需要身份来源，但 auth.userHeader 与 auth.userQueryParam 均为空`);
  }
  if (cfg.concurrency.maxConcurrentBash > cfg.concurrency.maxConcurrentTools) {
    warnings.push(
      `concurrency.maxConcurrentBash(${cfg.concurrency.maxConcurrentBash}) ` +
      `大于 maxConcurrentTools(${cfg.concurrency.maxConcurrentTools})，实际生效上限取后者`
    );
  }
  if (errors.length) {
    throw new Error('配置校验失败:\n  - ' + errors.join('\n  - '));
  }
}

// ── 组装 ───────────────────────────────────────────────────────

const configFile = locateConfigFile();
const fileData = configFile ? readConfigFile(configFile) : {};

let cfg = mergeSection(DEFAULTS, fileData, '');
cfg = applyEnv(cfg);

// 请求头统一小写：Node 的 req.headers 键始终是小写
cfg.auth.userHeader = String(cfg.auth.userHeader || '').toLowerCase();
if (cfg.auth.emailHeader) cfg.auth.emailHeader = String(cfg.auth.emailHeader).toLowerCase();

validate(cfg);

module.exports = {
  VERSION,
  configFile,          // 实际加载的配置文件路径，null = 未使用配置文件
  warnings,            // 由 server.js 启动时统一打出
  server: cfg.server,
  auth: cfg.auth,
  log: cfg.log,
  concurrency: cfg.concurrency,
  security: cfg.security,
  tools: cfg.tools,
  debug: cfg.debug,
  compatibility: cfg.compatibility,
  AUTH_MODES,
  LOG_LEVELS,
  LOG_FORMATS,
  GUARD_POLICIES,
};
