/**
 * 通用卡片颜色：只写 meta.cardColor，不扩协议字段。
 */
import type { BlueprintNodeDTO } from "../v2Contract.js";

export const CARD_COLORS = [
  { id: "paper", label: "宣纸" },
  { id: "cinnabar", label: "朱砂" },
  { id: "sage", label: "竹青" },
  { id: "amber", label: "琥珀" },
  { id: "slate", label: "青灰" },
] as const;

export type CardColor = (typeof CARD_COLORS)[number]["id"];

export function isCardColor(value: unknown): value is CardColor {
  return typeof value === "string" && CARD_COLORS.some((color) => color.id === value);
}

export function getCardColor(node: Pick<BlueprintNodeDTO, "meta"> | null | undefined): CardColor {
  return isCardColor(node?.meta?.cardColor) ? node.meta.cardColor : "paper";
}
