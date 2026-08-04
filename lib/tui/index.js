'use strict';
/**
 * ailyCode TUI — blessed 双面板界面（进程级单例）
 *
 * 现成组件（blessed）：Screen / Box / Log / Textbox。
 *   - 左面板：blessed.box（tags 彩色），展示 local_ask_user 提问与边界确认，或 user_say 缓冲
 *   - 右面板：blessed.log（自带滚动条 + 鼠标滚轮 + PgUp/PgDn），追加人话活动日志
 *   - 底部：blessed.textbox 常驻输入框（label 与边框色随模式切换）
 *
 * 无 TTY 时 start() 返回 null，prompt/write/isInteractive/pending/close 自动回落
 * lib/terminal.js 的 readline 行为，现有非 TTY 部署完全不受影响。
 *
 * 对外 API（供 consent/question/registry/server 调用）：
 *   start / isActive / setBanner / onRequestExit / requestExit /
 *   prompt / write / log / consumeUserSay / getUserSay / pending / close
 */

const blessed = require('blessed');
const { terminal } = require('../terminal');
const engLog = require('../logger');

const LOG_COLOR = { info: 'white', ok: 'green', warn: 'yellow', error: 'red' };
// TUI 面板级别 → 工程日志级别的映射（工程日志无 'ok'，归入 info）
const ENG_LEVEL = { info: 'info', ok: 'info', warn: 'warn', error: 'error' };

let active = false;
let screen = null;
let header = null;
let left = null;
let logWidget = null;
let input = null;
let footer = null;

let banner = null;       // 启动横幅结构化信息
let queue = [];          // 排队等待展示的提问
let current = null;      // 当前展示中的提问 { spec, resolve, timer }
let userSay = null;      // 提示词缓冲（下一次 tools/call 消费）
let exitHandler = null;
let typed = '';          // 常驻输入框当前键入的文本
let cursorPos = 0;       // 光标在 typed 中的插入点（字符串索引）
let noteMode = false;    // 输入框用途：false=作答提问 / true=暂存 user_say
let currentChoices = null; // 当前提问的可点击选项 [{row, value}]（内容行号 → 答案）

// ── 纯逻辑：答案解析 / 标签转义（可单测）───────────────────────

/**
 * 解析输入：数字匹配选项时返回选项原文，否则原样返回
 * @returns {{answer: string, selectedIndex: number|null, empty: boolean}}
 */
function parseAnswer(raw, options) {
  const trimmed = String(raw || '').trim();
  let selectedIndex = null;
  let answer = trimmed;
  if (options && /^\d+$/.test(trimmed)) {
    const n = parseInt(trimmed, 10);
    if (n >= 1 && n <= options.length) {
      selectedIndex = n - 1;
      answer = options[selectedIndex];
    }
  }
  return { answer, selectedIndex, empty: trimmed === '' };
}

/** 转义 blessed 标签字符，防止内容里的 { } 被当标签解析 */
function esc(s) {
  return String(s).replace(/\{/g, '{open}').replace(/\}/g, '{close}');
}

// ── 渲染 ────────────────────────────────────────────────────────

function headerText(info) {
  const lines = [`{cyan-fg}{bold}ailyCode MCP${info && info.version ? ' v' + info.version : ''}{/}`];
  if (info) {
    let l = `端点 {cyan-fg}${esc(info.endpoint)}{/} · 工作目录 {cyan-fg}${esc(info.pwd)}{/} · 鉴权 {yellow-fg}${esc(info.authMode)}{/}`;
    if (info.pin) l += ` · PIN {yellow-fg}${esc(info.pin)}{/}`;
    lines.push(l);
  } else {
    lines.push('启动中…');
  }
  return lines.join('\n');
}

/**
 * 渲染提问内容，同时记录可点击选项（内容行号 → 答案值），供鼠标点击解析。
 * @returns {{content: string, choices: Array<{row: number, value: string}>}}
 */
function buildQuestionText(spec) {
  const isConsent = spec.kind === 'consent';
  const title = spec.title || (isConsent ? '需要确认' : 'Agent 提问');
  const badge = isConsent
    ? '{yellow-fg}{bold}⚠️ 需要确认{/}'
    : '{magenta-fg}{bold}❓ Agent 提问{/}';
  const lines = [badge + (title && title !== '需要确认' && title !== 'Agent 提问' ? ` · {bold}${esc(title)}{/}` : '')];
  lines.push(`调用方: {cyan-fg}${esc(spec.userId || '(未知身份)')}{/} · ${new Date().toTimeString().slice(0, 8)}`);
  for (const [k, v] of (spec.fields || [])) {
    lines.push('');
    lines.push(`{bold}${esc(k)}:{/} ${esc(v)}`);
  }

  const choices = [];
  if (isConsent) {
    // 确认类：把 y/n/a/d 渲染成可点击选项
    const subjectLabel = spec.subjectLabel || '此路径';
    lines.push('');
    lines.push('{bold}请选择（点击选项，或输入编号后回车）:{/}');
    const cmds = [
      ['y', '本次允许'],
      ['n', '拒绝'],
      ['a', `始终允许${subjectLabel}`],
      ['d', `始终拒绝${subjectLabel}`],
    ];
    cmds.forEach(([val, label], i) => {
      choices.push({ row: lines.length, value: val });
      lines.push(`  {cyan-fg}[${i + 1}]{/} {white-fg}${esc(label)}{/} {gray-fg}（${val}）{/}`);
    });
    lines.push('{gray-fg}可直接输入 y / n / a / d 后回车；不选超时按拒绝处理{/}');
  } else if (spec.options && spec.options.length) {
    lines.push('');
    spec.options.forEach((o, i) => {
      choices.push({ row: lines.length, value: o });
      lines.push(`  {cyan-fg}[${i + 1}]{/} ${esc(o)}`);
    });
    lines.push('输入编号选择，或直接输入文本作答');
  }

  if (queue.length > 0) {
    lines.push('');
    lines.push(`{yellow-fg}还有 ${queue.length} 个请求排在后面{/}`);
  }
  return { content: lines.join('\n'), choices };
}

function renderLeft() {
  if (!left) return;
  let content;
  if (current) {
    const r = buildQuestionText(current.spec);
    currentChoices = r.choices;
    content = r.content;
  } else {
    currentChoices = null;
    if (userSay) {
      content =
        '{yellow-fg}📥 已暂存待注入提示词（下一次工具调用时注入 user_say）:{/}\n\n'
        + `${esc(userSay)}\n\n`
        + '{yellow-fg}按 Esc 清空{/}';
    } else {
      content =
        '{green-fg}● 服务运行中，等待客户端调用…{/}\n\n'
        + '输入提示词并回车，下一次工具调用时以 user_say 字段注入给客户端';
    }
  }
  left.setContent(content);
  left.setScrollPerc(0);
}

/** 输入框当前用途：正在作答提问，还是暂存注入提示词 */
function purpose() {
  return current && !noteMode ? 'answer' : 'note';
}

function renderInputMode() {
  if (!input) return;
  if (purpose() === 'answer') {
    input.setLabel(' 回答客户端提问（Tab 切换注入提示词 · 点击选项或输入编号） ');
    input.style.border.fg = 'magenta';
  } else {
    input.setLabel(' 提示词注入缓冲（user_say · Tab 切换回答 · Enter 暂存，Esc 清空） ');
    input.style.border.fg = 'green';
  }
}

function render() {
  if (!screen) return;
  screen.render();
  updateInputCursor();
}

/**
 * 在输入框的光标位置显示并定位终端光标。
 * blessed 进入 alternate buffer 时默认 hideCursor，只有 textarea 的 readInput
 * 会 show。这里不启用 readInput，故每次重绘后手动定位到 typed 的插入点
 * （cursorPos），按 strWidth 计算列宽（中文全角算 2 列），并处理超宽时的
 * 水平滚动（与 textbox.setValue 的 tail-slice 一致）。
 */
function updateInputCursor() {
  if (!screen || !input) return;
  try {
    const lpos = input.lpos;
    if (!lpos) return;
    const inner = input.width - input.iwidth;   // 内容区列数
    let scroll = 0;
    if (input.strWidth(typed) > inner) {
      scroll = Math.max(0, typed.length - (inner - 1));
    }
    const shown = typed.slice(scroll);
    const prefix = shown.slice(0, Math.max(0, cursorPos - scroll));
    const cx = lpos.xi + input.ileft + input.strWidth(prefix);
    const cy = lpos.yi + input.itop;
    screen.program.cup(cy, cx);
    screen.program.showCursor();
  } catch { /* 布局未就绪时忽略 */ }
}

// ── 光标编辑 ────────────────────────────────────────────────────

function codePoints(s) { return Array.from(String(s)); }

/** 左右移动光标一个码点（兼容代理对/全角字符） */
function moveCursor(dir) {
  if (dir < 0) {
    const prefix = typed.slice(0, cursorPos);
    if (!prefix) return;
    const cps = codePoints(prefix);
    cursorPos -= cps[cps.length - 1].length;
  } else {
    const rest = typed.slice(cursorPos);
    if (!rest) return;
    const cps = codePoints(rest);
    cursorPos += cps[0].length;
  }
  cursorPos = Math.max(0, Math.min(cursorPos, typed.length));
}

/** 删除光标前的一个码点 */
function backspaceAtCursor() {
  const prefix = typed.slice(0, cursorPos);
  if (!prefix) return;
  const cps = codePoints(prefix);
  const cp = cps[cps.length - 1];
  typed = typed.slice(0, cursorPos - cp.length) + typed.slice(cursorPos);
  cursorPos -= cp.length;
  input.setValue(typed);
}

// ── 交互 ────────────────────────────────────────────────────────

function maybeRenderNext() {
  if (current || queue.length === 0) return;
  current = queue.shift();
  noteMode = false;
  // null = 无限等待，不设超时（仅可被新到达的请求抢占）
  current.timer = current.timeoutMs == null
    ? null
    : setTimeout(() => {
        if (current) {
          const c = current;
          current = null;
          c.resolve({ answer: null, timedOut: true, preempted: false });
          noteMode = false;
          currentChoices = null;
          renderInputMode();
          input.setValue('');
          typed = '';
          cursorPos = 0;
          renderLeft();
          maybeRenderNext();
          input.focus();
          render();
        }
      }, current.timeoutMs);
  renderInputMode();
  renderLeft();
  input.focus();
  render();
}

/** 以给定文本作答当前提问（输入回车 / 鼠标点击选项共用） */
function resolveCurrentAnswer(raw) {
  if (!current) return;
  clearTimeout(current.timer);
  const c = current;
  current = null;
  const r = parseAnswer(raw, c.spec.options);
  c.resolve({ answer: r.answer, selectedIndex: r.selectedIndex, empty: r.empty, timedOut: false, preempted: false });
  noteMode = false;
  currentChoices = null;
  typed = '';
  cursorPos = 0;
  input.setValue('');
  renderInputMode();
  renderLeft();
  maybeRenderNext();
  input.focus();
  render();
}

/** 暂存动态提示词到 user_say 缓冲（空回车为 no-op，不清空已暂存内容；清空用 Esc） */
function stageNote(raw) {
  const v = String(raw || '').trim();
  if (!v) { render(); return; }
  userSay = v;
  log('📥 操作者暂存提示词，等待下一次工具调用注入 user_say', 'ok');
  renderLeft();
  render();
}

function handleEscape() {
  typed = '';
  cursorPos = 0;
  input.setValue('');
  if (purpose() === 'note' && userSay) {
    userSay = null;
    log('已清空待注入提示词', 'warn');
    renderLeft();
  }
  render();
}

// 特殊键名：这些不产生可输入字符
const SPECIAL_KEYS = /^(up|down|left|right|pageup|pagedown|home|end|insert|delete|shift|meta|ctrl|alt)$/i;

/**
 * 屏级按键处理（唯一输入入口）。
 * 不在 textbox 上挂 keypress —— blessed 的 textbox 在 inputOnFocus 下会因
 * readInput/_done 生命周期反复增删 keypress 监听，且 reading 时 grabKeys 会
 * 吞掉屏级事件。这里统一在 screen 层接收按键，用 blessed.textbox 仅作展示。
 */
function handleScreenKey(ch, key) {
  if (!key) return;
  if (key.ctrl && (key.name === 'c' || key.full === 'C-c')) {
    requestExit();
    return;
  }
  if (key.name === 'escape') {
    handleEscape();
    return;
  }
  if (key.name === 'tab') {
    noteMode = !noteMode;
    typed = '';
    cursorPos = 0;
    input.setValue('');
    renderInputMode();
    render();
    return;
  }
  if (key.name === 'enter' || key.name === 'return') {
    const v = typed;
    typed = '';
    cursorPos = 0;
    input.setValue('');
    if (purpose() === 'answer') resolveCurrentAnswer(v);
    else stageNote(v);
    return;
  }
  if (key.name === 'left') {
    moveCursor(-1);
    render();
    return;
  }
  if (key.name === 'right') {
    moveCursor(1);
    render();
    return;
  }
  if (key.name === 'home') {
    cursorPos = 0;
    render();
    return;
  }
  if (key.name === 'end') {
    cursorPos = typed.length;
    render();
    return;
  }
  if (key.name === 'backspace') {
    backspaceAtCursor();
    render();
    return;
  }
  if (SPECIAL_KEYS.test(String(key.name || ''))) return;
  if (ch && !/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f]/.test(ch)) {
    typed = typed.slice(0, cursorPos) + ch + typed.slice(cursorPos);
    cursorPos += ch.length;
    input.setValue(typed);
    render();
  }
}

function buildLayout() {
  header = blessed.box({
    parent: screen, top: 0, left: 0, right: 0, height: 3,
    tags: true, border: { type: 'line' },
    style: { border: { fg: 'cyan' } },
    padding: { left: 1, right: 1 },
  });

  left = blessed.box({
    parent: screen, top: 3, left: 0, width: '50%', bottom: 5,
    tags: true, border: { type: 'line' },
    style: { border: { fg: 'cyan' } },
    padding: { left: 1, right: 1 },
    scrollable: true, alwaysScroll: true, keys: true, mouse: true,
    scrollbar: { ch: ' ', style: { bg: 'cyan' } },
  });

  logWidget = blessed.log({
    parent: screen, top: 3, left: '50%', right: 0, bottom: 5,
    tags: true, border: { type: 'line' }, label: ' 活动日志 ',
    style: { border: { fg: 'green' } },
    padding: { left: 1, right: 1 },
    scrollable: true, alwaysScroll: true, keys: true, mouse: true,
    scrollbar: { ch: ' ', style: { bg: 'green' } },
  });

  // 底部操作提示（mouse 追踪开启后，Shift+拖拽才是原生选中）
  footer = blessed.box({
    parent: screen, top: '100%-5', left: 0, right: 0, height: 1,
    tags: true, style: { fg: 'gray' },
    content: '{gray-fg}滚轮/PgUp·PgDn 滚动日志 · Shift+拖拽选中文本 · Ctrl+Shift+C 复制{/}',
  });

  input = blessed.textbox({
    parent: screen, top: '100%-4', left: 0, right: 0, height: 4,
    tags: true, border: { type: 'line' }, label: ' 提示词注入缓冲 ',
    style: { border: { fg: 'green' }, focus: { border: { fg: 'yellow' } } },
    // 展示用：不启用 textbox 自身的 readInput 生命周期，输入统一在 screen 层处理
    inputOnFocus: false, keys: false, focusable: true,
  });
}

function wireEvents() {
  // 启用屏级按键监听（无 keyable 组件时 blessed 不会自动挂 program.on('keypress')）
  screen._listenKeys();
  screen.on('keypress', handleScreenKey);
  screen.on('resize', () => render());

  // 鼠标点击左侧面板的可点击选项（确认 y/n/a/d 或 ask_user 的选项）
  left.on('click', (data) => {
    if (!current || !currentChoices || !data) return;
    const lpos = left.lpos;
    if (!lpos) return;
    // blessed 默认 zero 坐标：data.y 为 0-based 屏上行号
    const realRow = data.y - lpos.yi - 1 + (left.childBase || 0);
    // 长文本折行后，一个原始行对应多个真实屏幕行（_clines.ftor[原始行]）。
    // 用 ftor 把「点击的真实行」映射回「原始行号」，再匹配选项。
    const clines = left._clines;
    if (!clines || !clines.ftor) return;
    const hit = currentChoices.find((c) => {
      const reals = clines.ftor[c.row];
      return Array.isArray(reals) && reals.includes(realRow);
    });
    if (hit) resolveCurrentAnswer(hit.value);
  });
}

// ── 对外 API ────────────────────────────────────────────────────

/** 创建 blessed Screen 并搭建布局（测试可传入 mock 流） */
function _createScreen(output, inputStream) {
  screen = blessed.screen({
    output,
    input: inputStream,
    smartCSR: true,
    fullUnicode: true,
    autoPadding: true,
    title: 'ailyCode MCP',
    terminal: process.platform === 'win32' ? 'xterm-256color' : undefined,
  });
  buildLayout();
  wireEvents();
  active = true;
  header.setContent(headerText(banner));
  renderInputMode();
  renderLeft();
  input.focus();
  render();
  return screen;
}

/** 有 TTY 时挂载 TUI，否则返回 null（回落 readline） */
function start() {
  if (active) return screen;
  if (!process.stdin.isTTY || !process.stderr.isTTY) return null;
  try {
    return _createScreen(process.stdout, process.stdin);
  } catch (e) {
    try { process.stderr.write(`[tui] 启动失败，回落 readline 模式: ${e.message}\n`); } catch {}
    active = false;
    screen = null;
    return null;
  }
}

function isActive() {
  return active;
}

function setBanner(info) {
  banner = info;
  if (header) {
    header.setContent(headerText(info));
    render();
  }
}

function onRequestExit(fn) {
  exitHandler = fn;
}

function requestExit() {
  if (exitHandler) exitHandler();
}

/** 结构化提问；无 TTY 时回落 readline */
function prompt(spec) {
  if (!active) return terminal.prompt(spec);
  return new Promise((resolve) => {
    // 抢占：当前展示中的是无限等待时，任何新请求都立即终结它（避免无人值守时无限挂起）
    if (current && current.timeoutMs == null) {
      const c = current;
      current = null;
      if (c.timer) clearTimeout(c.timer);
      c.resolve({ answer: null, timedOut: false, preempted: true });
      noteMode = false;
      currentChoices = null;
      typed = '';
      cursorPos = 0;
      input.setValue('');
      renderInputMode();
      renderLeft();
    }
    queue.push({ spec: spec.structured || {}, timeoutMs: spec.timeoutMs, resolve });
    if (current) {
      renderLeft();   // 已有提问在展示：仅刷新排队数
      render();
    } else {
      maybeRenderNext();
    }
  });
}

/** 反馈文本 → 右侧日志（去空白行，按关键词着色）；无 TTY 时回落到终端回显 */
function write(text) {
  if (!active) {
    terminal.write(text);
    return;
  }
  const joined = String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ');
  if (!joined) return;
  const level = /拒绝|超时|未作答|清空|失败|退出/.test(joined) ? 'warn'
    : /允许|记住|回答|注入|暂存|成功/.test(joined) ? 'ok'
    : 'info';
  log(joined, level);
}

/**
 * 追加一条人话活动日志。
 * 双写：① 工程日志文件（logs/ailycode.log，事后可追溯）② blessed 右侧面板（实时可见）。
 * 工程日志在 TUI 激活时 stderr 已关闭，只落文件，不会冲垮界面。
 *
 * @param {string} text    人话描述（会原样进工程日志的 msg 字段）
 * @param {string} [level] info / ok / warn / error（ok 在工程日志里归入 info）
 * @param {object} [fields] 额外结构化字段，合并进工程日志（便于插桩时带上下文，如 {value,noteMode}）
 */
function log(text, level = 'info', fields) {
  // 始终转发到工程日志（即便 TUI 未激活，非 TUI 场景也能落盘）
  const engLevel = ENG_LEVEL[level] || 'info';
  engLog[engLevel]('tui_activity', { msg: String(text), ...(fields || {}) });

  if (!active || !logWidget) return;
  const ts = new Date().toTimeString().slice(0, 8);
  const c = LOG_COLOR[level] || 'white';
  logWidget.log(`{${c}-fg}${ts}{/}  ${esc(text)}`);
  render();
}

/** 原子读取并清空 user_say 缓冲（server.js 在构造工具响应时调用） */
function consumeUserSay() {
  const v = userSay;
  userSay = null;
  if (v != null && v !== '') {
    renderLeft();
    render();
  }
  return v;
}

function getUserSay() {
  return userSay;
}

/** 设置提示词缓冲（正常由输入框提交触发；暴露给测试/外部使用） */
function setUserSay(text) {
  const v = String(text || '').trim();
  userSay = v === '' ? null : v;
  return userSay;
}

/** 当前待答提问数（含排队） */
function pending() {
  if (!active) return terminal.pending();
  return (current ? 1 : 0) + queue.length;
}

/** 测试用：暴露内部 widget 引用 */
function _getWidgets() {
  return { header, left, logWidget, input, screen, footer };
}

function isInteractive() {
  return active ? true : terminal.isInteractive();
}

function close() {
  while (queue.length) {
    const p = queue.shift();
    p.resolve({ answer: null, timedOut: true, preempted: false });
  }
  if (current) {
    if (current.timer) clearTimeout(current.timer);
    const c = current;
    current = null;
    c.resolve({ answer: null, timedOut: true, preempted: false });
  }
  currentChoices = null;
  if (screen) {
    try { screen.destroy(); } catch {}
    screen = null;
  }
  active = false;
  terminal.close();
}

module.exports = {
  start,
  _createScreen,
  isActive,
  setBanner,
  onRequestExit,
  requestExit,
  prompt,
  write,
  log,
  consumeUserSay,
  getUserSay,
  setUserSay,
  pending,
  isInteractive,
  close,
  parseAnswer,
  _getWidgets,
};
