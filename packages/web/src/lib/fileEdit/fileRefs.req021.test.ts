import { describe, expect, it } from "vitest";
import {
  collectFileRefs,
  findAtQuery,
  insertFileRefToken,
  isVaultRef,
  matchFileRefCandidates,
  vaultRelFromToken,
  vaultToken,
} from "./fileRefs.js";

describe("REQ-021 @ 补全纯逻辑", () => {
  it("只在词首识别 @ 查询，不在 badge 内部或邮箱里误触发", () => {
    expect(findAtQuery("看看 @src/comp", 13)).toEqual({ start: 3, query: "src/comp" });
    expect(findAtQuery("@", 1)).toEqual({ start: 0, query: "" });
    expect(findAtQuery("前@src", 5)).toBeNull();
    expect(findAtQuery("hi @[a/b] 再看", 8)).toBeNull();
    expect(findAtQuery("mail a@b.com", 12)).toBeNull();
    expect(findAtQuery("@a b", 4)).toBeNull();
    // 光标停在 @ 之前没有片段
    expect(findAtQuery("abc @x", 4)).toBeNull();
  });

  it("ArrowUp/Down 只需在命中列表上循环，Enter 插入 @[value] 并把光标放到 badge 之后", () => {
    const candidates = [
      { value: "src/a.ts", kind: "file" as const, label: "a.ts", hint: "src/a.ts" },
      { value: "src/b.ts", kind: "file" as const, label: "b.ts", hint: "src/b.ts" },
      { value: vaultToken("notes/计划.md"), kind: "note" as const, label: "计划.md", hint: "笔记" },
    ];
    const matches = matchFileRefCandidates(candidates, "b");
    expect(matches.map((m) => m.value)).toEqual(["src/b.ts"]);
    const at = findAtQuery("看一下 @b", 9)!;
    const inserted = insertFileRefToken("看一下 @b", at, matches[0]!.value);
    expect(inserted.text).toBe("看一下 @[src/b.ts] ");
    expect(inserted.caret).toBe(inserted.text.length);
    // 已在 badge 中不再弹补全
    expect(findAtQuery(inserted.text, inserted.caret)).toBeNull();

    // 键盘循环与 ChatPage 里的实现一致
    let index = 0;
    const step = (key: "ArrowUp" | "ArrowDown") => {
      const delta = key === "ArrowDown" ? 1 : -1;
      index = (index + delta + matches.length) % matches.length;
    };
    step("ArrowDown");
    expect(index).toBe(0);
    step("ArrowUp");
    expect(index).toBe(0);
  });

  it("空查询按原顺序返回全部候选，笔记与文件可混排", () => {
    const candidates = [
      { value: "src/z.ts", kind: "file" as const, label: "z.ts", hint: "" },
      { value: vaultToken("日记.md"), kind: "note" as const, label: "日记.md", hint: "" },
    ];
    expect(matchFileRefCandidates(candidates, "").map((c) => c.value)).toEqual([
      "src/z.ts",
      "vault:日记.md",
    ]);
  });

  it("vault token 往返", () => {
    const token = vaultToken("知识库/项目.md");
    expect(isVaultRef(token)).toBe(true);
    expect(isVaultRef("src/a.ts")).toBe(false);
    expect(vaultRelFromToken(token)).toBe("知识库/项目.md");
    expect(vaultRelFromToken("src/a.ts")).toBeNull();
  });
});

describe("REQ-021 笔记引用复用文件引用预算", () => {
  it("笔记与文件共用一次 collectFileRefs 调用，笔记以 vault: 路径注入", async () => {
    const collected = await collectFileRefs({
      bridge: {
        read: async ({ path }: { path: string }) => ({
          ok: true as const,
          content: `FILE:${path}`,
          bytes: 8,
        }),
      } as never,
      roots: [{ path: "/repo", name: "repo", mode: "read" }] as never,
      paths: ["/repo/src/a.ts", vaultToken("notes/plan.md")],
      notes: { read: (rel) => (rel === "notes/plan.md" ? "笔记正文" : null) },
    });
    expect(collected.files).toHaveLength(2);
    expect(collected.files[0]!.path).toBe("/repo/src/a.ts");
    expect(collected.files[1]).toMatchObject({
      rel: "笔记:notes/plan.md",
      path: "vault:notes/plan.md",
      kind: "note",
      text: "笔记正文",
    });
    expect(collected.section).toContain("笔记正文");
    expect(collected.missing).toEqual([]);
  });

  it("读不到的笔记进 missing，不打断同轮其它引用", async () => {
    const collected = await collectFileRefs({
      bridge: null,
      roots: [],
      paths: [vaultToken("gone.md")],
      notes: { read: () => null },
    });
    expect(collected.files).toEqual([]);
    expect(collected.missing).toContain("笔记:gone.md");
  });
});
