/**
 * 开关基元（d.138 · 阶段 2）。
 *
 * 起因：`ContextSettingsCard.tsx:34`、`MemoryPage.tsx:311`、`SkillsPage.tsx:344` 各写了
 * 一份**逐字节相同**的 `Switch`——18×32 的圆角按钮、`role="switch"`、`aria-checked`、
 * 滑块用 inline style 取 `--switch-knob` / `--heming-on-accent`。
 * 三份拷贝意味着改一次开关（尺寸、动效、禁用态、打印样式）要改三个文件，
 * 而且只要有一处漏改，同一个应用里就会出现两种开关。
 *
 * 可访问名走 `aria-label`——调用方给的是「和小鸣 短期记忆」这类完整句子，
 * 所以这里不渲染可见文字标签；需要可见标签时由调用方在外部排版。
 *
 * d.140 R4：用 `after:` 伪元素把可点击区撑过 32px 触摸目标标尺（审计 C-S2-18）。
 * 伪元素属于按钮盒子，点击/触摸会命中按钮本身，不改变布局也不用额外包裹层。
 *
 * UPG-CORE-SELECT-002（Editorial Ink 2.5）：轨道从 18×32 升到 **24×40**、滑块 14→18px，
 * 关态轨道用 `color-mix(ink 48%, surface)` 把对比度从 1.43:1 抬到 >=3.3:1（亮暗皆然）；
 * `after:` 纵向再撑 10px 让命中区达到 44px。开态仍走主题色 / on-accent。
 */
export interface SwitchProps {
  /** 可访问名（读屏播报的就是这句）。 */
  label: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  /** 禁用：仍然可聚焦但不可切换，语义交给 `aria-disabled`。 */
  disabled?: boolean;
  /** 额外容器类（对齐、间距）。 */
  className?: string;
}

export function Switch({ label, checked, onChange, disabled = false, className = "" }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-disabled={disabled || undefined}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`ui-switch relative h-[24px] w-[40px] shrink-0 rounded-full transition-colors duration-fast after:absolute after:-inset-x-1 after:-inset-y-[10px] after:content-[''] ${
        checked ? "bg-heming-accent" : "bg-[color:var(--switch-off)]"
      }${disabled ? " cursor-not-allowed opacity-50" : ""}${className ? ` ${className}` : ""}`}
    >
      <span
        style={{ backgroundColor: checked ? "var(--heming-on-accent)" : "var(--switch-knob)" }}
        className={`ui-switch__knob absolute top-[3px] h-[18px] w-[18px] rounded-full transition-transform duration-fast active:scale-x-125 ${
          checked ? "translate-x-[19px]" : "translate-x-[3px]"
        }`}
      />
    </button>
  );
}
