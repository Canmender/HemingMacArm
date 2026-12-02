/**
 * 滚动数字（Rolling Number）——任务计数/耗时/进度的「机械计数器」质感。
 *
 * 只用于小整数（0–9999）与百分比：每个十进制位一列 0–9，值变化时整列上移。
 * 视觉层 `aria-hidden`，完整数值放在 sr-only 文本里——读屏器不该听到一串数字轮播。
 *
 * 动效只碰 transform；`prefers-reduced-motion` 下 CSS 的 motion-reduce:transition-none
 * 直接关掉滚动，数字瞬切。
 */
import type { CSSProperties } from "react";

const DIGITS = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

export interface RollingNumberProps {
  value: number;
  /** 千分位分隔符（默认英文逗号；中文界面也读得惯）。 */
  locale?: string;
  className?: string;
}

export function RollingNumber({ value, locale = "en-US", className = "" }: RollingNumberProps) {
  const formatted = Math.max(0, Math.trunc(value)).toLocaleString(locale);
  const characters = formatted.split("");

  return (
    <span className={`inline-flex items-baseline tabular-nums ${className}`.trim()}>
      <span className="sr-only">{formatted}</span>
      <span aria-hidden="true" className="inline-flex items-baseline">
        {characters.map((char, index) =>
          /\d/.test(char) ? (
            <span
              // 位置 + 字符共同决定 key：千分位逗号出现/消失时只重建必要的那一位。
              key={`${index}-${char === "," ? "sep" : "digit"}`}
              className="relative inline-block h-[1em] overflow-hidden leading-none"
            >
              <span
                className="flex flex-col transition-transform duration-base motion-reduce:transition-none"
                style={
                  {
                    transform: `translateY(calc(-1 * ${Number(char)} * 10%))`,
                    transitionTimingFunction: "var(--ease-spring-snappy)",
                  } as CSSProperties
                }
              >
                {DIGITS.map((digit) => (
                  <span key={digit} className="flex h-[1em] items-center justify-center">
                    {digit}
                  </span>
                ))}
              </span>
            </span>
          ) : (
            <span key={`${index}-sep`} className="inline-block leading-none">
              {char}
            </span>
          ),
        )}
      </span>
    </span>
  );
}
