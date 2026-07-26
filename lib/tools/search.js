'use strict';
/**
 * local_search_files — 搜索文件内容（全异步 + 有界并发 + 时间预算）
 *
 * v2.3.0 之前是全同步实现：readdirSync 递归 + 逐文件 readFileSync + 逐行正则。
 * 一次大目录搜索会把事件循环独占数秒，期间 SSE 服务无法响应任何其他请求。
 *
 * 现在：
 *   - 目录遍历与文件读取均走 fs/promises
 *   - 文件读取按 searchConcurrency 并发，避免一次打开上万个 fd
 *   - 每批处理后 yield 一次事件循环，保证服务在长搜索期间仍可响应
 *   - searchTimeoutMs 时间预算，超时返回已有结果并标记 timedOut，而非无限跑下去
 */

const fsp = require('fs/promises');
const path = require('path');

const config = require('../config');
const log = require('../logger');
const { resolveInPwd } = require('../security/pwd');
const { isSensitivePath } = require('../security/sensitive');
const { mapLimit, yieldToEventLoop } = require('../util/concurrency');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage']);
const MAX_FILE_SIZE = 10 * 1024 * 1024;

/**
 * 简单 glob → 正则转换
 * 支持：*（除/外任意字符）/ ?（单字符）/ {a,b,c}（多选一）
 */
function globToRegex(glob) {
  let re = '';
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === '*') { re += '[^/]*'; i++; }
    else if (c === '?') { re += '[^/]'; i++; }
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end === -1) { re += '\\{'; i++; continue; }
      const opts = glob.slice(i + 1, end).split(',');
      re += '(?:' + opts.map(o => o.replace(/[.+^$|\\()[\]]/g, '\\$&')).join('|') + ')';
      i = end + 1;
    } else if ('.+^$|\\()[]'.includes(c)) {
      re += '\\' + c;
      i++;
    } else {
      re += c;
      i++;
    }
  }
  return new RegExp('^' + re + '$');
}

/**
 * 异步递归收集候选文件；受 maxFiles / maxDepth / deadline 三重约束
 *
 * 敏感文件默认跳过：搜索结果会带出命中行的原文，逐个弹终端确认既不现实、
 * 又等于把审查变成噪音；直接排除并如实报告跳过数量更可控。
 */
async function collectFiles(root, includeRe, deadline) {
  const files = [];
  const stack = [{ dir: root, depth: 0 }];
  let scannedDirs = 0;
  let skippedSensitive = 0;

  while (stack.length) {
    if (files.length >= config.tools.searchMaxFiles) break;
    if (Date.now() > deadline) return { files, skippedSensitive, timedOut: true };

    const { dir, depth } = stack.pop();
    if (depth > config.tools.searchMaxDepth) continue;

    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;   // 权限不足等，跳过该目录
    }

    for (const entry of entries) {
      if (files.length >= config.tools.searchMaxFiles) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile() && includeRe.test(entry.name)) {
        if (config.security.searchSkipSensitive && isSensitivePath(full)) {
          skippedSensitive++;
          continue;
        }
        files.push(full);
      }
    }

    // 每扫 64 个目录让出一次，避免深目录树独占事件循环
    if (++scannedDirs % 64 === 0) await yieldToEventLoop();
  }
  return { files, skippedSensitive, timedOut: false };
}

/** 扫描单个文件，返回命中的行 */
async function scanFile(file, re) {
  let stat;
  try { stat = await fsp.stat(file); } catch { return []; }
  if (stat.size > MAX_FILE_SIZE) return [];

  let content;
  try { content = await fsp.readFile(file, 'utf-8'); } catch { return []; }

  const hits = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) hits.push({ file, line: i + 1, content: lines[i] });
  }
  return hits;
}

async function toolSearchFiles(args) {
  const pattern = args.pattern;
  if (!pattern) throw new Error('local_search_files 需要 pattern 参数');

  const resolved = resolveInPwd(args.path || '.');
  try {
    const stat = await fsp.stat(resolved);
    if (!stat.isDirectory()) throw new Error(`路径不是目录: ${resolved}`);
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`目录不存在: ${resolved}`);
    throw e;
  }

  const includeGlob = args.include || '*';
  const maxResults = args.maxResults || 100;

  let re;
  try {
    re = new RegExp(pattern);
  } catch (e) {
    throw new Error(`pattern 不是合法正则: ${e.message}`);
  }
  const includeRe = globToRegex(includeGlob);

  const started = Date.now();
  const budget = config.tools.searchTimeoutMs;
  const deadline = budget > 0 ? started + budget : Infinity;

  const walk = await collectFiles(resolved, includeRe, deadline);
  let timedOut = walk.timedOut;

  const allMatches = [];
  const batchSize = config.tools.searchConcurrency * 8;
  for (let i = 0; i < walk.files.length; i += batchSize) {
    if (Date.now() > deadline) { timedOut = true; break; }
    const batch = walk.files.slice(i, i + batchSize);
    const hitLists = await mapLimit(batch, config.tools.searchConcurrency, (f) => scanFile(f, re));
    for (const hits of hitLists) allMatches.push(...hits);
    await yieldToEventLoop();
  }

  const results = allMatches.slice(0, maxResults);
  const durationMs = Date.now() - started;

  log.debug('tool_detail', {
    tool: 'local_search_files',
    pattern,
    dir: resolved,
    include: includeGlob,
    filesScanned: walk.files.length,
    matchCount: allMatches.length,
    skippedSensitive: walk.skippedSensitive,
    timedOut,
    durationMs,
  });

  const result = {
    results,
    matchCount: allMatches.length,
    filesScanned: walk.files.length,
    truncated: allMatches.length > maxResults,
    timedOut,
    durationMs,
  };
  if (walk.skippedSensitive > 0) {
    result.skippedSensitive = walk.skippedSensitive;
    result.note = `已跳过 ${walk.skippedSensitive} 个敏感文件（.env / 密钥等）；` +
                  `如需检索请用 local_file_read 单独读取并在终端确认`;
  }
  return result;
}

module.exports = toolSearchFiles;
