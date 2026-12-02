import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runBlueprintAgent } from "./workflowAgent.js";
import { executeTurnUndo } from "../../store/agentCapsule.js";
import { useBlueprintStore, __setBlueprintBackendForTests } from "../../store/blueprint.js";
import { useLlmStore, type LlmProfile } from "../../store/llm.js";
import { toLocalDateKey, useScheduleStore } from "../../store/schedule.js";
import { createLocalBlueprintBackend } from "../v2Api.js";
import { boardState, seedBlueprint } from "../../components/blueprint/test-support.js";
import { framesFromNodes } from "./frames.js";

const profiles: LlmProfile[] = [
  {
    id: "mp:test-model",
    label: "Test Model",
    provider: "openai",
    baseUrl: "http://gateway.test",
    apiKey: "test-key",
    model: "test-model",
  },
];

function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

beforeEach(() => {
  seedBlueprint();
  const state = boardState();
  __setBlueprintBackendForTests(
    createLocalBlueprintBackend({
      seed: { nodes: state.nodes, wires: state.wires, conflicts: [], memberLoads: [] },
    }),
    state.nodes,
  );
  useScheduleStore.getState().resetForTests();
  useLlmStore.setState({ profiles, bindings: {}, models: [] });
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("workflowAgent 全能画桌与日志操控", () => {
  it("支持新建、修改、确认、删除日程日志以及切换日程日期", async () => {
    // 预置一条待确认日志
    useScheduleStore.getState().ingestExtractedLogs([
      {
        logId: "llm_pending_1",
        originLabel: "WECHAT · 科研群",
        title: "周四组会",
        logSummary: "302会议室",
        startAtMs: new Date(2026, 11, 3, 14, 0).getTime(),
        endAtMs: new Date(2026, 11, 3, 15, 0).getTime(),
        priority: 4,
        source: "wechat",
        kind: "fixed_event",
      },
    ]);

    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "tc-1",
                    type: "function",
                    function: {
                      name: "create_schedules",
                      arguments: JSON.stringify({
                        items: [
                          {
                            title: "提交中期报告",
                            summary: "发到教务系统",
                            date: "2026-12-05",
                            startTime: "18:00",
                            kind: "deadline",
                            priority: 5,
                          },
                        ],
                      }),
                    },
                  },
                  {
                    id: "tc-2",
                    type: "function",
                    function: {
                      name: "update_schedules",
                      arguments: JSON.stringify({
                        acceptAllPending: true,
                        updates: [{ ref: "周四组会", date: "2026-12-04", startTime: "15:30", done: true }],
                      }),
                    },
                  },
                  {
                    id: "tc-3",
                    type: "function",
                    function: {
                      name: "open_schedule_date",
                      arguments: JSON.stringify({ date: "2026-12-05" }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [{ message: { content: "已新建中期报告截止日程，并确认改期了周四组会。" } }],
        }),
      );

    const res = await runBlueprintAgent("帮我加一个12月5号18点提交中期报告，再把待确认的周四组会确认并改到12月4号15:30标完成");
    expect(res.hasModel).toBe(true);
    expect(res.text).toContain("中期报告");

    // 确认 System Prompt 注入了已有日志与日历对照表
    const firstBody = String(fetchMock.mock.calls[0]?.[1]?.body ?? "");
    expect(firstBody).toContain("未来14天日历对照");
    expect(firstBody).toContain("周四组会");

    const events = useScheduleStore.getState().events;
    const deadline = events.find((e) => e.title === "提交中期报告");
    expect(deadline).toBeDefined();
    expect(deadline?.kind).toBe("deadline");
    expect(deadline?.priority).toBe(5);
    expect(toLocalDateKey(deadline!.startAtMs)).toBe("2026-12-05");

    const meeting = events.find((e) => e.title === "周四组会");
    expect(meeting?.status).toBe("confirmed");
    expect(meeting?.done).toBe(true);
    expect(toLocalDateKey(meeting!.startAtMs)).toBe("2026-12-04");
    expect(useScheduleStore.getState().selectedDateKey).toBe("2026-12-05");
    expect(useBlueprintStore.getState().topMenuRequest?.mode).toBe("schedule");
  });

  it("支持将日志一键转为关联画桌卡片，并自动连线", async () => {
    const ev = useScheduleStore.getState().addManualEvent({
      title: "软件工程答辩",
      summary: "主楼 401 准备 PPT",
      dateStr: "2026-12-06",
      startTime: "14:00",
      durationMin: 90,
      kind: "fixed_event",
      scope: "personal",
    });

    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "tc-s2c",
                    type: "function",
                    function: {
                      name: "schedule_to_card",
                      arguments: JSON.stringify({
                        refs: [ev.id],
                        connectFromCode: "W-01",
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [{ message: { content: "已将软件工程答辩转到画桌并接到 W-01 后方。" } }],
        }),
      );

    await runBlueprintAgent("把软件工程答辩转成画桌卡片并连到 W-01 后面");
    const createdCard = useBlueprintStore.getState().nodes.find((n) => n.title === "软件工程答辩");
    expect(createdCard).toBeDefined();
    const updatedEv = useScheduleStore.getState().events.find((e) => e.id === ev.id);
    expect(updatedEv?.linkedNodeId).toBe(createdCard?.id);
    const wire = useBlueprintStore.getState().wires.find((w) => w.toNode === createdCard?.id);
    expect(wire).toBeDefined();
  });

  it("支持连线建样式、修改已有连线标签/颜色/加粗、分组改名与解散、以及拓扑排布", async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "tc-c1",
                    type: "function",
                    function: {
                      name: "create_cards",
                      arguments: JSON.stringify({
                        cards: [
                          { title: "需求梳理", cardType: "universal" },
                          { title: "接口联调", cardType: "universal", connectFromCode: "需求梳理", wireLabel: "评审通过" },
                        ],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "tc-w1",
                    type: "function",
                    function: {
                      name: "update_wires",
                      arguments: JSON.stringify({
                        updates: [
                          { fromCode: "需求梳理", toCode: "接口联调", label: "主干依赖", color: "#C84B31", bold: true },
                        ],
                      }),
                    },
                  },
                  {
                    id: "tc-g1",
                    type: "function",
                    function: {
                      name: "group_cards",
                      arguments: JSON.stringify({ codes: ["需求梳理", "接口联调"], title: "一期开发" }),
                    },
                  },
                  {
                    id: "tc-l1",
                    type: "function",
                    function: {
                      name: "layout_board",
                      arguments: JSON.stringify({ mode: "flow" }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "tc-f1",
                    type: "function",
                    function: {
                      name: "manage_frames",
                      arguments: JSON.stringify({ action: "rename", frameRef: "一期开发", newTitle: "核心迭代" }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [{ message: { content: "已完成建卡、加粗红线标注、成组重命名与拓扑排布。" } }],
        }),
      );

    await runBlueprintAgent("新建需求梳理和接口联调并连线标红加粗，归组改名为核心迭代，再按流程拓扑排布");

    const bp = useBlueprintStore.getState();
    const n1 = bp.nodes.find((n) => n.title === "需求梳理")!;
    const n2 = bp.nodes.find((n) => n.title === "接口联调")!;
    expect(n1).toBeDefined();
    expect(n2).toBeDefined();
    // 拓扑流排布：上游卡片在下游卡片左侧
    expect(n1.x).toBeLessThan(n2.x);

    const wire = bp.wires.find((w) => w.fromNode === n1.id && w.toNode === n2.id);
    expect(wire?.meta?.wireLabel).toBe("主干依赖");
    expect(wire?.meta?.wireColor).toBe("#C84B31");
    expect(wire?.meta?.wireWidth).toBe(4);

    const frames = framesFromNodes(bp.nodes);
    expect(frames.some((f) => f.title === "核心迭代")).toBe(true);
  });

  it("支持跨看板与日志检索（search_workspace）以及整轮操作一键撤销（executeTurnUndo）", async () => {
    useScheduleStore.getState().addManualEvent({
      title: "中期答辩排练",
      summary: "302 教室预演",
      dateStr: "2026-12-08",
      startTime: "10:00",
      durationMin: 60,
      kind: "fixed_event",
      scope: "personal",
    });

    const initialNodeCount = useBlueprintStore.getState().nodes.length;
    const initialScheduleCount = useScheduleStore.getState().events.length;

    const fetchMock = vi.mocked(fetch);
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: "tc-search",
                    type: "function",
                    function: {
                      name: "search_workspace",
                      arguments: JSON.stringify({ query: "中期答辩" }),
                    },
                  },
                  {
                    id: "tc-card",
                    type: "function",
                    function: {
                      name: "create_cards",
                      arguments: JSON.stringify({ cards: [{ title: "准备中期答辩PPT" }] }),
                    },
                  },
                  {
                    id: "tc-sched",
                    type: "function",
                    function: {
                      name: "create_schedules",
                      arguments: JSON.stringify({
                        items: [{ title: "打印中期答辩材料", date: "2026-12-07", startTime: "16:00", kind: "deadline" }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [{ message: { content: "已检索到中期答辩排练，并补充了卡片与截止日程。" } }],
        }),
      );

    const res = await runBlueprintAgent("搜一下中期答辩相关日程，顺便建一张准备PPT的卡和一个打印材料截止日程");
    expect(res.turnUndoId).toBeDefined();
    expect(res.turnUndoCount).toBe(2);

    // 验证 tool 返回给模型的 search_workspace 结果包含“中期答辩排练”
    const secondReqBody = String(fetchMock.mock.calls[1]?.[1]?.body ?? "");
    expect(secondReqBody).toContain("中期答辩排练");

    expect(useBlueprintStore.getState().nodes.length).toBe(initialNodeCount + 1);
    expect(useScheduleStore.getState().events.length).toBe(initialScheduleCount + 1);

    // 一键整轮撤销：卡片与日程全部回滚
    const undone = await executeTurnUndo(res.turnUndoId!);
    expect(undone).toBe(true);
    expect(useBlueprintStore.getState().nodes.length).toBe(initialNodeCount);
    expect(useScheduleStore.getState().events.length).toBe(initialScheduleCount);
  });
});
