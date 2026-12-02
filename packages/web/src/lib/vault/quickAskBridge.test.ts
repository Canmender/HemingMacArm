/**
 * UPG-DESK-SELECT-001：随手问「全部 / 本库」范围过滤。
 *
 * 只测纯函数 `scopeQuickAskHits`——它读主窗口 store 的当前库名，再按「库名/」前缀裁命中。
 * 这里不碰 IPC、不碰索引构建（那部分由 web 应用运行时覆盖），保证这条契约在单测里可读。
 */

import { beforeEach, describe, expect, it } from "vitest";

import { scopeQuickAskHits } from "./quickAskBridge.js";
import type { HybridHit } from "./searchVector.js";
import { useVaultStore } from "./store.js";
import type { VaultMeta } from "./types.js";

function meta(id: string, name: string): VaultMeta {
  return {
    id,
    name,
    root: `C:/vaults/${id}`,
    writeDirs: ["inbox"],
    addedAt: "2026-01-01T00:00:00.000Z",
  };
}

function hit(rel: string): HybridHit {
  return {
    id: `${rel}#L1`,
    rel,
    line: 1,
    snippet: "片段",
    score: 1,
    lexicalScore: 1,
    vectorScore: 0,
    lexicalRank: 1,
    vectorRank: 0,
    matched: [],
  };
}

const HITS = [
  hit("库甲/one.md"),
  hit("库乙/two.md"),
  hit("库甲/three.md"),
  hit("库乙/four.md"),
];

describe("随手问范围过滤（UPG-DESK-SELECT-001）", () => {
  beforeEach(() => {
    useVaultStore.setState({
      vaults: [meta("a", "库甲"), meta("b", "库乙")],
      activeVaultId: "a",
    });
  });

  it("全部范围原样返回前 8 条", () => {
    expect(scopeQuickAskHits(HITS, "all").map((item) => item.rel)).toEqual([
      "库甲/one.md",
      "库乙/two.md",
      "库甲/three.md",
      "库乙/four.md",
    ]);
  });

  it("本库范围只留当前打开那个库的命中", () => {
    expect(scopeQuickAskHits(HITS, "current").map((item) => item.rel)).toEqual([
      "库甲/one.md",
      "库甲/three.md",
    ]);
  });

  it("全部范围的条数上限是 8 条", () => {
    const many = Array.from({ length: 20 }, (_value, index) => hit(`库甲/n${index}.md`));
    expect(scopeQuickAskHits(many, "all")).toHaveLength(8);
    expect(scopeQuickAskHits(many, "current")).toHaveLength(8);
  });

  it("切换当前库后过滤跟着走", () => {
    useVaultStore.setState({ activeVaultId: "b" });
    expect(scopeQuickAskHits(HITS, "current").map((item) => item.rel)).toEqual([
      "库乙/two.md",
      "库乙/four.md",
    ]);
  });

  it("没有打开任何库时本库范围返回空（由调用方给出提示）", () => {
    useVaultStore.setState({ vaults: [meta("a", "库甲"), meta("b", "库乙")], activeVaultId: null });
    expect(scopeQuickAskHits(HITS, "current")).toEqual([]);
    expect(scopeQuickAskHits(HITS, "all")).toHaveLength(4);
  });

  it("当前库名不在命中里时返回空而不是回落到全部", () => {
    useVaultStore.setState({ vaults: [meta("c", "库丙")], activeVaultId: "c" });
    expect(scopeQuickAskHits(HITS, "current")).toEqual([]);
  });
});
