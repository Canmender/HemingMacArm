/** 版本号 5 段里的四个累计计数位；通道与 dev 后缀不参与「只增不减」约束。 */
export const VERSION_COUNT_DIGITS = ["feature", "breaking", "revision", "build"];

/**
 * 找到目标版本里被减小/归零的计数位；没有则返回 null。
 *
 * 复合比较（compareParts）只看第一个不同的高位，feature 涨了就会掩盖 build 归零，
 * 与 bump-version.mjs 顶部「任一数字只允许 +1，永不归零」的硬规则冲突。
 * 本函数逐位检查，避免低位被静默重置。
 */
export function firstRegressedDigit(current, next) {
  if (current.channel !== next.channel) return null; // 不同发布通道不可比
  for (const key of VERSION_COUNT_DIGITS) {
    if (next[key] < current[key]) return key;
  }
  return null;
}
