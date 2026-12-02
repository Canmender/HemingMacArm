/**
 * 有界滑动窗口限流器：供登录/注册、团队动向、SkillHub 共用，防止 Map 无界增长。
 */
export interface SlidingWindowLimiter {
  take(key: string): boolean;
  reset(): void;
}

export function createSlidingWindowLimiter(opts: {
  windowMs: number;
  max: number;
  maxKeys?: number;
  now?: () => number;
}): SlidingWindowLimiter {
  const { windowMs, max, maxKeys = 10_000 } = opts;
  const now = opts.now ?? Date.now;
  const hits = new Map<string, number[]>();

  return {
    take(key: string): boolean {
      const t = now();
      const cutoff = t - windowMs;
      const list = hits.get(key);
      const fresh = list ? list.filter((ts) => ts > cutoff) : [];
      if (fresh.length >= max) {
        hits.set(key, fresh);
        return false;
      }
      fresh.push(t);
      if (!hits.has(key) && hits.size >= maxKeys) {
        for (const [k, v] of hits) {
          if (v.every((ts) => ts <= cutoff)) hits.delete(k);
          if (hits.size < maxKeys) break;
        }
        if (hits.size >= maxKeys) {
          const oldest = hits.keys().next().value;
          if (oldest !== undefined) hits.delete(oldest);
        }
      }
      hits.set(key, fresh);
      return true;
    },
    reset(): void {
      hits.clear();
    },
  };
}
