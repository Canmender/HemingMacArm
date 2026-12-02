import { SearchIcon, XIcon } from "../icons.js";

/**
 * 搜索选择器基元（视觉升级 · `UPG-PLG-SELECT-005`）。
 *
 * 为什么抽出来：插件主机、插件仓库、工具面板、技能页、社区技能中心这五处的搜索框
 * 原本各写各的——三处有放大镜、两处没有；都没有内联清除键；高度在 28/32px 之间漂移，
 * 桌面端字号也停在 12–13px。用户在五个页面里看到的是五个不同的「搜索框」。
 *
 * 统一后的形态（与 `UPG-KNOW-DESIGN-002` 的知识库搜索条同一套）：
 *
 * - 容器 `.ui-search`（`position: relative`），前置 14px 放大镜 `.ui-search-icon`；
 * - 输入框仍是**原生** `<input type="search">`，`aria-label` 由 `label` 提供——
 *   这样 `getByLabelText` / `fireEvent.change` 这些既有交互语义完全不变；
 * - 右侧在非空时出现 28px 清除键 `.ui-search-clear`（`::after` 撑到 32px 命中区），
 *   `aria-label` 默认「清空<label>」；
 * - 高度两档：`compact` = `--btn-h-sm`（36px，页内工具条）/ `primary` = `--btn-h`（44px，
 *   页面主搜索）；`<640px` 时前者也抬到 44px（触摸目标）。
 *
 * 焦点环由 `.ui-search:focus-within > .ui-input` 统一给出（accent 描边 + 3px 18% 光环），
 * 焦点环本身 0s 出现（全局 `:focus-visible` 已锁时长）。
 */
export interface SearchInputProps {
  /** 读屏名（必填），同时用于清除键的默认文案。 */
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  /** `compact` = 36px 页内工具条（默认）/ `primary` = 44px 页面主搜索。 */
  size?: "compact" | "primary";
  /** 清除键的读屏名；默认「清空<label>」。 */
  clearLabel?: string;
  /** 外层容器类（常见 `flex-1 max-w-[320px]`）。 */
  className?: string;
  autoFocus?: boolean;
}

export function SearchInput({
  label,
  value,
  onChange,
  placeholder,
  size = "compact",
  clearLabel,
  className,
  autoFocus,
}: SearchInputProps) {
  return (
    <div
      className={`ui-search${size === "primary" ? " ui-search--primary" : " ui-search--compact"}${className ? ` ${className}` : ""}`}
    >
      <SearchIcon width={14} height={14} className="ui-search-icon" aria-hidden="true" />
      <input
        type="search"
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        autoFocus={autoFocus}
        className="ui-input"
      />
      {value ? (
        <button
          type="button"
          className="ui-search-clear"
          aria-label={clearLabel ?? `清空${label}`}
          onClick={() => onChange("")}
        >
          <XIcon width={14} height={14} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
