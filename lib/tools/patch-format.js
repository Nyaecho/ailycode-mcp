'use strict';
/**
 * patch 格式解析 — 两种格式共用一处解析，供 apply-patch 工具与 guard 审查复用
 *
 * 1) 结构化多文件 patch（与 OpenCode / OpenAI apply_patch 互通）
 *    *** Begin Patch
 *    *** Add File: path/new.ts
 *    +第一行
 *    *** Update File: path/old.ts
 *    *** Move to: path/renamed.ts
 *    @@ 定位上下文
 *     保留行
 *    -删除行
 *    +新增行
 *    *** Delete File: path/gone.ts
 *    *** End Patch
 *
 *    与 unified diff 的关键差异：@@ 行只给「定位上下文」而没有行号，
 *    因此定位靠在文件中搜索 hunk 的原始行序列，而不是按行号跳转。
 *
 * 2) 传统单文件 unified diff（@@ -a,b +c,d @@），保持 v2.x 兼容
 */

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const RE_ADD = /^\*\*\* Add File:\s*(.+?)\s*$/;
const RE_UPDATE = /^\*\*\* Update File:\s*(.+?)\s*$/;
const RE_DELETE = /^\*\*\* Delete File:\s*(.+?)\s*$/;
const RE_MOVE = /^\*\*\* Move to:\s*(.+?)\s*$/;

/** 判断 patch 文本用的是哪种格式 */
function detectFormat(patch) {
  return String(patch).includes(BEGIN) ? 'structured' : 'unified';
}

// ── 结构化多文件 patch ─────────────────────────────────────────

/**
 * @returns {Array<{op:'add'|'update'|'delete', path:string, moveTo?:string,
 *                  content?:string, hunks?:Array<{anchor:string, lines:Array}>}>}
 */
function parseStructuredPatch(patch) {
  // 按 \r?\n 切分，兼容 CRLF 换行的 patch 文本（避免行内容残留 \r）
  const lines = String(patch).split(/\r?\n/);
  let i = lines.findIndex((l) => l.trim() === BEGIN);
  if (i === -1) throw new Error(`结构化 patch 缺少 "${BEGIN}" 起始标记`);
  i++;

  const ops = [];
  let sawEnd = false;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === END) { sawEnd = true; break; }
    if (line.trim() === '') { i++; continue; }

    let m;
    if ((m = RE_ADD.exec(line))) {
      const op = { op: 'add', path: m[1], content: '' };
      i++;
      const body = [];
      while (i < lines.length && !lines[i].startsWith('*** ')) {
        if (lines[i].startsWith('+')) body.push(lines[i].slice(1));
        else if (lines[i].trim() === '') body.push('');
        else throw new Error(`Add File "${op.path}" 的内容行必须以 + 开头，收到: ${lines[i].slice(0, 60)}`);
        i++;
      }
      op.content = body.length ? body.join('\n') + '\n' : '';
      ops.push(op);
      continue;
    }

    if ((m = RE_DELETE.exec(line))) {
      ops.push({ op: 'delete', path: m[1] });
      i++;
      continue;
    }

    if ((m = RE_UPDATE.exec(line))) {
      const op = { op: 'update', path: m[1], hunks: [] };
      i++;
      const mv = i < lines.length ? RE_MOVE.exec(lines[i]) : null;
      if (mv) { op.moveTo = mv[1]; i++; }

      let cur = null;
      while (i < lines.length && !lines[i].startsWith('*** ')) {
        const ln = lines[i];
        if (ln.startsWith('@@')) {
          cur = { anchor: ln.slice(2).trim(), lines: [] };
          op.hunks.push(cur);
          i++;
          continue;
        }
        if (cur === null) {
          // 允许省略 @@，直接给出变更行
          cur = { anchor: '', lines: [] };
          op.hunks.push(cur);
        }
        if (ln.startsWith('+')) cur.lines.push({ type: 'add', content: ln.slice(1) });
        else if (ln.startsWith('-')) cur.lines.push({ type: 'remove', content: ln.slice(1) });
        else if (ln.startsWith('\\')) { /* "\ No newline" 标记 */ }
        else cur.lines.push({ type: 'context', content: ln.startsWith(' ') ? ln.slice(1) : ln });
        i++;
      }
      if (op.hunks.length === 0) {
        throw new Error(`Update File "${op.path}" 没有任何变更内容`);
      }
      ops.push(op);
      continue;
    }

    throw new Error(`无法识别的 patch 指令: ${line.slice(0, 80)}`);
  }

  if (!sawEnd) throw new Error(`结构化 patch 缺少 "${END}" 结束标记`);
  if (ops.length === 0) throw new Error('结构化 patch 未包含任何文件操作');
  return ops;
}

/**
 * 提取 patch 会触碰的全部路径（供 guard 在执行前逐个审查边界与敏感性）
 * @returns {string[]}
 */
function extractTargets(patch, fallbackPath) {
  if (detectFormat(patch) !== 'structured') {
    return fallbackPath ? [fallbackPath] : [];
  }
  let ops;
  try {
    ops = parseStructuredPatch(patch);
  } catch {
    return [];   // 解析失败留给工具本身报错，审查阶段不重复报
  }
  const out = [];
  for (const op of ops) {
    out.push(op.path);
    if (op.moveTo) out.push(op.moveTo);
  }
  return out;
}

/**
 * 把结构化 hunks 应用到内容上。
 * 定位方式：把 hunk 的 context+remove 行拼成原始块，在文件里搜索它的位置。
 */
function applyStructuredHunks(content, hunks, filePath) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  let fileLines = content.split(/\r?\n/);
  const hadTrailingNewline = /\r?\n$/.test(content);
  if (hadTrailingNewline) fileLines.pop();

  for (const hunk of hunks) {
    const oldBlock = hunk.lines.filter((l) => l.type !== 'add').map((l) => l.content);
    const newBlock = hunk.lines.filter((l) => l.type !== 'remove').map((l) => l.content);

    if (oldBlock.length === 0) {
      throw new Error(`${filePath}: hunk 只有新增行且没有任何上下文，无法定位插入位置`);
    }

    const positions = findAll(fileLines, oldBlock);
    if (positions.length === 0) {
      throw new Error(
        `${filePath}: 未能在文件中定位该 hunk。期望的原始内容:\n` +
        oldBlock.slice(0, 5).map((l) => `  | ${l}`).join('\n') +
        (oldBlock.length > 5 ? `\n  | ...（共 ${oldBlock.length} 行）` : '')
      );
    }

    let at;
    if (positions.length === 1) {
      at = positions[0];
    } else {
      // 多处匹配时用 @@ 锚点消歧：取锚点行之后的第一处
      const anchorIdx = hunk.anchor
        ? fileLines.findIndex((l) => l.includes(hunk.anchor))
        : -1;
      const after = anchorIdx === -1 ? null : positions.find((p) => p >= anchorIdx);
      if (after === undefined || after === null) {
        throw new Error(
          `${filePath}: hunk 在文件中有 ${positions.length} 处匹配` +
          (hunk.anchor ? `，且锚点 "${hunk.anchor}" 无法消歧` : '（缺少 @@ 锚点）') +
          '。请提供更多上下文行，或用 @@ 给出唯一的定位串。'
        );
      }
      at = after;
    }

    fileLines = [...fileLines.slice(0, at), ...newBlock, ...fileLines.slice(at + oldBlock.length)];
  }

  return fileLines.join(eol) + (hadTrailingNewline ? eol : '');
}

/** 在 haystack 中找出 needle 序列出现的全部起始下标 */
function findAll(haystack, needle) {
  const out = [];
  if (needle.length === 0 || needle.length > haystack.length) return out;
  outer:
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    out.push(i);
  }
  return out;
}

// ── 传统 unified diff（单文件，v2.x 兼容）──────────────────────

/**
 * 解析 unified diff 为 hunks 数组
 * 注意：完全空的行（''）视为 hunk body 结束，不作为 context 行
 */
function parseUnifiedDiff(patchContent) {
  const lines = String(patchContent).split(/\r?\n/);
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

/** 按行号 + 上下文校验，把 unified diff 的 hunks 应用到内容上 */
function applyUnifiedHunks(content, hunks) {
  // 与 applyStructuredHunks 一致：探测原文件的换行风格与末尾换行状态，
  // 切分时去掉行尾 \r，输出时按原样还原
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = /\r?\n$/.test(content);
  const fileLines = content.split(/\r?\n/);
  if (hadTrailingNewline && fileLines.length > 0 && fileLines[fileLines.length - 1] === '') {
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
          `hunk 上下文不匹配：行 ${fileIdx + 1} 期望 "${hl.content}"，实际 "${fileLines[fileIdx]}"`
        );
      }
      if (hl.type === 'context') out.push(fileLines[fileIdx]);
      fileIdx++;
    } else if (hl.type === 'add') {
      out.push(hl.content);
    }
  }

  // 按原文件的换行风格拼接，且不擅自添加/删除末尾换行
  return out.join(eol) + (hadTrailingNewline ? eol : '');
}

module.exports = {
  detectFormat,
  parseStructuredPatch,
  applyStructuredHunks,
  extractTargets,
  parseUnifiedDiff,
  applyUnifiedHunks,
};
