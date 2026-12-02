import { describe, it, expect } from "vitest";
import { KB_KEY, KnowledgeBase } from "./kb.js";
import type { StorageLike } from "./types.js";

/** 知识库标题/正文按 UTF-16 码元截断会在 emoji 边界劈出孤立代理（A47 回归）。 */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeStorage(seed?: Record<string, string>): StorageLike {
  const map = new Map<string, string>(Object.entries(seed ?? {}));
  return {
    getItem: (key) => (map.has(key) ? (map.get(key) as string) : null),
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

function titleAtBoundary(emoji = "😀"): string {
  return "a".repeat(119) + emoji + "tail";
}

function contentAtBoundary(emoji = "🚀"): string {
  return "b".repeat(1999) + emoji + "tail";
}

function expectIntact(value: string, max: number, emoji: string): void {
  expect(Array.from(value)).toHaveLength(max);
  expect(value.endsWith(emoji)).toBe(true);
  expect(LONE_SURROGATE.test(value)).toBe(false);
}

describe("KnowledgeBase 截断按码点（A47）", () => {
  it("落盘条目读入时标题/正文第 120/2000 码点为 emoji，不被劈成孤立代理", () => {
    const storage = makeStorage({
      [KB_KEY]: JSON.stringify([
        {
          id: "k1",
          title: titleAtBoundary(),
          content: contentAtBoundary(),
          tags: [],
          source: "manual",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ]),
    });
    const [entry] = new KnowledgeBase(storage).list();
    expectIntact(entry.title, 120, "😀");
    expectIntact(entry.content, 2000, "🚀");
  });

  it("add() 新条目标题/正文按码点截断", () => {
    const entry = new KnowledgeBase(makeStorage()).add({
      title: titleAtBoundary("🎉"),
      content: contentAtBoundary("🎯"),
    });
    expectIntact(entry.title, 120, "🎉");
    expectIntact(entry.content, 2000, "🎯");
  });

  it("addCloud() 云端条目标题/正文按码点截断", () => {
    const entry = new KnowledgeBase(makeStorage()).addCloud({
      cloudId: "cloud-1",
      title: titleAtBoundary("🌟"),
      content: contentAtBoundary("🔥"),
    });
    expect(entry).not.toBeNull();
    expectIntact(entry!.title, 120, "🌟");
    expectIntact(entry!.content, 2000, "🔥");
  });
});
