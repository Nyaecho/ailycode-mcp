'use strict';
/**
 * local_glob — 按 glob 模式查找文件，按修改时间倒序返回
 *
 * 与 local_search_files 的分工：glob 只看路径不读内容，用于「有哪些文件」；
 * search_files 读内容做正则匹配，用于「哪些文件里有这个」。找文件时用 glob 快得多。
 *
 * 默认跳过 node_modules / .git / dist 等目录；但若模式里显式提到了某个被跳过的
 * 目录名（如 `node_modules/**\/*.json`），就不再跳过它——用户明确要找那里的东西。
 */

const fsp = require('fs/promises');
const path = require('path');

const config = require('../config');
const log = require('../logger');
const { resolveDirInPwd, PWD } = require('../security/pwd');
const { makeMatcher, normalize } = require('../util/glob');
const { mapLimit, yieldToEventLoop } = require('../util/concurrency');

const DEFAULT_SKIP = ['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '.cache'];
const STAT_CONCURRENCY = 16;

async function toolGlob(args, context = {}) {
  const pattern = args.pattern;
  if (!pattern || typeof pattern !== 'string') {
    throw new Error('local_glob 需要 pattern 参数');
  }

  const root = resolveDirInPwd(args.path || '.');
  try {
    const st = await fsp.stat(root);
    if (!st.isDirectory()) throw new Error(`路径不是目录: ${root}`);
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`目录不存在: ${root}`);
    throw e;
  }

  const limit = Math.max(1, parseInt(args.limit, 10) || config.tools.globMaxResults);
  const matches = makeMatcher(pattern);

  // 模式里显式提到的目录不再跳过
  const normPattern = normalize(pattern);
  const skip = new Set(DEFAULT_SKIP.filter((d) => !normPattern.includes(d)));

  const started = Date.now();
  const budget = config.tools.searchTimeoutMs;
  const deadline = budget > 0 ? started + budget : Infinity;

  const found = [];
  const stack = [{ dir: root, depth: 0 }];
  let scannedDirs = 0;
  let timedOut = false;

  while (stack.length) {
    if (found.length >= config.tools.searchMaxFiles) break;
    if (Date.now() > deadline) { timedOut = true; break; }

    const { dir, depth } = stack.pop();
    if (depth > config.tools.searchMaxDepth) continue;

    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;   // 权限不足等，跳过该目录
    }

    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skip.has(entry.name)) continue;
        stack.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        const rel = normalize(path.relative(root, full));
        if (matches(rel, entry.name)) found.push({ full, rel });
      }
    }

    if (++scannedDirs % 64 === 0) await yieldToEventLoop();
  }

  // 取 mtime 用于排序；取不到的沉到最后
  const stated = await mapLimit(found, STAT_CONCURRENCY, async (f) => {
    try {
      const st = await fsp.stat(f.full);
      return { ...f, mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return { ...f, mtimeMs: 0, size: null };
    }
  });

  stated.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const truncated = stated.length > limit;
  const page = stated.slice(0, limit);

  log.debug('tool_detail', {
    tool: 'local_glob',
    pattern,
    root,
    matched: stated.length,
    returned: page.length,
    timedOut,
    durationMs: Date.now() - started,
  });

  const result = {
    files: page.map((f) => ({
      path: f.rel,
      size: f.size,
      mtime: f.mtimeMs ? new Date(f.mtimeMs).toISOString() : null,
    })),
    count: page.length,
    matchCount: stated.length,
    searchedFrom: path.relative(PWD, root) || '.',
    truncated,
    durationMs: Date.now() - started,
  };
  if (timedOut) {
    result.timedOut = true;
    result.note = '遍历超出时间预算，结果可能不完整';
  }
  return result;
}

module.exports = toolGlob;
