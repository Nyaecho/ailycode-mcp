'use strict';
/**
 * local_ask_user — 向服务端终端前的操作者提问并等待回答
 *
 * 用途：agent 在信息不足时，与其臆测不如直接问。终端前的人知道机器上的实际情况
 * （哪个配置文件是活的、这台机器能不能重启服务、该用哪个环境），这些是远端 agent
 * 无从判断的。
 *
 * 与边界确认共用 lib/terminal.js 的同一条串行队列，两者不会在终端里互相穿插。
 *
 * 无 TTY 时不报错，而是返回 answered:false —— agent 据此可以退回到在对话里问用户，
 * 若抛错则 agent 往往会误判为工具坏了。
 */

const config = require('../config');
const log = require('../logger');
const tui = require('../tui');

const SEP = '═'.repeat(64);
const THIN = '─'.repeat(64);

let activeTerminal = tui;
/** 测试用接缝：换成绑定模拟流的终端 */
function setTerminal(t) { activeTerminal = t; }

function render(req, ctx, timeoutMs) {
  const lines = [];
  lines.push('');
  lines.push(SEP);
  lines.push('  ❓ Agent 提问');
  lines.push(THIN);
  lines.push(`  调用方: ${req.userId || '(未知身份)'}`);
  for (const [i, seg] of wrap(req.question).entries()) {
    lines.push(`  ${i === 0 ? '问题:  ' : '       '} ${seg}`);
  }
  if (req.context) {
    for (const [i, seg] of wrap(req.context).entries()) {
      lines.push(`  ${i === 0 ? '背景:  ' : '       '} ${seg}`);
    }
  }
  lines.push(timeoutMs == null
    ? '  超时:   无限期等待（新的提问到达会抢占此提问）'
    : `  超时:   ${Math.round(timeoutMs / 1000)}s 后按未作答返回`);
  if (ctx.queuedBehind > 0) lines.push(`  队列:   还有 ${ctx.queuedBehind} 个请求排在后面`);
  lines.push(THIN);
  if (req.options && req.options.length) {
    req.options.forEach((opt, i) => lines.push(`  [${i + 1}] ${opt}`));
    lines.push('  输入编号选择，或直接输入自由文本作答');
  } else {
    lines.push('  直接输入答案后回车；空回车表示不作答');
  }
  lines.push(SEP);
  return lines.join('\n') + '\n> ';
}

/** 按显示宽度粗略折行，避免长问题把终端撑爆 */
function wrap(text, width = 54) {
  const out = [];
  let line = '';
  for (const ch of String(text).replace(/\s+/g, ' ').trim()) {
    // 中日韩字符按两格宽计
    line += ch;
    const w = [...line].reduce((n, c) => n + (/[一-鿿　-〿＀-￯]/.test(c) ? 2 : 1), 0);
    if (w >= width) { out.push(line); line = ''; }
  }
  if (line) out.push(line);
  return out.length ? out : [''];
}

async function toolAskUser(args, context = {}) {
  const question = args.question;
  if (!question || typeof question !== 'string') {
    throw new Error('local_ask_user 需要 question 参数');
  }
  const options = Array.isArray(args.options)
    ? args.options.filter((o) => typeof o === 'string' && o).slice(0, 10)
    : null;
  // 等待时长完全由服务端配置决定（正整数=限时；null=无限等待，可被新请求抢占）
  const timeoutMs = config.security.questionTimeoutMs;

  const req = { question, context: args.context, options, userId: context.userId || null };

  if (!activeTerminal.isInteractive()) {
    log.warn('question_non_interactive', { userId: req.userId, question });
    return {
      answered: false,
      reason: 'non_interactive',
      note: '服务端当前无终端可交互（未在 TTY 下运行），无法向操作者提问。'
          + '请改为在对话中直接询问用户。',
    };
  }

  log.info('question_asked', { userId: req.userId, question, options: options?.length || 0 });

  const { answer, timedOut, preempted } = await activeTerminal.prompt({
    render: (ctx) => render(req, ctx, timeoutMs),
    timeoutMs,
    structured: {
      kind: 'ask_user',
      title: 'Agent 提问',
      userId: req.userId,
      fields: [
        ['问题', req.question],
        ...(req.context ? [['背景', req.context]] : []),
      ],
      options: req.options,
    },
  });

  if (preempted) {
    if (!tui.isActive()) activeTerminal.write('\n  → 已被新的提问抢占\n\n');
    log.warn('question_preempted', { userId: req.userId, question });
    return {
      answered: false,
      reason: 'preempted',
      note: '此提问被后到的提问/确认抢占。可在稍后重新发起提问。',
    };
  }

  if (timedOut) {
    if (!tui.isActive()) activeTerminal.write('\n  → 超时，未作答\n\n');
    log.warn('question_timeout', { userId: req.userId, question });
    return {
      answered: false,
      reason: 'timeout',
      note: timeoutMs == null
        ? '操作者未作答（已退出等待）。请改为在对话中询问用户，或按你的最佳判断继续并说明所做的假设。'
        : `操作者在 ${Math.round(timeoutMs / 1000)}s 内未作答。请改为在对话中询问用户，或按你的最佳判断继续并说明所做的假设。`,
    };
  }

  const raw = answer.trim();
  if (!raw) {
    if (!tui.isActive()) activeTerminal.write('  → 空回答\n\n');
    log.info('question_answered', { userId: req.userId, empty: true });
    return {
      answered: false,
      reason: 'declined',
      note: '操作者选择不作答。请按你的最佳判断继续，并在回复中说明所做的假设。',
    };
  }

  // 有选项且输入是合法编号时，返回该选项原文
  let selectedIndex = null;
  let value = raw;
  if (options && /^\d+$/.test(raw)) {
    const n = parseInt(raw, 10);
    if (n >= 1 && n <= options.length) {
      selectedIndex = n - 1;
      value = options[selectedIndex];
    }
  }

  if (!tui.isActive()) activeTerminal.write(`  → ${value}\n\n`);
  log.info('question_answered', { userId: req.userId, answer: value, selectedIndex });

  const result = { answered: true, answer: value };
  if (selectedIndex !== null) {
    result.selectedIndex = selectedIndex;
    result.selectedOption = options[selectedIndex];
  }
  return result;
}

module.exports = { toolAskUser, setTerminal };
