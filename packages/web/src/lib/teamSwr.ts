/**
 * REQ-011(c)：团队任务的 45 秒 stale-while-revalidate 内存缓存。
 *
 * 为什么放在内存而不是 localStorage：这份数据只在当前页面生命周期内用作「发消息时
 * 塞进提示词」的上下文；跨会话、跨刷新复用没有意义，反而会读到过期任务。
 *
 * 关键性质：读命中**永不 await**。过期时返回旧值并异步刷新，后台刷新失败保留旧值，
 * 所以发消息到首 token 的路径上没有任何 /api/team/* 往返。
 */
export const TEAM_SWR_TTL_MS = 45_000;

export interface SwrSlot<T> {
  at: number;
  value: T | null;
  pending?: Promise<T | null>;
}

export function createSwrSlot<T>(): SwrSlot<T> {
  return { at: 0, value: null };
}

/** 显式加载（挂载/窗口获得焦点）：合并并发请求，成功后写缓存。失败保留旧值。 */
export function loadSwr<T>(slot: SwrSlot<T>, loader: () => Promise<T>): Promise<T | null> {
  if (slot.pending) return slot.pending;
  const pending = loader()
    .then((value) => {
      slot.value = value;
      slot.at = Date.now();
      return value;
    })
    .catch(() => slot.value)
    .finally(() => {
      slot.pending = undefined;
    });
  slot.pending = pending;
  return pending;
}

/**
 * 发消息时的读路径：新鲜值直接返回；过期值立刻返回（旧内容好过没有），
 * 同时触发后台刷新——调用方不 await，首 token 不被拖慢。
 */
export function readSwr<T>(slot: SwrSlot<T>, loader: () => Promise<T>): T | null {
  const fresh = slot.value !== null && Date.now() - slot.at < TEAM_SWR_TTL_MS;
  if (!fresh) void loadSwr(slot, loader);
  return slot.value;
}
