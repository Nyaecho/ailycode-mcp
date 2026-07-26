'use strict';
/**
 * MCP SSE Transport — 管理 SSE 连接和消息路由
 *
 * 协议：MCP JSON-RPC 2.0 over SSE
 *   1. Client → GET /sse（建立 SSE 长连接）
 *   2. Server → event: endpoint  data: /message?sessionId=xxx
 *   3. Client → POST /message?sessionId=xxx（发送 JSON-RPC 请求）
 *   4. Server → event: message  data: <JSON-RPC 响应>
 *
 * 多会话：每个 SSE 连接一个 session，互不干扰；同一 session 上的多个 POST 可并发处理
 * 身份：连接建立时按 config.auth.userHeader / userQueryParam 提取标识并绑定到 session，
 *      之后每次调用都从 session 取，不信任 POST body 里的任何身份字段
 *
 * v2.3.0 修正：
 *   - notification（无 id）不再回推 `data: null`，按协议静默处理
 *   - POST body 增加大小上限，防止超大请求体打爆内存
 *   - 空闲连接定期发送心跳注释帧，避免被反向代理按空闲超时掐断
 */

const crypto = require('crypto');

const config = require('./../config');
const log = require('./../logger');

/** sessionId → { res, identity, createdAt, keepAlive } */
const sessions = new Map();

function generateSessionId() {
  return 'sse_' + crypto.randomBytes(16).toString('hex');
}

/**
 * 按配置从请求中提取身份标识
 * @returns {{userId: string|null, email: string|null}}
 */
function extractIdentity(req, parsedUrl) {
  const headerName = config.auth.userHeader;
  let userId = headerName ? req.headers[headerName] : null;

  if (!userId && config.auth.userQueryParam && parsedUrl) {
    userId = parsedUrl.searchParams.get(config.auth.userQueryParam);
  }
  if (Array.isArray(userId)) userId = userId[0];

  const emailHeader = config.auth.emailHeader;
  let email = emailHeader ? req.headers[emailHeader] : null;
  if (Array.isArray(email)) email = email[0];

  return {
    userId: userId ? String(userId) : null,
    email: email ? String(email) : null,
  };
}

function unregisterSession(sessionId) {
  const s = sessions.get(sessionId);
  if (s && s.keepAlive) clearInterval(s.keepAlive);
  sessions.delete(sessionId);
}

function getSessionIdentity(sessionId) {
  const s = sessions.get(sessionId);
  return s ? s.identity : { userId: null, email: null };
}

function getSessionCount() {
  return sessions.size;
}

function getSessionIds() {
  return Array.from(sessions.keys());
}

/** 向指定 session 推送 SSE 事件；连接已断则清理并返回 false */
function sendSseEvent(sessionId, event, data) {
  const s = sessions.get(sessionId);
  if (!s) return false;
  try {
    s.res.write(`event: ${event}\ndata: ${data}\n\n`);
    return true;
  } catch (e) {
    log.debug('sse_write_failed', { sessionId, err: e });
    unregisterSession(sessionId);
    return false;
  }
}

/**
 * 处理 SSE 连接请求 GET /sse
 */
function handleSseConnect(req, res, parsedUrl) {
  const sessionId = generateSessionId();
  const identity = extractIdentity(req, parsedUrl);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',       // 让 nginx 不缓冲 SSE
    'Access-Control-Allow-Origin': '*',
    'X-Session-Id': sessionId,
  });

  sessions.set(sessionId, { res, identity, createdAt: Date.now(), keepAlive: null });

  // 心跳：注释帧不会被 SSE 客户端当作事件，仅用于保活
  const interval = config.server.sseKeepAliveMs;
  if (interval > 0) {
    const timer = setInterval(() => {
      const s = sessions.get(sessionId);
      if (!s) return;
      try {
        s.res.write(': keepalive\n\n');
      } catch {
        unregisterSession(sessionId);
      }
    }, interval);
    if (typeof timer.unref === 'function') timer.unref();
    sessions.get(sessionId).keepAlive = timer;
  }

  sendSseEvent(sessionId, 'endpoint', `/message?sessionId=${sessionId}`);
  res.write(':ok\n\n');

  log.info('sse_connect', {
    sessionId,
    userId: identity.userId,
    email: identity.email,
    sessions: sessions.size,
  });

  const cleanup = () => {
    if (!sessions.has(sessionId)) return;
    unregisterSession(sessionId);
    log.info('sse_disconnect', { sessionId, sessions: sessions.size });
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
}

/** 读取请求体，超过上限即中止 */
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error(`请求体过大（>${maxBytes} 字节）`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

/**
 * 处理 MCP 消息请求 POST /message
 * @param {Function} handleJsonRpc — (request, sessionId, identity) => Promise<response|null>
 */
async function handleSseMessage(req, res, parsedUrl, handleJsonRpc) {
  const sessionId = parsedUrl.searchParams.get('sessionId');

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (!sessionId || !sessions.has(sessionId)) {
    log.warn('sse_invalid_session', { sessionId: sessionId || null });
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: '无效或过期的 sessionId，请重新连接 /sse' }
    }));
    return;
  }

  let raw;
  try {
    raw = await readBody(req, config.server.maxBodyBytes);
  } catch (e) {
    log.warn('sse_body_rejected', { sessionId, err: e });
    if (!res.headersSent) {
      res.writeHead(413, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: e.message } }));
    }
    return;
  }

  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } }));
    return;
  }

  const identity = getSessionIdentity(sessionId);

  try {
    const response = await handleJsonRpc(request, sessionId, identity);

    // notification（无 id）无响应可推，按协议直接确认收到
    if (response === null || response === undefined) {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (sendSseEvent(sessionId, 'message', JSON.stringify(response))) {
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } else {
      res.writeHead(410, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'SSE 连接已断开' }));
    }
  } catch (e) {
    log.error('sse_handler_error', { sessionId, err: e });
    sendSseEvent(sessionId, 'message', JSON.stringify({
      jsonrpc: '2.0',
      id: request.id ?? null,
      error: { code: -32603, message: e.message },
    }));
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  }
}

/** 关闭全部 SSE 连接（优雅退出时调用） */
function closeAllSessions() {
  for (const id of Array.from(sessions.keys())) {
    const s = sessions.get(id);
    unregisterSession(id);
    try { s.res.end(); } catch { /* 连接可能已断 */ }
  }
}

module.exports = {
  handleSseConnect,
  handleSseMessage,
  getSessionCount,
  getSessionIds,
  getSessionIdentity,
  sendSseEvent,
  closeAllSessions,
  extractIdentity,
};
