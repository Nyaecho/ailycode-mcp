'use strict';
/**
 * 边界确认闸门
 *
 * 远端 AI 发起的高风险调用（绝对路径 / 敏感文件 / 网络访问）会在此挂起，
 * 由坐在服务端终端前的操作者当面放行或拒绝。
 *
 * 终端 I/O 与串行排队由 lib/terminal.js 统一承担——确认提示与 agent 提问
 * 共用同一个终端，必须共用同一条队列，否则会互相穿插。
 *
 * 三条硬性约束：
 *   1. 串行——由 terminal 保证，多个并发请求排队逐个询问
 *   2. 有超时——远端调用不能被无人值守的终端无限挂起，超时按拒绝处理
 *   3. 有兜底——无 TTY（systemd / nohup / pm2）时按 security.nonInteractive 处置
 *
 * 决策可记忆（仅存内存，服务重启即失效）：a = 始终允许，d = 始终拒绝。
 */

const config = require('./../config');
const log = require('./../logger');
const tui = require('./../tui');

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
  network_access: {
    title: '网络访问',
    why: '本服务运行在你的机器上，可访问 localhost 与内网——这既是它的价值也是它的风险。',
  },
};

function createConsentGate(opts = {}) {
  const term = opts.terminal || tui;
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : config.security.confirmTimeoutMs;
  const fallback = opts.nonInteractive || config.security.nonInteractive;

  /** `${kind}|${subject}` → 'allow' | 'deny' */
  const decisions = new Map();

  function render(req, ctx) {
    const labels = req.kinds.map((k) => KIND_LABELS[k].title).join(' + ');
    const lines = [];
    lines.push('');
    lines.push(SEP);
    lines.push(`  ⚠️  需要确认  ·  ${labels}`);
    lines.push(THIN);
    lines.push(`  工具:   ${req.tool}`);
    lines.push(`  调用方: ${req.userId || '(未知身份)'}`);
    lines.push(`  参数:   ${req.argName} = ${req.raw}`);
    if (req.resolved && req.resolved !== req.raw) lines.push(`  解析为: ${req.resolved}`);
    if (req.patterns && req.patterns.length) lines.push(`  命中:   ${req.patterns.join(', ')}`);
    for (const k of req.kinds) lines.push(`  说明:   ${KIND_LABELS[k].why}`);
    lines.push(`  超时:   ${Math.round(timeoutMs / 1000)}s 后自动拒绝`);
    if (ctx.queuedBehind > 0) lines.push(`  队列:   还有 ${ctx.queuedBehind} 个请求排在后面`);
    lines.push(THIN);
    lines.push('  [y] 本次允许    [n] 拒绝（默认，直接回车）');
    lines.push(`  [a] 始终允许${req.subjectLabel}    [d] 始终拒绝${req.subjectLabel}`);
    lines.push(SEP);
    return lines.join('\n') + '\n> ';
  }

  /**
   * 请求一次确认
   * @param {{kinds: string[], tool: string, userId: string|null, argName: string,
   *          raw: string, resolved?: string, patterns?: string[], subject?: string,
   *          subjectLabel?: string}} req
   *        subject 是记忆的粒度：路径类用解析后的绝对路径，网络类用 origin
   * @returns {Promise<{allowed: boolean, source: string, remembered?: boolean}>}
   */
  async function request(req) {
    const subject = req.subject || req.resolved || req.raw;
    const subjectLabel = req.subjectLabel || '此路径';
    const key = `${req.kinds.join('+')}|${subject}`;

    const remembered = decisions.get(key);
    if (remembered) {
      log.debug('consent_remembered', { tool: req.tool, subject, decision: remembered });
      return { allowed: remembered === 'allow', source: 'remembered' };
    }

    if (!term.isInteractive()) {
      const allowed = fallback === 'allow';
      log.warn('consent_non_interactive', {
        tool: req.tool, userId: req.userId, kinds: req.kinds.join('+'),
        subject, policy: fallback, allowed,
      });
      return { allowed, source: 'non_interactive_policy' };
    }

    const { answer, timedOut } = await term.prompt({
      render: (ctx) => render({ ...req, subjectLabel }, ctx),
      timeoutMs,
      structured: {
        kind: 'consent',
        title: req.kinds.map((k) => KIND_LABELS[k].title).join(' + '),
        userId: req.userId,
        subjectLabel: req.subjectLabel || '此路径',
        fields: [
          ['工具', req.tool],
          ['参数', `${req.argName} = ${req.raw}`],
          ...(req.resolved && req.resolved !== req.raw ? [['解析为', req.resolved]] : []),
          ...(req.patterns && req.patterns.length ? [['命中', req.patterns.join(', ')]] : []),
          ...req.kinds.map((k) => ['说明', KIND_LABELS[k].why]),
        ],
        options: null,
      },
    });

    // 排队期间可能已被同一 subject 的上一个请求记住
    const late = decisions.get(key);
    if (late && !timedOut) {
      return { allowed: late === 'allow', source: 'remembered' };
    }

    let result;
    if (timedOut) {
      term.write('\n  → 超时/输入结束，已拒绝\n\n');
      result = { allowed: false, source: 'timeout' };
    } else {
      switch (answer.trim().toLowerCase()) {
        case 'y':
          term.write('  → 本次允许\n\n');
          result = { allowed: true, source: 'operator' };
          break;
        case 'a':
          decisions.set(key, 'allow');
          term.write('  → 已允许，并记住（服务重启后失效）\n\n');
          result = { allowed: true, source: 'operator', remembered: true };
          break;
        case 'd':
          decisions.set(key, 'deny');
          term.write('  → 已拒绝，并记住（服务重启后失效）\n\n');
          result = { allowed: false, source: 'operator', remembered: true };
          break;
        default:
          term.write('  → 已拒绝\n\n');
          result = { allowed: false, source: 'operator' };
      }
    }

    log[result.allowed ? 'info' : 'warn']('consent_decision', {
      tool: req.tool, userId: req.userId, kinds: req.kinds.join('+'),
      subject, allowed: result.allowed, source: result.source, remembered: result.remembered,
    });
    return result;
  }

  return {
    request,
    summary: () => ({
      interactive: term.isInteractive(),
      nonInteractivePolicy: fallback,
      confirmTimeoutMs: timeoutMs,
      remembered: decisions.size,
      waiting: term.pending(),
    }),
    reset: () => decisions.clear(),
    close: () => term.close(),
    isInteractive: () => term.isInteractive(),
  };
}

module.exports = {
  createConsentGate,
  KIND_LABELS,
  /** 进程级单例，绑定进程终端 */
  gate: createConsentGate(),
};
