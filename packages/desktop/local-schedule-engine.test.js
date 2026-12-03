"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  handleBuiltinScheduleMethod,
  isBuiltinScheduleMethod,
  parseWeekExpression,
} = require("./local-schedule-engine");
const { createInfohubBridge } = require("./infohub-bridge");

test("单双周课表解析与 WakeUp/VLM 导入在无 Python 下直接运行", () => {
  const { weeks, oddEven } = parseWeekExpression("1-8周(单),10-12周");
  assert.deepEqual(weeks, [1, 3, 5, 7, 10, 11, 12]);
  assert.equal(oddEven, "all");

  const imported = handleBuiltinScheduleMethod("timetable.import", {
    format: "wakeup",
    rawText: JSON.stringify([
      { courseName: "操作系统", day: 1, startNode: 1, step: 2, startWeek: 1, endWeek: 16, type: 1 },
    ]),
  });
  assert.equal(imported.courses.length, 1);

  const w1 = handleBuiltinScheduleMethod("timetable.expand", {
    courses: imported.courses,
    semesterStartMonday: "2026-09-07",
    targetWeek: 1,
  });
  const w2 = handleBuiltinScheduleMethod("timetable.expand", {
    courses: imported.courses,
    semesterStartMonday: "2026-09-07",
    targetWeek: 2,
  });
  assert.equal(w1.slots.length, 1);
  assert.equal(w2.slots.length, 0);

  const fullTerm = handleBuiltinScheduleMethod("timetable.expand", {
    courses: imported.courses,
    semesterStartMonday: "2026-09-07",
    startWeek: 1,
    endWeek: 16,
  });
  assert.equal(fullTerm.slots.length, 8);
  assert.deepEqual(
    fullTerm.slots.map((s) => s.weekNum),
    [1, 3, 5, 7, 9, 11, 13, 15],
  );
});

test("阅后即焚聊天编排脱敏、去重并销毁临时目录", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "heming-node-home-"));
  try {
    const res1 = handleBuiltinScheduleMethod(
      "schedule.sync_ephemeral_logs",
      {
        anchors: [{ taskId: "math", durationSlots: 4, lockedStartSlot: 0 }],
        messages: [
          { source: "wechat", msgId: "m1", convId: "c1", convName: "科研群", ts: 1000, text: "明天下午2点组会，联系13812345678" },
          { source: "qq", msgId: "m2", convId: "c2", convName: "外卖群", ts: 1100, text: "美团神券秒杀" },
        ],
      },
      { home },
    );
    assert.equal(res1.purgedRawMessages, true);
    assert.equal(res1.tempWorkspaceDeleted, true);
    assert.equal(fs.existsSync(res1._tempDirPath), false);
    assert.equal(res1.arrangedLogs.length, 1);
    assert.equal(res1.arrangedLogs[0].startSlot, 4);
    assert.equal(res1.arrangedLogs[0].logSummary.includes("13812345678"), false);

    // 二次更新只处理新增消息
    const res2 = handleBuiltinScheduleMethod(
      "schedule.sync_ephemeral_logs",
      {
        messages: [
          { source: "wechat", msgId: "m1", convId: "c1", convName: "科研群", ts: 1000, text: "明天下午2点组会，联系13812345678" },
          { source: "qq", msgId: "m3", convId: "c3", convName: "课程群", ts: 2000, text: "周五前提交实验报告" },
        ],
      },
      { home },
    );
    assert.equal(res2.scannedCount, 1);
    assert.equal(res2.arrangedLogs.length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("infohub-bridge 调用内置 4 个方法时不启动 Python 子进程", async () => {
  let spawnCalled = 0;
  const bridge = createInfohubBridge({
    spawn: () => {
      spawnCalled += 1;
      throw new Error("should not spawn python");
    },
    packageDir: "",
    defaultHome: path.join(os.tmpdir(), "heming-unused-home"),
    bundledPythonPath: null,
  });

  assert.equal(isBuiltinScheduleMethod("schedule.optimize"), true);
  const opt = await bridge.call("schedule.optimize", {
    tasks: [
      { taskId: "a", durationSlots: 4, lockedStartSlot: 0 },
      { taskId: "b", durationSlots: 4, priority: 5 },
    ],
  });
  assert.deepEqual(opt.slots.b, [4, 8]);
  assert.equal(spawnCalled, 0);
});
