/**
 * 页签指示条（FLIP）基元。
 *
 * 为什么要有它：模型页、团队页、插件页的一级页签早有 `.m-tab-ind`（量出选中项位置
 * 写进 `--tab-x / --tab-w`，由 transform 滑动），但聊天主区的三处 tablist——会话视图、
 * 右侧面板、产物查看方式——仍是「换一个页签，下划线原地换位」：选中态直接跳到新位置，
 * 中间没有位移，切换页签时眼睛要重新定位。
 *
 * 这里把「量位置 + 生成指示条」收成一处：
 *   · `useTabIndicator(active)` 返回 `listRef`（挂到 `role="tablist"` 容器上）与
 *     `style`（写进指示条的 CSS 变量）；
 *   · `<TabIndicator>` 渲染那条 `aria-hidden` 的 `<span>`——下划线（默认）或分段
 *     控件里的药丸滑块（`variant="pill"`）。
 *
 * 测量用 `getBoundingClientRect()` 差值而不是 `offsetLeft`：分段控件外层有 `p-1`
 * 内边距、页签栏外层有 `px-2`，offsetLeft 的基准是 offsetParent 的 padding 边，
 * 和绝对定位子元素的 `left: 0` 基准差一个内边距，会整体偏几个像素。
 *
 * 动画只碰 `transform`（`translateX` + `scaleX`），由 `.m-tab-ind` 的
 * `transition: transform var(--m-slide) var(--m-ease-io)` 承担；减少动效时该过渡
 * 在 index.css 的 `prefers-reduced-motion` 块里被关掉，指示条瞬间到位。
 */
import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";

export interface TabIndicatorState {
  listRef: RefObject<HTMLDivElement | null>;
  style: CSSProperties;
}

export function useTabIndicator(active: string): TabIndicatorState {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [indicator, setIndicator] = useState({ x: 0, w: 0 });

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;

    /* 量位置的唯一入口：窗口/侧栏/字体变化都会改宽度，只靠 active 变化重测会
       让指示条停在旧位置（Electron 里拖窗口比浏览器更容易触发）。
       写入前比较一次，避免 RO 首轮回调造成无意义的重渲染。 */
    const measure = () => {
      const selected = list.querySelector<HTMLElement>('[aria-selected="true"]');
      if (!selected) return;
      const listRect = list.getBoundingClientRect();
      const tabRect = selected.getBoundingClientRect();
      const next = { x: tabRect.left - listRect.left, w: tabRect.width };
      setIndicator((prev) => (prev.x === next.x && prev.w === next.w ? prev : next));
    };

    measure();
    // jsdom 没有 ResizeObserver：测试里退回「只在 active 变化时量一次」。
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(list);
    // 选中项自身宽度也会变（文案改字/换语言），一并观察。
    const selected = list.querySelector<HTMLElement>('[aria-selected="true"]');
    if (selected) ro.observe(selected);
    return () => ro.disconnect();
    // 只依赖 active：items 常是内联数组，把引用列进依赖会每次渲染都重测。
  }, [active]);

  return {
    listRef,
    style: { "--tab-x": `${indicator.x}px`, "--tab-w": indicator.w } as CSSProperties,
  };
}

export interface TabIndicatorProps {
  /** `useTabIndicator` 返回的 `style`。 */
  style: CSSProperties;
  /** `underline`（页面级页签）或 `pill`（分段控件里的滑块）。 */
  variant?: "underline" | "pill";
}

export function TabIndicator({ style, variant = "underline" }: TabIndicatorProps) {
  return (
    <span
      aria-hidden="true"
      className={variant === "pill" ? "m-tab-ind m-tab-ind--pill" : "m-tab-ind"}
      style={style}
    />
  );
}
