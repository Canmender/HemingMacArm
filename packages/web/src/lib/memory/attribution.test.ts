import { describe, it, expect } from "vitest";
import {
  ATTRIBUTION_MAX_SOURCES,
  buildTurnAttribution,
  matchUsage,
} from "./attribution.js";
import type { InjectedItem } from "./format.js";

const item = (
  id: string,
  content: string,
  layer: InjectedItem["layer"] = "semantic",
  truncated = false,
): InjectedItem => ({ id, layer, content, truncated });

describe("matchUsage：确定性字符串级判定", () => {
  it("回答里出现同一条记忆的两个不同词才算疑似引用", () => {
    const injected = [item("s1", "部署端口：默认 8787，发布前确认")];
    expect(matchUsage("发布前先确认端口设置", injected).map((m) => m.id)).toEqual(["s1"]);
  });

  it("只命中一个二字词太容易撞，判为未引用", () => {
    const injected = [item("s1", "偏好-语言：默认使用简体中文")];
    expect(matchUsage("今天天气不错", injected)).toEqual([]);
    // 只共享「默认」这一个二字词：可能是巧合，不算引用
    expect(matchUsage("默认设置里改一下", injected)).toEqual([]);
  });

  it("单个长词（ASCII 词或数字）几乎不会白撞，一次命中即算", () => {
    expect(matchUsage("服务保持 8787 就行", [item("s1", "部署端口：默认 8787")]).map((m) => m.id)).toEqual([
      "s1",
    ]);
    expect(matchUsage("用 React 写就行", [item("s1", "偏好-框架：React")]).map((m) => m.id)).toEqual(["s1"]);
  });

  it("工作层与聚合焦点行不参与判定：恒命中等于没有信息量", () => {
    const injected = [
      item("w1", "用户：部署端口是多少", "working"),
      item("focus", "焦点：部署端口是多少", "working"),
      item("s1", "部署端口：默认 8787"),
    ];
    const out = matchUsage("部署端口是 8787", injected);
    expect(out.map((m) => m.id)).toEqual(["s1"]);
  });

  it("情景行的日期前缀是排版产物，不参与命中", () => {
    const injected = [item("e1", "2026-10-16：讨论了发布计划的回归范围", "episodic")];
    // 只提到日期的回答不该因为「2026」「10」「16」而判成引用（前两个是长词，单独就可能误判）
    expect(matchUsage("2026 年 10 月 16 日有什么安排", injected)).toEqual([]);
    expect(matchUsage("发布计划的回归范围还要再确认", injected).map((m) => m.id)).toEqual(["e1"]);
  });

  it("比对的是截断后的实际注入文本：模型没看到的半句不算命中", () => {
    const injected = [item("s1", "发布计划：每次安排在周四并留出回归时间", "semantic", true)];
    // content 已被预算裁掉后半段，回答里复述的「回归时间」不在注入文本里
    const truncatedOnly = [item("s1", "发布计划：每次安排在周四", "semantic", true)];
    expect(matchUsage("回归时间还是要留", truncatedOnly)).toEqual([]);
    expect(matchUsage("回归时间还是要留", injected).map((m) => m.id)).toEqual(["s1"]);
  });

  it("命中词最多留 6 个，供 UI 解释判定依据", () => {
    const injected = [item("s1", "发布 计划 回归 排期 确认 端口 预算 覆盖")];
    const out = matchUsage("发布 计划 回归 排期 确认 端口 预算 覆盖", injected);
    expect(out).toHaveLength(1);
    expect(out[0].hits).toHaveLength(6);
    expect(out[0].layer).toBe("semantic");
  });

  it("空回答或纯标点回答一律不命中", () => {
    const injected = [item("s1", "部署端口：默认 8787")];
    expect(matchUsage("", injected)).toEqual([]);
    expect(matchUsage("，。！？", injected)).toEqual([]);
  });
});

/**
 * 结构化溯源（G6 / SPEC §3.4）：记忆疑似引用 + 工具来源合成一份角标数据。
 *
 * 三条口径在这里钉死：
 * 1. 只有「疑似被引用」的记忆进角标（没引用还挂来源 = 每条都挂 = 没有信息量）；
 * 2. 工具来源按调用顺序（可复现），被拒/失败的根本到不了这里；
 * 3. 只产数据，不产文本——正文里绝不出现「来源：」。
 */
describe("buildTurnAttribution：确定性结构化溯源", () => {
  it("记忆 + 工具两路合并，记忆在前、各自保序", () => {
    const injected = [item("s1", "部署端口：默认 8787"), item("e1", "2026-10-16：发布计划在周四", "episodic")];
    const out = buildTurnAttribution({
      assistantText: "部署端口保持 8787，发布计划还是周四",
      injected,
      toolSources: [
        { id: "wiki/entities/heming.md", title: "和鸣" },
        { id: "wiki/a.md", title: "页面 A", detail: "第 3 段" },
      ],
    });
    expect(out.map((s) => `${s.kind}:${s.id}`)).toEqual([
      "memory:s1",
      "memory:e1",
      "tool:wiki/entities/heming.md",
      "tool:wiki/a.md",
    ]);
    expect(out[0]).toMatchObject({ kind: "memory", layer: "semantic", title: "部署端口：默认 8787" });
    expect(out[1]).toMatchObject({ kind: "memory", layer: "episodic" });
    expect(out[2]).toMatchObject({ kind: "tool", source: "wiki", title: "和鸣" });
    expect(out[3].detail).toBe("第 3 段");
  });

  it("没被引用的记忆不进角标；工具来源照常给出", () => {
    const out = buildTurnAttribution({
      assistantText: "今天天气不错",
      injected: [item("s1", "部署端口：默认 8787")],
      toolSources: [{ id: "wiki/a", title: "A" }],
    });
    expect(out).toEqual([
      { kind: "tool", id: "wiki/a", title: "A", source: "wiki" },
    ]);
  });

  it("两路都空时返回空数组（调用方据此完全不派发）", () => {
    expect(buildTurnAttribution({ assistantText: "随便说说" })).toEqual([]);
    expect(buildTurnAttribution({ assistantText: "随便说说", injected: [], toolSources: [] })).toEqual([]);
  });

  it("同 id 只留第一次出现，来源类型缺省按 wiki", () => {
    const out = buildTurnAttribution({
      assistantText: "部署端口 8787",
      injected: [item("s1", "部署端口：默认 8787"), item("s1", "部署端口：默认 8787")],
      toolSources: [
        { id: "wiki/a", title: "A" },
        { id: "wiki/a", title: "A 第二次" },
        { id: "archive/1", title: "归档消息", kind: "archive" },
      ],
    });
    expect(out.filter((s) => s.kind === "memory")).toHaveLength(1);
    expect(out.filter((s) => s.kind === "tool").map((s) => s.id)).toEqual(["wiki/a", "archive/1"]);
    expect(out[out.length - 1]).toMatchObject({ source: "archive" });
  });

  it("总量按 ATTRIBUTION_MAX_SOURCES 截断，记忆优先占位", () => {
    const injected = Array.from({ length: 12 }, (_, i) => item(`s${i}`, `部署端口：默认 878${i}`));
    const toolSources = Array.from({ length: 12 }, (_, i) => ({ id: `wiki/${i}`, title: `页面 ${i}` }));
    const out = buildTurnAttribution({
      assistantText: injected.map((x) => x.content).join(" "),
      injected,
      toolSources,
    });
    expect(out).toHaveLength(ATTRIBUTION_MAX_SOURCES);
    expect(out.slice(0, 8).every((s) => s.kind === "memory")).toBe(true);
  });

  it("记忆标题取注入文本首行并截断，超长不把角标撑爆", () => {
    const long = `偏好-笔记结构：${"很长的说明".repeat(20)}`;
    const out = buildTurnAttribution({
      assistantText: "偏好 笔记结构 很长的说明",
      injected: [item("s1", long)],
    });
    expect(out[0].title.length).toBeLessThanOrEqual(49);
    expect(out[0].title.startsWith("偏好-笔记结构：")).toBe(true);
    expect(out[0].title.endsWith("…")).toBe(true);
  });

  it("非法/空 id 的工具来源直接忽略，不制造空角标", () => {
    const out = buildTurnAttribution({
      assistantText: "x",
      toolSources: [{ id: "", title: "空" }, { id: "wiki/a", title: "" }],
    });
    expect(out).toEqual([{ kind: "tool", id: "wiki/a", title: "wiki/a", source: "wiki" }]);
  });
});

