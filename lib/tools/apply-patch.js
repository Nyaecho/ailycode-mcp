'use strict';
/**
 * local_apply_patch — 应用 unified diff（自实现解析 + 应用）
 *
 * 解析流程：
 *   1. 拆分 hunks（@@ ... @@ 块）
 *   2. 每个 hunk 解析 oldStart/oldCount + newStart/newCount + 行内容
 *   3. 在目标文件中按 oldStart + context 定位匹配位置
 *   4. 替换：context 保留 / remove 删 / add 增
 *
 * 限制：仅支持 `patch -p0` 模式（路径不做 strip）
 */

const fsp = require('fs/promises');

const log = require('../logger');
const { resolveInPwd } = require('../security/pwd');

/**
 * 解析 unified diff 为 hunks 数组
 * 返回 [{ oldStart, oldCount, newStart, newCount, lines: [...] }, ...]
 * lines 中每项 { type: 'context'|'add'|'remove', content: string }
 *
 * 注意：完全空的行（''）视为 hunk body 结束，不作为 context 行
 */
function parseUnifiedDiff(patchContent) {
  const lines = patchContent.split('\n');
  // 跳过 --- / +++ 头
  let i = 0;
  while (i < lines.length && !lines[i].startsWith('@@')) i++;

  const hunks = [];
  while (i < lines.length) {
    const m = lines[i].match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (!m) break;
    const hunk = {
      oldStart: parseInt(m[1], 10),
      oldCount: m[2] === undefined ? 1 : parseInt(m[2], 10),
      newStart: parseInt(m[3], 10),
      newCount: m[4] === undefined ? 1 : parseInt(m[4], 10),
      lines: [],
    };
    i++;
    while (i < lines.length) {
      const ln = lines[i];
      if (ln.startsWith('@@')) break;
      if (ln === '') { i++; continue; }
      if (ln.startsWith('+')) hunk.lines.push({ type: 'add', content: ln.slice(1) });
      else if (ln.startsWith('-')) hunk.lines.push({ type: 'remove', content: ln.slice(1) });
      else if (ln.startsWith('\\')) { /* "\ No newline" 标记 */ }
      else hunk.lines.push({ type: 'context', content: ln.startsWith(' ') ? ln.slice(1) : ln });
      i++;
    }
    hunks.push(hunk);
  }
  return hunks;
}

/**
 * 应用 hunks 到目标内容，返回新内容；上下文不匹配时抛 Error
 */
function applyHunksToContent(content, hunks) {
  const fileLines = content.split('\n');
  if (fileLines.length > 0 && fileLines[fileLines.length - 1] === '') {
    fileLines.pop();
  }

  const out = [];
  let fileIdx = 0;
  let hunkIdx = 0;
  let curHunk = hunks[hunkIdx];
  let hunkLineIdx = 0;

  while (fileIdx < fileLines.length || curHunk) {
    if (!curHunk) {
      out.push(fileLines[fileIdx++]);
      continue;
    }

    const hunkStart = curHunk.oldStart - 1;
    while (fileIdx < hunkStart) {
      out.push(fileLines[fileIdx++]);
    }

    if (hunkLineIdx >= curHunk.lines.length) {
      hunkIdx++;
      curHunk = hunks[hunkIdx];
      hunkLineIdx = 0;
      continue;
    }

    const hl = curHunk.lines[hunkLineIdx++];
    if (hl.type === 'context' || hl.type === 'remove') {
      if (fileIdx >= fileLines.length) {
        throw new Error(`hunk 上下文不匹配：期望 "${hl.content}"，但已到文件末尾`);
      }
      if (fileLines[fileIdx] !== hl.content) {
        throw new Error(
          `hunk 上下文不匹配：行 ${fileIdx + 1} 期望 "${hl.content}"，` +
          `实际 "${fileLines[fileIdx]}"`
        );
      }
      if (hl.type === 'context') out.push(fileLines[fileIdx]);
      fileIdx++;
    } else if (hl.type === 'add') {
      out.push(hl.content);
    }
  }

  return out.join('\n') + '\n';
}

async function toolApplyPatch(args) {
  const targetPath = args.path;
  const patchContent = args.patch;
  if (!targetPath) throw new Error('local_apply_patch 需要 path 参数');
  if (!patchContent) throw new Error('local_apply_patch 需要 patch 参数');

  const resolved = resolveInPwd(targetPath);

  let originalContent = null;
  try {
    originalContent = await fsp.readFile(resolved, 'utf-8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }

  const hunks = parseUnifiedDiff(patchContent);
  if (hunks.length === 0) {
    if (originalContent === null) throw new Error('patch 内容无法解析（无 @@ hunk 头）');
    return { applied: false, stdout: '', stderr: 'patch 内容无法解析（无 @@ hunk 头）', exitCode: 1 };
  }

  // 目标文件不存在：只有纯新增的 patch 才能据此创建文件
  if (originalContent === null) {
    if (hunks.some((h) => h.lines.some((l) => l.type === 'context' || l.type === 'remove'))) {
      throw new Error(`目标文件不存在: ${resolved}`);
    }
    const created = hunks
      .flatMap((h) => h.lines.filter((l) => l.type === 'add').map((l) => l.content))
      .join('\n') + '\n';
    await fsp.writeFile(resolved, created, 'utf-8');
    log.debug('tool_detail', { tool: 'local_apply_patch', path: resolved, hunks: hunks.length, mode: 'created' });
    return { applied: true, stdout: '', stderr: '', exitCode: 0, created: true };
  }

  try {
    const newContent = applyHunksToContent(originalContent, hunks);
    await fsp.writeFile(resolved, newContent, 'utf-8');
    log.debug('tool_detail', { tool: 'local_apply_patch', path: resolved, hunks: hunks.length, mode: 'applied' });
    return { applied: true, stdout: '', stderr: '', exitCode: 0 };
  } catch (e) {
    return { applied: false, stdout: '', stderr: e.message, exitCode: 1 };
  }
}

module.exports = toolApplyPatch;
