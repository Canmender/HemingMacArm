import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { ChevronIcon, CheckIcon } from "../icons.js";
import { FOCUS_RING } from "../../lib/a11y/focus.js";

/**
 * 自绘下拉选择基元（视觉升级 · `UPG-KNOW-SELECT-001 / 002`）。
 *
 * 为什么不用原生 `<select>`：Electron / Windows 下原生下拉的弹出层完全由系统绘制
 * ——系统默认箭头、系统配色、系统字号，跟 Editorial Ink 的面/描边/浮层语言对不上；
 * `optgroup` 分组也没有可控的标题样式。原生 select 唯一的好处是「零成本可访问」，
 * 所以这里的自绘版必须把那部分补齐，否则是拿可访问性换外观：
 *
 * - 触发器是 `role="combobox"` + `aria-expanded` + `aria-haspopup="listbox"` + `aria-controls`；
 * - 弹层是 `role="listbox"`，选项 `role="option"` + `aria-selected`；
 * - 焦点始终留在触发器上（WAI-ARIA combobox 的 activedescendant 模式），
 *   用 `aria-activedescendant` 指向高亮项 —— 这样 Tab 走一格就离开整个控件，
 *   不会把键盘用户困在弹层里；
 * - 键盘：↓/↑ 开合并移动、Home/End 跳首尾、Enter/Space 选定、Esc 关闭、
 *   可打印字符做首字母 typeahead（500ms 内连打算同一个前缀）。
 *
 * 视觉：触发器 32px（页头紧凑）/ 40px（对话框），1px `--line-strong` 描边，
 * 打开时描边转 `--ink` + 箭头 120ms 翻转；弹层 `--shadow-overlay` + `ui-menu-pop`
 * 200ms 入场（`prefers-reduced-motion` 由 `.ui-menu-pop` 统一降级为瞬时）。
 */
export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectGroup {
  label: string;
  options: SelectOption[];
}

export interface SelectProps {
  /** 读屏名（必填），如「切换知识库」。 */
  label: string;
  value: string;
  onChange: (value: string) => void;
  /** 平铺选项；与 `groups` 二选一。 */
  options?: SelectOption[];
  /** 分组选项（对应原生 `optgroup`）。 */
  groups?: SelectGroup[];
  /** `sm` = 32px（页头紧凑）/ `md` = 40px（对话框表单）。 */
  size?: "sm" | "md";
  /**
   * `default` = 带描边的字段（工具栏 / 表单）；
   * `inline` = 无边框内联触发药丸，用于密集行里（悬停才浮出底与描边）。
   */
  variant?: "default" | "inline";
  disabled?: boolean;
  /** 外层容器类（常见 `w-full` / `w-[168px]`）。 */
  className?: string;
  /** 值为空时的占位文案。 */
  placeholder?: string;
  /** 悬停提示（可选）。 */
  title?: string;
}

interface FlatOption extends SelectOption {
  group: string | null;
}

export function Select({
  label,
  value,
  onChange,
  options,
  groups,
  size = "sm",
  variant = "default",
  disabled = false,
  className = "",
  placeholder,
  title,
}: SelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const optionIdBase = useId();
  const typeahead = useRef({ text: "", at: 0 });

  const flat: FlatOption[] = [];
  if (groups) {
    for (const group of groups) {
      for (const option of group.options) flat.push({ ...option, group: group.label });
    }
  } else {
    for (const option of options ?? []) flat.push({ ...option, group: null });
  }

  const selectedIndex = flat.findIndex((option) => option.value === value);
  const selected = selectedIndex >= 0 ? flat[selectedIndex] : null;

  /* 点击外部关闭：pointerdown 而不是 click——后者要等 mouseup，
     拖选文字后松手落在外面也会误关。 */
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  /* 控件被禁用时收起弹层：否则外部状态变化会把一个「点不动的浮层」留在屏幕上。 */
  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  const openWith = (index: number) => {
    setOpen(true);
    setActiveIndex(index);
  };

  /** 从 `from` 起朝 `step` 方向找下一个可选项（跳过 disabled）。 */
  const moveActive = (from: number, step: 1 | -1) => {
    if (flat.length === 0) return;
    let index = from;
    for (let guard = 0; guard < flat.length; guard += 1) {
      index = (index + step + flat.length) % flat.length;
      if (!flat[index]?.disabled) {
        setActiveIndex(index);
        return;
      }
    }
  };

  const commit = (index: number) => {
    const option = flat[index];
    if (!option || option.disabled) return;
    onChange(option.value);
    setOpen(false);
    setActiveIndex(index);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (!open) openWith(selectedIndex >= 0 ? selectedIndex : 0);
        else moveActive(activeIndex, 1);
        return;
      case "ArrowUp":
        event.preventDefault();
        if (!open) openWith(selectedIndex >= 0 ? selectedIndex : flat.length - 1);
        else moveActive(activeIndex, -1);
        return;
      case "Home":
        if (!open) return;
        event.preventDefault();
        setActiveIndex(0);
        return;
      case "End":
        if (!open) return;
        event.preventDefault();
        setActiveIndex(flat.length - 1);
        return;
      case "Enter":
      case " ":
        event.preventDefault();
        if (open) commit(activeIndex);
        else openWith(selectedIndex >= 0 ? selectedIndex : 0);
        return;
      case "Escape":
        if (!open) return;
        event.preventDefault();
        setOpen(false);
        return;
      case "Tab":
        setOpen(false);
        return;
      default:
        break;
    }
    /* 首字母 typeahead：500ms 内连打累积成前缀，避免 "ab" 只剩 "b"。 */
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const now = Date.now();
      const text = now - typeahead.current.at > 500 ? event.key : typeahead.current.text + event.key;
      typeahead.current = { text, at: now };
      const lowered = text.toLowerCase();
      const start = open ? activeIndex + 1 : Math.max(0, selectedIndex);
      for (let step = 0; step < flat.length; step += 1) {
        const index = (start + step) % flat.length;
        if (!flat[index].disabled && flat[index].label.toLowerCase().startsWith(lowered)) {
          event.preventDefault();
          if (open) setActiveIndex(index);
          else commit(index);
          return;
        }
      }
    }
  };

  const activeId =
    open && activeIndex >= 0 ? `${optionIdBase}-opt-${activeIndex}` : undefined;

  return (
    <div ref={rootRef} className={`relative ${className}`.trim()}>
      <button
        type="button"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={listId}
        aria-activedescendant={activeId}
        aria-disabled={disabled || undefined}
        disabled={disabled}
        title={title}
        onClick={() => {
          if (open) setOpen(false);
          else openWith(selectedIndex >= 0 ? selectedIndex : 0);
        }}
        onKeyDown={onKeyDown}
        className={`ui-select-trigger ${
          variant === "inline" ? "ui-select-trigger--inline w-auto" : "w-full"
        } ${size === "sm" ? "h-8" : "h-10"} ${
          open ? "ui-select-trigger--open" : ""
        } ${FOCUS_RING}`}
      >
        <span className={`min-w-0 flex-1 truncate text-left ${selected ? "" : "text-muted"}`}>
          {selected ? selected.label : (placeholder ?? "请选择")}
        </span>
        <span
          aria-hidden="true"
          className={`shrink-0 text-muted transition-transform duration-fast motion-reduce:transition-none ${
            open ? "rotate-90" : ""
          }`.trim()}
        >
          <ChevronIcon width={14} height={14} />
        </span>
      </button>

      {open ? (
        <div
          id={listId}
          role="listbox"
          aria-label={label}
          className="ui-select-pop ui-menu-pop"
        >
          {flat.map((option, index) => {
            const isSelected = index === selectedIndex;
            const isActive = index === activeIndex;
            return (
              <div key={`${option.group ?? ""}:${option.value}`}>
                {option.group && flat[index - 1]?.group !== option.group ? (
                  <p className="ui-caption px-2.5 pb-1 pt-2">{option.group}</p>
                ) : null}
                <button
                  type="button"
                  role="option"
                  id={`${optionIdBase}-opt-${index}`}
                  aria-selected={isSelected}
                  aria-disabled={option.disabled || undefined}
                  disabled={option.disabled}
                  tabIndex={-1}
                  /* mousedown 先 preventDefault：别把焦点从 combobox 抢走，
                     否则点击选完焦点落在已经卸载的选项上，键盘用户直接掉出去。 */
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => commit(index)}
                  onMouseEnter={() => setActiveIndex(index)}
                  className={`ui-select-option ${isActive ? "ui-select-option--active" : ""} ${
                    isSelected ? "ui-select-option--selected" : ""
                  }`.trim()}
                >
                  <span className="min-w-0 flex-1 truncate text-left">{option.label}</span>
                  {isSelected ? (
                    <span aria-hidden="true" className="shrink-0 text-ink">
                      <CheckIcon width={14} height={14} />
                    </span>
                  ) : null}
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
