'use strict';
/**
 * 文件读写工具集（全异步 I/O，不阻塞事件循环）
 *
 * - local_file_read:   按 offset（0-indexed 起始行）+ limit（行数，-1 全部）读取 + 敏感文件检测
 * - local_file_write:  写入文件（覆盖或新建，自动 mkdir -p）
 * - local_file_edit:   精确字符串替换（默认只替换一处）
 */

const fsp = require('fs/promises');
const path = require('path');

const config = require('../config');
const log = require('../logger');
const { resolveInPwd, resolveExistingInPwd } = require('../security/pwd');
const { isSensitivePath } = require('../security/sensitive');

/** 未指定 limit 时的默认读取行数 */
const DEFAULT_READ_LIMIT = 1000;

async function toolFileRead(args) {
  const filePath = args.path;
  if (!filePath) throw new Error('local_file_read 需要 path 参数');

  const resolved = await resolveExistingInPwd(filePath);

  const stat = await fsp.stat(resolved);
  if (!stat.isFile()) {
    throw new Error(`路径不是文件: ${resolved}`);
  }
  if (stat.size > config.tools.fileMaxSize) {
    throw new Error(`文件过大 (${stat.size} > ${config.tools.fileMaxSize}): ${resolved}`);
  }

  const encoding = args.encoding || 'utf-8';
  const offset = Math.max(0, parseInt(args.offset, 10) || 0);
  const parsedLimit = parseInt(args.limit, 10);
  const limit = Number.isNaN(parsedLimit) ? DEFAULT_READ_LIMIT : parsedLimit;

  const lines = (await fsp.readFile(resolved, encoding)).split('\n');
  const totalLines = lines.length;
  const end = limit < 0 ? totalLines : offset + limit;
  const content = lines.slice(offset, end).join('\n');
  const linesReturned = Math.max(0, Math.min(end, totalLines) - offset);

  const sensitive = isSensitivePath(resolved);
  log.debug('tool_detail', {
    tool: 'local_file_read',
    path: resolved,
    sensitive: !!sensitive,
    totalLines,
    linesReturned,
    size: stat.size,
  });

  const result = {
    content,
    totalLines,
    offset,
    linesReturned,
    truncated: offset > 0 || end < totalLines,
    size: stat.size,
  };
  if (sensitive) {
    result.sensitive = true;
    result.sensitivePatterns = sensitive;
  }
  return result;
}

async function toolFileWrite(args) {
  const filePath = args.path;
  if (!filePath) throw new Error('local_file_write 需要 path 参数');
  const content = args.content;
  if (content === undefined || content === null) {
    throw new Error('local_file_write 需要 content 参数');
  }

  const resolved = resolveInPwd(filePath);
  await fsp.mkdir(path.dirname(resolved), { recursive: true });

  const encoding = args.encoding || 'utf-8';
  await fsp.writeFile(resolved, content, encoding);
  const stat = await fsp.stat(resolved);

  log.debug('tool_detail', { tool: 'local_file_write', path: resolved, size: stat.size });
  return { written: true, path: resolved, size: stat.size };
}

async function toolFileEdit(args) {
  const filePath = args.path;
  if (!filePath) throw new Error('local_file_edit 需要 path 参数');
  const oldStr = args.old_string;
  const newStr = args.new_string;
  if (oldStr === undefined || newStr === undefined) {
    throw new Error('local_file_edit 需要 old_string 和 new_string 参数');
  }

  const resolved = await resolveExistingInPwd(filePath);
  const stat = await fsp.stat(resolved);
  if (stat.size > config.tools.fileMaxSize) {
    throw new Error(`文件过大 (${stat.size} > ${config.tools.fileMaxSize}): ${resolved}`);
  }

  const replaceAll = args.replace_all === true;
  let content = await fsp.readFile(resolved, 'utf-8');
  const count = content.split(oldStr).length - 1;

  if (count === 0) {
    throw new Error(`未找到匹配文本: "${oldStr.slice(0, 80)}"`);
  }
  if (!replaceAll && count > 1) {
    throw new Error(`匹配到 ${count} 处，请提供更完整的上下文使其唯一。old_string: "${oldStr.slice(0, 80)}"`);
  }

  content = replaceAll ? content.split(oldStr).join(newStr) : content.replace(oldStr, newStr);
  await fsp.writeFile(resolved, content, 'utf-8');

  log.debug('tool_detail', {
    tool: 'local_file_edit',
    path: resolved,
    replaceAll,
    replacements: replaceAll ? count : 1,
  });
  return { edited: true, path: resolved, replacements: replaceAll ? count : 1 };
}

module.exports = { toolFileRead, toolFileWrite, toolFileEdit };
