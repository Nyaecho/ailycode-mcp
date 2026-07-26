'use strict';
/**
 * 鉴权 — 三种模式，由 config.auth.mode 决定
 *
 *   pin    默认。启动生成 PIN（或用配置中的固定值），客户端调 auth 工具验 PIN 后，
 *          其身份标识被登记为已认证；后续同一身份的工具调用放行。
 *   header 信任上游。只要请求携带了非空身份标识即视为已认证，不需要 PIN。
 *          适用于 aily / 网关已完成鉴权、本服务只做授权透传的部署。
 *   none   完全关闭鉴权，任何请求放行（仅本地开发）。
 *
 * 身份标识来源由 config.auth.userHeader / userQueryParam 决定，不再硬编码 x-aily-user。
 *
 * 并发：
 *   multiUser=false（默认）单用户，新认证顶替旧用户，保持 v2.x 行为。
 *   multiUser=true  最多 maxUsers 个用户同时在线，超出时淘汰最久未活跃者。
 */

const crypto = require('crypto');

const config = require('./config');

/** userId → { authedAt, lastSeenAt } */
const activeUsers = new Map();

/** 服务启动时确定的 PIN（服务生命周期内不变） */
let serverPin = null;

const MODE = config.auth.mode;

function initPin() {
  if (MODE !== 'pin') return null;
  if (serverPin) return serverPin;
  serverPin = config.auth.pin || crypto.randomBytes(24).toString('base64url');
  return serverPin;
}

function getPin() {
  return serverPin;
}

/** 淘汰最久未活跃的用户，直到在线数低于上限 */
function evictIfNeeded() {
  const limit = config.auth.multiUser ? config.auth.maxUsers : 1;
  const evicted = [];
  while (activeUsers.size >= limit) {
    let oldestId = null;
    let oldestSeen = Infinity;
    for (const [id, rec] of activeUsers) {
      if (rec.lastSeenAt < oldestSeen) { oldestSeen = rec.lastSeenAt; oldestId = id; }
    }
    if (oldestId === null) break;
    activeUsers.delete(oldestId);
    evicted.push(oldestId);
  }
  return evicted;
}

/**
 * 验证 PIN 并登记用户
 * @returns {{ok: boolean, error?: string, evictedUsers?: string[]}}
 */
function attemptAuth(pin, userId) {
  if (MODE === 'none') {
    return { ok: true, evictedUsers: [] };
  }
  if (!userId) {
    return { ok: false, error: `缺少身份标识（请求头 ${config.auth.userHeader} 为空）` };
  }
  if (MODE === 'header') {
    // header 模式下身份已由上游背书，调 auth 仅确认状态
    touch(userId);
    return { ok: true, evictedUsers: [] };
  }
  if (!serverPin) {
    return { ok: false, error: '服务未初始化 PIN' };
  }
  if (!pin || typeof pin !== 'string') {
    return { ok: false, error: '缺少 pin 参数' };
  }
  if (!safeEqual(pin, serverPin)) {
    return { ok: false, error: 'PIN 验证失败' };
  }

  const evictedUsers = activeUsers.has(userId) ? [] : evictIfNeeded();
  const now = Date.now();
  activeUsers.set(userId, { authedAt: now, lastSeenAt: now });
  return { ok: true, evictedUsers };
}

/** 定长比较，避免 PIN 被计时侧信道逐字符试探 */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf-8');
  const bb = Buffer.from(String(b), 'utf-8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function touch(userId) {
  const rec = activeUsers.get(userId);
  if (rec) rec.lastSeenAt = Date.now();
  else activeUsers.set(userId, { authedAt: Date.now(), lastSeenAt: Date.now() });
}

/**
 * 判断某身份是否有权调用工具
 */
function isAuthenticated(userId) {
  if (MODE === 'none') return true;
  if (!userId) return false;
  if (MODE === 'header') { touch(userId); return true; }
  if (!activeUsers.has(userId)) return false;
  touch(userId);
  return true;
}

/** 当前在线用户 ID 列表 */
function getActiveUsers() {
  return Array.from(activeUsers.keys());
}

/** 单用户模式下的当前用户（无则 null） */
function getActiveUser() {
  const first = activeUsers.keys().next();
  return first.done ? null : first.value;
}

function getMode() {
  return MODE;
}

/** 供 /health 输出的摘要（不含 PIN） */
function summary() {
  return {
    mode: MODE,
    required: MODE !== 'none',
    userHeader: config.auth.userHeader || null,
    userQueryParam: config.auth.userQueryParam || null,
    multiUser: config.auth.multiUser,
    activeUsers: activeUsers.size,
    maxUsers: config.auth.multiUser ? config.auth.maxUsers : 1,
  };
}

module.exports = {
  initPin,
  getPin,
  attemptAuth,
  isAuthenticated,
  getActiveUser,
  getActiveUsers,
  getMode,
  summary,
};
