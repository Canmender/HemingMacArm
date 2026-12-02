"use strict";
/**
 * 桌面悬浮岛（形态 B）的纯几何与快照/动作净化层。
 *
 * 这个文件刻意**不 require electron**：定位公式、屏幕选择、显示与否的判定都只是
 * 纯函数，主进程接线（island-bridge.js）与 node --test 单测共用同一份实现，避免
 * 「测试里的坐标和真机差一像素」这类只有用户能发现的漂移。
 *
 * 关键设计（文档 03 §7.4）：
 * 1. 固定 460×360 透明画布，绝不在动画里 setBounds：位置只随「目标屏幕」变化，
 *    形变全部交给窗口内 CSS/GPU 完成，避免 Windows DWM 逐帧改窗口尺寸的闪烁与
 *    DPI 抖动。
 * 2. 画布永远贴工作区顶部居中（y = workArea.y + 8），并避开任务栏/菜单栏。
 * 3. 屏幕选择跟随**鼠标光标所在屏幕**：用户切到副屏写代码时，岛就在副屏正上方。
 */

const darwinIsland = require("./platform/darwin/island");

const ISLAND_CANVAS_WIDTH = 460;
const ISLAND_CANVAS_HEIGHT = 360;
/** 距工作区顶部的呼吸缝（文档 §7.4 第 2 条）。 */
const ISLAND_TOP_GAP = 8;
/** 跨屏接力 SLA：换屏后必须在 150ms 内落到新屏（文档 §9 P2 验收）。 */
const ISLAND_HANDOFF_MS = 150;

const PRESENTATIONS = ["dormant", "minimal", "compact", "expanded"];
const THEMES = ["light", "dark"];
const KINDS = [
  // 1.x 的会话/团队/模型活动
  "hitl",
  "team",
  "model-alert",
  "turn-progress",
  "turn-undo",
  "context-warn",
  "job-ready",
  // 2.0 协同桌的四类脉搏：撞车、解锁、交付待落印、好友信号
  "team-conflict",
  "work-unlocked",
  "work-submitted",
  "friend-signal",
];
const TONES = ["accent", "danger", "warn", "ok", "seal"];
const DESKTOP_MODES = ["auto-handoff", "always-on", "off"];
const ACTION_TYPES = [
  "hitl:decide",
  "nav:open-conversation",
  "nav:open-team",
  "turn:abort",
  "turn:compact",
  "turn:undo-all",
  "turn:undo-one",
  "model:switch",
  "island:dismiss",
  // 2.0：桌面岛直接把人送回共创桌的某个位置，或就地做一步协同动作
  "nav:open-blueprint",
  "nav:open-board",
  "nav:open-dialogue",
  "blueprint:nudge",
  "blueprint:seal",
  "radar:split-worktree",
  "quick-add-card",
  "island:screen-capture",
];

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/** 只认四个数值字段齐全的矩形；畸形 DPI 数据直接当「没有这块屏」。 */
function normalizeRect(rect) {
  if (!rect || !isFiniteNumber(rect.x) || !isFiniteNumber(rect.y) || !isFiniteNumber(rect.width) || !isFiniteNumber(rect.height)) {
    return null;
  }
  if (rect.width <= 0 || rect.height <= 0) return null;
  return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
}

/**
 * 画布在工作区内的落点（DIP 逻辑坐标）。
 * 屏幕比画布还窄/矮时收窄画布，而不是让窗口跑出屏幕外。
 */
function islandBoundsFor(workArea, platform = process.platform) {
  if (platform === "darwin") return darwinIsland.islandBoundsForDarwin(workArea);
  const area = normalizeRect(workArea);
  if (!area) return null;
  const width = Math.min(ISLAND_CANVAS_WIDTH, area.width);
  const height = Math.min(ISLAND_CANVAS_HEIGHT, area.height);
  const rawY = area.y + ISLAND_TOP_GAP;
  // 工作区太矮时至少保证整块画布仍落在屏幕内（宁可贴底也不越界）。
  const y = Math.min(rawY, area.y + area.height - height);
  return {
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.max(area.y, Math.round(y)),
    width,
    height,
  };
}

function workAreaOf(display) {
  return display && normalizeRect(display.workArea);
}

function rectContains(area, point) {
  if (!area || !point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) return false;
  return point.x >= area.x && point.x < area.x + area.width && point.y >= area.y && point.y < area.y + area.height;
}

function rectDistance(area, point) {
  const cx = area.x + area.width / 2;
  const cy = area.y + area.height / 2;
  return Math.hypot(cx - point.x, cy - point.y);
}

/**
 * 光标落在哪块屏：先精确包含，再退化为「中心最近」。
 * 多屏拼接处有 1px 缝隙，最近距离兜底避免光标卡在缝里时岛掉回主屏。
 */
function displayForPoint(displays, point) {
  if (!Array.isArray(displays) || displays.length === 0) return null;
  if (!point || !isFiniteNumber(point.x) || !isFiniteNumber(point.y)) {
    const first = displays.find((display) => workAreaOf(display));
    return first || null;
  }
  let nearest = null;
  let nearestDistance = Infinity;
  for (const display of displays) {
    const area = workAreaOf(display);
    if (!area) continue;
    if (rectContains(area, point)) return display;
    const distance = rectDistance(area, point);
    if (distance < nearestDistance) {
      nearest = display;
      nearestDistance = distance;
    }
  }
  return nearest;
}

/**
 * 定位器：记住上一次落屏，只在「光标换了屏幕」时通知调用方重设边界。
 * 同一块屏内光标移动不触发 setBounds——那正是文档禁止的高频操作。
 */
function createIslandPlacement() {
  let lastDisplayId = null;
  return {
    /** @returns {{displayId: (string|number|null), bounds: (object|null), displayChanged: boolean}} */
    update(displays, point) {
      const display = displayForPoint(displays, point);
      const area = workAreaOf(display);
      const bounds = area ? islandBoundsFor(area) : null;
      const displayId = display ? (display.id ?? null) : null;
      const displayChanged = lastDisplayId !== null && displayId !== lastDisplayId;
      lastDisplayId = displayId;
      return { displayId, bounds, displayChanged };
    },
    reset() {
      lastDisplayId = null;
    },
  };
}

/**
 * 桌面窗要不要显示：
 * - `off`：用户关掉了桌面岛；
 * - `splashVisible === true`：开屏动画期间不显示桌面岛；
 * - 只有主窗口最小化（`mainWindowMinimized === true`）或隐藏到托盘（`mainWindowVisible === false`）时，
 *   才显示桌面顶置灵动岛；主窗口可见且未最小化时一律只在软件内显示。
 */
function shouldShowIsland({
  snapshot,
  preferences,
  mainWindowMinimized,
  mainWindowVisible,
  splashVisible,
} = {}) {
  const mode = preferences && DESKTOP_MODES.includes(preferences.desktopMode) ? preferences.desktopMode : "auto-handoff";
  if (mode === "off") return false;
  if (splashVisible === true) return false;
  if (mainWindowMinimized !== true && mainWindowVisible !== false) {
    return false;
  }
  const presentation = snapshot && typeof snapshot.presentation === "string" ? snapshot.presentation : "dormant";
  const showWhenDormant = !preferences || preferences.showWhenDormant !== false;
  if (presentation === "dormant" && !showWhenDormant) return false;
  return true;
}

/** 文本净化：跨进程边界只接受短字符串，复用 notify-bridge 的 cleanText 语义。 */
function cleanString(value, max, cleanText) {
  if (typeof value !== "string") return "";
  const cleaned = typeof cleanText === "function" ? cleanText(value, max) : value.trim().slice(0, max);
  return cleaned;
}

function cleanStringArray(value, maxItems, maxChars, cleanText) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value.slice(0, maxItems)) {
    const text = cleanString(item, maxChars, cleanText);
    if (text) out.push(text);
  }
  return out;
}

/** 单个操作预览行：只留 +/-/空格 三种记号，正文限 200 字。 */
function sanitizeDiffLines(lines, cleanText) {
  if (!Array.isArray(lines)) return [];
  const out = [];
  for (const line of lines.slice(0, 8)) {
    if (!line || typeof line !== "object") continue;
    const sign = line.sign === "+" || line.sign === "-" ? line.sign : " ";
    const text = cleanString(line.text, 200, cleanText);
    out.push({ sign, text });
  }
  return out;
}

function sanitizeHitl(hitl, cleanText) {
  if (!hitl || typeof hitl !== "object") return undefined;
  const requestId = cleanString(hitl.requestId, 128, cleanText);
  if (!requestId) return undefined;
  const calls = Array.isArray(hitl.calls)
    ? hitl.calls.slice(0, 8).map((call) => ({
        callId: cleanString(call && call.callId, 128, cleanText),
        name: cleanString(call && call.name, 80, cleanText),
        risk: call && (call.risk === "danger" || call.risk === "write") ? call.risk : "read",
        summary: cleanString(call && call.summary, 200, cleanText),
      })).filter((call) => call.callId)
    : [];
  if (calls.length === 0) return undefined;
  const diff = hitl.diff && typeof hitl.diff === "object"
    ? { path: cleanString(hitl.diff.path, 200, cleanText), lines: sanitizeDiffLines(hitl.diff.lines, cleanText) }
    : undefined;
  return { requestId, calls, diff };
}

function sanitizeUndo(undo, cleanText) {
  if (!undo || typeof undo !== "object") return undefined;
  const paths = cleanStringArray(undo.paths, 32, 400, cleanText);
  if (paths.length === 0) return undefined;
  return { paths };
}

function sanitizeModel(model, cleanText) {
  if (!model || typeof model !== "object") return undefined;
  const choices = Array.isArray(model.choices)
    ? model.choices.slice(0, 5).map((choice) => ({
        id: cleanString(choice && choice.id, 128, cleanText),
        label: cleanString(choice && choice.label, 60, cleanText),
        hint: cleanString(choice && choice.hint, 60, cleanText),
      })).filter((choice) => choice.id && choice.label)
    : [];
  if (choices.length === 0) return undefined;
  return {
    agentId: cleanString(model.agentId, 128, cleanText) || undefined,
    boundId: cleanString(model.boundId, 128, cleanText) || undefined,
    choices,
  };
}

/**
 * 撞车：同一条路径上同时有两个人动手。桌面上只留一行能读的摘要——
 * 「谁 · 哪个分支」最多 4 条，路径截到 400 字符。
 */
function sanitizeConflict(conflict, cleanText) {
  if (!conflict || typeof conflict !== "object") return undefined;
  const filePath = cleanString(conflict.filePath, 400, cleanText);
  if (!filePath) return undefined;
  const actors = Array.isArray(conflict.actors)
    ? conflict.actors
        .slice(0, 4)
        .map((actor) => {
          if (typeof actor === "string") return cleanString(actor, 60, cleanText);
          const name = cleanString(actor && (actor.displayName || actor.name), 60, cleanText);
          const branch = cleanString(actor && actor.branch, 80, cleanText);
          if (!name) return "";
          return branch ? `${name} · ${branch}` : name;
        })
        .filter(Boolean)
    : [];
  const nodeId = cleanString(conflict.nodeId, 128, cleanText);
  if (!actors.length) return undefined;
  return nodeId ? { filePath, actors, nodeId } : { filePath, actors };
}

/** 外部交付：谁从哪个工具把活交回来了，交的是哪张卡。 */
function sanitizeDelivery(delivery, cleanText) {
  if (!delivery || typeof delivery !== "object") return undefined;
  const actorName = cleanString(delivery.actorName, 60, cleanText);
  const nodeCode = cleanString(delivery.nodeCode, 40, cleanText);
  if (!actorName || !nodeCode) return undefined;
  const nodeId = cleanString(delivery.nodeId, 128, cleanText);
  const platform = cleanString(delivery.sourcePlatform, 40, cleanText);
  const base = nodeId ? { actorName, nodeCode, nodeId } : { actorName, nodeCode };
  return platform ? { ...base, platform } : base;
}

/** 好友信号：申请还是通过，来自谁。桌面只做一次轻提醒，不展开。 */
function sanitizeFriend(friend, cleanText) {
  if (!friend || typeof friend !== "object") return undefined;
  const kind = friend.kind === "request" || friend.kind === "accepted" ? friend.kind : null;
  if (!kind) return undefined;
  const fromDisplayName = cleanString(friend.fromDisplayName, 60, cleanText);
  return fromDisplayName ? { kind, fromDisplayName } : undefined;
}

function sanitizeActivity(activity, cleanText) {  if (!activity || typeof activity !== "object") return null;
  const kind = KINDS.includes(activity.kind) ? activity.kind : null;
  if (!kind) return null;
  const tone = TONES.includes(activity.tone) ? activity.tone : "accent";
  const cleaned = {
    id: cleanString(activity.id, 200, cleanText),
    kind,
    tone,
    label: cleanString(activity.label, 120, cleanText),
    trailing: cleanString(activity.trailing, 80, cleanText),
    title: cleanString(activity.title, 160, cleanText),
    meta: cleanStringArray(activity.meta, 6, 160, cleanText),
    note: cleanString(activity.note, 200, cleanText),
    conversationId: cleanString(activity.conversationId, 128, cleanText) || undefined,
    team: activity.team && typeof activity.team === "object"
      ? { taskId: cleanString(activity.team.taskId, 128, cleanText) || undefined }
      : undefined,
    hitl: sanitizeHitl(activity.hitl, cleanText),
    undo: sanitizeUndo(activity.undo, cleanText),
    model: sanitizeModel(activity.model, cleanText),
    conflict: sanitizeConflict(activity.conflict, cleanText),
    delivery: sanitizeDelivery(activity.delivery, cleanText),
    friend: sanitizeFriend(activity.friend, cleanText),
  };
  if (!cleaned.id || !cleaned.label) return null;
  return cleaned;
}

/**
 * 跨进程快照净化：主进程只把「白名单字段 + 短文本」转给悬浮窗。
 * 任何一段超长/带控制符的模型输出都必须在这里被截断，否则会撑爆 460px 胶囊。
 */
function sanitizeIslandSnapshot(snapshot, cleanText) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const presentation = PRESENTATIONS.includes(snapshot.presentation) ? snapshot.presentation : "dormant";
  const theme = THEMES.includes(snapshot.theme) ? snapshot.theme : "light";
  const primary = sanitizeActivity(snapshot.primary, cleanText);
  const secondary = sanitizeActivity(snapshot.secondary, cleanText);
  const queuedCount = isFiniteNumber(snapshot.queuedCount) ? Math.max(0, Math.min(99, Math.round(snapshot.queuedCount))) : 0;
  return {
    presentation,
    theme,
    animationsPaused: snapshot.animationsPaused === true,
    mainModalBlocking: snapshot.mainModalBlocking === true,
    queuedCount,
    primary: primary || null,
    secondary: secondary || null,
  };
}

/**
 * 远端动作净化（白名单）：悬浮窗只有一个极小的 renderer，任何畸形 payload
 * 都不许穿透到 web store 的动作分发器里。
 */
function sanitizeIslandAction(action, cleanText) {
  if (!action || typeof action !== "object") return null;
  if (!ACTION_TYPES.includes(action.type)) return null;
  const id = (value) => cleanString(value, 128, cleanText);
  const paths = () => cleanStringArray(action.paths, 64, 400, cleanText);
  switch (action.type) {
    case "hitl:decide": {
      const requestId = id(action.requestId);
      if (!requestId || !Array.isArray(action.verdicts)) return null;
      const verdicts = action.verdicts.slice(0, 16).map((verdict) => {
        const callId = id(verdict && verdict.callId);
        const decision = verdict && (verdict.decision === "allow" || verdict.decision === "allow-session" || verdict.decision === "deny")
          ? verdict.decision
          : null;
        if (!callId || !decision) return null;
        const reason = cleanString(verdict && verdict.reason, 200, cleanText);
        return reason ? { callId, decision, reason } : { callId, decision };
      }).filter(Boolean);
      return verdicts.length > 0 ? { type: action.type, requestId, verdicts } : null;
    }
    case "nav:open-conversation": {
      const conversationId = id(action.conversationId);
      return conversationId ? { type: action.type, conversationId } : null;
    }
    case "nav:open-team": {
      const taskId = id(action.taskId);
      return taskId ? { type: action.type, taskId } : { type: action.type };
    }
    case "nav:open-blueprint": {
      // 桌面岛点开一张卡：带 nodeId 就直接潜入那张卡的工坊。
      const nodeId = id(action.nodeId);
      return nodeId ? { type: action.type, nodeId } : { type: action.type };
    }
    case "nav:open-board":
    case "nav:open-dialogue": {
      return { type: action.type };
    }
    case "blueprint:nudge":
    case "blueprint:seal": {
      const nodeId = id(action.nodeId);
      return nodeId ? { type: action.type, nodeId } : null;
    }
    case "radar:split-worktree": {
      const nodeId = id(action.nodeId);
      if (!nodeId) return null;
      const filePath = cleanString(action.filePath, 400, cleanText);
      return filePath ? { type: action.type, nodeId, filePath } : { type: action.type, nodeId };
    }
    case "turn:abort":
    case "turn:compact": {
      const conversationId = id(action.conversationId);
      return conversationId ? { type: action.type, conversationId } : { type: action.type };
    }
    case "turn:undo-all": {
      const list = paths();
      if (list.length === 0) return null;
      const conversationId = id(action.conversationId);
      return conversationId ? { type: action.type, paths: list, conversationId } : { type: action.type, paths: list };
    }
    case "turn:undo-one": {
      const path = cleanString(action.path, 400, cleanText);
      if (!path) return null;
      const conversationId = id(action.conversationId);
      return conversationId ? { type: action.type, path, conversationId } : { type: action.type, path };
    }
    case "model:switch": {
      const profileId = id(action.profileId);
      if (!profileId) return null;
      const agentId = id(action.agentId);
      return agentId ? { type: action.type, profileId, agentId } : { type: action.type, profileId };
    }
    case "island:dismiss": {
      const activityId = id(action.activityId);
      return activityId ? { type: action.type, activityId } : null;
    }
    case "quick-add-card": {
      const title = cleanString(action.title, 120, cleanText);
      if (!title) return null;
      const summary = cleanString(action.summary, 400, cleanText);
      return summary ? { type: action.type, title, summary } : { type: action.type, title };
    }
    case "island:screen-capture": {
      return { type: action.type };
    }
    default:
      return null;
  }
}

module.exports = {
  ISLAND_CANVAS_WIDTH,
  ISLAND_CANVAS_HEIGHT,
  ISLAND_TOP_GAP,
  ISLAND_HANDOFF_MS,
  PRESENTATIONS,
  DESKTOP_MODES,
  KINDS,
  TONES,
  ACTION_TYPES,
  normalizeRect,
  islandBoundsFor,
  displayForPoint,
  createIslandPlacement,
  shouldShowIsland,
  sanitizeIslandSnapshot,
  sanitizeIslandAction,
  sanitizeConflict,
  sanitizeDelivery,
  sanitizeFriend,
};
