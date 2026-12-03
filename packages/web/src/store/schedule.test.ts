import { beforeEach, describe, expect, it } from "vitest";
import { selectDayTimeline, selectNextUpcomingEvent, useScheduleStore } from "./schedule.js";
import { formatUserAiProfilePrompt, hasUserAiProfile, useUserProfileStore } from "./userProfile.js";

describe("schedule & userProfile stores", () => {
  beforeEach(() => {
    window.localStorage.clear();
    useScheduleStore.getState().resetForTests();
    useUserProfileStore.getState().resetProfile();
  });

  it("严格区分当天待办（todos）与具体时间段日程（timedEvents），且待办不触发时间冲突", () => {
    const store = useScheduleStore.getState();
    store.addManualEvent({
      title: "提交周报",
      dateStr: "2026-12-03",
      startTime: "",
      durationMin: 30,
      kind: "flexible_task",
      category: "todo",
      involvement: "self",
      allDay: true,
      scope: "personal",
    });
    store.addManualEvent({
      title: "材料截止提交",
      dateStr: "2026-12-03",
      startTime: "14:00",
      durationMin: 30,
      kind: "deadline",
      category: "todo",
      involvement: "delegate",
      assignee: "全班同学",
      scope: "personal",
    });
    store.addManualEvent({
      title: "产品评审会",
      dateStr: "2026-12-03",
      startTime: "14:00",
      durationMin: 60,
      kind: "fixed_event",
      category: "schedule",
      involvement: "self",
      scope: "personal",
    });
    store.addManualEvent({
      title: "黑客松宣讲会",
      dateStr: "2026-12-03",
      startTime: "16:00",
      durationMin: 60,
      kind: "fixed_event",
      category: "schedule",
      involvement: "signup",
      assignee: "自愿参加",
      scope: "personal",
    });

    const events = useScheduleStore.getState().events;
    const allSlice = selectDayTimeline(events, "2026-12-03");
    expect(allSlice.todos.map((t) => t.title)).toEqual(["材料截止提交", "提交周报"]);
    expect(allSlice.timedEvents.map((e) => e.title)).toEqual(["产品评审会", "黑客松宣讲会"]);
    // 14:00 的截止待办不与 14:00 的评审会形成时间段冲突
    expect(allSlice.conflictIds.size).toBe(0);

    // 按参与归属筛选
    const selfSlice = selectDayTimeline(events, "2026-12-03", "all", "personal", "", "self");
    expect(selfSlice.todos.map((t) => t.title)).toEqual(["提交周报"]);
    expect(selfSlice.timedEvents.map((e) => e.title)).toEqual(["产品评审会"]);

    const signupSlice = selectDayTimeline(events, "2026-12-03", "all", "personal", "", "signup");
    expect(signupSlice.todos).toHaveLength(0);
    expect(signupSlice.timedEvents.map((e) => e.title)).toEqual(["黑客松宣讲会"]);

    const delegateSlice = selectDayTimeline(events, "2026-12-03", "all", "personal", "", "delegate");
    expect(delegateSlice.todos.map((t) => t.title)).toEqual(["材料截止提交"]);
    expect(delegateSlice.timedEvents).toHaveLength(0);

    // 灵动岛即将开始倒计时只取本人时间段日程
    const nowMs = new Date(2026, 11, 3, 13, 30, 0, 0).getTime();
    const upcoming = selectNextUpcomingEvent(events, nowMs);
    expect(upcoming?.event.title).toBe("产品评审会");
  });

  it("用户自定义身份与提示词支持持久化并生成结构化系统提示词片段", () => {
    expect(hasUserAiProfile(useUserProfileStore.getState().profile)).toBe(false);
    expect(formatUserAiProfilePrompt(useUserProfileStore.getState().profile)).toBe("");

    useUserProfileStore.getState().updateProfile({
      name: "李明",
      identity: "研二学生 / 班长",
      jobTitle: "班委负责人",
      customPrompt: "学院发的比赛通知属于需报名，通知同学填表属于指派他人",
    });

    const saved = useUserProfileStore.getState().profile;
    expect(hasUserAiProfile(saved)).toBe(true);
    const promptText = formatUserAiProfilePrompt(saved);
    expect(promptText).toContain("李明");
    expect(promptText).toContain("研二学生 / 班长");
    expect(promptText).toContain("班委负责人");
    expect(promptText).toContain("学院发的比赛通知属于需报名");
    expect(promptText).toContain("self");
    expect(promptText).toContain("signup");
    expect(promptText).toContain("delegate");
  });
});
