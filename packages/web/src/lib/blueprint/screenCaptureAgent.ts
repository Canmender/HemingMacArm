/**
 * 桌面灵动岛「一键截屏识屏」LLM 解析器：
 * - 接收主进程截取的屏幕图像（JPEG DataURL）与 Rust WinRT OCR 文本；
 * - 优先使用多模态请求（图 + OCR 文本），若用户所选模型不支持图片（400/415/422）自动降级纯 OCR 文本重试；
 * - 结合当前日期、已有画桌卡片与已有日程，自动研判是否创建画桌卡片和/或填入日程日志，并双向关联。
 */
import { assertAsciiApiKey } from "../apiModelClient.js";
import { buildCalendarAnchorTable, formatLocalDateTime, redactPiiText } from "./llmScheduleExtractor.js";
import {
  encodeScheduleMeta,
  normalizeScheduleInvolvement,
  resolveScheduleCategory,
  type ScheduleCategory,
  type ScheduleKind,
} from "./scheduleEngine.js";
import { useBlueprintStore } from "../../store/blueprint.js";
import { useLlmStore } from "../../store/llm.js";
import { formatClock, toLocalDateKey, useScheduleStore } from "../../store/schedule.js";
import { formatUserAiProfilePrompt, useUserProfileStore } from "../../store/userProfile.js";
import { useIslandStore } from "../../store/island.js";

export interface ScreenCapturePayload {
  ocrText: string;
  imageDataUrl: string;
  capturedAt?: number;
  error?: string;
}

export interface ScreenCaptureOutcome {
  ok: boolean;
  summary: string;
  createdCardCode?: string;
  createdCardTitle?: string;
  createdScheduleTitle?: string;
  createdScheduleDate?: string;
  usedFallbackTextOnly?: boolean;
}

const SCREEN_CAPTURE_ACTIVITY_ID = "job-ready:screen-capture";

function normalizeKind(raw: unknown): ScheduleKind {
  if (raw === "fixed_event" || raw === "deadline" || raw === "flexible_task" || raw === "course_anchor") {
    return raw;
  }
  return "flexible_task";
}

function parseJsonObject(content: string): Record<string, unknown> | null {
  const trimmed = content.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const raw = fenced ? fenced[1]!.trim() : trimmed;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(raw.slice(start, end + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function resolveScreenModelConfig(): { baseUrl: string; apiKey: string; model: string } | null {
  const llm = useLlmStore.getState();
  const chosenScheduleModel = useScheduleStore.getState().scheduleModelId;
  const boundCapsuleId = llm.bindings["heming.capsule"];
  const capsuleProfile = boundCapsuleId ? llm.profiles.find((p) => p.id === boundCapsuleId) : undefined;
  const fallbackProfile = llm.profiles[0];

  const baseUrl = (capsuleProfile?.baseUrl || fallbackProfile?.baseUrl || llm.gateway.baseUrl || "").trim();
  const apiKey = capsuleProfile?.apiKey || fallbackProfile?.apiKey || llm.gateway.key || "";
  const model =
    (chosenScheduleModel && llm.models.some((m) => m.id === chosenScheduleModel) ? chosenScheduleModel : "") ||
    capsuleProfile?.model ||
    llm.models[0]?.id ||
    fallbackProfile?.model ||
    "";

  if (!baseUrl || !model) return null;
  return { baseUrl, apiKey, model };
}

function showIslandStatus(
  label: string,
  ttlMs: number | null,
  phase: "analyzing" | "done" | "error",
  details?: {
    summary: string;
    cardCode?: string;
    cardTitle?: string;
    scheduleTitle?: string;
    scheduleDate?: string;
    scheduleTime?: string;
    ocrPreview?: string;
  },
): void {
  const island = useIslandStore.getState();
  const now = Date.now();
  if (phase === "analyzing") {
    island.upsertActivity(
      {
        id: SCREEN_CAPTURE_ACTIVITY_ID,
        kind: "turn-progress",
        priority: 2,
        ttlMs: null,
        createdAt: now,
        conversationId: "screen-capture",
        conversationLabel: label,
        round: 1,
        phase: "tool",
        toolName: "截屏识屏",
        startedAt: now,
        subagentRunningCount: 0,
        subagentQueuedCount: 0,
      },
      now,
    );
    return;
  }
  island.dismissActivity(SCREEN_CAPTURE_ACTIVITY_ID);
  island.upsertActivity(
    {
      id: `${SCREEN_CAPTURE_ACTIVITY_ID}:result`,
      kind: "job-ready",
      priority: 3,
      ttlMs: ttlMs ?? 15000,
      createdAt: now,
      conversationId: "screen-capture",
      conversationLabel: label,
      readyCount: phase === "done" ? 1 : 0,
      screenCapture: {
        status: phase === "error" ? "error" : "done",
        summary: details?.summary ?? label,
        cardCode: details?.cardCode,
        cardTitle: details?.cardTitle,
        scheduleTitle: details?.scheduleTitle,
        scheduleDate: details?.scheduleDate,
        scheduleTime: details?.scheduleTime,
        ocrPreview: details?.ocrPreview,
      },
    },
    now,
  );
  // 解析完成后自动展开桌面灵动岛，直接告诉用户获取了什么内容
  island.setPresentation("expanded");
}

export async function analyzeScreenCaptureAndAct(
  payload: ScreenCapturePayload,
  fetchImpl: typeof fetch = fetch,
): Promise<ScreenCaptureOutcome> {
  if (payload.error) {
    showIslandStatus(`截屏失败：${payload.error}`, 5000, "error");
    useBlueprintStore.getState().pushNotice(`截屏失败：${payload.error}`, "conflict");
    return { ok: false, summary: payload.error };
  }

  const cfg = resolveScreenModelConfig();
  if (!cfg) {
    const msg = "请先在「API 设置」中配置大模型";
    showIslandStatus(msg, 5000, "error");
    useBlueprintStore.getState().pushNotice(msg, "quiet");
    return { ok: false, summary: msg };
  }

  const cleanOcr = redactPiiText((payload.ocrText || "").trim()).slice(0, 6000);
  if (!cleanOcr && !payload.imageDataUrl) {
    const msg = "屏幕无可解析内容";
    showIslandStatus(msg, 4000, "error");
    return { ok: false, summary: msg };
  }

  showIslandStatus("正在识屏分析…", null, "analyzing");

  const now = new Date();
  const live = formatLocalDateTime(now);
  const calendarTable = buildCalendarAnchorTable(live.dateStr);
  const bp = useBlueprintStore.getState();
  const sched = useScheduleStore.getState();

  const existingCardsText =
    bp.nodes
      .slice(-25)
      .map((n) => `- ${n.code} 「${n.title}」`)
      .join("\n") || "（无）";
  const existingSchedText =
    sched.events
      .filter((e) => e.scope === "personal" && toLocalDateKey(e.startAtMs) >= live.dateStr)
      .slice(0, 25)
      .map((e) => `- ${toLocalDateKey(e.startAtMs)} ${e.allDay ? "全天" : formatClock(e.startAtMs)} ${e.title}`)
      .join("\n") || "（无）";

  const userProfileSection = formatUserAiProfilePrompt(useUserProfileStore.getState().profile);
  const systemPrompt = [
    `【当前时间】今天是 ${live.dateStr}（${live.weekday}），现在 ${live.timeStr.slice(0, 5)}（时区 ${live.tzOffset}）。`,
    `【未来14天日历对照】${calendarTable}`,
    ...(userProfileSection ? ["", userProfileSection] : []),
    "",
    "你是「和鸣」桌面截屏识屏助手。用户刚刚在桌面顶置灵动岛点击了「快速截屏」，请你分析当前屏幕内容，严格判断是否需要：",
    "1. **填入个人日程或待办（createSchedule）**：当屏幕里出现明确的会议通知、考试/答辩/面试时间、作业/材料截止日期（DDL）、明确约定的日程或待办，且日期在今天及之后、且不与已有事项重复时填写；否则填 null。",
    "   - 区分 category：当天某一具体时间段要做的事填 \"schedule\"（如会议/课程/活动）；当天需要做的事但不绑定具体时间段（如作业/截止DDL/全天待办）填 \"todo\"。",
    "   - 结合用户身份区分 involvement：本人执行填 \"self\"，需决定是否报名/可选参加填 \"signup\"，需用户转发/组织/指派他人干填 \"delegate\"（并在 assignee 中写明对象）。",
    "2. **创建画桌任务卡片（createCard）**：当屏幕里出现值得拆解跟进的工作任务、需求说明、待办清单、学习资料要点或重要备忘，且不与已有卡片重复时填写；如果是纯休闲娱乐（视频/游戏/广告/空白桌面）则填 null。",
    "3. 如果屏幕内容既有明确时间又有待跟进任务（例如“周四下午3点答辩，需提前准备PPT”），可以同时输出 createSchedule 和 createCard。",
    "",
    "只输出严格合法的 JSON 对象（不要多余解释）：",
    "{",
    '  "summary": "一句话概括屏幕识别结论（≤30字）",',
    '  "createSchedule": null 或 { "title": "简洁标题", "summary": "地点/要求", "date": "YYYY-MM-DD", "startTime": "HH:mm", "durationMin": 60, "category": "schedule|todo", "kind": "fixed_event|deadline|flexible_task", "involvement": "self|signup|delegate", "assignee": "可选指派或面向群体", "priority": 1-5, "allDay": false },',
    '  "createCard": null 或 { "title": "简洁卡片标题", "summary": "关键要点摘要", "cardType": "universal|todo|sticky", "dueLabel": "可选截止日期" }',
    "}",
  ].join("\n");

  const userText = [
    "【当前画桌已有卡片（避免重复）】",
    existingCardsText,
    "",
    "【当前已有未来日程（避免重复）】",
    existingSchedText,
    "",
    "【屏幕 OCR 提取文本】",
    cleanOcr || "（OCR 未提取到文字，请直接结合截图识别）",
  ].join("\n");

  const base = cfg.baseUrl.replace(/\/+$/, "");
  const endpoint = base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  const cleanKey = assertAsciiApiKey(cfg.apiKey);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cleanKey) headers.Authorization = `Bearer ${cleanKey}`;

  const callLlm = async (includeImage: boolean): Promise<Response> => {
    const userContent =
      includeImage && payload.imageDataUrl
        ? [
            { type: "text", text: userText },
            { type: "image_url", image_url: { url: payload.imageDataUrl } },
          ]
        : userText;
    return fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.15,
        max_tokens: 900,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userContent },
        ],
      }),
    });
  };

  let usedFallbackTextOnly = false;
  let res: Response;
  try {
    if (payload.imageDataUrl) {
      res = await callLlm(true);
      if (!res.ok && (res.status === 400 || res.status === 415 || res.status === 422) && cleanOcr) {
        usedFallbackTextOnly = true;
        res = await callLlm(false);
      }
    } else {
      usedFallbackTextOnly = true;
      res = await callLlm(false);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : "网络请求失败";
    showIslandStatus(`识屏失败：${msg}`, 5000, "error");
    return { ok: false, summary: msg };
  }

  if (!res.ok) {
    const msg = `模型返回错误 (HTTP ${res.status})`;
    showIslandStatus(msg, 5000, "error");
    return { ok: false, summary: msg };
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  const parsed = parseJsonObject(data.choices?.[0]?.message?.content ?? "");
  if (!parsed) {
    const msg = "识屏结果解析失败";
    showIslandStatus(msg, 4500, "error");
    return { ok: false, summary: msg };
  }

  const summary = typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.trim() : "已完成屏幕解析";
  let createdScheduleId: string | undefined;
  let createdScheduleTitle: string | undefined;
  let createdScheduleDate: string | undefined;
  let createdScheduleStartMs: number | undefined;
  let createdScheduleEndMs: number | undefined;
  let createdScheduleKind: ScheduleKind = "flexible_task";
  let createdSchedulePriority: 1 | 2 | 3 | 4 | 5 = 3;

  const schedObj =
    parsed.createSchedule && typeof parsed.createSchedule === "object" && !Array.isArray(parsed.createSchedule)
      ? (parsed.createSchedule as Record<string, unknown>)
      : null;
  if (schedObj && typeof schedObj.title === "string" && schedObj.title.trim()) {
    const title = schedObj.title.trim().slice(0, 120);
    const kind = normalizeKind(schedObj.kind);
    const dateStr =
      typeof schedObj.date === "string" && /^\d{4}-\d{1,2}-\d{1,2}$/.test(schedObj.date.trim())
        ? schedObj.date.trim().replace(/^(\d{4})-(\d{1,2})-(\d{1,2})$/, (_, y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`)
        : live.dateStr;
    const startTime =
      typeof schedObj.startTime === "string" && /^\d{1,2}[:：]\d{1,2}$/.test(schedObj.startTime.trim())
        ? schedObj.startTime.trim().replace("：", ":")
        : kind === "deadline"
          ? "18:00"
          : "09:00";
    const durationMin =
      typeof schedObj.durationMin === "number" && Number.isFinite(schedObj.durationMin)
        ? schedObj.durationMin
        : kind === "deadline"
          ? 30
          : 60;
    const rawCat =
      schedObj.category === "schedule" || schedObj.category === "todo"
        ? (schedObj.category as ScheduleCategory)
        : undefined;
    const category = resolveScheduleCategory({
      category: rawCat,
      kind,
      allDay: schedObj.allDay === true,
    });
    const involvement = normalizeScheduleInvolvement(schedObj.involvement);
    const assignee =
      typeof schedObj.assignee === "string" && schedObj.assignee.trim()
        ? schedObj.assignee.trim().slice(0, 60)
        : undefined;
    let ev = useScheduleStore.getState().addManualEvent({
      title,
      summary: typeof schedObj.summary === "string" ? schedObj.summary.trim() : "来自灵动岛截屏识屏",
      dateStr,
      startTime,
      durationMin,
      kind,
      category,
      involvement,
      assignee,
      allDay: schedObj.allDay === true ? true : undefined,
      scope: "personal",
    });
    const prio =
      typeof schedObj.priority === "number" && Number.isFinite(schedObj.priority)
        ? (Math.max(1, Math.min(5, Math.round(schedObj.priority))) as 1 | 2 | 3 | 4 | 5)
        : undefined;
    if (schedObj.allDay === true || prio) {
      const patched = useScheduleStore.getState().updateEvent(ev.id, {
        ...(schedObj.allDay === true ? { allDay: true } : {}),
        ...(prio ? { priority: prio } : {}),
      });
      if (patched) ev = patched;
    }
    createdScheduleId = ev.id;
    createdScheduleTitle = ev.title;
    createdScheduleDate = toLocalDateKey(ev.startAtMs);
    createdScheduleStartMs = ev.startAtMs;
    createdScheduleEndMs = ev.endAtMs;
    createdScheduleKind = ev.kind;
    createdSchedulePriority = ev.priority;
  }

  let createdCardCode: string | undefined;
  let createdCardTitle: string | undefined;
  const cardObj =
    parsed.createCard && typeof parsed.createCard === "object" && !Array.isArray(parsed.createCard)
      ? (parsed.createCard as Record<string, unknown>)
      : null;
  if (cardObj && typeof cardObj.title === "string" && cardObj.title.trim()) {
    const bpState = useBlueprintStore.getState();
    const title = cardObj.title.trim().slice(0, 120);
    const cardSummary = typeof cardObj.summary === "string" ? cardObj.summary.trim() : summary;
    const isSticky = cardObj.cardType === "sticky";
    const isTodo = cardObj.cardType === "todo";
    const offset = (bpState.nodes.length % 6) * 36;
    const baseMeta: Record<string, string | number | boolean> | undefined = isSticky
      ? { cardType: "sticky", stickyColor: "butter" }
      : isTodo
        ? { cardType: "todo" }
        : undefined;
    const meta =
      createdScheduleStartMs !== undefined && createdScheduleEndMs !== undefined
        ? encodeScheduleMeta(baseMeta, {
            kind: createdScheduleKind,
            source: "manual",
            durationMin: Math.max(15, Math.round((createdScheduleEndMs - createdScheduleStartMs) / 60_000)),
            priority: createdSchedulePriority,
            splittable: createdScheduleKind === "flexible_task",
            locked: createdScheduleKind === "fixed_event",
            startAtMs: createdScheduleStartMs,
            endAtMs: createdScheduleEndMs,
            originLabel: "灵动岛截屏识屏",
          })
        : baseMeta;

    const node = await bpState.createNode({
      kind: "work",
      title: isSticky ? "便签" : title,
      summary: isSticky ? title : cardSummary,
      x: 200 + offset,
      y: 160 + offset,
      ...(typeof cardObj.dueLabel === "string" && cardObj.dueLabel.trim()
        ? { dueLabel: cardObj.dueLabel.trim() }
        : createdScheduleDate
          ? { dueLabel: createdScheduleDate }
          : {}),
      ...(meta ? { meta } : {}),
    });
    if (node) {
      createdCardCode = node.code;
      createdCardTitle = isSticky ? title : node.title;
      if (createdScheduleId) {
        useScheduleStore.getState().markLinkedNode(createdScheduleId, node.id);
      }
    }
  }

  let toastLabel = `识屏：${summary}`;
  if (createdCardTitle && createdScheduleTitle) {
    toastLabel = `已建卡并记日程：${createdScheduleTitle}`;
  } else if (createdScheduleTitle) {
    toastLabel = `已记日程（${createdScheduleDate}）：${createdScheduleTitle}`;
  } else if (createdCardTitle) {
    toastLabel = `已建卡片 ${createdCardCode ?? ""}：${createdCardTitle}`.trim();
  }

  const ocrPreview = cleanOcr ? cleanOcr.replace(/\s+/g, " ").slice(0, 72) : undefined;
  const scheduleTime =
    createdScheduleStartMs !== undefined ? formatClock(createdScheduleStartMs) : undefined;

  showIslandStatus(toastLabel, 15000, "done", {
    summary,
    cardCode: createdCardCode,
    cardTitle: createdCardTitle,
    scheduleTitle: createdScheduleTitle,
    scheduleDate: createdScheduleDate,
    scheduleTime,
    ocrPreview,
  });
  useBlueprintStore.getState().pushNotice(toastLabel, "quiet");

  return {
    ok: true,
    summary,
    createdCardCode,
    createdCardTitle,
    createdScheduleTitle,
    createdScheduleDate,
    usedFallbackTextOnly,
  };
}
