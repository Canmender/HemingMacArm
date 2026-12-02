/**
 * 灵动岛 ↔ 会话控制器的轻量注册口。
 *
 * 「中止本轮」「立即压缩」这两件事目前只存在于会话页组件内部（ChatPageRuntime 持有
 * 流式 abort 与 `/compact` 命令）。岛不反向 import 那个巨型组件，改为在这里登记
 * 回调：会话页挂载时注册，卸载时清理；岛只调用已注册的能力，没有就隐藏入口。
 */
import { useSyncExternalStore } from "react";

export interface IslandConversationControl {
  /** 中止指定会话正在跑的这一轮（与输入区「停止」按钮同一动作）。 */
  abort?: (conversationId: string) => void;
  /** 对指定会话立即执行一次上下文压缩（与 `/compact` 同一动作）。 */
  compact?: (conversationId: string) => void;
}

const EMPTY: IslandConversationControl = {};

let current: IslandConversationControl = EMPTY;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* 单个订阅者出错不影响其他 UI */
    }
  }
}

/** 会话页注册控制能力；返回注销函数（重复注册以后一次为准）。 */
export function registerIslandControls(next: IslandConversationControl): () => void {
  current = next;
  emit();
  return () => {
    if (current !== next) return;
    current = EMPTY;
    emit();
  };
}

export function getIslandControls(): IslandConversationControl {
  return current;
}

export function subscribeIslandControls(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useIslandControls(): IslandConversationControl {
  return useSyncExternalStore(subscribeIslandControls, getIslandControls, getIslandControls);
}
