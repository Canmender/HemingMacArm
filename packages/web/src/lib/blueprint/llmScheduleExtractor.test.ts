import { describe, expect, it, vi } from "vitest";
import {
  buildCalendarAnchorTable,
  extractSchedulesWithLlm,
  prefilterAndClusterSnippets,
  redactPiiText,
} from "./llmScheduleExtractor.js";

describe("llmScheduleExtractor", () => {
  it("本地脱敏后调用大语言模型接口直接识别日程，并实时触发 onTrace 过程回调", async () => {
    expect(redactPiiText("联系13812345678或a@b.com")).toBe("联系<PHONE_1>或<EMAIL_1>");

    const traces: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      expect(body).not.toContain("13812345678");
      expect(body).toContain("<PHONE_1>");
      expect(body).toContain("当前实时时间：");
      expect(body).toContain("星期");
      expect(body).toContain("UTC");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                reasoning_content: "识别到周四下午2点有科研组会，优先级高。",
                content: JSON.stringify([
                  {
                    title: "科研组会",
                    logSummary: "下午2点参加科研组会",
                    startHour: 14,
                    durationMin: 60,
                    priority: 5,
                    sourceIndex: 0,
                  },
                ]),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res = await extractSchedulesWithLlm(
      [
        {
          source: "wechat",
          originLabel: "WECHAT · 科研群",
          tsSec: 1000,
          text: "下午2点组会，联系13812345678",
        },
      ],
      {
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: "sk-test",
        model: "deepseek-v4-pro",
        anchorDate: "2026-11-30",
        onTrace: (ev) => traces.push(ev.stage),
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(res).toHaveLength(1);
    expect(res[0]!.title).toBe("科研组会");
    expect(res[0]!.priority).toBe(5);
    expect(res[0]!.originLabel).toBe("WECHAT · 科研群");
    expect(traces).toEqual(["prompt_ready", "batch_progress", "response_received", "parsed"]);
  });

  it("自动清洗 API Key 中的零宽字符，遇到中文密钥抛出清晰提示", async () => {
    const cleanFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer sk-clean-123");
      return new Response(JSON.stringify({ choices: [{ message: { content: "[]" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await extractSchedulesWithLlm(
      [{ source: "qq", originLabel: "QQ · 群", tsSec: 1, text: "明天开会" }],
      { baseUrl: "https://api.deepseek.com/v1", apiKey: "\u200BBearer sk-clean-123\u3000", model: "deepseek-chat" },
      cleanFetch as unknown as typeof fetch,
    );

    await expect(
      extractSchedulesWithLlm(
        [{ source: "qq", originLabel: "QQ · 群", tsSec: 1, text: "明天开会" }],
        { baseUrl: "https://api.deepseek.com/v1", apiKey: "sk-测试", model: "deepseek-chat" },
        cleanFetch as unknown as typeof fetch,
      ),
    ).rejects.toThrow("API Key 包含中文");
  });

  it("本地强清洗会剔除营销/纯表情/系统消息/纯链接/重复刷屏，完整保留有效会话上下文", async () => {
    const anchor = buildCalendarAnchorTable("2026-12-01");
    expect(anchor).toContain("今天=2026-12-01(周二)");
    expect(anchor).toContain("明天=2026-12-02(周三)");

    const chunks = prefilterAndClusterSnippets([
      { source: "wechat", originLabel: "WECHAT · 福利群", tsSec: 1000, text: "美团神券秒杀领外卖红包" },
      { source: "wechat", originLabel: "WECHAT · 杂群", tsSec: 1010, text: "https://example.com/abc" },
      { source: "wechat", originLabel: "WECHAT · 杂群", tsSec: 1015, text: "张三撤回了一条消息" },
      { source: "wechat", originLabel: "WECHAT · 科研群", tsSec: 2000, senderName: "导师", text: "周四下午2点半开组会" },
      { source: "wechat", originLabel: "WECHAT · 科研群", tsSec: 2020, senderName: "助教", text: "周四下午2点半开组会" },
      { source: "wechat", originLabel: "WECHAT · 科研群", tsSec: 2060, senderName: "导师", text: "地点在302会议室" },
      { source: "wechat", originLabel: "WECHAT · 科研群", tsSec: 2070, senderName: "小李", text: "收到" },
      { source: "wechat", originLabel: "WECHAT · 科研群", tsSec: 2080, senderName: "小王", text: "[图片]" },
      { source: "wechat", originLabel: "WECHAT · 科研群", tsSec: 2090, senderName: "小赵", text: "😂😂😂" },
    ]);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.map((x) => x.snippet.text)).toEqual(["周四下午2点半开组会", "地点在302会议室"]);

    // 全是无用噪音时直接短路，不触发任何网络请求
    const zeroFetch = vi.fn();
    const empty = await extractSchedulesWithLlm(
      [
        { source: "qq", originLabel: "QQ · 广告", tsSec: 100, text: "瑞幸秒杀特价" },
        { source: "qq", originLabel: "QQ · 闲聊", tsSec: 200, text: "收到" },
        { source: "qq", originLabel: "QQ · 系统", tsSec: 300, text: "李四拍了拍我" },
      ],
      { baseUrl: "https://api.example.com/v1", apiKey: "sk-test", model: "gpt-4o-mini" },
      zeroFetch as unknown as typeof fetch,
    );
    expect(empty).toEqual([]);
    expect(zeroFetch).not.toHaveBeenCalled();
  });

  it("支持精确日期时间、日程类型、取消过滤、低置信度过滤与稳定去重", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      expect(body).toContain("未来14天日历对照：");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  {
                    title: "科研组会",
                    logSummary: "302会议室参加组会",
                    date: "2026-12-03",
                    startTime: "14:30",
                    durationMin: 90,
                    allDay: false,
                    kind: "fixed_event",
                    status: "confirmed",
                    priority: 5,
                    confidence: 0.95,
                    sourceIndex: 0,
                  },
                  {
                    title: "科研组会",
                    logSummary: "组会",
                    date: "2026-12-03",
                    startTime: "14:30",
                    durationMin: 60,
                    kind: "fixed_event",
                    status: "confirmed",
                    priority: 4,
                    confidence: 0.8,
                    sourceIndex: 0,
                  },
                  {
                    title: "已取消的班会",
                    logSummary: "班会取消",
                    date: "2026-12-04",
                    startTime: "19:00",
                    kind: "fixed_event",
                    status: "cancelled",
                    priority: 3,
                    confidence: 0.9,
                    sourceIndex: 0,
                  },
                  {
                    title: "疑似闲聊",
                    logSummary: "低置信度",
                    date: "2026-12-05",
                    startTime: "10:00",
                    kind: "flexible_task",
                    status: "confirmed",
                    priority: 2,
                    confidence: 0.3,
                    sourceIndex: 0,
                  },
                ]),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res = await extractSchedulesWithLlm(
      [{ source: "wechat", originLabel: "WECHAT · 科研群", tsSec: 1796100000, senderName: "导师", text: "12月3日下午2点半302开组会" }],
      {
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-test",
        model: "gpt-4o-mini",
        anchorDate: "2026-12-01",
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(res).toHaveLength(1);
    const item = res[0]!;
    expect(item.title).toBe("科研组会");
    expect(item.kind).toBe("fixed_event");
    expect(item.priority).toBe(5);
    expect(item.logId).toMatch(/^llm_20261203_[0-9a-f]{8}$/);
    const dt = new Date(item.startAtMs);
    expect(dt.getFullYear()).toBe(2026);
    expect(dt.getMonth() + 1).toBe(12);
    expect(dt.getDate()).toBe(3);
    expect(dt.getHours()).toBe(14);
    expect(dt.getMinutes()).toBe(30);
    expect(item.endAtMs - item.startAtMs).toBe(90 * 60_000);
  });

  it("严格拦截低置信度、疑问句、快递/广告噪音、过期与超远期幻觉误报", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? "");
      expect(body).toContain("用户已有日程与日志");
      expect(body).toContain("科研组会");
      expect(body).toContain("302会议室汇报进度");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  { title: "明天开会吗？", date: "2026-12-02", startTime: "10:00", confidence: 0.9, sourceIndex: 0 },
                  { title: "菜鸟驿站取件", date: "2026-12-02", startTime: "12:00", confidence: 0.95, sourceIndex: 0 },
                  { title: "可能聚餐", date: "2026-12-04", startTime: "18:00", confidence: 0.65, sourceIndex: 0 },
                  { title: "上周旧例会", date: "2026-11-20", startTime: "09:00", confidence: 0.95, sourceIndex: 0 },
                  { title: "异常远期幻觉", date: "2027-06-01", startTime: "09:00", confidence: 0.95, sourceIndex: 0 },
                  { title: "软件工程答辩", date: "2026-12-05", startTime: "14:00", confidence: 0.92, kind: "fixed_event", priority: 5, sourceIndex: 0 },
                ]),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res = await extractSchedulesWithLlm(
      [{ source: "wechat", originLabel: "WECHAT · 课程群", tsSec: 1796100000, text: "12月5日下午2点软件工程答辩" }],
      {
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-test",
        model: "deepseek-chat",
        anchorDate: "2026-12-01",
        existingSchedules: [
          {
            dateKey: "2026-12-03",
            timeStr: "14:30",
            title: "科研组会",
            summary: "302会议室汇报进度",
            kind: "fixed_event",
            status: "confirmed",
            originLabel: "WECHAT · 科研群",
          },
        ],
      },
      fetchMock as unknown as typeof fetch,
    );
    expect(res).toHaveLength(1);
    expect(res[0]!.title).toBe("软件工程答辩");
  });

  it("将用户自定义身份/姓名/职称/提示词注入系统提示词，并准确解析日程 vs 待办与本人/需报名/指派他人", async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
      };
      const sys = payload.messages[0]?.content ?? "";
      expect(sys).toContain("用户自定义身份与判断背景");
      expect(sys).toContain("张三");
      expect(sys).toContain("金融2601班班长");
      expect(sys).toContain("学习委员");
      expect(sys).toContain("比赛通知默认标记为需报名或转发全班");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  {
                    title: "学院班长例会",
                    logSummary: "主楼201开班长例会",
                    date: "2026-12-03",
                    startTime: "15:00",
                    durationMin: 60,
                    allDay: false,
                    category: "schedule",
                    kind: "fixed_event",
                    involvement: "self",
                    assignee: null,
                    status: "confirmed",
                    priority: 4,
                    confidence: 0.95,
                    sourceIndex: 0,
                  },
                  {
                    title: "数学建模竞赛报名",
                    logSummary: "有意向同学可自愿报名",
                    date: "2026-12-03",
                    startTime: null,
                    durationMin: 30,
                    allDay: true,
                    category: "todo",
                    kind: "flexible_task",
                    involvement: "signup",
                    assignee: "有意向同学",
                    status: "confirmed",
                    priority: 3,
                    confidence: 0.9,
                    sourceIndex: 1,
                  },
                  {
                    title: "收集全班评优材料",
                    logSummary: "通知各寝室长收齐后汇总",
                    date: "2026-12-03",
                    startTime: "18:00",
                    durationMin: 30,
                    allDay: false,
                    category: "todo",
                    kind: "deadline",
                    involvement: "delegate",
                    assignee: "各寝室长",
                    status: "confirmed",
                    priority: 5,
                    confidence: 0.94,
                    sourceIndex: 2,
                  },
                ]),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const res = await extractSchedulesWithLlm(
      [
        { source: "qq", originLabel: "QQ · 学院通知群", tsSec: 1796100000, text: "12月3日下午3点请各位班长到主楼201开例会" },
        { source: "qq", originLabel: "QQ · 学院通知群", tsSec: 1796100100, text: "12月3日数学建模竞赛开始报名，有意向同学自愿报名" },
        { source: "qq", originLabel: "QQ · 班委群", tsSec: 1796100200, text: "12月3日18点前请张三通知各寝室长收集评优材料" },
      ],
      {
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-test",
        model: "deepseek-chat",
        anchorDate: "2026-12-01",
        userProfile: {
          name: "张三",
          identity: "金融2601班班长",
          jobTitle: "学习委员",
          customPrompt: "比赛通知默认标记为需报名或转发全班",
        },
      },
      fetchMock as unknown as typeof fetch,
    );

    expect(res).toHaveLength(3);
    const byTitle = new Map(res.map((r) => [r.title, r]));
    expect(byTitle.get("学院班长例会")).toMatchObject({
      category: "schedule",
      involvement: "self",
      assignee: undefined,
    });
    expect(byTitle.get("数学建模竞赛报名")).toMatchObject({
      category: "todo",
      involvement: "signup",
      assignee: "有意向同学",
      allDay: true,
    });
    expect(byTitle.get("收集全班评优材料")).toMatchObject({
      category: "todo",
      kind: "deadline",
      involvement: "delegate",
      assignee: "各寝室长",
    });
  });
});
