'use strict';
/**
 * local_todo_write / local_todo_read — 会话级任务清单
 *
 * 多步任务里 agent 的上下文会被压缩，早期定下的计划容易丢失。清单存在服务端，
 * 按调用方身份隔离，读回来永远是完整的。
 *
 * 仅存内存，服务重启即失效——这是任务进度而非用户数据，不值得落盘。
 */

const log = require('../logger');

const STATUSES = ['pending', 'in_progress', 'completed'];
const PRIORITIES = ['high', 'medium', 'low'];
const MAX_TODOS = 100;
const MAX_CONTENT = 500;

/** userId → todos[] */
const lists = new Map();

function keyOf(context) {
  return context.userId || '__anonymous__';
}

function counts(todos) {
  return {
    total: todos.length,
    pending: todos.filter((t) => t.status === 'pending').length,
    in_progress: todos.filter((t) => t.status === 'in_progress').length,
    completed: todos.filter((t) => t.status === 'completed').length,
  };
}

function normalizeTodo(raw, index) {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`todos[${index}] 必须是对象`);
  }
  const content = String(raw.content ?? '').trim();
  if (!content) throw new Error(`todos[${index}].content 不能为空`);
  if (content.length > MAX_CONTENT) {
    throw new Error(`todos[${index}].content 过长（${content.length} > ${MAX_CONTENT}）`);
  }

  const status = raw.status ?? 'pending';
  if (!STATUSES.includes(status)) {
    throw new Error(`todos[${index}].status 必须是 ${STATUSES.join(' / ')}，收到 "${status}"`);
  }

  const todo = { id: String(raw.id ?? index + 1), content, status };
  if (raw.priority !== undefined && raw.priority !== null) {
    if (!PRIORITIES.includes(raw.priority)) {
      throw new Error(`todos[${index}].priority 必须是 ${PRIORITIES.join(' / ')}，收到 "${raw.priority}"`);
    }
    todo.priority = raw.priority;
  }
  return todo;
}

async function toolTodoWrite(args, context = {}) {
  if (!Array.isArray(args.todos)) {
    throw new Error('local_todo_write 需要 todos 数组参数');
  }
  if (args.todos.length > MAX_TODOS) {
    throw new Error(`todos 过多（${args.todos.length} > ${MAX_TODOS}），请拆分任务`);
  }

  const todos = args.todos.map(normalizeTodo);

  const running = todos.filter((t) => t.status === 'in_progress');
  const key = keyOf(context);
  lists.set(key, todos);

  const c = counts(todos);
  log.debug('tool_detail', { tool: 'local_todo_write', userId: context.userId || null, ...c });

  const result = { ok: true, todos, counts: c };
  if (running.length > 1) {
    // 不阻断，只提示——同时进行多项通常意味着计划没拆干净
    result.warning = `有 ${running.length} 项同时处于 in_progress，建议一次只推进一项`;
  }
  return result;
}

async function toolTodoRead(args, context = {}) {
  const todos = lists.get(keyOf(context)) || [];
  log.debug('tool_detail', { tool: 'local_todo_read', userId: context.userId || null, total: todos.length });
  return { todos, counts: counts(todos) };
}

/** 供 /health 展示 */
function stats() {
  let total = 0;
  for (const v of lists.values()) total += v.length;
  return { lists: lists.size, items: total };
}

module.exports = { toolTodoWrite, toolTodoRead, stats };
