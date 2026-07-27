'use strict';

const http = require('http');
const config = require('../config');
const log = require('../logger');
const { extractIdentity } = require('../util/identity');
const { readBody } = require('../util/read-body');

const SUPPORTED_VERSIONS = ['2024-11-05', '2025-03-26', '2025-11-25', '2026-07-28'];

const MCP_ERROR = {
  PARSE_ERROR:       { code: -32700, message: 'JSON 解析失败' },
  METHOD_NOT_FOUND:  { code: -32601, message: 'Method not found' },
  INVALID_PARAMS:    { code: -32602, message: '无效参数' },
  INTERNAL_ERROR:    { code: -32603, message: '内部错误' },
  HEADER_MISMATCH:   { code: -32020, message: 'Header mismatch' },
  UNSUPPORTED_VERSION: { code: -32022, message: '不支持的协议版本' },
};

function jsonError(id, err) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code: err.code, message: err.message } };
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function send405(res) {
  res.writeHead(405, { 'Content-Type': 'application/json', 'Allow': 'POST' });
  res.end(JSON.stringify(jsonError(null, MCP_ERROR.METHOD_NOT_FOUND)));
}

function logToCapture(captureUrl, data) {
  const body = JSON.stringify(data);
  const url = new URL(captureUrl);
  const opts = {
    hostname: url.hostname, port: url.port,
    path: '/', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  };
  const req = http.request(opts, () => {});
  req.on('error', () => {});
  req.write(body);
  req.end();
}

function tryParse(str) {
  try { return JSON.parse(str); } catch { return str; }
}

function sendCapture(captureUrl, req, parsedUrl, rawBody, responseBody, parsedRequest) {
  logToCapture(captureUrl, {
    method: req.method,
    path: parsedUrl.pathname,
    headers: req.headers,
    request: rawBody ? tryParse(rawBody) : null,
    response: responseBody ? tryParse(responseBody) : null,
    id: parsedRequest?.id ?? null,
    method_name: parsedRequest?.method ?? null,
  });
}

async function handleStreamableHttp(req, res, parsedUrl, handleJsonRpc, captureUrl) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, MCP-Protocol-Version, MCP-Method, MCP-Name, Mcp-Session-Id');

  if (req.method !== 'POST') {
    send405(res);
    return;
  }

  const mcpMethod = req.headers['mcp-method'];
  const protoVer = req.headers['mcp-protocol-version'];

  let raw;
  try {
    raw = await readBody(req, config.server.maxBodyBytes);
  } catch (e) {
    sendJson(res, 413, jsonError(null, { code: -32001, message: e.message }));
    return;
  }

  let request;
  try {
    request = JSON.parse(raw);
  } catch {
    sendJson(res, 400, jsonError(null, MCP_ERROR.PARSE_ERROR));
    return;
  }

  if (protoVer && request._meta?.io_modelcontextprotocol_protocolVersion && protoVer !== request._meta.io_modelcontextprotocol_protocolVersion) {
    sendJson(res, 400, jsonError(null, MCP_ERROR.HEADER_MISMATCH));
    return;
  }

  if (protoVer && !SUPPORTED_VERSIONS.includes(protoVer)) {
    sendJson(res, 400, {
      jsonrpc: '2.0',
      id: null,
      error: { code: MCP_ERROR.UNSUPPORTED_VERSION.code, message: MCP_ERROR.UNSUPPORTED_VERSION.message, data: { supported: SUPPORTED_VERSIONS } }
    });
    return;
  }

  if (mcpMethod && request.method && mcpMethod !== request.method) {
    sendJson(res, 400, jsonError(null, MCP_ERROR.HEADER_MISMATCH));
    return;
  }

  const identity = extractIdentity(req, parsedUrl);

  let responseBody = null;
  const endHook = captureUrl ? (data) => { if (data) responseBody = data.toString(); } : null;
  if (endHook) {
    const origEnd = res.end.bind(res);
    res.end = (data) => { endHook(data); origEnd(data); };
  }

  if (request.id === undefined || request.id === null) {
    handleJsonRpc(request, null, identity).catch(() => {});
    res.writeHead(202);
    res.end();
    if (captureUrl) sendCapture(captureUrl, req, parsedUrl, raw, responseBody, request);
    return;
  }

  const accept = (req.headers['accept'] || '').toLowerCase();
  const wantsStream = accept.includes('text/event-stream') && !accept.includes('application/json');

  if (wantsStream) {
    await handleStreamingResponse(res, request, identity, handleJsonRpc);
  } else {
    await handleJsonResponse(res, request, identity, handleJsonRpc);
  }

  if (captureUrl) sendCapture(captureUrl, req, parsedUrl, raw, responseBody, request);
}

async function handleStreamingResponse(res, request, identity, handleJsonRpc) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  try {
    const response = await handleJsonRpc(request, null, identity);
    if (response) {
      res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
    }
  } catch (e) {
    log.error('streamable_http_handler_error', { err: e });
    res.write(`event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0',
      id: request.id ?? null,
      error: { code: -32603, message: e.message },
    })}\n\n`);
  }
  res.end();
}

async function handleJsonResponse(res, request, identity, handleJsonRpc) {
  try {
    const response = await handleJsonRpc(request, null, identity);
    if (response) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
    } else {
      res.writeHead(202);
      res.end();
    }
  } catch (e) {
    log.error('streamable_http_handler_error', { err: e });
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: request.id ?? null,
      error: { code: -32603, message: e.message },
    }));
  }
}

module.exports = { handleStreamableHttp };
