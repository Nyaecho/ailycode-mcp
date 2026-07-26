'use strict';
/**
 * PWD 安全边界
 *
 * 所有路径操作必须经过校验，防止越出工作目录。边界目录来自 config.tools.pwd
 * （对应环境变量 AILYCODE_PWD / 配置文件 tools.pwd），默认 process.cwd()。
 *
 * 两类函数：
 *   resolveInPwd / resolveDirInPwd — 纯路径计算，无 I/O，同步
 *   resolveExistingInPwd           — 额外做 realpath 校验（防 symlink 逃逸），异步
 *
 * v2.3.0：移除 v1.4.0 遗留的 *Soft 系列。它们返回的 outsidePwd / whitelisted /
 * confirmRequired 三个标志自 v2.0.0 起恒为 false，调用方对应的分支永远不会命中。
 */

const fs = require('fs');
const path = require('path');
const fsp = require('fs/promises');

const config = require('../config');

const IS_WINDOWS = process.platform === 'win32';

/**
 * 取路径的规范形式。Windows 上 realpath 会还原磁盘上真实的大小写
 * （例如 cwd 是 d:\proj，realpath 给出 D:\proj），两者直接比较会误判越界。
 */
function canonicalize(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);   // 目录尚不存在时退回普通解析
  }
}

const PWD = canonicalize(path.resolve(config.tools.pwd || process.cwd()));

/**
 * Windows 文件系统大小写不敏感，边界比较必须同样不敏感，
 * 否则同一个目录的不同大小写写法会被判成越界。
 */
function isInsidePwd(p) {
  const target = IS_WINDOWS ? p.toLowerCase() : p;
  const base = IS_WINDOWS ? PWD.toLowerCase() : PWD;
  return target === base || target.startsWith(base + path.sep);
}

/** 解析路径并校验边界（无 I/O）；越界抛错 */
function resolveInPwd(targetPath) {
  const resolved = path.resolve(PWD, targetPath);
  if (!isInsidePwd(resolved)) {
    throw new Error(`路径越界: ${targetPath} 不在工作目录 ${PWD} 范围内`);
  }
  return resolved;
}

/** 解析已存在的路径，并对 symlink 的真实指向再校验一次边界 */
async function resolveExistingInPwd(targetPath) {
  const resolved = resolveInPwd(targetPath);
  let real;
  try {
    real = await fsp.realpath(resolved);
  } catch {
    throw new Error(`文件不存在: ${targetPath}`);
  }
  if (!isInsidePwd(real)) {
    throw new Error(`路径越界 (symlink): ${targetPath} 实际指向 ${real}，不在 ${PWD} 范围内`);
  }
  return real;
}

module.exports = {
  PWD,
  isInsidePwd,
  resolveInPwd,
  resolveDirInPwd: resolveInPwd,   // 语义别名：目录与文件的边界规则一致
  resolveExistingInPwd,
};
