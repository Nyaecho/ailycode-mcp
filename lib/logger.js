'use strict';
/**
 * 结构化分级日志
 *
 * 级别：error < warn < info < debug < trace（config.log.level 之下的全部丢弃）
 * 格式：
 *   pretty — 2026-07-26T09:32:05.019Z INFO  tool_ok  tool=local_bash duration=29ms
 *   json   — {"ts":"...","level":"info","event":"tool_ok","tool":"local_bash",...}
 * 出口：stderr（始终）+ config.log.file（可选，永不带颜色）
 *
 * 约定：
 *   - 第一个参数是稳定的事件名（snake_case），便于日志检索按事件聚合
 *   - 第二个参数是结构化字段对象，不要把变量拼进事件名
 *   - pin / token / password 等字段名自动脱敏；Error 值自动拆成 message + stack
 */

const fs = require('fs');
const path = require('path');

const config = require('./config');

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3, trace: 4 };
const COLORS = {
  error: '\x1b[31m',
  warn: '\x1b[33m',
  info: '\x1b[36m',
  debug: '\x1b[90m',
  trace: '\x1b[90m',
};
const DIM = '\x1b[90m';
const RESET = '\x1b[0m';

const REDACT_KEY = /^(pin|password|passwd|secret|token|apikey|api_key|authorization|cookie)$/i;
const REDACTED = '***';

const threshold = LEVELS[config.log.level];
const useColor = config.log.color && process.stderr.isTTY === true;
const maxFieldLength = config.log.maxFieldLength;

// TUI 激活时 TUI 独占整个终端屏幕，工程日志改走文件（若配置），不再写 stderr，
// 否则裸行会把双面板渲染冲垮。由 server.js 在 TUI 启动成功后调用关闭。
let stderrEnabled = true;
function setStderrEnabled(v) {
  stderrEnabled = v;
}
function isStderrEnabled() {
  return stderrEnabled;
}

// ── 文件出口（打不开只告警，不影响服务启动）────────────────────

let fileStream = null;
if (config.log.file) {
  const target = path.resolve(config.log.file);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fileStream = fs.createWriteStream(target, { flags: 'a' });
    fileStream.on('error', (e) => {
      fileStream = null;
      process.stderr.write(`[logger] 日志文件写入失败，已回退到仅 stderr: ${e.message}\n`);
    });
  } catch (e) {
    process.stderr.write(`[logger] 无法打开日志文件 ${target}，已回退到仅 stderr: ${e.message}\n`);
  }
}

// ── 字段处理 ───────────────────────────────────────────────────

function normalize(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (REDACT_KEY.test(k)) { out[k] = REDACTED; continue; }
    if (v instanceof Error) {
      out[k] = v.message;
      if (threshold >= LEVELS.debug && v.stack) out[`${k}Stack`] = v.stack;
      continue;
    }
    out[k] = v;
  }
  return out;
}

function clamp(s) {
  return s.length > maxFieldLength ? `${s.slice(0, maxFieldLength)}…<+${s.length - maxFieldLength}>` : s;
}

/** pretty 模式下把单个字段值渲染成 key=value，含空格的字符串加引号 */
function renderValue(v) {
  if (v === null) return 'null';
  if (typeof v === 'string') {
    const s = clamp(v);
    return /[\s"=]/.test(s) ? JSON.stringify(s) : s;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return clamp(JSON.stringify(v));
}

// ── 输出 ───────────────────────────────────────────────────────

function write(level, event, fields) {
  const ts = new Date().toISOString();
  const norm = normalize(fields);

  let plain;
  if (config.log.format === 'json') {
    const payload = { ts, level, event };
    for (const [k, v] of Object.entries(norm)) {
      payload[k] = typeof v === 'string' ? clamp(v) : v;
    }
    plain = JSON.stringify(payload);
  } else {
    const pairs = Object.entries(norm).map(([k, v]) => `${k}=${renderValue(v)}`);
    plain = `${ts} ${level.toUpperCase().padEnd(5)} ${event}${pairs.length ? '  ' + pairs.join(' ') : ''}`;
  }

  if (stderrEnabled) {
    if (useColor && config.log.format !== 'json') {
      const pairs = Object.entries(norm).map(([k, v]) => `${DIM}${k}=${RESET}${renderValue(v)}`);
      const colored = `${DIM}${ts}${RESET} ${COLORS[level]}${level.toUpperCase().padEnd(5)}${RESET} ` +
                      `${event}${pairs.length ? '  ' + pairs.join(' ') : ''}`;
      process.stderr.write(colored + '\n');
    } else {
      process.stderr.write(plain + '\n');
    }
  }

  if (fileStream) fileStream.write(plain + '\n');
}

// ── 对外接口 ───────────────────────────────────────────────────

function makeLogger(base) {
  const emit = (level) => (event, fields) => {
    if (LEVELS[level] > threshold) return;
    write(level, event, base ? { ...base, ...(fields || {}) } : (fields || {}));
  };
  return {
    error: emit('error'),
    warn: emit('warn'),
    info: emit('info'),
    debug: emit('debug'),
    trace: emit('trace'),
    /** 派生带固定字段的子 logger（如绑定 sessionId / reqId） */
    child: (extra) => makeLogger({ ...(base || {}), ...extra }),
    /** 当前级别是否会被输出，用于跳过昂贵的字段计算 */
    enabled: (level) => LEVELS[level] <= threshold,
    level: config.log.level,
  };
}

module.exports = makeLogger(null);

module.exports.setStderrEnabled = setStderrEnabled;
module.exports.isStderrEnabled = isStderrEnabled;