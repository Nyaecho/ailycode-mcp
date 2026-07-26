'use strict';
/**
 * 执行边界审查
 *
 * 在工具真正执行前（也在抢占并发槽位之前）逐个检查路径参数，判定三件事：
 *   1. 越界      — 解析后落在 PWD 之外，直接拒绝，不询问（边界是硬墙，不可协商）
 *   2. 绝对路径  — 工作目录内的操作应使用相对路径；绝对路径按 security.absolutePath 处置
 *   3. 敏感文件  — 会读写文件内容的工具，目标命中敏感模式时按 security.sensitiveFile 处置
 *
 * 放在这一层而不是散落到 8 个工具文件里，有两个原因：
 *   - 确认发生在抢占并发槽位之前，等待人工决策的调用不会占着槽位把其他工具饿死
 *   - 「哪个参数是路径」变成一张声明式的表，新增工具时不会漏掉审查
 *
 * 覆盖范围的诚实说明：本审查作用于文件类工具的路径参数。local_bash 执行的是任意
 * shell 命令，其命令内容不在此审查范围内——把 shell 交给 agent 本身即意味着信任。
 */

const path = require('path');

const config = require('./../config');
const log = require('./../logger');
const { PWD, isInsidePwd } = require('./pwd');
const { isSensitivePath } = require('./sensitive');
const { gate } = require('./consent');

/** 当前生效的确认闸门；测试可通过 setConsentGate 换成绑定模拟流的实例 */
let activeGate = gate;
function setConsentGate(g) { activeGate = g; }

/** 各工具中承载路径的参数名 */
const PATH_ARGS = {
  local_bash:         ['workdir'],
  local_file_read:    ['path'],
  local_file_write:   ['path'],
  local_file_edit:    ['path'],
  local_list_dir:     ['path'],
  local_search_files: ['path'],
  local_git_status:   ['path'],
  local_git_diff:     ['path'],
  local_diff:         ['path_a', 'path_b'],
  local_apply_patch:  ['path'],
};

/** 会读出或写入文件内容的工具——只有这些需要做敏感文件审查 */
const TOUCHES_CONTENT = new Set([
  'local_file_read',
  'local_file_write',
  'local_file_edit',
  'local_diff',
  'local_apply_patch',
]);

class GuardError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'GuardError';
    this.code = code;
  }
}

/** 汇总一个路径参数需要的全部审查项 */
function inspect(toolName, argName, raw) {
  const resolved = path.resolve(PWD, raw);

  if (!isInsidePwd(resolved)) {
    throw new GuardError(
      `路径越界: ${raw} 不在工作目录 ${PWD} 范围内`,
      'PWD_VIOLATION'
    );
  }

  const kinds = [];
  let patterns = null;

  if (path.isAbsolute(raw)) kinds.push('absolute_path');

  if (TOUCHES_CONTENT.has(toolName)) {
    patterns = isSensitivePath(resolved);
    if (patterns) kinds.push('sensitive_file');
  }

  return { argName, raw, resolved, kinds, patterns };
}

/** 某个审查项对应的配置策略 */
function policyFor(kind) {
  return kind === 'absolute_path' ? config.security.absolutePath : config.security.sensitiveFile;
}

function denialMessage(check) {
  const reasons = [];
  if (check.kinds.includes('absolute_path')) {
    reasons.push(`参数 ${check.argName} 使用了绝对路径`);
  }
  if (check.kinds.includes('sensitive_file')) {
    reasons.push(`目标命中敏感文件模式（${(check.patterns || []).join(', ')}）`);
  }
  let msg = `操作被拒绝：${reasons.join('；')}。`;
  if (check.kinds.includes('absolute_path')) {
    const rel = path.relative(PWD, check.resolved) || '.';
    msg += ` 工作目录内的操作请改用相对路径，例如 "${rel.split(path.sep).join('/')}"。`;
  }
  if (check.kinds.includes('sensitive_file')) {
    msg += ' 敏感文件需要服务端操作者在终端确认后方可访问。';
  }
  return msg;
}

/**
 * 审查一次工具调用；不通过时抛出 GuardError
 * @param {string} toolName
 * @param {object} args
 * @param {{userId: string|null}} context
 */
async function guardToolCall(toolName, args, context = {}) {
  const argNames = PATH_ARGS[toolName];
  if (!argNames) return;

  for (const argName of argNames) {
    const raw = args[argName];
    // 只审查调用方显式传入的路径；未传时工具会退回 PWD，那是服务端自己的配置
    if (typeof raw !== 'string' || raw === '') continue;

    const check = inspect(toolName, argName, raw);
    if (check.kinds.length === 0) continue;

    // 同一路径既是绝对路径又是敏感文件时，合并成一次询问；
    // 但只要其中任一项策略为 deny，就直接拒绝，不打扰操作者
    const policies = check.kinds.map(policyFor);
    if (policies.includes('deny')) {
      log.warn('guard_denied', {
        tool: toolName, userId: context.userId || null,
        arg: argName, path: check.resolved, kinds: check.kinds.join('+'), by: 'policy',
      });
      throw new GuardError(denialMessage(check), 'GUARD_DENIED');
    }
    if (policies.every((p) => p === 'allow')) continue;

    // 至少有一项要求 confirm
    const needConfirm = check.kinds.filter((k) => policyFor(k) === 'confirm');
    const result = await activeGate.request({
      kinds: needConfirm,
      tool: toolName,
      userId: context.userId || null,
      argName: check.argName,
      raw: check.raw,
      resolved: check.resolved,
      patterns: check.patterns,
    });

    if (!result.allowed) {
      const suffix = result.source === 'non_interactive_policy'
        ? ' 当前服务无终端可交互（security.nonInteractive=deny），无法请求确认。'
        : result.source === 'timeout'
          ? ' 终端确认超时。'
          : ' 服务端操作者已拒绝本次访问。';
      throw new GuardError(denialMessage({ ...check, kinds: needConfirm }) + suffix, 'GUARD_DENIED');
    }
  }
}

function summary() {
  return {
    absolutePath: config.security.absolutePath,
    sensitiveFile: config.security.sensitiveFile,
    searchSkipSensitive: config.security.searchSkipSensitive,
    consent: activeGate.summary(),
  };
}

module.exports = {
  guardToolCall,
  GuardError,
  summary,
  setConsentGate,
  PATH_ARGS,
  TOUCHES_CONTENT,
};
