'use strict';

/**
 * 滑动窗口限流：每个 key 在 windowMs 内最多 limit 次。
 */
class SlidingWindowLimiter {
  constructor(limit, windowMs) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  /** 记录一次尝试；超过限制返回 false（超限的尝试不计数） */
  hit(key, now = Date.now()) {
    const cutoff = now - this.windowMs;
    let arr = this.hits.get(key);
    if (!arr) {
      arr = [];
      this.hits.set(key, arr);
    }
    while (arr.length && arr[0] <= cutoff) arr.shift();
    if (arr.length >= this.limit) return false;
    arr.push(now);
    return true;
  }

  /** 清理过期条目，防止内存增长 */
  prune(now = Date.now()) {
    const cutoff = now - this.windowMs;
    for (const [key, arr] of this.hits) {
      while (arr.length && arr[0] <= cutoff) arr.shift();
      if (!arr.length) this.hits.delete(key);
    }
  }
}

module.exports = { SlidingWindowLimiter };
