'use strict';

/**
 * 轻量 TTL 内存缓存
 * ------------------------------------------------------------------
 * 用于降低对外部行情源的重复请求：同一只股票在 3 秒轮询、持仓页、
 * 详情页、热门榜之间会被反复请求，缓存可把这几次合并为一次外部调用。
 *
 * - 带过期时间（TTL）与容量上限，超出时清理最早写入的一半，避免内存无界增长。
 * - 只存纯数据对象，不做任何 I/O，零依赖。
 */
class TTLCache {
  constructor(ttlMs, maxSize = 5000) {
    this.ttl = ttlMs;
    this.maxSize = maxSize;
    this.map = new Map(); // key -> { value, expireAt }
  }

  get(key) {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (Date.now() > hit.expireAt) {
      this.map.delete(key);
      return null;
    }
    // 命中后移到队尾，使清理保留最近使用的条目
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.value;
  }

  set(key, value, ttlMs) {
    if (this.map.size >= this.maxSize) {
      // 淘汰最早写入的前一半
      const drop = Math.ceil(this.maxSize / 2);
      let i = 0;
      for (const k of this.map.keys()) {
        this.map.delete(k);
        if (++i >= drop) break;
      }
    }
    this.map.set(key, { value, expireAt: Date.now() + (ttlMs || this.ttl) });
  }

  /** 批量读取：返回命中值与未命中的 key。 */
  getMany(keys) {
    const hits = [];
    const misses = [];
    for (const k of keys) {
      const v = this.get(k);
      if (v) hits.push(v);
      else misses.push(k);
    }
    return { hits, misses };
  }

  get size() {
    return this.map.size;
  }
}

/**
 * 受控并发的 map：把 N 个异步任务限制在 limit 个并行，
 * 单个任务失败返回 fallback 而不中断整批。
 */
async function mapLimit(items, limit, fn, fallback) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      try {
        out[i] = await fn(items[i], i);
      } catch (_) {
        out[i] = fallback;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

module.exports = { TTLCache, mapLimit };
