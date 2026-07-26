'use strict';
/**
 * git 工具集
 *
 * - local_git_status: git status --porcelain -b
 * - local_git_diff:   git diff [--staged] [-- <file>]
 *
 * v2.3.0：改用统一的 runProcess，补上超时保护——git 在损坏仓库或网络文件系统上
 * 可能长时间不返回，此前会一直挂着占用工具并发槽位。
 */

const config = require('../config');
const log = require('../logger');
const { PWD, resolveDirInPwd } = require('../security/pwd');
const { runProcess } = require('../util/proc');

const GIT_TIMEOUT_MS = 30_000;

function runGit(args, cwd) {
  return runProcess('git', args, {
    cwd,
    shell: false,
    timeoutMs: GIT_TIMEOUT_MS,
    maxOutput: config.tools.bashMaxOutput,
  });
}

async function toolGitStatus(args) {
  const workdir = resolveDirInPwd(args.path || PWD);
  const r = await runGit(['status', '--porcelain', '-b'], workdir);

  if (r.exitCode !== 0) {
    log.debug('tool_detail', { tool: 'local_git_status', workdir, exitCode: r.exitCode, timedOut: r.timedOut });
    return { error: (r.stderr || '').trim() || `git 退出码 ${r.exitCode}`, exitCode: r.exitCode, timedOut: r.timedOut };
  }

  const lines = r.stdout.trim().split('\n').filter(Boolean);
  const branchLine = lines[0] || '';
  const branch = branchLine.replace('## ', '').split('...')[0].trim();
  const files = lines.slice(1).map((l) => ({ status: l.slice(0, 2).trim(), file: l.slice(3) }));

  log.debug('tool_detail', { tool: 'local_git_status', workdir, branch, dirty: files.length });
  return { branch, files, dirty: files.length };
}

async function toolGitDiff(args) {
  const workdir = resolveDirInPwd(args.path || PWD);
  const diffArgs = ['diff'];
  if (args.staged) diffArgs.push('--staged');
  if (args.file) diffArgs.push('--', args.file);

  const r = await runGit(diffArgs, workdir);

  log.debug('tool_detail', {
    tool: 'local_git_diff',
    workdir,
    staged: !!args.staged,
    file: args.file,
    len: r.stdout.length,
    timedOut: r.timedOut,
  });

  return {
    diff: r.stdout,
    stderr: (r.stderr || '').trim(),
    exitCode: r.exitCode,
    truncated: r.truncated,
    timedOut: r.timedOut,
  };
}

module.exports = { toolGitStatus, toolGitDiff };
