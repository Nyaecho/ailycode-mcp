'use strict';
/**
 * 终端交互代理 — 服务端终端的唯一入口
 *
 * 所有需要人工介入的交互（边界确认、agent 提问）都必须经由此处，原因是它们
 * 共用同一个物理终端：若各自持有 readline 并各自输出，提示会互相穿插，
 * 操作者既看不清在问什么，也可能把答案回给错误的提问。
 *
 * 因此这里集中三件事：
 *   1. 单一 readline 实例（懒创建，避免服务不需要交互时白占 stdin）
 *   2. 单一串行队列（一次只呈现一个提示，其余排队）
 *   3. 统一的超时与无 TTY 判定
 */

const readline = require('readline');

function createTerminal(opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stderr;
  const interactive = opts.interactive !== undefined
    ? opts.interactive
    : Boolean(process.stdin.isTTY);

  let chain = Promise.resolve();
  let waiting = 0;
  let rl = null;

  function ensureReadline() {
    if (rl) return rl;
    rl = readline.createInterface({ input, output, terminal: interactive });
    // readline 在 terminal 模式下会截获 Ctrl+C，需转回进程的关闭流程
    rl.on('SIGINT', () => {
      output.write('\n');
      process.emit('SIGINT');
    });
    return rl;
  }

  /** 读一行；超时或 EOF 返回 null */
  function readLine(timeoutMs) {
    return new Promise((resolve) => {
      const iface = ensureReadline();
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        iface.off('line', onLine);
        iface.off('close', onClose);
        resolve(v);
      };
      const onLine = (line) => done(line);
      const onClose = () => done(null);
      // 不 unref：此时有一个远端调用正挂在这里等结果，进程不应就此退出
      const timer = setTimeout(() => done(null), timeoutMs);
      iface.on('line', onLine);
      iface.on('close', onClose);
    });
  }

  /**
   * 排队呈现一个提示并等待输入
   * @param {{render: (ctx: {queuedBehind: number}) => string, timeoutMs: number}} spec
   * @returns {Promise<{answer: string|null, timedOut: boolean}>}
   *          answer 为 null 表示超时或输入流结束
   */
  function prompt(spec) {
    waiting++;
    const run = async () => {
      try {
        output.write(spec.render({ queuedBehind: Math.max(0, waiting - 1) }));
        const answer = await readLine(spec.timeoutMs);
        return { answer, timedOut: answer === null };
      } finally {
        waiting--;
      }
    };
    const p = chain.then(run, run);
    chain = p.then(() => {}, () => {});
    return p;
  }

  /** 直接写终端（不排队），用于提示后的结果回显 */
  function write(text) {
    output.write(text);
  }

  return {
    prompt,
    write,
    isInteractive: () => interactive,
    pending: () => waiting,
    close: () => { if (rl) { rl.close(); rl = null; } },
  };
}

module.exports = {
  createTerminal,
  /** 进程级单例，绑定 process.stdin / stderr */
  terminal: createTerminal(),
};
