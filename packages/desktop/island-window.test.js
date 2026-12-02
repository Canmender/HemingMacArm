"use strict";
/**
 * 灵动岛（形态 B）纯几何/净化层单测。
 *
 * 这些函数刻意零 electron 依赖：定位公式、屏幕选择、跨进程白名单都在这里锁死，
 * 主进程接线（island-bridge.js）与真机共用同一实现，测试里的坐标就是真机坐标。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  ISLAND_CANVAS_WIDTH,
  ISLAND_CANVAS_HEIGHT,
  ISLAND_TOP_GAP,
  islandBoundsFor,
  displayForPoint,
  createIslandPlacement,
  shouldShowIsland,
  sanitizeIslandSnapshot,
  sanitizeIslandAction,
} = require("./island-window");
const { cleanText } = require("./notify-bridge");

function display(id, x, y, width, height) {
  return { id, workArea: { x, y, width, height } };
}

test("islandBoundsFor：工作区顶部居中，避开任务栏", () => {
  const bounds = islandBoundsFor({ x: 0, y: 0, width: 1920, height: 1040 });
  assert.equal(bounds.width, ISLAND_CANVAS_WIDTH);
  assert.equal(bounds.height, ISLAND_CANVAS_HEIGHT);
  assert.equal(bounds.x, Math.round((1920 - ISLAND_CANVAS_WIDTH) / 2));
  assert.equal(bounds.y, ISLAND_TOP_GAP);
});

test("islandBoundsFor：多屏偏移工作区里仍相对该屏居中", () => {
  const bounds = islandBoundsFor({ x: 1920, y: -200, width: 1280, height: 1024 });
  assert.equal(bounds.x, 1920 + Math.round((1280 - ISLAND_CANVAS_WIDTH) / 2));
  assert.equal(bounds.y, -200 + ISLAND_TOP_GAP);
});

test("islandBoundsFor：屏幕比画布窄/矮时收窄画布且不越界", () => {
  const narrow = islandBoundsFor({ x: 0, y: 0, width: 300, height: 900 });
  assert.equal(narrow.width, 300);
  assert.equal(narrow.x, 0);

  const short = islandBoundsFor({ x: 0, y: 0, width: 1920, height: 200 });
  assert.equal(short.height, 200);
  assert.equal(short.y, 0);
  assert.ok(short.y + short.height <= 200);
});

test("islandBoundsFor：畸形工作区返回 null", () => {
  assert.equal(islandBoundsFor(null), null);
  assert.equal(islandBoundsFor({ x: 0, y: 0, width: 0, height: 100 }), null);
  assert.equal(islandBoundsFor({ x: 0, width: 100, height: 100 }), null);
});

test("displayForPoint：命中包含光标的屏；缝隙时按中心最近兜底", () => {
  const primary = display("primary", 0, 0, 1920, 1080);
  const secondary = display("secondary", 1920, 0, 1280, 1024);
  assert.equal(displayForPoint([primary, secondary], { x: 100, y: 100 }), primary);
  assert.equal(displayForPoint([primary, secondary], { x: 2000, y: 100 }), secondary);
  // 两块屏之间的 1px 缝隙：两边都不包含，退化为最近中心。
  assert.equal(displayForPoint([primary, secondary], { x: 1919.5, y: 500 }), primary);
  assert.equal(displayForPoint([primary, secondary], { x: 1920.5, y: 500 }), secondary);
});

test("displayForPoint：无光标/空列表/畸形 workArea 时安全降级", () => {
  const primary = display("primary", 0, 0, 1920, 1080);
  assert.equal(displayForPoint([], { x: 0, y: 0 }), null);
  assert.equal(displayForPoint([primary], null), primary);
  assert.equal(displayForPoint([{ id: "broken", workArea: {} }, primary], { x: 10, y: 10 }), primary);
});

test("createIslandPlacement：同屏移动不触发 displayChanged，换屏才触发", () => {
  const displays = [display("primary", 0, 0, 1920, 1080), display("secondary", 1920, 0, 1280, 1024)];
  const placement = createIslandPlacement();

  const first = placement.update(displays, { x: 100, y: 100 });
  assert.equal(first.displayId, "primary");
  assert.equal(first.displayChanged, false); // 首次没有上一块屏可比

  const sameScreen = placement.update(displays, { x: 800, y: 600 });
  assert.equal(sameScreen.displayChanged, false);
  assert.equal(sameScreen.bounds.y, ISLAND_TOP_GAP);

  const moved = placement.update(displays, { x: 2500, y: 400 });
  assert.equal(moved.displayId, "secondary");
  assert.equal(moved.displayChanged, true);
  assert.equal(moved.bounds.x, 1920 + Math.round((1280 - ISLAND_CANVAS_WIDTH) / 2));

  placement.reset();
  assert.equal(placement.update(displays, { x: 2500, y: 400 }).displayChanged, false);
});

test("shouldShowIsland：off 或开屏期不显示；仅在主窗最小化或隐藏到托盘时才显示桌面顶置岛", () => {
  const compact = { presentation: "compact" };
  assert.equal(shouldShowIsland({ snapshot: compact, preferences: { desktopMode: "off" }, mainWindowMinimized: true }), false);
  assert.equal(shouldShowIsland({ snapshot: compact, preferences: { desktopMode: "auto-handoff" }, mainWindowMinimized: true, splashVisible: true }), false);
  // 主窗可见且未最小化（即使失焦或残留 always-on）绝不显示桌面顶置岛
  assert.equal(shouldShowIsland({ snapshot: compact, preferences: { desktopMode: "always-on" }, mainWindowFocused: true, mainWindowVisible: true, mainWindowMinimized: false }), false);
  assert.equal(shouldShowIsland({ snapshot: compact, preferences: { desktopMode: "auto-handoff" }, mainWindowFocused: false, mainWindowVisible: true, mainWindowMinimized: false }), false);
  // 最小化或隐藏到托盘：显示桌面顶置岛
  assert.equal(shouldShowIsland({ snapshot: compact, preferences: { desktopMode: "auto-handoff" }, mainWindowFocused: true, mainWindowMinimized: true }), true);
  assert.equal(shouldShowIsland({ snapshot: compact, preferences: { desktopMode: "auto-handoff" }, mainWindowFocused: true, mainWindowVisible: false }), true);
  // dormant 默认显示，显式关闭 showWhenDormant 时隐藏
  assert.equal(shouldShowIsland({ snapshot: { presentation: "dormant" }, preferences: { desktopMode: "auto-handoff" }, mainWindowMinimized: true }), true);
  assert.equal(shouldShowIsland({
    snapshot: { presentation: "dormant" },
    preferences: { desktopMode: "auto-handoff", showWhenDormant: false },
    mainWindowMinimized: true,
  }), false);
  assert.equal(shouldShowIsland({ snapshot: null, preferences: { desktopMode: "auto-handoff" }, mainWindowVisible: false }), true);
  // 偏好缺失/非法时退回 auto-handoff。
  assert.equal(shouldShowIsland({ snapshot: compact, preferences: {}, mainWindowMinimized: true }), true);
});

test("sanitizeIslandSnapshot：空快照退化为 dormant，字段齐全", () => {
  const snap = sanitizeIslandSnapshot(null, cleanText);
  assert.equal(snap, null);
  const empty = sanitizeIslandSnapshot({}, cleanText);
  assert.equal(empty.presentation, "dormant");
  assert.equal(empty.theme, "light");
  assert.equal(empty.queuedCount, 0);
  assert.equal(empty.primary, null);
  assert.equal(empty.secondary, null);
  assert.equal(empty.animationsPaused, false);
  assert.equal(empty.mainModalBlocking, false);
});

test("sanitizeIslandSnapshot：queuedCount 夹到 0–99 的整数", () => {
  assert.equal(sanitizeIslandSnapshot({ queuedCount: -5 }, cleanText).queuedCount, 0);
  assert.equal(sanitizeIslandSnapshot({ queuedCount: 500 }, cleanText).queuedCount, 99);
  assert.equal(sanitizeIslandSnapshot({ queuedCount: 3.4 }, cleanText).queuedCount, 3);
  assert.equal(sanitizeIslandSnapshot({ queuedCount: Number.NaN }, cleanText).queuedCount, 0);
});

test("sanitizeIslandSnapshot：活动只留白名单字段并清洗控制符", () => {
  const snap = sanitizeIslandSnapshot(
    {
      presentation: "expanded",
      theme: "dark",
      animationsPaused: true,
      mainModalBlocking: true,
      primary: {
        id: "hitl:r1",
        kind: "hitl",
        tone: "danger",
        label: "待审批\u0000 · 2 项操作",
        trailing: "小鸣",
        title: "写入 1 个文件",
        meta: ["来自会话「重构」", "智能体「小鸣」", "", null, 42],
        note: "请逐项确认",
        conversationId: "c1",
        hitl: { requestId: "r1", calls: [{ callId: "1", name: "file_write", risk: "write", summary: "写 a.ts" }] },
        ignored: "不该穿透",
      },
    },
    cleanText,
  );
  assert.equal(snap.presentation, "expanded");
  assert.equal(snap.theme, "dark");
  assert.equal(snap.animationsPaused, true);
  assert.equal(snap.primary.label, "待审批 · 2 项操作");
  assert.deepEqual(snap.primary.meta, ["来自会话「重构」", "智能体「小鸣」"]);
  assert.equal(snap.primary.conversationId, "c1");
  assert.equal(snap.primary.hitl.requestId, "r1");
  assert.equal(snap.primary.hitl.calls.length, 1);
  assert.equal(snap.primary.ignored, undefined);
});

test("sanitizeIslandSnapshot：缺 id/label 或未知 kind 的活动被丢弃", () => {
  const snap = sanitizeIslandSnapshot(
    { primary: { kind: "hitl", label: "没有 id" }, secondary: { id: "x", kind: "unknown", label: "未知" } },
    cleanText,
  );
  assert.equal(snap.primary, null);
  assert.equal(snap.secondary, null);
});

test("sanitizeIslandSnapshot：hitl 调用最多 8 条、diff 最多 8 行且记号白名单", () => {
  const calls = Array.from({ length: 12 }, (_, index) => ({
    callId: String(index),
    name: "file_write",
    risk: index === 0 ? "danger" : index === 1 ? "invalid" : "read",
    summary: "x",
  }));
  const lines = Array.from({ length: 12 }, (_, index) => ({ sign: index === 0 ? "+" : index === 1 ? "-" : "?", text: `L${index}` }));
  const snap = sanitizeIslandSnapshot(
    {
      primary: {
        id: "hitl:r1",
        kind: "hitl",
        label: "待审批",
        hitl: { requestId: "r1", calls, diff: { path: "a.ts", lines } },
      },
    },
    cleanText,
  );
  assert.equal(snap.primary.hitl.calls.length, 8);
  assert.equal(snap.primary.hitl.calls[0].risk, "danger");
  assert.equal(snap.primary.hitl.calls[1].risk, "read");
  assert.equal(snap.primary.hitl.diff.lines.length, 8);
  assert.equal(snap.primary.hitl.diff.lines[0].sign, "+");
  assert.equal(snap.primary.hitl.diff.lines[2].sign, " ");
});

test("sanitizeIslandSnapshot：undo 路径最多 32 条、模型候选最多 5 项", () => {
  const undo = sanitizeIslandSnapshot(
    { primary: { id: "u", kind: "turn-undo", label: "可撤回", undo: { paths: Array.from({ length: 40 }, (_, i) => `f${i}.ts`) } } },
    cleanText,
  );
  assert.equal(undo.primary.undo.paths.length, 32);

  const model = sanitizeIslandSnapshot(
    {
      primary: {
        id: "m",
        kind: "model-alert",
        label: "模型限流",
        model: {
          agentId: "ag1",
          boundId: "p1",
          choices: Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, label: `模型 ${i}`, hint: "x" })),
        },
      },
    },
    cleanText,
  );
  assert.equal(model.primary.model.choices.length, 5);
  assert.equal(model.primary.model.boundId, "p1");
});

test("sanitizeIslandAction：未知类型与非对象一律拒绝", () => {
  assert.equal(sanitizeIslandAction(null, cleanText), null);
  assert.equal(sanitizeIslandAction("hitl:decide", cleanText), null);
  assert.equal(sanitizeIslandAction({ type: "evil:run" }, cleanText), null);
});

test("sanitizeIslandAction：hitl:decide 逐项校验 decision 且最多 16 条", () => {
  const action = sanitizeIslandAction(
    {
      type: "hitl:decide",
      requestId: "r1",
      verdicts: [
        { callId: "1", decision: "allow", reason: "用户允许" },
        { callId: "2", decision: "pass" },
        { callId: "", decision: "deny" },
        ...Array.from({ length: 20 }, (_, i) => ({ callId: `c${i}`, decision: "deny" })),
      ],
    },
    cleanText,
  );
  assert.equal(action.type, "hitl:decide");
  assert.equal(action.requestId, "r1");
  // 先截断到 16 条，再丢掉 decision 非法/缺 callId 的项（3 条里 2 条非法）。
  assert.equal(action.verdicts.length, 14);
  assert.equal(action.verdicts[0].decision, "allow");
  assert.equal(action.verdicts[0].reason, "用户允许");
  assert.equal(sanitizeIslandAction({ type: "hitl:decide", requestId: "r1", verdicts: [{ callId: "1", decision: "pass" }] }, cleanText), null);
  assert.equal(sanitizeIslandAction({ type: "hitl:decide", verdicts: [] }, cleanText), null);
});

test("sanitizeIslandAction：导航/撤回/切模型/关闭的必填字段", () => {
  assert.deepEqual(sanitizeIslandAction({ type: "nav:open-conversation", conversationId: "c1" }, cleanText), {
    type: "nav:open-conversation",
    conversationId: "c1",
  });
  assert.equal(sanitizeIslandAction({ type: "nav:open-conversation" }, cleanText), null);
  assert.deepEqual(sanitizeIslandAction({ type: "nav:open-team" }, cleanText), { type: "nav:open-team" });
  assert.deepEqual(sanitizeIslandAction({ type: "nav:open-team", taskId: "t1" }, cleanText), { type: "nav:open-team", taskId: "t1" });
  assert.deepEqual(sanitizeIslandAction({ type: "turn:undo-all", paths: ["a.ts"] }, cleanText), {
    type: "turn:undo-all",
    paths: ["a.ts"],
  });
  assert.equal(sanitizeIslandAction({ type: "turn:undo-all", paths: [] }, cleanText), null);
  assert.equal(sanitizeIslandAction({ type: "turn:undo-one", path: "" }, cleanText), null);
  assert.deepEqual(sanitizeIslandAction({ type: "model:switch", profileId: "p1", agentId: "ag1" }, cleanText), {
    type: "model:switch",
    profileId: "p1",
    agentId: "ag1",
  });
  assert.equal(sanitizeIslandAction({ type: "model:switch" }, cleanText), null);
  assert.deepEqual(sanitizeIslandAction({ type: "island:dismiss", activityId: "team:1:assigned" }, cleanText), {
    type: "island:dismiss",
    activityId: "team:1:assigned",
  });
  assert.equal(sanitizeIslandAction({ type: "island:dismiss" }, cleanText), null);
});

test("team-conflict / work-submitted / friend-signal 三类 2.0 脉搏能净化成桌面可读摘要", () => {
  const snap = sanitizeIslandSnapshot(
    {
      presentation: "compact",
      theme: "dark",
      primary: {
        id: "conflict:1",
        kind: "team-conflict",
        tone: "danger",
        label: "两条手同时改",
        title: "src/session/refresh.ts",
        conflict: {
          filePath: "src/session/refresh.ts",
          actors: [
            { displayName: "林晚", branch: "feat/session-renew" },
            { displayName: "周叙", branch: "fix/refresh-race" },
            "沈迟",
          ],
        },
      },
      secondary: {
        id: "submitted:1",
        kind: "work-submitted",
        tone: "seal",
        label: "交付待落印",
        title: "#W-02 蓝图连线校验",
        delivery: { actorName: "沈迟", nodeCode: "#W-02", sourcePlatform: "cursor" },
      },
    },
    cleanText,
  );
  assert.equal(snap.primary.kind, "team-conflict");
  assert.deepEqual(snap.primary.conflict, {
    filePath: "src/session/refresh.ts",
    actors: ["林晚 · feat/session-renew", "周叙 · fix/refresh-race", "沈迟"],
  });
  assert.equal(snap.secondary.kind, "work-submitted");
  assert.deepEqual(snap.secondary.delivery, { actorName: "沈迟", nodeCode: "#W-02", platform: "cursor" });
  assert.equal(snap.primary.friend, undefined);
});

test("好友信号只留 kind 与来者，别的字段一律不穿透", () => {
  const snap = sanitizeIslandSnapshot(
    {
      presentation: "minimal",
      primary: {
        id: "friend:1",
        kind: "friend-signal",
        tone: "accent",
        label: "好友信号",
        friend: { kind: "request", fromDisplayName: "林晚", message: "想加你" },
      },
    },
    cleanText,
  );
  assert.deepEqual(snap.primary.friend, { kind: "request", fromDisplayName: "林晚" });
  assert.equal(sanitizeIslandSnapshot({
    presentation: "minimal",
    primary: { id: "x", kind: "friend-signal", label: "好友信号", friend: { kind: "chat", fromDisplayName: "林晚" } },
  }, cleanText).primary.friend, undefined);
});

test("2.0 桌面动作白名单：回桌、催办、落印、分列各有自己的字段约束", () => {
  assert.deepEqual(sanitizeIslandAction({ type: "nav:open-blueprint" }, cleanText), { type: "nav:open-blueprint" });
  assert.deepEqual(sanitizeIslandAction({ type: "nav:open-blueprint", nodeId: "n1" }, cleanText), {
    type: "nav:open-blueprint",
    nodeId: "n1",
  });
  assert.deepEqual(sanitizeIslandAction({ type: "nav:open-board" }, cleanText), { type: "nav:open-board" });
  assert.deepEqual(sanitizeIslandAction({ type: "nav:open-dialogue" }, cleanText), { type: "nav:open-dialogue" });
  assert.equal(sanitizeIslandAction({ type: "blueprint:nudge" }, cleanText), null);
  assert.deepEqual(sanitizeIslandAction({ type: "blueprint:seal", nodeId: "n2" }, cleanText), {
    type: "blueprint:seal",
    nodeId: "n2",
  });
  assert.equal(sanitizeIslandAction({ type: "radar:split-worktree" }, cleanText), null);
  assert.deepEqual(sanitizeIslandAction({ type: "radar:split-worktree", nodeId: "repo-1", filePath: "src/a.ts" }, cleanText), {
    type: "radar:split-worktree",
    nodeId: "repo-1",
    filePath: "src/a.ts",
  });
});

test("撞车与交付带上 nodeId 时，桌面能就地分列 / 落印", () => {
  const snap = sanitizeIslandSnapshot(
    {
      presentation: "compact",
      primary: {
        id: "conflict:2",
        kind: "team-conflict",
        label: "两条手同时改",
        conflict: { filePath: "src/lib/blueprint/derive.ts", nodeId: "repo-1", actors: [{ displayName: "林晚", branch: "feat/a" }] },
      },
      secondary: {
        id: "submitted:2",
        kind: "work-submitted",
        label: "交付待落印",
        delivery: { actorName: "周叙", nodeCode: "#W-03", nodeId: "node-3", sourcePlatform: "cli" },
      },
    },
    cleanText,
  );
  assert.deepEqual(snap.primary.conflict, {
    filePath: "src/lib/blueprint/derive.ts",
    actors: ["林晚 · feat/a"],
    nodeId: "repo-1",
  });
  assert.deepEqual(snap.secondary.delivery, {
    actorName: "周叙",
    nodeCode: "#W-03",
    nodeId: "node-3",
    platform: "cli",
  });
});


test("island.html 的 render/click 不再用 var activity 遮蔽同名函数", () => {
  const html = fs.readFileSync(path.join(__dirname, "island.html"), "utf8");
  assert.ok(!html.includes("var activity = activity();"));
  assert.ok(html.includes("var current = activity();"));
  assert.ok(html.includes("if (!current || !current.delivery) return;"));
  assert.ok(html.includes("if (current && current.delivery && current.delivery.nodeId)"));
  assert.ok(html.includes("function renderDormant()"));
  assert.ok(html.includes('root.setAttribute("data-act", "expand-dormant")'));
  assert.ok(!html.includes("root.hidden = true"));
});
