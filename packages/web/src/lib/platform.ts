/**
 * 宿主平台标签（macOS ARM64 适配）。
 *
 * 键盘事件本身早就这样判了：(event.ctrlKey || event.metaKey)。这里只解决
 * 「用户看见什么」——同一套快捷键在 macOS 上必须显示 ⌘ / ⌥ / ⇧，
 * 不能把 Windows 的 Ctrl / Alt / Shift 文案直接搬过去。
 *
 * Electron 渲染层不保证暴露 process.platform，所以用 navigator 判定；
 * SSR / 单元测试没有 navigator 时按 Windows 口径回退，避免把服务端渲染结果打歪。
 */
type NavigatorWithClientHints = Navigator & { userAgentData?: { platform?: string } };

function detectMac(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as NavigatorWithClientHints;
  const hint = nav.userAgentData?.platform || nav.platform || nav.userAgent || "";
  return /mac|iphone|ipad|ipod/i.test(hint);
}

export const IS_MAC = detectMac();
export const MOD_KEY = IS_MAC ? "⌘" : "Ctrl";
export const ALT_KEY = IS_MAC ? "⌥" : "Alt";
export const SHIFT_KEY = IS_MAC ? "⇧" : "Shift";

/** 供 title / aria-label / 说明文案使用，例如 shortcutLabel("K") → "⌘K" 或 "Ctrl+K"。 */
export function shortcutLabel(key: string): string {
  return IS_MAC ? `${MOD_KEY}${key}` : `${MOD_KEY}+${key}`;
}
