import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHUNK_CHARS,
  EMBED_DIMS,
  LEXICAL_WEIGHT,
  RRF_K,
  VECTOR_WEIGHT,
  buildVectorIndex,
  chunkNote,
  cosineSimilarity,
  deserializeVectorIndex,
  embedText,
  hybridSearch,
  rrfFuse,
  safeChunkSlice,
  serializeVectorIndex,
  vectorSearch,
  type TextChunk,
} from "./searchVector.js";

const note = [
  "# 退款处理",
  "",
  "客户申请退货后先核对订单，再办理退款。",
  "退款会在三个工作日内退回原账户。",
  "",
  "## 预算说明",
  "",
  "本次退款不收取额外费用。",
].join("\n");

describe("chunkNote", () => {
  it("按标题与空行分段，并带行号/标题/路径引用", () => {
    const chunks = chunkNote("wiki/退款流程.md", note);
    expect(chunks.length).toBe(2);
    expect(chunks[0]).toMatchObject({
      rel: "wiki/退款流程.md",
      line: 3,
      heading: "退款处理",
    });
    expect(chunks.some((chunk) => chunk.heading === "预算说明")).toBe(true);
    expect(chunks.every((chunk) => chunk.id.startsWith("wiki/退款流程.md#L"))).toBe(true);
  });

  it("长段落切窗不切碎 emoji 代理对，且保留重叠上下文", () => {
    const body = `# 长文\n${"🙂".repeat(DEFAULT_CHUNK_CHARS + 40)}`;
    const chunks = chunkNote("long.md", body);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.text.includes("\uD83D") && !chunk.text.includes("\uD83D\uDE42")).toBe(false);
    }
    expect(safeChunkSlice("a🙂b", 0, 2)).toBe("a");
  });
});

describe("embedText", () => {
  it("维度固定、确定性、L2 归一化", () => {
    const a = embedText("客户退款流程");
    expect(a).toHaveLength(EMBED_DIMS);
    expect(a).toEqual(embedText("客户退款流程"));
    expect(Math.abs(Math.sqrt(a.reduce((sum, value) => sum + value * value, 0)) - 1)).toBeLessThan(1e-9);
  });

  it("改写问法比无关内容更接近原文（本地同义归一化）", () => {
    const base = embedText("客户申请退货后办理退款");
    const paraphrase = embedText("顾客申请退货后能退钱吗");
    const unrelated = embedText("服务器日志每周备份数据库");
    expect(cosineSimilarity(base, paraphrase)).toBeGreaterThan(cosineSimilarity(base, unrelated));
  });
});

describe("rrfFuse", () => {
  const a: TextChunk = { id: "a", rel: "a.md", text: "alpha", line: 1 };
  const b: TextChunk = { id: "b", rel: "b.md", text: "beta", line: 2 };

  it("双榜命中的段落得分更高，且保留行号引用", () => {
    const hits = rrfFuse([{ chunk: a, score: 2 }, { chunk: b, score: 1 }], [
      { chunk: b, score: 3 },
    ]);
    expect(hits[0].id).toBe("b");
    expect(hits[0].line).toBe(2);
    expect(hits[0].score).toBeCloseTo(LEXICAL_WEIGHT / (RRF_K + 2) + VECTOR_WEIGHT / (RRF_K + 1));
    expect(hits[0].lexicalRank).toBe(2);
    expect(hits[0].vectorRank).toBe(1);
    expect(hits[1].score).toBeCloseTo(LEXICAL_WEIGHT / (RRF_K + 1));
  });
});

describe("hybridSearch", () => {
  const chunks = [
    ...chunkNote("wiki/退款处理.md", note),
    ...chunkNote("wiki/服务器运维.md", "# 服务器运维\n每周备份数据库并检查日志。"),
  ];

  it("语义改写问法能召回相关笔记，并带路径 + 行号", () => {
    const index = buildVectorIndex(chunks);
    const hits = hybridSearch(chunks, "顾客申请退货后能退钱吗", { index, limit: 5 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].rel).toBe("wiki/退款处理.md");
    expect(typeof hits[0].line).toBe("number");
    expect(hits[0].score).toBeGreaterThan(0);
    expect(vectorSearch(index, "顾客申请退货后能退钱吗", 1)[0].chunk.rel).toBe("wiki/退款处理.md");
  });

  it("页码引用与空查询兜底", () => {
    const pdfChunks: TextChunk[] = [
      { id: "doc#P1L1", rel: "报告.pdf", text: "客户退款预算", page: 1, line: 1 },
    ];
    const hits = hybridSearch(pdfChunks, "退款", { limit: 2 });
    expect(hits[0].page).toBe(1);
    expect(hybridSearch(chunks, "   ", {})).toEqual([]);
  });
});

describe("向量索引持久化", () => {
  it("JSON blob 往返一致，坏 blob 返回 null", () => {
    const index = buildVectorIndex(chunkNote("a.md", note));
    const restored = deserializeVectorIndex(serializeVectorIndex(index));
    expect(restored).not.toBeNull();
    expect(restored?.chunks.length).toBe(index.chunks.length);
    expect(restored?.vectors[0]).toHaveLength(EMBED_DIMS);
    expect(deserializeVectorIndex("{}")).toBeNull();
    expect(deserializeVectorIndex(null)).toBeNull();
  });
});
