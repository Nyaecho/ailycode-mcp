'use strict';
/**
 * local_diff — 文件内容差异对比
 *
 * 使用 `diff` npm 包（createTwoFilesPatch + diffLines），输出 unified diff 文本
 *   - 两文件相同：diff = ''（即使 createTwoFilesPatch 总会输出 header）
 *   - 两文件不同：diff = 完整 unified diff（含 --- / +++ / @@ 头）
 */

const fsp = require('fs/promises');
const { createTwoFilesPatch, diffLines } = require('diff');

const config = require('../config');
const log = require('../logger');
const { resolveExistingInPwd } = require('../security/pwd');

async function toolDiff(args) {
  const pathA = args.path_a;
  const pathB = args.path_b;
  if (!pathA || !pathB) throw new Error('local_diff 需要 path_a 和 path_b 参数');

  const [resolvedA, resolvedB] = await Promise.all([
    resolveExistingInPwd(pathA),
    resolveExistingInPwd(pathB),
  ]);

  const [a, b] = await Promise.all([
    fsp.readFile(resolvedA, 'utf-8'),
    fsp.readFile(resolvedB, 'utf-8'),
  ]);

  if (a.length > config.tools.fileMaxSize || b.length > config.tools.fileMaxSize) {
    throw new Error(`文件过大，超过 ${config.tools.fileMaxSize} 字节上限`);
  }

  const lineChanges = diffLines(a, b);
  const identical = lineChanges.length === 1 && !lineChanges[0].added && !lineChanges[0].removed;
  const patch = identical ? '' : createTwoFilesPatch(resolvedA, resolvedB, a, b, '', '');

  log.debug('tool_detail', { tool: 'local_diff', pathA: resolvedA, pathB: resolvedB, identical });
  return { diff: patch, identical, exitCode: identical ? 0 : 1 };
}

module.exports = toolDiff;
