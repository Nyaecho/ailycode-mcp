'use strict';
/**
 * local_bash — 执行 shell 命令
 *
 * 安全：cwd 强制限定在 PWD 内
 * 并发：子进程数上限由 registry 的 bash 信号量控制
 * 超时：到点杀整棵进程树（见 util/proc.js），避免孤儿进程堆积
 */

const config = require('../config');
const log = require('../logger');
const { PWD, resolveDirInPwd } = require('../security/pwd');
const { runProcess } = require('../util/proc');

async function toolBash(args) {
  const command = args.command;
  if (!command || typeof command !== 'string') {
    throw new Error('local_bash 需要 command 参数');
  }

  const workdir = resolveDirInPwd(args.workdir || PWD);
  const timeout = Math.min(
    args.timeout || config.tools.bashTimeoutMs,
    config.tools.bashMaxTimeoutMs
  );

  const started = Date.now();
  const r = await runProcess(command, [], {
    cwd: workdir,
    shell: true,
    timeoutMs: timeout,
    maxOutput: config.tools.bashMaxOutput,
  });

  log.debug('tool_detail', {
    tool: 'local_bash',
    command,
    workdir,
    exitCode: r.exitCode,
    timedOut: r.timedOut,
    truncated: r.truncated,
    durationMs: Date.now() - started,
  });

  return {
    stdout: r.stdout,
    stderr: r.stderr,
    exitCode: r.exitCode,
    killed: r.killed,
    timedOut: r.timedOut,
    truncated: r.truncated,
  };
}

module.exports = toolBash;
