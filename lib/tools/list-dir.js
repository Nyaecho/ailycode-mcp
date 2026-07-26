'use strict';
/**
 * local_list_dir — 列出目录内容（全异步 + 条目上限）
 *
 * v2.3.0：readdirSync/statSync 改为 fs/promises，同层内的 stat 并发执行；
 * 新增 listMaxEntries 上限——此前对 node_modules 之类的目录递归会把事件循环
 * 卡住很久并撑爆内存，现在到达上限即停止并返回 truncated: true。
 */

const fsp = require('fs/promises');
const path = require('path');

const config = require('../config');
const log = require('../logger');
const { resolveDirInPwd } = require('../security/pwd');
const { mapLimit, yieldToEventLoop } = require('../util/concurrency');

const STAT_CONCURRENCY = 16;

async function toolListDir(args) {
  const resolved = resolveDirInPwd(args.path || '.');

  const stat = await fsp.stat(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`路径不是目录: ${resolved}`);
  }

  const recursive = args.recursive === true;
  const maxDepth = args.maxDepth || (recursive ? 10 : 1);
  const maxEntries = config.tools.listMaxEntries;

  let counted = 0;
  let truncated = false;
  let dirsWalked = 0;

  async function walk(dir, depth) {
    if (depth > maxDepth || truncated) return [];

    let items;
    try {
      items = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      return [{ name: '<error>', type: 'error', error: e.message }];
    }

    if (++dirsWalked % 32 === 0) await yieldToEventLoop();

    const entries = await mapLimit(items, STAT_CONCURRENCY, async (item) => {
      if (truncated) return null;
      if (++counted > maxEntries) { truncated = true; return null; }

      const fullPath = path.join(dir, item.name);
      if (item.isDirectory()) {
        return {
          name: item.name,
          type: 'directory',
          children: recursive ? await walk(fullPath, depth + 1) : [],
        };
      }
      const entry = { name: item.name, type: item.isSymbolicLink() ? 'symlink' : 'file' };
      try {
        const s = await fsp.stat(fullPath);
        entry.size = s.size;
        entry.mtime = s.mtime.toISOString();
      } catch {
        // 悬空 symlink 等，保留名字与类型即可
      }
      return entry;
    });

    return entries.filter(Boolean);
  }

  const items = await walk(resolved, 1);

  log.debug('tool_detail', {
    tool: 'local_list_dir',
    path: resolved,
    recursive,
    maxDepth,
    topLevel: items.length,
    totalEntries: counted,
    truncated,
  });

  const result = { path: resolved, items, count: items.length };
  if (recursive) result.totalEntries = Math.min(counted, maxEntries);
  if (truncated) {
    result.truncated = true;
    result.note = `条目数已达上限 ${maxEntries}，结果不完整（可调 tools.listMaxEntries 或缩小 maxDepth）`;
  }
  return result;
}

module.exports = toolListDir;
