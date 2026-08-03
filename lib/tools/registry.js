'use strict';
/**
 * 工具注册表 + 并发闸门
 *
 * 工具命名：全部以 `local_` 前缀，避免与 aily 内置同名工具冲突
 * auth 工具是特殊工具，不在此注册表中，由 server.js 直接处理
 *
 * 并发控制：
 *   - 全局信号量限制同时执行的工具数（concurrency.maxConcurrentTools）
 *   - local_bash 额外受子进程信号量限制（concurrency.maxConcurrentBash）
 *   - 获取顺序固定为「bash 闸门 → 全局闸门」：反过来的话，排队中的 bash 会占着
 *     全局槽位干等，把其他工具饿死
 *   - 排队超时返回明确错误，而不是让调用方无限挂起
 *
 * 边界审查先于并发闸门，等待人工确认的调用不占槽位。
 */

const config = require('../config');
const log = require('../logger');
const { Semaphore } = require('../util/concurrency');
const { guardToolCall } = require('../security/guard');
const tui = require('../tui');
const { truncate, describeTool, describeResult, callerOf } = require('../tui/logfmt');

const { toolFileRead, toolFileWrite, toolFileEdit } = require('./file');
const { toolGitStatus, toolGitDiff } = require('./git');
const { toolTodoWrite, toolTodoRead } = require('./todo');
const { toolAskUser } = require('./question');

const TOOLS = {
  local_bash:              require('./bash'),
  local_file_read:         toolFileRead,
  local_file_write:        toolFileWrite,
  local_file_edit:         toolFileEdit,
  local_list_dir:          require('./list-dir'),
  local_glob:              require('./glob'),
  local_search_files:      require('./search'),
  local_git_status:        toolGitStatus,
  local_git_diff:          toolGitDiff,
  local_diff:              require('./diff'),
  local_apply_patch:       require('./apply-patch'),
  local_webfetch:          require('./webfetch'),
  local_todo_write:        toolTodoWrite,
  local_todo_read:         toolTodoRead,
  local_ask_user:          toolAskUser,
};

const TOOL_NAMES = Object.keys(TOOLS);

/**
 * 不占用并发槽位的工具：它们不消耗机器资源，却可能长时间等待人工输入。
 * 让 local_ask_user 去抢槽位的话，几个待答提问就能把并发额度占满。
 */
const UNGATED = new Set(['local_ask_user', 'local_todo_read', 'local_todo_write']);

const globalGate = new Semaphore(config.concurrency.maxConcurrentTools, '工具并发');
const bashGate = new Semaphore(config.concurrency.maxConcurrentBash, 'bash 子进程');
const QUEUE_TIMEOUT = config.concurrency.queueTimeoutMs;

function isValidToolName(name) {
  return Object.prototype.hasOwnProperty.call(TOOLS, name);
}

/** 执行工具并向 TUI 日志流输出「动作 + 结果」两条人话记录 */
async function runLogged(name, args, context) {
  tui.log(`${callerOf(context)} ${describeTool(name, args)}`, 'info');
  try {
    const result = await TOOLS[name](args || {}, context);
    tui.log(`→ ${describeResult(name, result)}`, 'ok');
    return result;
  } catch (e) {
    tui.log(`→ ✗ 失败：${truncate(e.message, 80)}`, 'error');
    throw e;
  }
}

async function executeTool(name, args, context = {}) {
  if (!isValidToolName(name)) {
    throw new Error(`工具 "${name}" 不存在。可用: ${TOOL_NAMES.join(', ')}`);
  }

  // 边界审查先于并发闸门：等待人工确认的调用不应占着槽位把其他工具饿死
  try {
    await guardToolCall(name, args || {}, context);
  } catch (e) {
    tui.log(`⛔ 边界审查拒绝：${truncate(e.message, 70)}`, 'error');
    throw e;
  }

  if (UNGATED.has(name)) {
    return runLogged(name, args, context);
  }

  const needsBashSlot = name === 'local_bash';
  let releaseBash = null;
  let releaseGlobal = null;

  if (needsBashSlot && bashGate.active >= bashGate.limit) {
    log.debug('tool_queued', { tool: name, gate: 'bash', ...bashGate.stats() });
  } else if (globalGate.active >= globalGate.limit) {
    log.debug('tool_queued', { tool: name, gate: 'global', ...globalGate.stats() });
  }

  try {
    if (needsBashSlot) releaseBash = await bashGate.acquire(QUEUE_TIMEOUT);
    releaseGlobal = await globalGate.acquire(QUEUE_TIMEOUT);
  } catch (e) {
    if (releaseBash) releaseBash();
    log.warn('tool_rejected', { tool: name, reason: e.message });
    throw new Error(`服务繁忙：${e.message}`);
  }

  try {
    return await runLogged(name, args, context);
  } finally {
    if (releaseGlobal) releaseGlobal();
    if (releaseBash) releaseBash();
  }
}

/** 供 /health 暴露的并发水位 */
function concurrencyStats() {
  return { tools: globalGate.stats(), bash: bashGate.stats() };
}

module.exports = {
  TOOLS,
  TOOL_NAMES,
  UNGATED,
  isValidToolName,
  executeTool,
  concurrencyStats,
};
