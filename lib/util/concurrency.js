'use strict';
/**
 * 并发原语
 *
 * Semaphore — 限制同时执行的任务数，超出的排队；可选排队超时避免请求无限挂起。
 *   槽位采用「交接」语义：release 时若有排队者，直接把槽位交给它，active 不回落，
 *   避免在 release → acquire 之间被新请求插队。
 *
 * mapLimit — 固定 worker 数遍历数组，用于把 I/O 密集操作压在可控并发下。
 * yieldToEventLoop — 在 CPU 密集循环中主动让出，保证 HTTP 服务在长任务期间仍可响应。
 */

class Semaphore {
  constructor(limit, name = 'semaphore') {
    this.limit = Math.max(1, Math.floor(limit));
    this.name = name;
    this.active = 0;
    this.queue = [];
  }

  get queued() {
    return this.queue.length;
  }

  /**
   * 获取一个槽位
   * @param {number} timeoutMs 排队超时；0 表示无限等待
   * @returns {Promise<Function>} release 函数（重复调用无副作用）
   */
  acquire(timeoutMs = 0) {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve(this._makeRelease());
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const i = this.queue.indexOf(entry);
          if (i !== -1) this.queue.splice(i, 1);
          reject(new Error(
            `等待「${this.name}」并发槽位超时（${timeoutMs}ms，上限 ${this.limit}，排队 ${this.queue.length}）`
          ));
        }, timeoutMs);
        // 不 unref：排队中的调用是在途请求，进程不应在它有结果前退出
      }
      this.queue.push(entry);
    });
  }

  _makeRelease() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        if (next.timer) clearTimeout(next.timer);
        next.resolve(this._makeRelease());   // 槽位交接，active 保持不变
      } else {
        this.active--;
      }
    };
  }

  stats() {
    return { limit: this.limit, active: this.active, queued: this.queue.length };
  }
}

/**
 * 以固定并发遍历数组；fn 抛错会中断整体（调用方需自行吞掉逐项错误）
 * @param {Array} items
 * @param {number} limit
 * @param {(item, index) => Promise<any>} fn
 * @returns {Promise<Array>} 与 items 等长、顺序对应的结果数组
 */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Math.floor(limit), items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 让出一轮事件循环，使等待中的 HTTP 请求得以处理 */
function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

module.exports = { Semaphore, mapLimit, yieldToEventLoop };
