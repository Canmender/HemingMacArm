/**
 * 按码点截断到 max——不能用 String.slice（UTF-16 码元），
 * 否则会在 emoji/生僻字的代理对中间切开，产出包含孤立代理的脏字符串
 * （JSON 响应里变成 \ud83d 这种转义，UI 显示成乱码方块；写进 SQLite 也会被替换成 U+FFFD）。
 *
 * 与 skillHub.ts 的同名函数、CLI 的 clipCodePoints 同口径：max 计的是码点数，
 * 所以一颗 emoji（代理对）算 1 个字符，不会被切掉一半。
 */
export function clipByCodePoints(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join("");
}
