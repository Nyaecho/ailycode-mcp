'use strict';
/**
 * local_webfetch — 从本机发起 HTTP(S) 请求并抓取内容
 *
 * 价值在于「从本机发起」：能打到 localhost 的开发服务、内网文档站、只对办公网
 * 开放的接口——这些云端 agent 自己够不着。风险也正在于此，所以每个 origin
 * 都要经过终端确认（策略见 security.webfetch）。
 *
 * 重定向按 origin 逐跳校验：已获准访问 example.com 不等于获准访问它跳去的
 * 192.168.1.1，否则确认机制会被一次跳转绕过。
 */

const http = require('http');
const https = require('https');
const { URL } = require('url');

const config = require('../config');
const log = require('../logger');
const { requestNetworkConsent } = require('../security/guard');
const { htmlToText, htmlToMarkdown } = require('../util/html');

const MAX_REDIRECTS = 5;

function originOf(u) {
  return `${u.protocol}//${u.host}`;
}

/** 单次请求，不跟随重定向；返回 { status, headers, body, truncated } 或 { redirectTo } */
function fetchOnce(target, timeoutMs, maxBytes) {
  return new Promise((resolve, reject) => {
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(target, {
      method: 'GET',
      headers: {
        'User-Agent': `ailycode-mcp/${config.VERSION}`,
        'Accept': 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
        'Accept-Encoding': 'identity',
      },
      timeout: timeoutMs,
    }, (res) => {
      const status = res.statusCode;
      const location = res.headers.location;
      if (status >= 300 && status < 400 && location) {
        res.resume();   // 丢弃响应体
        let next;
        try {
          next = new URL(location, target);
        } catch {
          reject(new Error(`重定向目标不是合法 URL: ${location}`));
          return;
        }
        resolve({ redirectTo: next, status });
        return;
      }

      const chunks = [];
      let size = 0;
      let truncated = false;
      res.on('data', (c) => {
        if (truncated) return;
        size += c.length;
        if (size > maxBytes) {
          truncated = true;
          chunks.push(c.slice(0, c.length - (size - maxBytes)));
          res.destroy();
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => resolve({
        status, headers: res.headers, body: Buffer.concat(chunks), truncated,
      }));
      res.on('close', () => resolve({
        status, headers: res.headers, body: Buffer.concat(chunks), truncated,
      }));
      res.on('error', reject);
    });

    req.on('timeout', () => { req.destroy(new Error(`请求超时（${timeoutMs}ms）`)); });
    req.on('error', reject);
    req.end();
  });
}

async function toolWebfetch(args, context = {}) {
  const rawUrl = args.url;
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('local_webfetch 需要 url 参数');
  }

  let target;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new Error(`不是合法 URL: ${rawUrl}`);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`只支持 http / https，收到 ${target.protocol}`);
  }

  const format = ['text', 'markdown', 'html'].includes(args.format) ? args.format : 'text';
  const timeoutMs = Math.min(
    Math.max(parseInt(args.timeout, 10) || config.tools.webfetchTimeoutMs, 1_000),
    config.tools.webfetchMaxTimeoutMs
  );
  const maxBytes = config.tools.webfetchMaxBytes;

  const started = Date.now();
  const hops = [];
  let current = target;
  let response = null;

  // 首跳的 origin 已由 guard 在工具执行前批准。同源跳转沿用该批准，
  // 只有跳到新 origin 时才补一次确认——否则同站内的每次 30x 都要打扰操作者。
  const approvedOrigins = new Set([originOf(target)]);

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const origin = originOf(current);
    if (!approvedOrigins.has(origin)) {
      const ok = await requestNetworkConsent(current, {
        tool: 'local_webfetch',
        userId: context.userId || null,
        reason: `由 ${hops[hops.length - 1].from} 重定向而来`,
      });
      if (!ok) {
        throw new Error(
          `重定向到 ${origin} 未获批准。原始 URL ${rawUrl} 已获准，但它跳转到了不同的站点——` +
          '跨站跳转需单独确认，以免一次批准被跳转带到内网其他目标。'
        );
      }
      approvedOrigins.add(origin);
    }

    const r = await fetchOnce(current, timeoutMs, maxBytes);
    if (r.redirectTo) {
      hops.push({ from: current.href, to: r.redirectTo.href, status: r.status });
      if (i === MAX_REDIRECTS) {
        throw new Error(`重定向次数超过上限（${MAX_REDIRECTS}）`);
      }
      current = r.redirectTo;
      continue;
    }
    response = r;
    break;
  }

  const contentType = String(response.headers['content-type'] || '');
  const charset = /charset=([\w-]+)/i.exec(contentType)?.[1];
  let text;
  try {
    text = response.body.toString(charset && Buffer.isEncoding(charset) ? charset : 'utf-8');
  } catch {
    text = response.body.toString('utf-8');
  }

  const isHtml = /\bhtml\b/i.test(contentType) || /^\s*<(!doctype|html)/i.test(text);
  let content;
  if (format === 'html' || !isHtml) {
    content = text;
  } else if (format === 'markdown') {
    content = htmlToMarkdown(text);
  } else {
    content = htmlToText(text);
  }

  log.debug('tool_detail', {
    tool: 'local_webfetch',
    url: rawUrl,
    finalUrl: current.href,
    status: response.status,
    contentType,
    bytes: response.body.length,
    redirects: hops.length,
    durationMs: Date.now() - started,
  });

  const result = {
    url: rawUrl,
    finalUrl: current.href,
    status: response.status,
    contentType: contentType || null,
    format: isHtml ? format : 'raw',
    content,
    bytes: response.body.length,
    durationMs: Date.now() - started,
  };
  if (hops.length) result.redirects = hops;
  if (response.truncated) {
    result.truncated = true;
    result.note = `响应体超过 ${maxBytes} 字节上限，已截断`;
  }
  return result;
}

module.exports = toolWebfetch;
