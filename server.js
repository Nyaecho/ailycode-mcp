'use strict';
/**
 * ailyCode MCP Server — HTTP (MCP SSE)
 *
 * 通过 SSE (Server-Sent Events) 传输，供 aily 平台的「连接服务」接入。
 *   协议：MCP JSON-RPC 2.0 over SSE
 *     - GET  /sse       建立 SSE 长连接，返回 endpoint 事件
 *     - POST /message   接收 JSON-RPC 请求，通过 SSE 推送响应
 *     - GET  /health    健康检查（认证状态 / 会话数 / 并发水位）
 *     - GET  /          服务信息
 *   接入方式：在 aily 对话框「连接服务」中添加 http://<host>:<port>/sse
 *
 * 鉴权由 config.auth.mode 决定（pin / header / none），身份字段名可在配置文件中自定义。
 * 身份始终取自 SSE session（连接时从请求头读取），不采信 POST body 中的任何身份字段。
 */

const http = require('http');
const crypto = require('crypto');

const config = require('./lib/config');
const log = require('./lib/logger');
const auth = require('./lib/auth');
const { TOOL_NAMES, isValidToolName, executeTool, concurrencyStats } = require('./lib/tools/registry');
const { PWD } = require('./lib/security/pwd');
const guard = require('./lib/security/guard');
const { gate } = require('./lib/security/consent');
const {
  handleSseConnect,
  handleSseMessage,
  getSessionCount,
  closeAllSessions,
} = require('./lib/sse/transport');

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
    description: '在本地执行 shell 命令，支持 Windows (cmd/powershell) 和 Unix (bash/sh)。返回 stdout、stderr 和退出码。',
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
    description: '写入或覆盖本地文件',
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
    description: '应用 unified diff 格式的 patch 到文件',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标文件路径（相对工作目录）' },
        patch: { type: 'string', description: 'unified diff 格式的 patch 内容' }
      },
      required: ['path', 'patch']
    }
  }
];

// ── MCP: JSON-RPC 方法路由 ─────────────────────────────────────

/**
 * @param {string} method
 * @param {object} params
 * @param {{userId: string|null, email: string|null}} identity — 来自 SSE session，不可被请求体伪造
 * @param {object} reqLog — 绑定了 sessionId / reqId 的子 logger
 */
async function handleMcpMethod(method, params, identity, reqLog) {
  const userId = identity.userId;

  switch (method) {
    case 'initialize':
      return {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'ailycode-mcp', version: config.VERSION },
        capabilities: { tools: {} }
      };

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
        return handleAuthTool(toolArgs, userId, reqLog);
      }

      if (!auth.isAuthenticated(userId)) {
        reqLog.warn('tool_blocked', { tool: toolName, userId, reason: 'not_authenticated' });
        return authRequiredResult(userId);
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
        return { content: [{ type: 'text', text }] };
      } catch (e) {
        reqLog.warn('tool_failed', {
          tool: toolName,
          userId,
          durationMs: Date.now() - startTime,
          err: e,
        });
        throw e;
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

function handleAuthTool(toolArgs, userId, reqLog) {
  const mode = auth.getMode();

  if (mode === 'none') {
    return jsonContent({ ok: true, mode, note: '鉴权已关闭（auth.mode=none），无需认证' });
  }

  if (!userId) {
    const source = config.auth.userQueryParam
      ? `请求头 ${config.auth.userHeader} 或 query 参数 ${config.auth.userQueryParam}`
      : `请求头 ${config.auth.userHeader}`;
    reqLog.warn('auth_fail', { reason: 'missing_identity' });
    return jsonContent({
      ok: false,
      mode,
      error: `缺少用户标识，无法认证。请确保建立 /sse 连接时携带了 ${source}。`,
    }, true);
  }

  if (mode === 'header') {
    auth.attemptAuth(null, userId);
    reqLog.info('auth_ok', { userId, mode });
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
    return jsonContent({ ok: false, mode, error: result.error }, true);
  }

  const evicted = result.evictedUsers || [];
  reqLog.info('auth_ok', { userId, mode, evicted: evicted.length ? evicted.join(',') : undefined });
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
    action = `请在建立 /sse 连接时携带 ${config.auth.userHeader} 请求头`;
  } else if (!userId) {
    hint = `未取到用户标识（请求头 ${config.auth.userHeader}）`;
    action = `请在建立 /sse 连接时携带 ${config.auth.userHeader} 请求头，再调用 auth 工具`;
  } else if (active.length) {
    hint = `当前已认证 ${active.length} 个用户，其中不含您（可能已被顶替）`;
    action = '请重新调用 auth 工具，传入 {"pin":"<PIN>"} 完成认证';
  } else {
    hint = '尚无任何用户通过认证';
    action = '请先调用 auth 工具，传入 {"pin":"<PIN>"} 完成认证';
  }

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
  out.push(`  ailyCode MCP v${config.VERSION}  启动成功（MCP SSE）`);
  out.push(sep);
  out.push(`  MCP SSE:     http://${config.server.host}:${config.server.port}/sse`);
  out.push(`  工作目录:    ${PWD}`);
  out.push(`  配置文件:    ${config.configFile || '（未使用，走默认值 + 环境变量）'}`);
  out.push(`  工具列表:    ${TOOL_NAMES.join(', ')}`);
  out.push(`  并发上限:    工具 ${config.concurrency.maxConcurrentTools} / bash ${config.concurrency.maxConcurrentBash}`);
  out.push(`  日志:        level=${config.log.level} format=${config.log.format} file=${config.log.file || '-'}`);
  out.push(`  鉴权模式:    ${describeAuthMode(mode)}`);
  out.push(sep);
  out.push(`  边界审查:    绝对路径 ${describePolicy(config.security.absolutePath)}` +
           ` / 敏感文件 ${describePolicy(config.security.sensitiveFile)}`);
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
    out.push(`  aily 接入:   在对话框「连接服务」中添加 http://<host>:${config.server.port}/sse`);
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

// ── HTTP / SSE 服务器 ──────────────────────────────────────────

function startServer() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${config.server.host}:${config.server.port}`);

    try {
      if (req.method === 'OPTIONS') {
        const allowHeaders = ['Content-Type', 'Authorization', config.auth.userHeader];
        if (config.auth.emailHeader) allowHeaders.push(config.auth.emailHeader);
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': allowHeaders.join(', '),
        });
        res.end();
        return;
      }

      if (req.method === 'GET' && url.pathname === '/sse') {
        handleSseConnect(req, res, url);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/message') {
        await handleSseMessage(req, res, url, async (request, sessionId, identity) => {
          const { id, method, params } = request;

          if (id === undefined || id === null) {
            log.debug('sse_notification', { sessionId, method: method || 'unknown' });
            return null;
          }

          const reqId = crypto.randomBytes(4).toString('hex');
          const reqLog = log.child({ sessionId, reqId });
          const startTime = Date.now();
          reqLog.debug('rpc_request', { id, method });

          try {
            const result = await handleMcpMethod(method, params, identity, reqLog);
            reqLog.debug('rpc_response', {
              id,
              method,
              durationMs: Date.now() - startTime,
              status: result && result.isError ? 'tool_error' : 'ok',
            });
            return { jsonrpc: '2.0', id, result };
          } catch (e) {
            reqLog.warn('rpc_error', { id, method, durationMs: Date.now() - startTime, err: e });
            return { jsonrpc: '2.0', id, error: { code: -32603, message: e.message } };
          }
        });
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
          transports: { sse: { sessions: getSessionCount() } },
          concurrency: concurrencyStats(),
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
          transports: { sse: `http://${config.server.host}:${config.server.port}/sse` },
          auth: {
            mode: auth.getMode(),
            required: auth.getMode() !== 'none',
            userHeader: config.auth.userHeader,
            userQueryParam: config.auth.userQueryParam,
            method: auth.getMode() === 'pin' ? 'call auth tool with {"pin":"<PIN>"}' : 'n/a',
          },
          endpoints: { sse: '/sse', message: '/message', health: '/health' },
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
      sse: '/sse',
      authMode: auth.getMode(),
    });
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
  // 配置加载早于 logger，此时才能把累积的告警打出来
  for (const w of config.warnings) log.warn('config_warning', { message: w });
  if (config.configFile) log.info('config_loaded', { file: config.configFile });

  const pin = auth.initPin();
  printBanner(pin);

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
    gate.close();
    closeAllSessions();
    server.close(() => {
      log.info('shutdown_complete', {});
      process.exit(0);
    });
    // 兜底：连接迟迟不释放时强制退出
    setTimeout(() => process.exit(0), 5000).unref();
  };
  ['SIGINT', 'SIGTERM'].forEach((sig) => process.on(sig, () => shutdown(sig)));

  process.on('unhandledRejection', (reason) => {
    log.error('unhandled_rejection', { err: reason instanceof Error ? reason : new Error(String(reason)) });
  });
  process.on('uncaughtException', (err) => {
    log.error('uncaught_exception', { err });
  });
}

main();
