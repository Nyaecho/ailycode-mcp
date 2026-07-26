'use strict';
/**
 * 终端确认闸门
 *
 * 远端 AI 发起的高风险调用（绝对路径 / 敏感文件）会在此挂起，
 * 由坐在服务端终端前的操作者当面放行或拒绝。载体固定为终端：
 * 提示写入 stderr，决策从 stdin 读取。
 *
 * 三条硬性约束：
 *   1. 串行——多个并发调用同时要确认时排队逐个询问，否则终端输出互相穿插无法辨认
 *   2. 有超时——远端调用不能被无人值守的终端无限挂起，超时按拒绝处理
 *   3. 有兜底——无 TTY（systemd / nohup / pm2）时无法交互，按 security.nonInteractive 处置
 *
 * 决策可记忆（仅存内存，服务重启即失效）：a = 始终允许此路径，d = 始终拒绝此路径。
 */

const readline = require('readline');

const config = require('./../config');
const log = require('./../logger');

const SEP = '═'.repeat(64);
const THIN = '─'.repeat(64);

/** 每类确认的展示文案 */
const KIND_LABELS = {
  absolute_path: {
    title: '绝对路径访问',
    why: '调用方传入了绝对路径。工作目录内的操作应使用相对路径，绝对路径需人工过目。',
  },
  sensitive_file: {
    title: '敏感文件访问',
    why: '目标文件命中敏感模式，内容可能包含密钥、凭据或私钥。',
  },
};

function createConsentGate(opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stderr;
  const interactive = opts.interactive !== undefined
    ? opts.interactive
    : Boolean(process.stdin.isTTY);
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : config.security.confirmTimeoutMs;
  const fallback = opts.nonInteractive || config.security.nonInteractive;

  /** `${kind}|${resolvedPath}` → 'allow' | 'deny' */
  const decisions = new Map();
  /** 串行队列 */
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

  /** 读一行，超时或 EOF 返回 null */
  function readLine() {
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

  function render(req) {
    const labels = req.kinds.map((k) => KIND_LABELS[k].title).join(' + ');
    const lines = [];
    lines.push('');
    lines.push(SEP);
    lines.push(`  ⚠️  需要确认  ·  ${labels}`);
    lines.push(THIN);
    lines.push(`  工具:   ${req.tool}`);
    lines.push(`  调用方: ${req.userId || '(未知身份)'}`);
    lines.push(`  参数:   ${req.argName} = ${req.raw}`);
    if (req.resolved !== req.raw) lines.push(`  解析为: ${req.resolved}`);
    if (req.patterns && req.patterns.length) {
      lines.push(`  命中:   ${req.patterns.join(', ')}`);
    }
    for (const k of req.kinds) lines.push(`  说明:   ${KIND_LABELS[k].why}`);
    lines.push(`  超时:   ${Math.round(timeoutMs / 1000)}s 后自动拒绝`);
    // waiting 含当前这一条，排在后面的才是「还在等」的
    if (waiting > 1) lines.push(`  队列:   还有 ${waiting - 1} 个请求排在后面`);
    lines.push(THIN);
    lines.push('  [y] 本次允许    [n] 拒绝（默认，直接回车）');
    lines.push('  [a] 始终允许此路径    [d] 始终拒绝此路径');
    lines.push(SEP);
    return lines.join('\n') + '\n> ';
  }

  async function prompt(req, key) {
    // 排队期间可能已被上一个相同路径的请求记住
    const remembered = decisions.get(key);
    if (remembered) return { allowed: remembered === 'allow', source: 'remembered' };

    output.write(render(req));
    const answer = await readLine();

    if (answer === null) {
      output.write('\n  → 超时/输入结束，已拒绝\n\n');
      return { allowed: false, source: 'timeout' };
    }

    switch (answer.trim().toLowerCase()) {
      case 'y':
        output.write('  → 本次允许\n\n');
        return { allowed: true, source: 'operator' };
      case 'a':
        decisions.set(key, 'allow');
        output.write('  → 已允许，并记住此路径（服务重启后失效）\n\n');
        return { allowed: true, source: 'operator', remembered: true };
      case 'd':
        decisions.set(key, 'deny');
        output.write('  → 已拒绝，并记住此路径（服务重启后失效）\n\n');
        return { allowed: false, source: 'operator', remembered: true };
      default:
        output.write('  → 已拒绝\n\n');
        return { allowed: false, source: 'operator' };
    }
  }

  /**
   * 请求一次确认
   * @param {{kinds: string[], tool: string, userId: string|null, argName: string,
   *          raw: string, resolved: string, patterns?: string[]}} req
   * @returns {Promise<{allowed: boolean, source: string, remembered?: boolean}>}
   */
  async function request(req) {
    const key = `${req.kinds.join('+')}|${req.resolved}`;

    const remembered = decisions.get(key);
    if (remembered) {
      log.debug('consent_remembered', { tool: req.tool, path: req.resolved, decision: remembered });
      return { allowed: remembered === 'allow', source: 'remembered' };
    }

    if (!interactive) {
      const allowed = fallback === 'allow';
      log.warn('consent_non_interactive', {
        tool: req.tool,
        userId: req.userId,
        kinds: req.kinds.join('+'),
        path: req.resolved,
        policy: fallback,
        allowed,
      });
      return { allowed, source: 'non_interactive_policy' };
    }

    waiting++;
    const run = () => prompt(req, key).finally(() => { waiting--; });
    const p = chain.then(run, run);
    chain = p.then(() => {}, () => {});

    const result = await p;
    log[result.allowed ? 'info' : 'warn']('consent_decision', {
      tool: req.tool,
      userId: req.userId,
      kinds: req.kinds.join('+'),
      path: req.resolved,
      allowed: result.allowed,
      source: result.source,
      remembered: result.remembered,
    });
    return result;
  }

  function summary() {
    return {
      interactive,
      nonInteractivePolicy: fallback,
      confirmTimeoutMs: timeoutMs,
      remembered: decisions.size,
      waiting,
    };
  }

  function reset() {
    decisions.clear();
  }

  function close() {
    if (rl) { rl.close(); rl = null; }
  }

  return { request, summary, reset, close, isInteractive: () => interactive };
}

module.exports = {
  createConsentGate,
  KIND_LABELS,
  /** 进程级单例，绑定 process.stdin / stderr */
  gate: createConsentGate(),
};
