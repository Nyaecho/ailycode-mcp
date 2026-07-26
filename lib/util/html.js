'use strict';
/**
 * HTML → 纯文本 / Markdown
 *
 * 零依赖的正则实现，目标是「让 agent 读得懂网页说了什么」，不追求完美还原。
 * 结构性元素（标题、列表、链接、代码块）会被保留，其余标签剥离。
 */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', copy: '©', reg: '®', trade: '™',
};

/**
 * 代码块占位定界符。刻意不含空白字符——若用空格作定界，代码块正好处在
 * 文首或文尾时会被 collapse 的 trim 吃掉，还原就失败了。
 */
const BLOCK_OPEN = '@@AILYCODE_BLOCK_';
const BLOCK_CLOSE = '@@';

function safeCodePoint(n) {
  try {
    return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  } catch {
    return '';
  }
}

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

/** 去掉整段不可读内容 */
function stripNoise(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|canvas|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '');
}

function collapse(text) {
  return decodeEntities(text)
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** HTML → 纯文本：仅保留段落换行 */
function htmlToText(html) {
  let s = stripNoise(html);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '\n• ');
  s = s.replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre)>/gi, '\n\n');
  s = s.replace(/<[^>]+>/g, '');
  return collapse(s);
}

/** HTML → Markdown：保留标题、列表、链接、行内码与代码块 */
function htmlToMarkdown(html) {
  let s = stripNoise(html);

  // 代码块先抽出占位，避免其内容被后续规则改写
  const blocks = [];
  s = s.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => {
    const code = decodeEntities(inner.replace(/<[^>]+>/g, ''));
    blocks.push('```\n' + code.replace(/\n+$/, '') + '\n```');
    return `\n${BLOCK_OPEN}${blocks.length - 1}${BLOCK_CLOSE}\n`;
  });

  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_, lvl, inner) => `\n\n${'#'.repeat(Number(lvl))} ${inner.replace(/<[^>]+>/g, '').trim()}\n\n`);
  s = s.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => `**${inner.replace(/<[^>]+>/g, '')}**`);
  s = s.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => `*${inner.replace(/<[^>]+>/g, '')}*`);
  s = s.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi,
    (_, inner) => '`' + decodeEntities(inner.replace(/<[^>]+>/g, '')) + '`');
  s = s.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
    const label = inner.replace(/<[^>]+>/g, '').trim();
    if (!label) return '';
    return /^javascript:/i.test(href) ? label : `[${label}](${href})`;
  });
  s = s.replace(/<li\b[^>]*>/gi, '\n- ');
  s = s.replace(/<\/li>/gi, '');
  s = s.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi,
    (_, inner) => '\n' + inner.replace(/<[^>]+>/g, '').trim().split('\n').map((l) => '> ' + l).join('\n') + '\n');
  s = s.replace(/<\/(p|div|section|article|tr|ul|ol|table)>/gi, '\n\n');
  s = s.replace(/<[^>]+>/g, '');

  s = collapse(s);
  return s.replace(
    new RegExp(`${BLOCK_OPEN}(\\d+)${BLOCK_CLOSE}`, 'g'),
    (_, i) => blocks[Number(i)] ?? ''
  );
}

module.exports = { htmlToText, htmlToMarkdown, decodeEntities };
