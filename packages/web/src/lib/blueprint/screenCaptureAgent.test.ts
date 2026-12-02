import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeScreenCaptureAndAct } from "./screenCaptureAgent.js";
import { useBlueprintStore, __setBlueprintBackendForTests } from "../../store/blueprint.js";
import { useLlmStore, type LlmProfile } from "../../store/llm.js";
import { toLocalDateKey, useScheduleStore } from "../../store/schedule.js";
import { useIslandStore } from "../../store/island.js";
import { createLocalBlueprintBackend } from "../v2Api.js";
import { boardState, seedBlueprint } from "../../components/blueprint/test-support.js";

const profiles: LlmProfile[] = [
  {
    id: "mp:vision-model",
    label: "Vision Model",
    provider: "openai",
    baseUrl: "http://gateway.test/v1",
    apiKey: "sk-test",
    model: "vision-model",
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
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
  useIslandStore.getState().resetForTests();
  useLlmStore.setState({
    profiles,
    bindings: {},
    models: [{ id: "vision-model", name: "Vision Model", ownedBy: "test", reasoningLevels: [], vision: true }],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("screenCaptureAgent 桌面灵动岛截屏识屏", () => {
  it("识别到会议与任务时自动创建卡片、填入日程并双向关联", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "识别到周五论文答辩与PPT准备任务",
                createSchedule: {
                  title: "论文答辩",
                  summary: "主楼 302 教室",
                  date: "2026-12-04",
                  startTime: "14:00",
                  durationMin: 90,
                  kind: "fixed_event",
                  priority: 5,
                },
                createCard: {
                  title: "准备论文答辩 PPT",
                  summary: "整理实验数据与演示稿",
                  cardType: "todo",
                  dueLabel: "2026-12-04 14:00",
                },
              }),
            },
          },
        ],
      }),
    );

    const out = await analyzeScreenCaptureAndAct(
      {
        ocrText: "通知：12月4日下午14:00 主楼302论文答辩，请提前准备好PPT",
        imageDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(out.ok).toBe(true);
    expect(out.createdScheduleTitle).toBe("论文答辩");
    expect(out.createdCardTitle).toBe("准备论文答辩 PPT");
    expect(out.usedFallbackTextOnly).toBe(false);

    const sched = useScheduleStore.getState().events.find((e) => e.title === "论文答辩");
    const card = useBlueprintStore.getState().nodes.find((n) => n.title === "准备论文答辩 PPT");
    expect(sched).toBeDefined();
    expect(card).toBeDefined();
    expect(toLocalDateKey(sched!.startAtMs)).toBe("2026-12-04");
    expect(sched?.linkedNodeId).toBe(card?.id);
  });

  it("纯文本模型拒绝图片（HTTP 400）时自动降级纯 OCR 文本重试成功", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: "image_url not supported" }, 400))
      .mockResolvedValueOnce(
        jsonResponse({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: "已记录作业截止时间",
                  createSchedule: {
                    title: "提交编译原理实验",
                    date: "2026-12-06",
                    startTime: "23:00",
                    kind: "deadline",
                    priority: 5,
                  },
                  createCard: null,
                }),
              },
            },
          ],
        }),
      );

    const out = await analyzeScreenCaptureAndAct(
      {
        ocrText: "编译原理实验报告 12月6日23:00截止提交",
        imageDataUrl: "data:image/jpeg;base64,/9j/4AAQ",
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(out.ok).toBe(true);
    expect(out.usedFallbackTextOnly).toBe(true);
    expect(out.createdScheduleTitle).toBe("提交编译原理实验");
    expect(out.createdCardTitle).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("无关休闲画面时不误创建卡片或日程", async () => {
    const beforeNodes = useBlueprintStore.getState().nodes.length;
    const beforeSched = useScheduleStore.getState().events.length;
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "当前为视频播放页面，无待办或日程",
                createSchedule: null,
                createCard: null,
              }),
            },
          },
        ],
      }),
    );

    const out = await analyzeScreenCaptureAndAct(
      { ocrText: "Bilibili 推荐视频", imageDataUrl: "" },
      fetchMock as unknown as typeof fetch,
    );

    expect(out.ok).toBe(true);
    expect(useBlueprintStore.getState().nodes.length).toBe(beforeNodes);
    expect(useScheduleStore.getState().events.length).toBe(beforeSched);
  });
});
