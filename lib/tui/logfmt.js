'use strict';
/**
 * 工具调用 → 人话描述（纯函数，无副作用，便于单独测试）
 *
 * 右侧面板的目标是让操作者看懂「什么时候、调用了什么功能、传入了什么信息、
 * 结果如何」，而不是工程日志。这里把每个工具的参数与结果翻译成一句人话。
 */

function truncate(s, n = 80) {
  const str = String(s ?? '');
  if (str.length <= n) return str;
  return str.slice(0, n) + '…';
}

function p(s) {
  return truncate(s, 60);
}

function q(s) {
  return `"${truncate(s, 60)}"`;
}

function callerOf(ctx) {
  return (ctx && ctx.userId) ? `客户端 ${ctx.userId}` : '本地';
}

/** 描述一次工具调用「做什么 + 关键入参」 */
function describeTool(tool, args) {
  const a = args || {};
  switch (tool) {
    case 'auth':
      return '调用认证工具';
    case 'local_bash':
      return `执行命令 ${q(a.command)}`;
    case 'local_file_read': {
      let s = `读取文件 ${p(a.path)}`;
      if (a.offset) s += `（从第 ${a.offset} 行起）`;
      else if (a.limit && a.limit !== -1) s += `（前 ${a.limit} 行）`;
      return s;
    }
    case 'local_file_write':
      return `写入文件 ${p(a.path)}`;
    case 'local_file_edit':
      return `编辑文件 ${p(a.path)}${a.replace_all ? '（全部替换）' : ''}`;
    case 'local_list_dir':
      return `列出目录 ${p(a.path || '.')}${a.recursive ? '（递归）' : ''}`;
    case 'local_glob':
      return `查找文件 ${q(a.pattern)}${a.path ? `（起点 ${p(a.path)}）` : ''}`;
    case 'local_search_files':
      return `搜索内容 ${q(a.pattern)}${a.include ? `（限定 ${a.include}）` : ''}`;
    case 'local_git_status':
      return '查看 git 状态';
    case 'local_git_diff':
      return `查看 git 差异${a.staged ? '（暂存区）' : ''}${a.file ? `（${p(a.file)}）` : ''}`;
    case 'local_diff':
      return `对比 ${p(a.path_a)} 与 ${p(a.path_b)}`;
    case 'local_apply_patch':
      return '应用 patch';
    case 'local_webfetch':
      return `抓取 ${truncate(a.url, 64)}`;
    case 'local_todo_write':
      return `更新任务清单${Array.isArray(a.todos) ? `（${a.todos.length} 项）` : ''}`;
    case 'local_todo_read':
      return '读取任务清单';
    case 'local_ask_user':
      return `向操作者提问：${truncate(a.question, 60)}`;
    default:
      return `调用 ${tool}`;
  }
}

/** 描述一次工具调用的结果「怎么样」 */
function describeResult(tool, r) {
  if (r === null || r === undefined) return '完成';
  if (typeof r !== 'object') return truncate(r, 60);
  switch (tool) {
    case 'local_bash': {
      let s = `退出码 ${r.exitCode}`;
      if (r.timedOut) s += '（超时，已杀进程树）';
      return s;
    }
    case 'local_file_read':
      return r.truncated
        ? `返回 ${r.linesReturned}/${r.totalLines} 行（分页）`
        : `返回 ${r.linesReturned} 行`;
    case 'local_file_write':
      return `已写入（${r.size} 字节）`;
    case 'local_file_edit':
      return `替换 ${r.replacements} 处`;
    case 'local_list_dir':
      return `${r.count} 个条目${r.truncated ? '（已截断）' : ''}`;
    case 'local_glob':
      return `命中 ${r.matchCount} 个，返回 ${r.count}${r.timedOut ? '（超时）' : ''}`;
    case 'local_search_files':
      return `命中 ${r.matchCount} 处（扫描 ${r.filesScanned} 文件）`;
    case 'local_apply_patch':
      return `改动 ${r.fileCount} 个文件`;
    case 'local_webfetch':
      return `HTTP ${r.status}（${r.bytes} 字节）`;
    case 'local_git_status':
      return `分支 ${r.branch || '?'}，${r.dirty} 个变更`;
    case 'local_git_diff':
      return r.exitCode === 0 ? '无差异' : `${truncate(r.diff, 30)}…（${(r.diff || '').length} 字节）`;
    case 'local_diff':
      return r.identical ? '两文件相同' : '有差异';
    case 'local_todo_write':
    case 'local_todo_read':
      return `清单 ${r.counts ? r.counts.total : '?'} 项`;
    case 'local_ask_user':
      return r.answered ? `操作者回答：${truncate(r.answer, 40)}` : '未作答';
    default:
      return '完成';
  }
}

module.exports = { truncate, describeTool, describeResult, callerOf };
