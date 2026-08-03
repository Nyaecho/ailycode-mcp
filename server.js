#!/usr/bin/env node
'use strict';
/**
 * ailyCode MCP Server — Streamable HTTP
 *
 * 协议：MCP JSON-RPC 2.0 Streamable HTTP
 *     - POST /mcp     接收 JSON-RPC 请求，直返 JSON 或 SSE 流
 *     - GET  /health  健康检查（认证状态 / 并发水位）
 *     - GET  /        服务信息
 *   接入方式：在 aily 对话框「连接服务」中添加 http://<host>:<port>/mcp
 *
 * 鉴权由 config.auth.mode 决定（pin / header / none），身份字段名可在配置文件中自定义。
 * 身份取自请求头，不采信 POST body 中的任何身份字段。
 */

const http = require('http');
const crypto = require('crypto');
const child_process = require('child_process');

const config = require('./lib/config');
const log = require('./lib/logger');
const auth = require('./lib/auth');
const tui = require('./lib/tui');
const { TOOL_NAMES, isValidToolName, executeTool, concurrencyStats } = require('./lib/tools/registry');
const { PWD } = require('./lib/security/pwd');
const guard = require('./lib/security/guard');
const { gate } = require('./lib/security/consent');
const { stats: todoStats } = require('./lib/tools/todo');
const { handleStreamableHttp } = require('./lib/streamable-http/transport');

// ── MCP 工具定义（含 auth 工具）────────────────────────────────
// 注意：这里声明的参数名必须与 lib/tools/ 中实际读取的字段名一致

const MCP_TOOLS = [
  {
    name: 'auth',
    description: '认证工具：传入服务启动时控制台生成的 PIN，完成用户认证。用户标识由平台通过请求头自动注入，无需手动传入。认证成功后，当前用户获得所有工具调用权限。',
    inputSchema: {
      type: 'object',
      properties: {
        pin: { type: 'string', description: '控制台生成的 PIN 码' }
      },
      required: ['pin']
    }
  },
  {
    name: 'local_bash',
    description: '在本地执行 shell 命令，支持 Windows (cmd/powershell) 和 Unix (bash/sh)。返回 stdout、stderr 和退出码。'
      + '找文件请用 local_glob、搜内容请用 local_search_files，它们有并发与超时保护，比在这里跑 find/grep 更可靠也更省 token。'
      + '命令具破坏性或有副作用（删除、覆盖、改动服务状态、对外发请求）而你又不完全确定时，先用 local_ask_user 问操作者。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 shell 命令' },
        workdir: { type: 'string', description: '工作目录（相对工作目录，可选）。绝对路径会触发服务端终端确认' },
        timeout: { type: 'number', description: '超时毫秒数，默认 30000，上限 120000' }
      },
      required: ['command']
    }
  },
  {
    name: 'local_file_read',
    description: '读取本地文件内容，支持文本文件的行范围读取。敏感文件（.env、密钥等）会在响应中标记。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径。应使用相对于工作目录的相对路径；绝对路径会触发服务端终端确认' },
        offset: { type: 'number', description: '起始行号（0-indexed），默认 0' },
        limit: { type: 'number', description: '最大读取行数，默认 1000，-1 读取全部' }
      },
      required: ['path']
    }
  },
  {
    name: 'local_file_write',
    description: '写入或覆盖本地文件。会覆盖已有内容且不可撤销——'
      + '若不确定该不该覆盖、或不确定该写哪个文件，先用 local_ask_user 问操作者。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件路径（相对工作目录）。绝对路径会触发服务端终端确认' },
        content: { type: 'string', description: '要写入的文件内容' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'local_file_edit',
    description: '精确字符串替换编辑文件。old_string 必须在文件中唯一匹配（或使用 replace_all=true 替换全部匹配）',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径（相对工作目录）。绝对路径会触发服务端终端确认' },
        old_string: { type: 'string', description: '要替换的原始文本（需精确匹配，含缩进和换行）' },
        new_string: { type: 'string', description: '替换后的新文本' },
        replace_all: { type: 'boolean', description: '是否替换所有匹配项，默认 false（仅替换第一个匹配）' }
      },
      required: ['path', 'old_string', 'new_string']
    }
  },
  {
    name: 'local_list_dir',
    description: '列出目录内容，返回文件和子目录列表',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录路径（相对工作目录），默认当前工作目录。绝对路径会触发服务端终端确认' },
        recursive: { type: 'boolean', description: '是否递归列出子目录，默认 false' },
        maxDepth: { type: 'number', description: '递归最大深度，默认 10（recursive=false 时固定为 1）' }
      }
    }
  },
  {
    name: 'local_search_files',
    description: '在文件中搜索内容，支持正则表达式和 glob 文件过滤。自动跳过 node_modules / .git / dist / build 等目录。',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '搜索的正则表达式' },
        path: { type: 'string', description: '搜索目录路径（相对工作目录），默认当前工作目录。绝对路径会触发服务端终端确认' },
        include: { type: 'string', description: '文件 glob 过滤模式，如 "*.js"、"*.{ts,tsx}"（仅匹配文件名）' },
        maxResults: { type: 'number', description: '最大返回匹配数，默认 100' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'local_git_status',
    description: '查看 git 仓库工作区状态（已修改/已暂存/未跟踪文件）',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'git 仓库路径（相对工作目录），默认当前工作目录。绝对路径会触发服务端终端确认' }
      }
    }
  },
  {
    name: 'local_git_diff',
    description: '查看 git 工作区或暂存区的差异',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'git 仓库路径（相对工作目录），默认当前工作目录。绝对路径会触发服务端终端确认' },
        staged: { type: 'boolean', description: '是否只查看暂存区差异，默认 false（查看工作区差异）' },
        file: { type: 'string', description: '限定只看某个文件的差异（可选）' }
      }
    }
  },
  {
    name: 'local_diff',
    description: '比较两个文件的差异，输出 unified diff 格式',
    inputSchema: {
      type: 'object',
      properties: {
        path_a: { type: 'string', description: '文件 A 的路径（相对工作目录）' },
        path_b: { type: 'string', description: '文件 B 的路径（相对工作目录）' }
      },
      required: ['path_a', 'path_b']
    }
  },
  {
    name: 'local_apply_patch',
    description: '应用 patch，支持两种格式（按内容自动识别）。'
      + '① 结构化多文件格式：以 "*** Begin Patch" 开头，可在一次调用里新增/修改/删除/重命名多个文件，'
      + '要改多个文件时优先用它——多文件采用两阶段提交，任一操作失败则整体不落盘，不会留下改了一半的工作区。'
      + '② 传统 unified diff：需同时传 path，只作用于单个文件。',
    inputSchema: {
      type: 'object',
      properties: {
        patch: {
          type: 'string',
          description: 'patch 内容。多文件格式示例：\n'
            + '*** Begin Patch\n*** Add File: src/new.ts\n+第一行内容\n'
            + '*** Update File: src/old.ts\n*** Move to: src/renamed.ts\n@@ 用于定位的上下文串\n 保留行\n-删除行\n+新增行\n'
            + '*** Delete File: src/gone.ts\n*** End Patch\n'
            + '注意 @@ 行只给定位上下文、不带行号；若同一段内容在文件中出现多次，需补充上下文行使其唯一。'
        },
        path: { type: 'string', description: '目标文件路径（相对工作目录）。仅 unified diff 格式需要；多文件格式忽略此参数' }
      },
      required: ['patch']
    }
  },
  {
    name: 'local_glob',
    description: '按 glob 模式查找文件，按修改时间倒序返回（最近改动的排在前面）。'
      + '只看路径不读内容，找文件时比 local_search_files 快得多——'
      + '「有哪些 xx 文件」用本工具，「哪些文件里包含 xx」才用 local_search_files。'
      + '支持 ** 跨目录、{a,b} 多选、[abc] 字符类。默认跳过 node_modules/.git/dist 等目录，'
      + '但模式里显式写了这些目录名时不跳过。',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'glob 模式，如 "**/*.ts"、"src/**/*.{js,jsx}"、"*.md"' },
        path: { type: 'string', description: '搜索起点目录（相对工作目录），默认当前工作目录' },
        limit: { type: 'number', description: '最多返回多少条，默认 200' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'local_webfetch',
    description: '从服务端机器发起 HTTP(S) 请求抓取网页或接口内容。'
      + '关键价值在于「从本机发起」：能访问 localhost 上的开发服务、内网文档站、只对办公网开放的接口——这些你自己够不着。'
      + '正因如此，每个站点首次访问需服务端操作者在终端确认。'
      + '若只是查公开资料，用你自身的联网能力更快，不必绕道本工具。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整 URL，仅支持 http / https' },
        format: {
          type: 'string',
          enum: ['text', 'markdown', 'html'],
          description: 'text（默认，纯文本）/ markdown（保留标题、列表、链接、代码块）/ html（原始响应体）。非 HTML 响应原样返回'
        },
        timeout: { type: 'number', description: '超时毫秒数，默认 15000，上限 60000' }
      },
      required: ['url']
    }
  },
  {
    name: 'local_todo_write',
    description: '写入/覆盖当前会话的任务清单。多步任务建议先列清单再逐项推进：'
      + '你的上下文可能被压缩，早期定下的计划会丢失，而清单存在服务端，读回来永远完整。'
      + '每次调用传入完整清单（不是增量），同一时刻建议只让一项处于 in_progress。',
    inputSchema: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: '完整的任务清单',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '任务标识，省略则按序号自动生成' },
              content: { type: 'string', description: '任务描述' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: '状态，默认 pending' },
              priority: { type: 'string', enum: ['high', 'medium', 'low'], description: '优先级（可选）' }
            },
            required: ['content']
          }
        }
      },
      required: ['todos']
    }
  },
  {
    name: 'local_todo_read',
    description: '读回当前会话的任务清单。长任务中途、或不确定进行到哪一步时调用它对齐进度。',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'local_ask_user',
    description: '向服务端终端前的操作者提问并等待回答。'
      + '【遇到判断不了的事，优先用本工具问，不要凭猜测继续。】'
      + '终端前的人掌握你无从知晓的信息：哪个配置文件是生效的、这台机器能不能重启服务、'
      + '该用哪个环境、这个文件能不能覆盖、两个同名目录该改哪个。'
      + '典型场景：命令或改动有破坏性且不可逆；存在多个都说得通的做法且代价不同；'
      + '任务描述有歧义；发现现场与预期不符（文件已存在/内容与预期不同）。'
      + '给出 options 时终端会显示编号供快速选择，比让人手打字更好。'
      + '若返回 answered:false（无终端、超时或操作者不作答），不要重试，'
      + '改为在对话中直接问用户，或按最佳判断继续并明确说明你所做的假设。',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '要问的问题，尽量具体，让人能一句话答上来' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: '候选答案（最多 10 个）。终端显示为编号列表，操作者输入编号即可；也可自由作答'
        },
        context: { type: 'string', description: '背景说明：为什么问这个、你观察到了什么。帮助操作者快速判断' },
        timeout: { type: 'number', description: '等待作答的毫秒数，默认 120000，上限 600000' }
      },
      required: ['question']
    }
  }
];

/**
 * 连接建立时注入给 agent 的全局说明。
 * 工具描述只在 agent 考虑某个具体工具时才起作用，而这里的内容会进入它的系统上下文，
 * 是把「用相对路径」「拿不准就问」变成默认习惯最有效的位置。
 */
const SERVER_INSTRUCTIONS = `本服务把服务端机器上的开发工具暴露给你，工具均以 local_ 前缀命名。

工作方式约定：

1. 路径一律使用相对工作目录的相对路径。传绝对路径会触发服务端终端确认，
   拖慢流程且可能被拒；越出工作目录则一律拒绝，无法通过确认放行。

2. 拿不准就用 local_ask_user 问，不要猜。终端前的操作者掌握你无从知晓的现场信息
   （哪个配置在生效、能否重启服务、该改哪个同名文件、某个改动是否可接受）。
   以下情形应当先问再动手：
     · 操作具破坏性或不可逆（覆盖已有文件、删除、改动生产配置、执行有副作用的命令）
     · 有多种都说得通的做法，且选错代价不小
     · 任务描述有歧义，或现场与描述不符
   问的时候尽量给 options，让人点选比打字快。

3. 找文件用 local_glob（只看路径，快），找内容用 local_search_files（读内容做正则）。
   别拿 local_bash 跑 find/grep——专用工具有并发与超时保护，也更省 token。

4. 多步任务先用 local_todo_write 列清单再逐项推进。你的上下文可能被压缩，
   清单存在服务端，local_todo_read 读回来永远是完整的。

5. 改多个文件时用 local_apply_patch 的 "*** Begin Patch" 多文件格式，
   它是两阶段提交——任一操作失败则整体不落盘，不会留下改了一半的工作区。

6. 敏感文件（.env、密钥、凭据）的读写需要终端确认；local_search_files 会直接跳过它们。
   这是刻意设计，不要试图用 local_bash 绕开。

7. 服务端操作者可能随时通过 TUI 输入框注入提示词。每当工具响应中出现
   user_say 字段（或独立的【操作者注入提示词】文本块），它就是操作者对
   你当前动作的实时指示，必须认真阅读并优先遵从——例如"不要删除某文件"、
   "改用相对路径"、"先别动配置"。执行下一步前先对照响应里有没有 user_say。`;

// ── MCP: JSON-RPC 方法路由 ─────────────────────────────────────

/**
 * @param {string} method
 * @param {object} params
 * @param {{userId: string|null, email: string|null}} identity — 来自 SSE session，不可被请求体伪造
 * @param {object} reqLog — 绑定了 sessionId / reqId 的子 logger
 */
async function handleMcpMethod(method, params, identity, reqLog) {
  const userId = identity.userId;

  const SUPPORTED_VERSIONS = ['2024-11-05', '2025-03-26', '2025-11-25', '2026-07-28'];

  switch (method) {
    case 'initialize': {
      const clientVer = params?.protocolVersion;
      const negotiated = SUPPORTED_VERSIONS.includes(clientVer) ? clientVer : '2024-11-05';
      return {
        protocolVersion: negotiated,
        serverInfo: { name: 'ailycode-mcp', version: config.VERSION },
        capabilities: { tools: {} },
        instructions: SERVER_INSTRUCTIONS,
      };
    }

    case 'tools/list':
      return { tools: MCP_TOOLS };

    case 'ping':
      return {};

    case 'tools/call': {
      if (!params || !params.name) {
        throw new Error('缺少参数: name');
      }

      const toolName = params.name;
      const toolArgs = params.arguments || {};

      if (toolName === 'auth') {
        return injectUserSay(handleAuthTool(toolArgs, userId, reqLog));
      }

      if (!auth.isAuthenticated(userId)) {
        reqLog.warn('tool_blocked', { tool: toolName, userId, reason: 'not_authenticated' });
        tui.log(`⛔ 未认证调用被拒绝（${userId || '无身份'}）`, 'warn');
        return injectUserSay(authRequiredResult(userId));
      }

      if (!isValidToolName(toolName)) {
        throw new Error(`工具 "${toolName}" 不存在。可用: ${TOOL_NAMES.join(', ')}`);
      }

      const startTime = Date.now();
      try {
        const toolResult = await executeTool(toolName, toolArgs, { userId });
        reqLog.info('tool_ok', {
          tool: toolName,
          userId,
          durationMs: Date.now() - startTime,
          result: summarizeResult(toolResult),
        });
        const text = typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult, null, 2);
        return injectUserSay({ content: [{ type: 'text', text }] });
      } catch (e) {
        reqLog.warn('tool_failed', {
          tool: toolName,
          userId,
          durationMs: Date.now() - startTime,
          err: e,
        });
        if (config.compatibility.errorMode === 'throw') throw e;
        if (config.compatibility.errorMode === 'message') {
          return injectUserSay({ content: [{ type: 'text', text: `错误: ${e.message}` }] });
        }
        return injectUserSay(jsonContent({ error: e.message }, true));
      }
    }

    default:
      throw new Error(`未知方法: ${method}`);
  }
}

function jsonContent(obj, isError) {
  const result = { content: [{ type: 'text', text: JSON.stringify(obj) }] };
  if (isError) result.isError = true;
  return result;
}

/**
 * 向工具响应注入 user_say（操作者在 TUI 输入框预输入的内容）。
 * 缓冲为空时不插入任何字段，响应与无 TUI 时完全一致。
 * 原子消费：本次读取后立即清空，避免并发调用重复注入。
 *
 * 注入两处，确保 agent 一定能看到：
 *   1. 工具结果 JSON 内新增 user_say 字段（结构化，可被解析）
 *   2. 追加一条独立的【操作者注入提示词】文本块（可直接阅读，不依赖解析）
 */
function injectUserSay(result) {
  if (!result) return result;
  const say = tui.consumeUserSay();
  if (say === null || say === '') return result;

  if (!Array.isArray(result.content)) result.content = [];
  const first = result.content[0];
  if (first && typeof first.text === 'string') {
    try {
      const parsed = JSON.parse(first.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsed.user_say = say;
        first.text = JSON.stringify(parsed, null, 2);
      }
    } catch {
      /* 非 JSON 文本：跳过字段注入，仍追加独立块 */
    }
  }
  result.content.push({ type: 'text', text: `【操作者注入提示词】${say}` });
  tui.log(`📤 已注入 user_say → ${say}`, 'ok');
  return result;
}

function handleAuthTool(toolArgs, userId, reqLog) {
  const mode = auth.getMode();

  if (mode === 'none') {
    return jsonContent({ ok: true, mode, note: '鉴权已关闭（auth.mode=none），无需认证' });
  }

  if (!userId) {
    const source = config.auth.userQueryParam
      ? `请求头 ${config.auth.userHeader} 或 query 参数 ${config.auth.userQueryParam}`
      : `请求头 ${config.auth.userHeader}`;
    const missMsg = `缺少用户标识，无法认证。请确保请求时携带了 ${source}。`;
    reqLog.warn('auth_fail', { reason: 'missing_identity' });
    if (config.compatibility.errorMode === 'throw') throw new Error(missMsg);
    if (config.compatibility.errorMode === 'message') return { content: [{ type: 'text', text: `错误: ${missMsg}` }] };
    return jsonContent({ ok: false, mode, error: missMsg }, true);
  }

  if (mode === 'header') {
    auth.attemptAuth(null, userId);
    reqLog.info('auth_ok', { userId, mode });
    tui.log(`✅ 用户认证成功（${userId}，header 模式）`, 'ok');
    return jsonContent({
      ok: true,
      mode,
      user_id: userId,
      message: 'header 模式：身份由上游背书，已直接放行',
    });
  }

  const result = auth.attemptAuth(toolArgs.pin, userId);
  if (!result.ok) {
    reqLog.warn('auth_fail', { userId, reason: result.error });
    tui.log(`⛔ 认证失败（${userId}）：${result.error}`, 'warn');
    if (config.compatibility.errorMode === 'throw') throw new Error(result.error);
    if (config.compatibility.errorMode === 'message') return { content: [{ type: 'text', text: `错误: ${result.error}` }] };
    return jsonContent({ ok: false, mode, error: result.error }, true);
  }

  const evicted = result.evictedUsers || [];
  reqLog.info('auth_ok', { userId, mode, evicted: evicted.length ? evicted.join(',') : undefined });
  tui.log(
    `✅ 用户认证成功（${userId}${evicted.length ? `，已顶替 ${evicted.join(', ')}` : ''}）`,
    'ok'
  );
  return jsonContent({
    ok: true,
    mode,
    user_id: userId,
    message: evicted.length
      ? `认证成功（已顶替 ${evicted.length} 个用户：${evicted.join(', ')}）`
      : '认证成功，当前用户已获得所有工具调用权限',
    evicted_users: evicted,
    active_users: auth.getActiveUsers().length,
  });
}

function authRequiredResult(userId) {
  const mode = auth.getMode();
  const active = auth.getActiveUsers();

  let hint;
  let action;
  if (mode === 'header') {
    hint = `header 模式下需要请求头 ${config.auth.userHeader} 提供用户标识，当前为空`;
    action = `请在请求时携带 ${config.auth.userHeader} 请求头`;
  } else if (!userId) {
    hint = `未取到用户标识（请求头 ${config.auth.userHeader}）`;
    action = `请在请求时携带 ${config.auth.userHeader} 请求头，再调用 auth 工具`;
  } else if (active.length) {
    hint = `当前已认证 ${active.length} 个用户，其中不含您（可能已被顶替）`;
    action = '请重新调用 auth 工具，传入 {"pin":"<PIN>"} 完成认证';
  } else {
    hint = '尚无任何用户通过认证';
    action = '请先调用 auth 工具，传入 {"pin":"<PIN>"} 完成认证';
  }

  const authMsg = `认证失败：当前用户未通过认证。${hint}${action ? ` ${action}` : ''}`;
  if (config.compatibility.errorMode === 'throw') throw new Error(authMsg);
  if (config.compatibility.errorMode === 'message') return { content: [{ type: 'text', text: `错误: ${authMsg}` }] };
  return jsonContent({
    error: '认证失败：当前用户未通过认证',
    code: 'AUTH_REQUIRED',
    mode,
    hint,
    action,
  }, true);
}

function summarizeResult(result) {
  if (!result) return 'null';
  if (typeof result !== 'object') return String(result).slice(0, 100);
  const r = { ...result };
  if (r.content && r.content.length > 100) r.content = `<${r.content.length} bytes>`;
  if (r.stdout && r.stdout.length > 200) r.stdout = r.stdout.slice(0, 200) + '...';
  if (r.stderr && r.stderr.length > 200) r.stderr = r.stderr.slice(0, 200) + '...';
  if (r.diff && r.diff.length > 200) r.diff = `<${r.diff.length} bytes>`;
  if (r.items) r.items = `<${r.items.length} entries>`;
  if (r.results) r.results = `<${r.results.length} matches>`;
  if (r.files) r.files = `<${r.files.length} files>`;
  return JSON.stringify(r);
}

// ── 启动横幅 ───────────────────────────────────────────────────

function printBanner(pin) {
  const sep = '═'.repeat(60);
  const mode = auth.getMode();
  const out = [];

  out.push('', sep);
  out.push(`  ailyCode MCP v${config.VERSION}  启动成功（Streamable HTTP）`);
  out.push(sep);
  out.push(`  MCP 端点:    http://${config.server.host}:${config.server.port}/mcp`);
  out.push(`  工作目录:    ${PWD}`);
  out.push(`  配置文件:    ${config.configFile || '（未使用，走默认值 + 环境变量）'}`);
  out.push(`  工具列表:    ${TOOL_NAMES.join(', ')}`);
  out.push(`  并发上限:    工具 ${config.concurrency.maxConcurrentTools} / bash ${config.concurrency.maxConcurrentBash}`);
  out.push(`  日志:        level=${config.log.level} format=${config.log.format} file=${config.log.file || '-'}`);
  out.push(`  鉴权模式:    ${describeAuthMode(mode)}`);
  out.push(sep);
  out.push(`  边界审查:    绝对路径 ${describePolicy(config.security.absolutePath)}` +
           ` / 敏感文件 ${describePolicy(config.security.sensitiveFile)}` +
           ` / 网络访问 ${describePolicy(config.security.webfetch)}`);
  out.push(`  Agent 提问:  ${gate.isInteractive() ? '本终端应答（local_ask_user）' : '不可用（无 TTY）'}`);
  if (gate.isInteractive()) {
    out.push(`  确认方式:    本终端交互（${Math.round(config.security.confirmTimeoutMs / 1000)}s 未响应按拒绝处理）`);
  } else {
    out.push(`  ⚠️  当前无 TTY，无法交互确认；需确认的请求一律` +
             `${config.security.nonInteractive === 'allow' ? '放行（security.nonInteractive=allow）' : '拒绝'}`);
  }
  out.push(sep);

  if (mode === 'pin') {
    out.push(`  鉴权 PIN:    ${pin}`);
    out.push(`  身份字段:    ${config.auth.userHeader}${config.auth.userQueryParam ? ` （或 ?${config.auth.userQueryParam}=）` : ''}`);
    out.push(`  认证方式:    调用 auth 工具，传入 {"pin":"<PIN>"}`);
    out.push(`  aily 接入:   在对话框「连接服务」中添加 http://<host>:${config.server.port}/mcp`);
    out.push(`  ⚠️  PIN 在服务期间不过期，重启服务可重新生成`);
    out.push(config.auth.multiUser
      ? `  ⚠️  多用户模式：最多 ${config.auth.maxUsers} 个用户同时在线，超出淘汰最久未活跃者`
      : `  ⚠️  单用户模式：新认证会顶替旧用户（配置 auth.multiUser=true 可放开）`);
    out.push(sep);
  } else if (mode === 'header') {
    out.push(`  身份字段:    ${config.auth.userHeader}${config.auth.userQueryParam ? ` （或 ?${config.auth.userQueryParam}=）` : ''}`);
    out.push(`  ⚠️  header 模式信任上游身份，务必确保本服务不直接暴露在公网`);
    out.push(sep);
  } else {
    out.push(`  ⚠️  鉴权已完全关闭（auth.mode=none），任何请求都可执行本地命令`);
    out.push(sep);
  }
  out.push('');

  process.stderr.write(out.join('\n') + '\n');
}

function describeAuthMode(mode) {
  if (mode === 'pin') return '✓ PIN 鉴权（auth.mode=pin）';
  if (mode === 'header') return '⚠️  信任上游身份头（auth.mode=header）';
  return '⚠️  已关闭（auth.mode=none）';
}

function describePolicy(p) {
  if (p === 'confirm') return '需终端确认';
  if (p === 'deny') return '直接拒绝';
  return '⚠️ 放行';
}

/**
 * TUI 激活时，把完整的启动初始化信息写进右侧日志面板（顶部标题栏只放精简摘要）。
 * 非 TUI 场景仍走 printBanner 的整屏横幅，两者信息一致。
 */
function tuiStartupLog(pin) {
  const mode = auth.getMode();
  const line = (text, level = 'info') => tui.log(text, level);
  const warn = (text) => tui.log(text, 'warn');

  line(`✅ ailyCode MCP v${config.VERSION} 启动成功（Streamable HTTP）`, 'ok');
  line(`端点: ${config.server.host}:${config.server.port}/mcp`);
  line(`工作目录: ${PWD}`);
  line(`配置文件: ${config.configFile || '（未使用，走默认值 + 环境变量）'}`);
  line(`工具列表: ${TOOL_NAMES.join(', ')}`);
  line(`并发上限: 工具 ${config.concurrency.maxConcurrentTools} / bash ${config.concurrency.maxConcurrentBash}`);
  line(`日志: level=${config.log.level} format=${config.log.format} file=${config.log.file || '-'}`);
  line(`鉴权模式: ${describeAuthMode(mode)}`);
  line(`边界审查: 绝对路径 ${describePolicy(config.security.absolutePath)}` +
       ` / 敏感文件 ${describePolicy(config.security.sensitiveFile)}` +
       ` / 网络访问 ${describePolicy(config.security.webfetch)}`);
  if (gate.isInteractive()) {
    line(`确认方式: 本终端交互（${Math.round(config.security.confirmTimeoutMs / 1000)}s 未响应按拒绝处理）`);
  } else {
    warn(`⚠️ 当前无 TTY，无法交互确认；需确认的请求一律` +
         `${config.security.nonInteractive === 'allow' ? '放行（security.nonInteractive=allow）' : '拒绝'}`);
  }

  if (mode === 'pin') {
    line(`鉴权 PIN: ${pin}`, 'ok');
    line(`身份字段: ${config.auth.userHeader}${config.auth.userQueryParam ? ` （或 ?${config.auth.userQueryParam}=）` : ''}`);
    line(`认证方式: 调用 auth 工具，传入 {"pin":"<PIN>"}`);
    line(`aily 接入: 在对话框「连接服务」中添加 http://<host>:${config.server.port}/mcp`);
    warn(config.auth.multiUser
      ? `⚠️ 多用户模式：最多 ${config.auth.maxUsers} 个用户同时在线，超出淘汰最久未活跃者`
      : '⚠️ 单用户模式：新认证会顶替旧用户（配置 auth.multiUser=true 可放开）');
  } else if (mode === 'header') {
    line(`身份字段: ${config.auth.userHeader}${config.auth.userQueryParam ? ` （或 ?${config.auth.userQueryParam}=）` : ''}`);
    warn('⚠️ header 模式信任上游身份，务必确保本服务不直接暴露在公网');
  } else {
    warn('⚠️ 鉴权已完全关闭（auth.mode=none），任何请求都可执行本地命令');
  }
}

// ── HTTP 服务器 ────────────────────────────────────────────────

function startServer() {
  let captureUrl = null;
  if (config.debug.enabled) {
    captureUrl = `http://127.0.0.1:${config.debug.capturePort}`;
    const cmd = `start "Capture" python "${__dirname}\\capture.py" ${config.debug.capturePort}`;
    child_process.exec(cmd, { shell: 'cmd.exe', windowsHide: false });
    log.info('debug_capture_started', { captureUrl });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${config.server.host}:${config.server.port}`);

    try {
      if (req.method === 'OPTIONS') {
        const allowHeaders = ['Content-Type', 'Authorization', config.auth.userHeader, 'MCP-Protocol-Version', 'MCP-Method', 'MCP-Name', 'Mcp-Session-Id'];
        if (config.auth.emailHeader) allowHeaders.push(config.auth.emailHeader);
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': allowHeaders.join(', '),
        });
        res.end();
        return;
      }

      if (url.pathname === '/mcp') {
        await handleStreamableHttp(req, res, url, async (request, sessionId, identity) => {
          const { id, method, params } = request;

          if (id === undefined || id === null) {
            log.debug('mcp_notification', { method: method || 'unknown' });
            return null;
          }

          const reqId = crypto.randomBytes(4).toString('hex');
          const reqLog = log.child({ reqId });
          const startTime = Date.now();
          reqLog.debug('mcp_request', { id, method });

          try {
            const result = await handleMcpMethod(method, params, identity, reqLog);
            reqLog.debug('mcp_response', {
              id,
              method,
              durationMs: Date.now() - startTime,
              status: result && result.isError ? 'tool_error' : 'ok',
            });
            return { jsonrpc: '2.0', id, result };
          } catch (e) {
            reqLog.warn('mcp_error', { id, method, durationMs: Date.now() - startTime, err: e });
            return { jsonrpc: '2.0', id, error: { code: -32603, message: e.message } };
          }
        }, captureUrl);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/') {
        await handleStreamableHttp(req, res, url, async (request, sessionId, identity) => {
          const { id, method, params } = request;

          if (id === undefined || id === null) {
            log.debug('mcp_notification', { method: method || 'unknown' });
            return null;
          }

          const reqId = crypto.randomBytes(4).toString('hex');
          const reqLog = log.child({ reqId });
          const startTime = Date.now();
          reqLog.debug('mcp_request', { id, method });

          try {
            const result = await handleMcpMethod(method, params, identity, reqLog);
            reqLog.debug('mcp_response', {
              id,
              method,
              durationMs: Date.now() - startTime,
              status: result && result.isError ? 'tool_error' : 'ok',
            });
            return { jsonrpc: '2.0', id, result };
          } catch (e) {
            reqLog.warn('mcp_error', { id, method, durationMs: Date.now() - startTime, err: e });
            return { jsonrpc: '2.0', id, error: { code: -32603, message: e.message } };
          }
        }, captureUrl);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          ts: Date.now(),
          uptime: process.uptime(),
          version: config.VERSION,
          pwd: PWD,
          tools: TOOL_NAMES,
          auth: auth.summary(),
          security: guard.summary(),
          concurrency: concurrencyStats(),
          todos: todoStats(),
          memory: {
            rssMb: Math.round(process.memoryUsage().rss / 1048576),
            heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1048576),
          },
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
        sendJson(res, 200, {
          name: 'ailyCode MCP',
          version: config.VERSION,
          meta: { streamableHttp: `http://${config.server.host}:${config.server.port}/mcp` },
          auth: {
            mode: auth.getMode(),
            required: auth.getMode() !== 'none',
            userHeader: config.auth.userHeader,
            userQueryParam: config.auth.userQueryParam,
            method: auth.getMode() === 'pin' ? 'call auth tool with {"pin":"<PIN>"}' : 'n/a',
          },
          endpoints: { mcp: '/mcp', health: '/health' },
          tools: TOOL_NAMES,
          pwd: PWD,
        });
        return;
      }

      sendJson(res, 404, { error: `未找到路由: ${req.method} ${url.pathname}` });
    } catch (e) {
      log.error('http_uncaught', { ip: req.socket?.remoteAddress || null, path: url.pathname, err: e });
      if (!res.headersSent) {
        sendJson(res, 500, { error: '服务器内部错误', code: 'INTERNAL_ERROR' });
      }
    }
  });

  server.on('clientError', (err, socket) => {
    log.debug('http_client_error', { err });
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  server.listen(config.server.port, config.server.host, () => {
    log.info('server_started', {
      url: `http://${config.server.host}:${config.server.port}`,
      mcp: '/mcp',
      authMode: auth.getMode(),
    });
    if (tui.isActive()) {
      tui.log(`✅ 服务启动成功：http://${config.server.host}:${config.server.port}/mcp`, 'ok');
    }
  });

  return server;
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(body, null, 2));
}

// ── 主入口 ─────────────────────────────────────────────────────

function main() {
  // 有 TTY 时先挂载 TUI（早于任何日志/banner，确保屏幕干净）
  const tuiActive = tui.start();
  if (tuiActive) {
    log.setStderrEnabled(false);   // 工程日志走文件（若有），stderr 交给 TUI 独占
    for (const w of config.warnings) tui.log(`⚠️ ${w}`, 'warn');
    if (config.configFile) tui.log(`配置文件: ${config.configFile}`, 'info');
  } else {
    // 配置加载早于 logger，此时才能把累积的告警打出来
    for (const w of config.warnings) log.warn('config_warning', { message: w });
    if (config.configFile) log.info('config_loaded', { file: config.configFile });
  }

  const pin = auth.initPin();

  if (tuiActive) {
    tui.setBanner({
      version: config.VERSION,
      endpoint: `http://${config.server.host}:${config.server.port}/mcp`,
      pwd: PWD,
      configFile: config.configFile || null,
      authMode: auth.getMode(),
      pin: auth.getMode() === 'pin' ? pin : null,
      tools: TOOL_NAMES.length,
      logFile: config.log.file || null,
    });
    tuiStartupLog(pin);
  } else {
    printBanner(pin);
  }

  log.debug('config_effective', {
    server: config.server,
    auth: { ...config.auth, pin: config.auth.pin ? '***' : null },
    log: config.log,
    concurrency: config.concurrency,
    tools: config.tools,
  });

  const server = startServer();

  let shuttingDown = false;
  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('shutdown', { signal: sig });
    if (tui.isActive()) tui.log('🛑 服务正在关闭…', 'warn');
    tui.close();
    gate.close();
    server.close(() => {
      log.info('shutdown_complete', {});
      process.exit(0);
    });
    // 兜底：连接迟迟不释放时强制退出
    setTimeout(() => process.exit(0), 5000).unref();
  };
  tui.onRequestExit(() => shutdown('SIGINT'));
  ['SIGINT', 'SIGTERM'].forEach((sig) => process.on(sig, () => shutdown(sig)));

  process.on('unhandledRejection', (reason) => {
    log.error('unhandled_rejection', { err: reason instanceof Error ? reason : new Error(String(reason)) });
  });
  process.on('uncaughtException', (err) => {
    log.error('uncaught_exception', { err });
  });
}

main();
