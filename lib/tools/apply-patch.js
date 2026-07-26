'use strict';
/**
 * local_apply_patch — 应用 patch，支持两种格式（按内容自动识别）
 *
 *   结构化多文件（与 OpenCode / OpenAI apply_patch 互通）：
 *     以 `*** Begin Patch` 开头，可在一次调用里 新增 / 修改 / 删除 / 重命名 多个文件
 *   传统 unified diff（v2.x 兼容）：
 *     需同时传 path，只作用于单个文件
 *
 * 多文件模式采用两阶段提交：先把所有操作在内存中算完并校验，全部通过后才落盘。
 * 否则中途某个文件失败会留下改了一半的工作区——比完全不改更糟。
 */

const fsp = require('fs/promises');
const path = require('path');

const log = require('../logger');
const { resolveInPwd } = require('../security/pwd');
const {
  detectFormat,
  parseStructuredPatch,
  applyStructuredHunks,
  parseUnifiedDiff,
  applyUnifiedHunks,
} = require('./patch-format');

async function readIfExists(p) {
  try {
    return await fsp.readFile(p, 'utf-8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// ── 结构化多文件 ───────────────────────────────────────────────

async function applyStructured(patchContent) {
  const ops = parseStructuredPatch(patchContent);

  // 阶段一：全部算完并校验，任何一步失败都不落盘
  const planned = [];
  for (const op of ops) {
    const resolved = resolveInPwd(op.path);

    if (op.op === 'add') {
      const existing = await readIfExists(resolved);
      if (existing !== null) {
        throw new Error(`Add File 目标已存在: ${op.path}（如需覆盖请用 Update File 或 local_file_write）`);
      }
      planned.push({ kind: 'write', path: op.path, target: resolved, content: op.content });
      continue;
    }

    if (op.op === 'delete') {
      const existing = await readIfExists(resolved);
      if (existing === null) {
        throw new Error(`Delete File 目标不存在: ${op.path}`);
      }
      planned.push({ kind: 'delete', path: op.path, target: resolved });
      continue;
    }

    // update（可含 Move to）
    const original = await readIfExists(resolved);
    if (original === null) {
      throw new Error(`Update File 目标不存在: ${op.path}`);
    }
    const updated = applyStructuredHunks(original, op.hunks, op.path);

    if (op.moveTo) {
      const movedTo = resolveInPwd(op.moveTo);
      const clash = await readIfExists(movedTo);
      if (clash !== null && movedTo !== resolved) {
        throw new Error(`Move to 目标已存在: ${op.moveTo}`);
      }
      planned.push({ kind: 'write', path: op.moveTo, target: movedTo, content: updated });
      if (movedTo !== resolved) {
        planned.push({ kind: 'delete', path: op.path, target: resolved });
      }
    } else {
      planned.push({ kind: 'write', path: op.path, target: resolved, content: updated });
    }
  }

  // 阶段二：落盘
  const changed = [];
  for (const step of planned) {
    if (step.kind === 'write') {
      await fsp.mkdir(path.dirname(step.target), { recursive: true });
      await fsp.writeFile(step.target, step.content, 'utf-8');
      changed.push({ path: step.path, action: 'written' });
    } else {
      await fsp.rm(step.target, { force: true });
      changed.push({ path: step.path, action: 'deleted' });
    }
  }

  return {
    applied: true,
    format: 'structured',
    operations: ops.map((o) => ({
      op: o.op,
      path: o.path,
      ...(o.moveTo ? { moveTo: o.moveTo } : {}),
    })),
    changed,
    fileCount: new Set(changed.map((c) => c.path)).size,
    exitCode: 0,
  };
}

// ── 传统 unified diff ──────────────────────────────────────────

async function applyUnified(targetPath, patchContent) {
  if (!targetPath) {
    throw new Error('unified diff 格式需要 path 参数指明目标文件（多文件请改用 *** Begin Patch 格式）');
  }
  const resolved = resolveInPwd(targetPath);
  const original = await readIfExists(resolved);

  const hunks = parseUnifiedDiff(patchContent);
  if (hunks.length === 0) {
    if (original === null) throw new Error('patch 内容无法解析（无 @@ hunk 头）');
    return { applied: false, format: 'unified', stderr: 'patch 内容无法解析（无 @@ hunk 头）', exitCode: 1 };
  }

  // 目标不存在时，只有纯新增的 patch 才能据此创建文件
  if (original === null) {
    if (hunks.some((h) => h.lines.some((l) => l.type === 'context' || l.type === 'remove'))) {
      throw new Error(`目标文件不存在: ${resolved}`);
    }
    const created = hunks
      .flatMap((h) => h.lines.filter((l) => l.type === 'add').map((l) => l.content))
      .join('\n') + '\n';
    await fsp.mkdir(path.dirname(resolved), { recursive: true });
    await fsp.writeFile(resolved, created, 'utf-8');
    return { applied: true, format: 'unified', created: true, path: targetPath, exitCode: 0 };
  }

  try {
    const updated = applyUnifiedHunks(original, hunks);
    await fsp.writeFile(resolved, updated, 'utf-8');
    return { applied: true, format: 'unified', path: targetPath, hunks: hunks.length, exitCode: 0 };
  } catch (e) {
    return { applied: false, format: 'unified', stderr: e.message, exitCode: 1 };
  }
}

// ── 入口 ───────────────────────────────────────────────────────

async function toolApplyPatch(args) {
  const patchContent = args.patch;
  if (!patchContent || typeof patchContent !== 'string') {
    throw new Error('local_apply_patch 需要 patch 参数');
  }

  const format = detectFormat(patchContent);
  const started = Date.now();
  const result = format === 'structured'
    ? await applyStructured(patchContent)
    : await applyUnified(args.path, patchContent);

  log.debug('tool_detail', {
    tool: 'local_apply_patch',
    format,
    applied: result.applied,
    files: result.fileCount ?? 1,
    durationMs: Date.now() - started,
  });
  return result;
}

module.exports = toolApplyPatch;
