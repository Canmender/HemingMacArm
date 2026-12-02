import { describe, expect, it } from "vitest";
import { buildConversationProgress } from "./model.js";

/** 与旧实现（Array.from + slice）逐字对齐的参考版，锁住优化的输出契约。 */
function expectedDetail(text: string, max = 80): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max).join("")}…`;
}

function detailFor(reasoning: string): string | undefined {
  return buildConversationProgress({ stream: { status: "streaming", reasoning } }).steps.find(
    (step) => step.id === "think",
  )?.detail;
}

const CORPORA = [
  "",
  "   \r\n\t ",
  "plain ascii text",
  "中文思考过程".repeat(40),
  "x".repeat(79) + "😀" + "tail",
  "x".repeat(80) + "😀" + "tail",
  "\ud83d\ude00".repeat(100),
  "\ud800\udc00\udc00\ud800x".repeat(50),
  "  a\r\n\tb\u000bc  ".repeat(30),
];

describe("进度面板详情截断：与码点参考实现逐字一致（A115）", () => {
  it("覆盖空串、ASCII、CJK、补充平面与孤立代理语料", () => {
    for (const corpus of CORPORA) {
      const expected = corpus.trim() ? expectedDetail(corpus) : undefined;
      expect(detailFor(corpus), JSON.stringify(corpus.slice(0, 20))).toBe(expected);
    }
  });

  it("长串复用参考实现随机取样一致", () => {
    let seed = 123456789;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    const alphabet = ["a", "中", "😀", "\ud800", "\udc00", " ", "\n"];
    for (let round = 0; round < 200; round++) {
      let text = "";
      for (let i = 0; i < 300; i++) text += alphabet[next() % alphabet.length] ?? "";
      expect(detailFor(text), `round ${round}`).toBe(expectedDetail(text));
    }
  });
});
