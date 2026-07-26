'use strict';
/**
 * 敏感文件检测
 *
 * file_read 时检查文件名是否匹配敏感模式，匹配时在响应中标记 sensitive: true
 */

const path = require('path');

const SENSITIVE_PATTERNS = [
  // 同时覆盖 .env / .env.production 与 prod.env / config.env 两种常见命名。
  // 「env 位于开头或紧跟一个点」这个限定避免误伤 environment.js、prevent.ts 之类。
  { pattern: /(^|\.)env(\..*)?$/i, name: 'dotenv' },
  { pattern: /secret/i,           name: 'secret' },
  { pattern: /credential/i,       name: 'credential' },
  { pattern: /\.pem$/i,           name: 'pem_key' },
  { pattern: /\.key$/i,           name: 'key_file' },
  { pattern: /\.p12$/i,           name: 'p12' },
  { pattern: /\.pfx$/i,           name: 'pfx' },
  { pattern: /id_rsa/i,           name: 'ssh_private_key' },
  { pattern: /id_ed25519/i,       name: 'ssh_private_key' },
  { pattern: /id_ecdsa/i,         name: 'ssh_private_key' },
  { pattern: /token/i,            name: 'token_file' },
  { pattern: /\.keystore$/i,      name: 'keystore' },
  { pattern: /\.jks$/i,           name: 'jks' },
];

/**
 * 检查文件路径是否匹配敏感模式
 * @param {string} filePath
 * @returns {string[]|null} 匹配的模式名列表，无匹配返回 null
 */
function isSensitivePath(filePath) {
  const basename = path.basename(filePath);
  const matched = [];
  for (const { pattern, name } of SENSITIVE_PATTERNS) {
    if (pattern.test(basename)) {
      matched.push(name);
    }
  }
  return matched.length > 0 ? matched : null;
}

module.exports = { SENSITIVE_PATTERNS, isSensitivePath };