'use strict';
/**
 * 子进程执行封装（local_bash 与 git 工具共用）
 *
 * 相比裸 spawn 补齐三件事：
 *   1. 超时后杀「整棵进程树」——裸 SIGKILL 只杀 shell，子孙进程会变成孤儿继续占资源
 *      Windows: taskkill /T /F；POSIX: detached 建进程组后 kill(-pid)
 *   2. 输出上限真正生效——超限即停止累积，并保证截断标记出现在结果里
 *   3. 统一返回 { stdout, stderr, exitCode, killed, timedOut, truncated }
 */

const { spawn } = require('child_process');

const IS_WINDOWS = process.platform === 'win32';
const TRUNCATED_MARK = '\n[... 输出已截断 ...]';

/** 杀掉整棵进程树，失败静默（进程可能已自行退出） */
function killTree(proc) {
  if (!proc.pid || proc.exitCode !== null) return;
  if (IS_WINDOWS) {
    try {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' })
        .on('error', () => {});
    } catch {
      try { proc.kill('SIGKILL'); } catch {}
    }
  } else {
    try {
      process.kill(-proc.pid, 'SIGKILL');   // 负 pid = 整个进程组
    } catch {
      try { proc.kill('SIGKILL'); } catch {}
    }
  }
}

/**
 * @param {string} file        可执行文件名，或 shell=true 时的完整命令行
 * @param {string[]} args
 * @param {object} opts        { cwd, shell, timeoutMs, maxOutput, env }
 * @returns {Promise<{stdout, stderr, exitCode, killed, timedOut, truncated}>}
 */
function runProcess(file, args, opts) {
  const { cwd, shell = false, timeoutMs, maxOutput, env = process.env } = opts;

  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(file, args, {
        cwd,
        shell,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX 下自建进程组，超时才能连子孙进程一起杀
        detached: !IS_WINDOWS,
      });
    } catch (e) {
      resolve({ stdout: '', stderr: e.message, exitCode: -1, killed: false, timedOut: false, truncated: false });
      return;
    }

    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let settled = false;

    const collect = (getter, setter) => (chunk) => {
      const cur = getter();
      if (cur.length >= maxOutput) { truncated = true; return; }
      const next = cur + chunk.toString('utf-8');
      if (next.length > maxOutput) {
        setter(next.slice(0, maxOutput));
        truncated = true;
      } else {
        setter(next);
      }
    };

    proc.stdout.on('data', collect(() => stdout, (v) => { stdout = v; }));
    proc.stderr.on('data', collect(() => stderr, (v) => { stderr = v; }));

    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      killTree(proc);
    }, timeoutMs) : null;

    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        stdout: truncated ? stdout + TRUNCATED_MARK : stdout,
        stderr,
        exitCode: timedOut ? -1 : (exitCode ?? -1),
        killed: timedOut,
        timedOut,
        truncated,
      });
    };

    proc.on('close', finish);
    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ stdout, stderr: err.message, exitCode: -1, killed: false, timedOut: false, truncated });
    });
  });
}

module.exports = { runProcess, killTree };
