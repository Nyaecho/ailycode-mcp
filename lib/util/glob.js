'use strict';
/**
 * glob 匹配引擎
 *
 * 支持：
 *   *      任意字符，不跨目录分隔符
 *   **     跨目录（`a/**\/b` 匹配 a/b、a/x/b、a/x/y/b；`a/**` 匹配 a 下任意层级）
 *   ?      单个字符，不跨目录分隔符
 *   [abc]  字符类，`[!abc]` 取反
 *   {a,b}  多选一，可嵌套
 *
 * 路径统一按 `/` 分隔比较，Windows 的 `\` 会先归一化。
 */

/** 找到与 start 处 `{` 配对的 `}`，支持嵌套；找不到返回 -1 */
function matchBrace(s, start) {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 按顶层逗号切分 {a,b,{c,d}} 的选项 */
function splitAlternatives(s) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '{') { depth++; cur += ch; }
    else if (ch === '}') { depth--; cur += ch; }
    else if (ch === ',' && depth === 0) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** glob 片段 → 正则源码（不含首尾锚点） */
function translate(glob) {
  let re = '';
  let i = 0;

  while (i < glob.length) {
    const c = glob[i];

    if (c === '*') {
      let stars = 0;
      while (glob[i] === '*') { stars++; i++; }
      if (stars >= 2) {
        // `**` 位于路径段边界且后接 `/` 时，允许匹配零到多层目录
        const atSegmentStart = re === '' || re.endsWith('/');
        if (atSegmentStart && glob[i] === '/') {
          re += '(?:[^/]+/)*';
          i++;                       // 连同紧随的 / 一起消费
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
      continue;
    }

    if (c === '?') { re += '[^/]'; i++; continue; }

    if (c === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end === -1) { re += '\\['; i++; continue; }
      let body = glob.slice(i + 1, end);
      if (body.startsWith('!')) body = '^' + body.slice(1);
      re += '[' + body.replace(/\\/g, '\\\\') + ']';
      i = end + 1;
      continue;
    }

    if (c === '{') {
      const end = matchBrace(glob, i);
      if (end === -1) { re += '\\{'; i++; continue; }
      const parts = splitAlternatives(glob.slice(i + 1, end));
      re += '(?:' + parts.map(translate).join('|') + ')';
      i = end + 1;
      continue;
    }

    if ('.+^$|()\\'.includes(c)) { re += '\\' + c; i++; continue; }

    re += c;
    i++;
  }

  return re;
}

/** 路径归一化：反斜杠转正斜杠，去掉开头的 ./ */
function normalize(p) {
  return String(p).replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * glob → RegExp（整体锚定）
 */
function globToRegExp(pattern) {
  return new RegExp('^' + translate(normalize(pattern)) + '$');
}

/**
 * 构造匹配器。
 *
 * 约定（与 ripgrep --glob 一致）：模式里带 `/` 时按相对路径整体匹配，
 * 不带 `/` 时只匹配文件名——这样 `*.js` 能匹配任意层级的 js 文件，
 * 而 `src/*.js` 只匹配 src 直属的。
 *
 * @param {string} pattern
 * @returns {(relPath: string, basename: string) => boolean}
 */
function makeMatcher(pattern) {
  const norm = normalize(pattern);
  const re = globToRegExp(norm);
  const pathScoped = norm.includes('/');
  return (relPath, basename) => re.test(pathScoped ? normalize(relPath) : basename);
}

module.exports = { globToRegExp, makeMatcher, normalize };
