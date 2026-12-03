/**
 * 和鸣工作流智能体内核：直接操控日程/日志、画桌卡片、连线、便签与分组。
 *
 * - 支持通过 OpenAI function calling 直接增删改查日程日志、将日程转为画桌卡片、
 *   创建/编辑/删除/拓扑排布卡片、建立/修改样式/断开连线、贴便签、成组与管理分组框；
 * - 使用胶囊绑定的快速模型（`CAPSULE_MODEL_AGENT_ID`），缺省回落首个可用模型；
 * - 离线或未配置模型时优雅降级到本地体检与清晰引导。
 */
import { PIN_SLOTS, type BlueprintNodeDTO, type BlueprintWireDTO, type WorkItemStatus } from "../v2Contract.js";
import { statusLabel } from "./derive.js";
import { framesFromNodes } from "./frames.js";
import { createStickyNoteItem, isStickyCard, isStickyColor, parseStickyNotes, serializeStickyNotes } from "./stickyNotes.js";
import { CARD_COLORS, isCardColor } from "./cardColors.js";
import {
  encodeScheduleMeta,
  normalizeScheduleInvolvement,
  resolveScheduleCategory,
  type ScheduleCategory,
  type ScheduleKind,
} from "./scheduleEngine.js";
import { buildCalendarAnchorTable, formatLocalDateTime } from "./llmScheduleExtractor.js";
import { personalBoardSnapshotStorageKey } from "./personalBoards.js";
import { useBlueprintStore, type WireEdgeSide } from "../../store/blueprint.js";
import { useLlmStore, type LlmProfile } from "../../store/llm.js";
import { formatClock, toLocalDateKey, useScheduleStore, type TimelineEvent } from "../../store/schedule.js";
import { formatUserAiProfilePrompt, useUserProfileStore } from "../../store/userProfile.js";
import { registerTurnUndo, type CapsuleMessage, type CapsuleReceiptItem } from "../../store/agentCapsule.js";

export const CAPSULE_MODEL_AGENT_ID = "heming.capsule";

export interface BoardHealthReport {
  summary: string;
  issues: Array<{ label: string; nodeId?: string; detail: string }>;
}

export function resolveCapsuleProfile(): LlmProfile | null {
  const state = useLlmStore.getState();
  const boundId = state.bindings[CAPSULE_MODEL_AGENT_ID];
  const matched = boundId ? state.profiles.find((p) => p.id === boundId) : undefined;
  const profile = matched ?? state.profiles[0];
  if (!profile || !profile.baseUrl) return null;
  return profile;
}

export function diagnoseBoard(
  nodes: readonly BlueprintNodeDTO[],
  wires: readonly BlueprintWireDTO[],
): BoardHealthReport {
  if (nodes.length === 0) {
    return { summary: "画桌还是空的，右键空白处或直接告诉我你想建什么卡片。", issues: [] };
  }

  const connectedIds = new Set<string>();
  for (const w of wires) {
    connectedIds.add(w.fromNode);
    connectedIds.add(w.toNode);
  }

  const issues: BoardHealthReport["issues"] = [];
  const orphans = nodes.filter((n) => nodes.length > 1 && !isStickyCard(n) && !connectedIds.has(n.id));
  const blocked = nodes.filter((n) => n.status === "blocked" || n.status === "changes_needed");
  const unclaimed = nodes.filter((n) => !isStickyCard(n) && !n.ownerId && (!n.ownerName || n.ownerName === "待认领"));
  const now = Date.now();
  const overdue = nodes.filter((n) => {
    if (!n.dueLabel || n.status === "accepted") return false;
    const t = Date.parse(n.dueLabel.replace(" ", "T"));
    return !Number.isNaN(t) && t < now;
  });

  for (const n of blocked) {
    issues.push({ label: `阻塞 · ${n.code}`, nodeId: n.id, detail: `${n.title}（${statusLabel(n.status) ?? "阻塞"}）` });
  }
  for (const n of overdue) {
    issues.push({ label: `已逾期 · ${n.code}`, nodeId: n.id, detail: `${n.title}（截止 ${n.dueLabel}）` });
  }
  for (const n of orphans.slice(0, 5)) {
    issues.push({ label: `孤立卡 · ${n.code}`, nodeId: n.id, detail: `${n.title} 尚未接入上下游连线` });
  }
  if (unclaimed.length > 0) {
    issues.push({
      label: `${unclaimed.length} 张待认领`,
      nodeId: unclaimed[0]?.id,
      detail: unclaimed.slice(0, 3).map((n) => n.code).join("、") + (unclaimed.length > 3 ? " 等" : ""),
    });
  }

  const doneCount = nodes.filter((n) => n.status === "accepted").length;
  const summary =
    issues.length === 0
      ? `画桌健康：共 ${nodes.length} 张卡、${wires.length} 条线，已完成 ${doneCount} 张，无阻塞或孤立风险。`
      : `体检完成：共 ${nodes.length} 张卡（已完成 ${doneCount}），发现 ${issues.length} 项待关注。`;

  return { summary, issues };
}

interface GatewayToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface GatewayChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: GatewayToolCall[];
  tool_call_id?: string;
}

const WIRE_SIDE_ENUM = ["left", "right", "top", "bottom"] as const;

function isWireEdgeSide(v: unknown): v is WireEdgeSide {
  return v === "left" || v === "right" || v === "top" || v === "bottom";
}

function normalizeScheduleKind(v: unknown): ScheduleKind {
  if (v === "fixed_event" || v === "deadline" || v === "flexible_task" || v === "course_anchor") {
    return v;
  }
  return "flexible_task";
}

const BLUEPRINT_TOOLS = [
  {
    type: "function",
    function: {
      name: "create_cards",
      description:
        "在画桌上创建一张或多张万能卡、便签卡、待办卡或资料卡，并可选直接连线到已有卡片或同批次前面刚创建的卡片（用标题或编号）。",
      parameters: {
        type: "object",
        properties: {
          cards: {
            type: "array",
            items: {
              type: "object",
              properties: {
                cardType: { type: "string", enum: ["universal", "sticky", "todo", "resource"], description: "卡片类型：universal 万能卡、sticky 便签、todo 待办、resource 资料" },
                title: { type: "string", description: "卡片标题、便签内容或待办内容" },
                summary: { type: "string", description: "可选摘要" },
                stickyColor: { type: "string", enum: ["butter", "peach", "mint", "sky", "lilac"] },
                cardColor: { type: "string", enum: CARD_COLORS.map((color) => color.id), description: "万能卡或待办卡颜色" },
                status: { type: "string", enum: ["todo", "in_progress", "in_review", "accepted", "blocked", "changes_needed"] },
                ownerName: { type: "string" },
                dueLabel: { type: "string" },
                x: { type: "number", description: "可选画桌坐标 X" },
                y: { type: "number", description: "可选画桌坐标 Y" },
                connectFromCode: { type: "string", description: "可选上游卡片编号（如 W-01）或同批次前面已创建卡片的标题" },
                wireLabel: { type: "string", description: "配合 connectFromCode 使用的连线标签" },
              },
              required: ["title"],
            },
          },
        },
        required: ["cards"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_cards",
      description: "按卡片编号（code）、标题或 ID 更新卡片的标题、摘要、状态、负责人、截止时间、位置或颜色。可一次批量更新多张卡。",
      parameters: {
        type: "object",
        properties: {
          updates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                code: { type: "string", description: "卡片编号如 W-01、标题或 ID" },
                title: { type: "string" },
                summary: { type: "string" },
                status: { type: "string", enum: ["todo", "in_progress", "in_review", "accepted", "blocked", "changes_needed"] },
                ownerName: { type: "string" },
                dueLabel: { type: "string" },
                x: { type: "number", description: "画桌世界坐标 X" },
                y: { type: "number", description: "画桌世界坐标 Y" },
                stickyColor: { type: "string", enum: ["butter", "peach", "mint", "sky", "lilac"], description: "便签卡颜色" },
                cardColor: { type: "string", enum: CARD_COLORS.map((color) => color.id), description: "万能卡或待办卡颜色" },
              },
              required: ["code"],
            },
          },
        },
        required: ["updates"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_cards",
      description: "删除指定编号（code）、标题或 ID 的卡片。",
      parameters: {
        type: "object",
        properties: {
          codes: { type: "array", items: { type: "string" } },
        },
        required: ["codes"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "connect_cards",
      description: "在卡片之间建立一条或多条连线，支持设置标签、出入口方向（left/right/top/bottom）、颜色与粗细。",
      parameters: {
        type: "object",
        properties: {
          edges: {
            type: "array",
            items: {
              type: "object",
              properties: {
                fromCode: { type: "string" },
                toCode: { type: "string" },
                label: { type: "string" },
                fromSide: { type: "string", enum: [...WIRE_SIDE_ENUM] },
                toSide: { type: "string", enum: [...WIRE_SIDE_ENUM] },
                color: { type: "string", description: "连线颜色，如 #C84B31、#2563EB、#16A34A" },
                width: { type: "number", description: "连线粗细（1.5–6）" },
                bold: { type: "boolean", description: "是否加粗强调连线" },
              },
              required: ["fromCode", "toCode"],
            },
          },
        },
        required: ["edges"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_wires",
      description: "批量修改已有连线的标签、颜色、粗细或加粗状态。",
      parameters: {
        type: "object",
        properties: {
          updates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                wireId: { type: "string", description: "连线 ID（可选，若不填则用 fromCode + toCode 匹配）" },
                fromCode: { type: "string", description: "起点卡片编号或标题" },
                toCode: { type: "string", description: "终点卡片编号或标题" },
                label: { type: "string", description: "新的连线标签（传空字符串可清空）" },
                color: { type: "string", description: "新的连线颜色（如 #C84B31），传 null 恢复默认" },
                width: { type: "number", description: "连线宽度（1.5–6）" },
                bold: { type: "boolean", description: "是否加粗" },
              },
            },
          },
        },
        required: ["updates"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "disconnect_wire",
      description: "断开两张卡片之间的连线、批量断开多条连线，或断开某张卡片的全部连线。",
      parameters: {
        type: "object",
        properties: {
          fromCode: { type: "string" },
          toCode: { type: "string" },
          nodeCode: { type: "string", description: "断开该卡片关联的所有连线" },
          edges: {
            type: "array",
            description: "批量断开多条指定连线",
            items: {
              type: "object",
              properties: {
                fromCode: { type: "string" },
                toCode: { type: "string" },
              },
              required: ["fromCode", "toCode"],
            },
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "attach_sticky_note",
      description: "给指定万能卡贴上一张便签，或更新、移除其已有便签。",
      parameters: {
        type: "object",
        properties: {
          cardCode: { type: "string", description: "目标万能卡编号或 ID" },
          text: { type: "string", description: "便签内容" },
          color: { type: "string", enum: ["butter", "peach", "mint", "sky", "lilac"] },
          action: { type: "string", enum: ["add", "remove", "update"], description: "默认 add；update 需要 noteId" },
          noteId: { type: "string", description: "更新或移除时指定便签 ID；移除省略时移除最近一张" },
        },
        required: ["cardCode"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "group_cards",
      description: "将多张卡片归入一个命名分组框。",
      parameters: {
        type: "object",
        properties: {
          codes: { type: "array", items: { type: "string" } },
          title: { type: "string" },
        },
        required: ["codes"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "manage_frames",
      description: "重命名或解散画桌上已有的分组框。",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["rename", "dissolve"] },
          frameRef: { type: "string", description: "分组 ID 或当前分组标题" },
          newTitle: { type: "string", description: "action 为 rename 时必填的新名称" },
        },
        required: ["action", "frameRef"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "layout_board",
      description: "自动整理并重新排布当前画桌上的卡片位置。默认 flow 模式按连线依赖从左到右拓扑排布；grid 模式按网格排布。",
      parameters: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["flow", "grid"], description: "默认 flow（按连线拓扑分层排布）" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "diagnose_board",
      description: "检查画桌上的孤立卡、阻塞卡、逾期卡与待认领卡。",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "focus_card",
      description: "选中并聚焦视角到指定卡片，可选打开详单。",
      parameters: {
        type: "object",
        properties: {
          code: { type: "string" },
          openDossier: { type: "boolean" },
        },
        required: ["code"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_schedules",
      description: "在个人日程/日志时间轴中新建一条或多条日程与日志（支持会议、截止日期、弹性待办）。",
      parameters: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                title: { type: "string", description: "日程/日志标题" },
                summary: { type: "string", description: "地点、要求或详细备注" },
                date: { type: "string", description: "日期 YYYY-MM-DD（默认今天）" },
                startTime: { type: "string", description: "开始/截止时刻 HH:mm（默认 09:00，deadline 默认 18:00）" },
                durationMin: { type: "number", description: "时长分钟数（默认 60）" },
                kind: { type: "string", enum: ["fixed_event", "deadline", "flexible_task"], description: "fixed_event 固定会议活动 | deadline 截止 | flexible_task 弹性待办" },
                allDay: { type: "boolean", description: "是否全天事项" },
                priority: { type: "number", description: "优先级 1-5" },
              },
              required: ["title"],
            },
          },
        },
        required: ["items"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_schedules",
      description: "修改已有日程/日志的标题、摘要、日期、时刻、时长、完成状态或确认待确认日志；也支持一键确认全部待确认日志。",
      parameters: {
        type: "object",
        properties: {
          acceptAllPending: { type: "boolean", description: "若为 true，一键确认所有待确认 AI 日志" },
          updates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ref: { type: "string", description: "日程 ID 或标题关键词" },
                title: { type: "string" },
                summary: { type: "string" },
                date: { type: "string", description: "新日期 YYYY-MM-DD" },
                startTime: { type: "string", description: "新时刻 HH:mm" },
                durationMin: { type: "number" },
                kind: { type: "string", enum: ["fixed_event", "deadline", "flexible_task"] },
                done: { type: "boolean", description: "标记完成/未完成" },
                accept: { type: "boolean", description: "将待确认日志转为已确认" },
                allDay: { type: "boolean" },
                priority: { type: "number" },
              },
              required: ["ref"],
            },
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_schedules",
      description: "删除或驳回指定的日程/日志。",
      parameters: {
        type: "object",
        properties: {
          refs: { type: "array", items: { type: "string" }, description: "日程 ID 或标题关键词列表" },
        },
        required: ["refs"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "schedule_to_card",
      description: "将一条或多条日程/日志转到当前画桌看板生成关联卡片，并可选接入上游连线。",
      parameters: {
        type: "object",
        properties: {
          refs: { type: "array", items: { type: "string" }, description: "日程 ID 或标题关键词列表" },
          connectFromCode: { type: "string", description: "可选上游卡片编号或标题" },
        },
        required: ["refs"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "open_schedule_date",
      description: "将顶部日程灵动岛切换到指定日期并展开日程面板，方便用户查看。",
      parameters: {
        type: "object",
        properties: {
          date: { type: "string", description: "目标日期 YYYY-MM-DD" },
        },
        required: ["date"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_workspace",
      description: "跨所有个人看板卡片（含便签）与全部历史/未来日程日志进行关键词检索，快速定位相关信息。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索关键词（支持标题、摘要、便签、来源、日期）" },
          scope: { type: "string", enum: ["all", "cards", "schedules"], description: "默认 all" },
        },
        required: ["query"],
      },
    },
  },
] as const;

let receiptSeq = 0;
function nextReceiptId(): string {
  receiptSeq += 1;
  return `rcp-${Date.now().toString(36)}-${receiptSeq.toString(36)}`;
}

function findNodeByRef(nodes: readonly BlueprintNodeDTO[], ref: string): BlueprintNodeDTO | undefined {
  const key = ref.trim();
  if (!key) return undefined;
  const normalized = key.replace(/^#/, "").toLowerCase();
  return (
    nodes.find((n) => n.id === key) ??
    nodes.find((n) => n.code.replace(/^#/, "").toLowerCase() === normalized) ??
    nodes.find((n) => n.title.toLowerCase() === normalized)
  );
}

function findScheduleByRef(events: readonly TimelineEvent[], ref: string): TimelineEvent | undefined {
  const key = ref.trim();
  if (!key) return undefined;
  const lower = key.toLowerCase();
  const personal = events.filter((ev) => ev.scope === "personal");
  return (
    personal.find((ev) => ev.id === key) ??
    personal.find((ev) => ev.title.toLowerCase() === lower) ??
    personal.find((ev) => !ev.done && ev.title.toLowerCase().includes(lower)) ??
    personal.find((ev) => ev.title.toLowerCase().includes(lower))
  );
}

function findFreeSpot(nodes: readonly BlueprintNodeDTO[], indexOffset = 0): { x: number; y: number } {
  const count = nodes.length + indexOffset;
  return {
    x: 160 + (count % 4) * 310,
    y: 140 + Math.floor(count / 4) * 240,
  };
}

async function executeToolCall(
  name: string,
  rawArgs: string,
  receipts: CapsuleReceiptItem[],
  undoOps: Array<() => Promise<void>>,
  onStep?: (step: string) => void,
): Promise<string> {
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    return JSON.stringify({ ok: false, error: "参数 JSON 解析失败" });
  }

  const store = useBlueprintStore.getState();

  if (name === "create_cards") {
    const cards = Array.isArray(args.cards) ? args.cards : [];
    const created: Array<{ id: string; code: string; title: string }> = [];
    for (let i = 0; i < cards.length; i += 1) {
      const item = cards[i] as Record<string, unknown>;
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : "新工作卡";
      const isSticky = item.cardType === "sticky";
      const isTodo = item.cardType === "todo";
      const isResource = item.cardType === "resource";
      onStep?.(`正在创建「${title}」…`);
      const currentNodes = useBlueprintStore.getState().nodes;
      const upstream = typeof item.connectFromCode === "string"
        ? findNodeByRef(currentNodes, item.connectFromCode)
        : undefined;
      const defaultSpot = upstream
        ? { x: Math.round(upstream.x + 320), y: Math.round(upstream.y + i * 140) }
        : findFreeSpot(currentNodes, 0);
      const spot = {
        x: typeof item.x === "number" && Number.isFinite(item.x) ? Math.round(item.x) : defaultSpot.x,
        y: typeof item.y === "number" && Number.isFinite(item.y) ? Math.round(item.y) : defaultSpot.y,
      };
      const member = typeof item.ownerName === "string"
        ? store.members.find((m) => m.displayName.includes(item.ownerName as string) || m.userId === item.ownerName)
        : undefined;
      const meta: Record<string, string | number | boolean> | undefined = isSticky
        ? { cardType: "sticky", stickyColor: isStickyColor(item.stickyColor) ? item.stickyColor : "butter" }
        : isTodo
          ? { cardType: "todo", ...(isCardColor(item.cardColor) ? { cardColor: item.cardColor } : {}) }
          : isResource
            ? { cardType: "resource" }
            : (isCardColor(item.cardColor) ? { cardColor: item.cardColor } : undefined);
      const node = await store.createNode({
        kind: "work",
        title: isSticky ? "便签" : title,
        summary: isSticky ? title : (typeof item.summary === "string" ? item.summary.trim() : ""),
        x: spot.x,
        y: spot.y,
        ...(typeof item.status === "string" ? { status: item.status as WorkItemStatus } : {}),
        ...(member ? { ownerId: member.userId, ownerName: member.displayName } : {}),
        ...(typeof item.dueLabel === "string" && item.dueLabel.trim() ? { dueLabel: item.dueLabel.trim() } : {}),
        ...(meta ? { meta } : {}),
      });
      if (!node) continue;
      if (upstream && !isSticky) {
        const out = PIN_SLOTS[upstream.kind].find((p) => p.dir === "out");
        const input = PIN_SLOTS.work.find((p) => p.dir === "in" && p.type === out?.type);
        if (out && input) {
          await store.connect({
            fromNode: upstream.id,
            fromPin: out.id,
            toNode: node.id,
            toPin: input.id,
            type: out.type,
            ...(typeof item.wireLabel === "string" && item.wireLabel.trim() ? { label: item.wireLabel.trim() } : {}),
            meta: { fromSide: "right", toSide: "left" },
          });
        }
      }
      const createdNodeId = node.id;
      undoOps.push(async () => {
        await useBlueprintStore.getState().deleteNode(createdNodeId);
      });
      created.push({ id: node.id, code: node.code, title: isSticky ? title : node.title });
      receipts.push({
        id: nextReceiptId(),
        label: isSticky ? `新建便签 ${node.code}` : isTodo ? `新建待办 ${node.code}` : isResource ? `新建资料卡 ${node.code}` : `新建卡 ${node.code}`,
        detail: isSticky ? title : node.title,
        nodeId: node.id,
        undoToken: node.id,
      });
    }
    return JSON.stringify({ ok: true, created });
  }

  if (name === "update_cards") {
    const updates = Array.isArray(args.updates) ? args.updates : [];
    const updated: string[] = [];
    for (const raw of updates) {
      const item = raw as Record<string, unknown>;
      const code = typeof item.code === "string" ? item.code : "";
      const node = findNodeByRef(useBlueprintStore.getState().nodes, code);
      if (!node) continue;
      onStep?.(`正在更新 ${node.code}…`);
      const prevPatch: Record<string, unknown> = {
        title: node.title,
        summary: node.summary,
        status: node.status,
        ownerId: node.ownerId,
        ownerName: node.ownerName,
        dueLabel: node.dueLabel,
        x: node.x,
        y: node.y,
        ...(node.meta ? { meta: { ...node.meta } } : {}),
      };
      const patch: Record<string, unknown> = {};
      if (typeof item.title === "string") patch.title = item.title;
      if (typeof item.summary === "string") patch.summary = item.summary;
      if (typeof item.status === "string") patch.status = item.status;
      if (typeof item.dueLabel === "string") patch.dueLabel = item.dueLabel;
      if (typeof item.x === "number" && Number.isFinite(item.x)) patch.x = item.x;
      if (typeof item.y === "number" && Number.isFinite(item.y)) patch.y = item.y;
      if (isStickyCard(node) && isStickyColor(item.stickyColor)) {
        patch.meta = { ...(node.meta ?? {}), cardType: "sticky", stickyColor: item.stickyColor };
      }
      else if (isCardColor(item.cardColor) && node.meta?.cardType !== "resource") {
        patch.meta = { ...(node.meta ?? {}), cardColor: item.cardColor };
      }
      if (typeof item.ownerName === "string") {
        const member = store.members.find((m) => m.displayName.includes(item.ownerName as string) || m.userId === item.ownerName);
        if (member) {
          patch.ownerId = member.userId;
          patch.ownerName = member.displayName;
        } else {
          patch.ownerName = item.ownerName;
        }
      }
      if (Object.keys(patch).length > 0 && await store.updateNode(node.id, patch)) {
        const nodeId = node.id;
        undoOps.push(async () => {
          await useBlueprintStore.getState().updateNode(nodeId, prevPatch);
        });
        updated.push(node.code);
        receipts.push({
          id: nextReceiptId(),
          label: `已更新 ${node.code}`,
          detail: typeof patch.title === "string" ? patch.title : node.title,
          nodeId: node.id,
        });
      }
    }
    return JSON.stringify({ ok: true, updated });
  }

  if (name === "delete_cards") {
    const codes = Array.isArray(args.codes) ? args.codes : [];
    const deleted: string[] = [];
    for (const ref of codes) {
      if (typeof ref !== "string") continue;
      const node = findNodeByRef(useBlueprintStore.getState().nodes, ref);
      if (!node) continue;
      onStep?.(`正在删除 ${node.code}…`);
      await store.deleteNode(node.id);
      {
        deleted.push(node.code);
        receipts.push({ id: nextReceiptId(), label: `已删除 ${node.code}`, detail: node.title });
      }
    }
    return JSON.stringify({ ok: true, deleted });
  }

  if (name === "connect_cards") {
    const edges = Array.isArray(args.edges) ? args.edges : [];
    const connected: Array<{ wireId: string; from: string; to: string }> = [];
    const currentNodes = useBlueprintStore.getState().nodes;
    for (const raw of edges) {
      const edge = raw as Record<string, unknown>;
      const from = typeof edge.fromCode === "string" ? findNodeByRef(currentNodes, edge.fromCode) : undefined;
      const to = typeof edge.toCode === "string" ? findNodeByRef(currentNodes, edge.toCode) : undefined;
      if (!from || !to || from.id === to.id) continue;
      const out = PIN_SLOTS[from.kind].find((p) => p.dir === "out");
      const input = PIN_SLOTS[to.kind].find((p) => p.dir === "in" && p.type === out?.type);
      if (!out || !input) continue;
      onStep?.(`正在连线 ${from.code} → ${to.code}…`);
      const fromSide: WireEdgeSide = isWireEdgeSide(edge.fromSide) ? edge.fromSide : "right";
      const toSide: WireEdgeSide = isWireEdgeSide(edge.toSide) ? edge.toSide : "left";
      const res = await store.connect({
        fromNode: from.id,
        fromPin: out.id,
        toNode: to.id,
        toPin: input.id,
        type: out.type,
        ...(typeof edge.label === "string" && edge.label.trim() ? { label: edge.label.trim() } : {}),
        meta: { fromSide, toSide },
      });
      if (res.ok) {
        const wireId = res.wire.id;
        const stylePatch: { color?: string | null; width?: number | null } = {};
        if (typeof edge.color === "string" && edge.color.trim()) stylePatch.color = edge.color.trim();
        if (typeof edge.width === "number" && Number.isFinite(edge.width)) {
          stylePatch.width = Math.max(1.5, Math.min(6, edge.width));
        } else if (edge.bold === true) {
          stylePatch.width = 4;
        }
        if (Object.keys(stylePatch).length > 0) {
          await store.setWireStyle(wireId, stylePatch);
        }
        connected.push({ wireId, from: from.code, to: to.code });
        receipts.push({
          id: nextReceiptId(),
          label: `已连线 ${from.code} → ${to.code}`,
          detail: typeof edge.label === "string" && edge.label.trim() ? edge.label.trim() : `${from.title} → ${to.title}`,
          nodeId: to.id,
        });
      }
    }
    return JSON.stringify({ ok: true, connected });
  }

  if (name === "update_wires") {
    const updates = Array.isArray(args.updates) ? args.updates : [];
    const updated: string[] = [];
    for (const raw of updates) {
      const item = raw as Record<string, unknown>;
      const state = useBlueprintStore.getState();
      let wire = typeof item.wireId === "string" ? state.wires.find((w) => w.id === item.wireId) : undefined;
      if (!wire && typeof item.fromCode === "string" && typeof item.toCode === "string") {
        const from = findNodeByRef(state.nodes, item.fromCode);
        const to = findNodeByRef(state.nodes, item.toCode);
        if (from && to) {
          wire = state.wires.find((w) => w.fromNode === from.id && w.toNode === to.id);
        }
      }
      if (!wire) continue;
      onStep?.("正在更新连线样式与标签…");
      let changed = false;
      if (typeof item.label === "string") {
        if (await store.setWireLabel(wire.id, item.label.trim())) changed = true;
      }
      const stylePatch: { color?: string | null; width?: number | null } = {};
      if (item.color === null || typeof item.color === "string") {
        stylePatch.color = item.color === null ? null : item.color.trim() || null;
      }
      if (typeof item.width === "number" && Number.isFinite(item.width)) {
        stylePatch.width = Math.max(1.5, Math.min(6, item.width));
      } else if (typeof item.bold === "boolean") {
        stylePatch.width = item.bold ? 4 : null;
      }
      if (Object.keys(stylePatch).length > 0) {
        if (await store.setWireStyle(wire.id, stylePatch)) changed = true;
      }
      if (changed) {
        const fromNode = state.nodes.find((n) => n.id === wire.fromNode);
        const toNode = state.nodes.find((n) => n.id === wire.toNode);
        const tag = `${fromNode?.code ?? wire.fromNode} → ${toNode?.code ?? wire.toNode}`;
        updated.push(tag);
        receipts.push({
          id: nextReceiptId(),
          label: `已更新连线 ${tag}`,
          detail: typeof item.label === "string" && item.label.trim() ? item.label.trim() : "样式已更新",
          nodeId: toNode?.id,
        });
      }
    }
    return JSON.stringify({ ok: true, updated });
  }

  if (name === "disconnect_wire") {
    const state = useBlueprintStore.getState();
    const nodeCode = typeof args.nodeCode === "string" ? args.nodeCode : "";
    if (nodeCode) {
      const target = findNodeByRef(state.nodes, nodeCode);
      if (!target) return JSON.stringify({ ok: false, error: "未找到卡片" });
      await store.disconnectAll(target.id);
      receipts.push({ id: nextReceiptId(), label: `已断开 ${target.code} 全部连线`, detail: target.title, nodeId: target.id });
      return JSON.stringify({ ok: true, disconnectedAllFor: target.code });
    }
    if (Array.isArray(args.edges) && args.edges.length > 0) {
      const wireIds: string[] = [];
      const labels: string[] = [];
      for (const raw of args.edges) {
        const edge = raw as Record<string, unknown>;
        const from = typeof edge.fromCode === "string" ? findNodeByRef(state.nodes, edge.fromCode) : undefined;
        const to = typeof edge.toCode === "string" ? findNodeByRef(state.nodes, edge.toCode) : undefined;
        if (!from || !to) continue;
        const wire = state.wires.find((w) => w.fromNode === from.id && w.toNode === to.id);
        if (wire) {
          wireIds.push(wire.id);
          labels.push(`${from.code} → ${to.code}`);
        }
      }
      if (wireIds.length === 0) return JSON.stringify({ ok: false, error: "未找到匹配的连线" });
      await store.disconnectMany(wireIds);
      receipts.push({ id: nextReceiptId(), label: `已断开 ${wireIds.length} 条连线`, detail: labels.slice(0, 3).join("、") });
      return JSON.stringify({ ok: true, disconnected: labels });
    }
    const from = typeof args.fromCode === "string" ? findNodeByRef(state.nodes, args.fromCode) : undefined;
    const to = typeof args.toCode === "string" ? findNodeByRef(state.nodes, args.toCode) : undefined;
    if (!from || !to) return JSON.stringify({ ok: false, error: "未找到起止卡片" });
    const wire = state.wires.find((w) => w.fromNode === from.id && w.toNode === to.id);
    if (!wire) return JSON.stringify({ ok: false, error: "两张卡之间没有连线" });
    await store.disconnect(wire.id);
    receipts.push({ id: nextReceiptId(), label: `已断开 ${from.code} → ${to.code}`, detail: `${from.title} → ${to.title}` });
    return JSON.stringify({ ok: true, disconnected: `${from.code} -> ${to.code}` });
  }

  if (name === "attach_sticky_note") {
    const cardCode = typeof args.cardCode === "string" ? args.cardCode : "";
    const target = findNodeByRef(useBlueprintStore.getState().nodes, cardCode);
    if (!target) return JSON.stringify({ ok: false, error: `未找到卡片 ${cardCode}` });
    const existing = parseStickyNotes(target.meta);
    const action = args.action === "remove" || args.action === "update" ? args.action : "add";

    if (action === "remove") {
      const noteId = typeof args.noteId === "string" ? args.noteId : "";
      const next = noteId ? existing.filter((n) => n.id !== noteId) : existing.slice(1);
      if (noteId && next.length === existing.length) {
        return JSON.stringify({ ok: false, error: `未找到便签 ${noteId}` });
      }
      const ok = await store.updateNode(target.id, {
        meta: { ...(target.meta ?? {}), stickyNotesJson: serializeStickyNotes(next) },
      });
      if (ok) {
        receipts.push({
          id: nextReceiptId(),
          label: `已移除 ${target.code} 的便签`,
          detail: `剩余 ${next.length} 张`,
          nodeId: target.id,
        });
      }
      return JSON.stringify({ ok, remaining: next.length });
    }

    if (action === "update") {
      const noteId = typeof args.noteId === "string" ? args.noteId : "";
      const index = existing.findIndex((note) => note.id === noteId);
      if (index < 0) return JSON.stringify({ ok: false, error: `未找到便签 ${noteId}` });
      const text = typeof args.text === "string" ? args.text.trim() : existing[index].text;
      if (!text) return JSON.stringify({ ok: false, error: "便签内容不能为空" });
      const color = isStickyColor(args.color) ? args.color : existing[index].color;
      const next = existing.map((note, i) => (i === index ? { ...note, text, color } : note));
      onStep?.(`正在更新 ${target.code} 的便签…`);
      const ok = await store.updateNode(target.id, {
        meta: { ...(target.meta ?? {}), stickyNotesJson: serializeStickyNotes(next) },
      });
      if (ok) {
        receipts.push({
          id: nextReceiptId(),
          label: `已更新便签到 ${target.code}`,
          detail: text,
          nodeId: target.id,
        });
      }
      return JSON.stringify({ ok, cardCode: target.code, noteId });
    }

    const text = typeof args.text === "string" ? args.text.trim() : "";
    if (!text) return JSON.stringify({ ok: false, error: "便签内容不能为空" });
    const color = isStickyColor(args.color) ? args.color : "butter";
    const note = createStickyNoteItem(text, color);
    const next = [note, ...existing];
    onStep?.(`正在为 ${target.code} 贴上便签…`);
    const ok = await store.updateNode(target.id, {
      meta: { ...(target.meta ?? {}), stickyNotesJson: serializeStickyNotes(next) },
    });
    if (ok) {
      receipts.push({
        id: nextReceiptId(),
        label: `已贴便签到 ${target.code}`,
        detail: text,
        nodeId: target.id,
      });
    }
    return JSON.stringify({ ok, cardCode: target.code, noteId: note.id });
  }

  if (name === "group_cards") {
    const codes = Array.isArray(args.codes) ? args.codes : [];
    const currentNodes = useBlueprintStore.getState().nodes;
    const ids = codes
      .filter((c): c is string => typeof c === "string")
      .map((c) => findNodeByRef(currentNodes, c)?.id)
      .filter((id): id is string => Boolean(id));
    if (ids.length < 2) return JSON.stringify({ ok: false, error: "成组至少需要 2 张卡片" });
    store.selectMany(ids);
    const title = typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
    const ok = await store.groupSelectedNodes(title);
    if (ok) {
      receipts.push({
        id: nextReceiptId(),
        label: title ? `已成组「${title}」` : "已成组",
        detail: `${ids.length} 张卡片`,
        nodeId: ids[0],
      });
    }
    return JSON.stringify({ ok, count: ids.length });
  }

  if (name === "manage_frames") {
    const action = args.action === "dissolve" ? "dissolve" : "rename";
    const frameRef = typeof args.frameRef === "string" ? args.frameRef.trim() : "";
    const frames = framesFromNodes(useBlueprintStore.getState().nodes);
    const frame =
      frames.find((f) => f.id === frameRef) ??
      frames.find((f) => f.title.toLowerCase() === frameRef.toLowerCase()) ??
      frames.find((f) => f.title.toLowerCase().includes(frameRef.toLowerCase()));
    if (!frame) return JSON.stringify({ ok: false, error: `未找到分组「${frameRef}」` });
    if (action === "dissolve") {
      onStep?.(`正在解散分组「${frame.title}」…`);
      const ok = await store.dissolveFrame(frame.id);
      if (ok) {
        receipts.push({ id: nextReceiptId(), label: `已解散分组「${frame.title}」`, detail: `${frame.nodeIds.length} 张卡片已释放` });
      }
      return JSON.stringify({ ok, dissolved: frame.title });
    }
    const newTitle = typeof args.newTitle === "string" ? args.newTitle.trim() : "";
    if (!newTitle) return JSON.stringify({ ok: false, error: "重命名分组需要提供 newTitle" });
    onStep?.(`正在重命名分组为「${newTitle}」…`);
    const ok = await store.renameFrame(frame.id, newTitle);
    if (ok) {
      receipts.push({ id: nextReceiptId(), label: `分组已改名`, detail: `${frame.title} → ${newTitle}`, nodeId: frame.nodeIds[0] });
    }
    return JSON.stringify({ ok, from: frame.title, to: newTitle });
  }

  if (name === "layout_board") {
    const state = useBlueprintStore.getState();
    const snapshot = [...state.nodes];
    const mode = args.mode === "grid" ? "grid" : "flow";
    onStep?.(mode === "flow" ? "正在按连线拓扑整理画桌…" : "正在按网格整理画桌…");

    if (mode === "grid" || state.wires.length === 0) {
      for (let index = 0; index < snapshot.length; index += 1) {
        const node = snapshot[index];
        if (!node) continue;
        await store.updateNode(node.id, {
          x: 120 + (index % 4) * 320,
          y: 120 + Math.floor(index / 4) * 250,
        });
      }
    } else {
      // 拓扑分层布局：有连线的卡片按依赖深度从左到右排布，孤立/便签卡整齐排在下方
      const nodeIds = new Set(snapshot.map((n) => n.id));
      const inDegree = new Map<string, number>();
      const outgoing = new Map<string, string[]>();
      const connected = new Set<string>();
      for (const n of snapshot) {
        inDegree.set(n.id, 0);
        outgoing.set(n.id, []);
      }
      for (const w of state.wires) {
        if (!nodeIds.has(w.fromNode) || !nodeIds.has(w.toNode) || w.fromNode === w.toNode) continue;
        connected.add(w.fromNode);
        connected.add(w.toNode);
        outgoing.get(w.fromNode)!.push(w.toNode);
        inDegree.set(w.toNode, (inDegree.get(w.toNode) ?? 0) + 1);
      }

      const layerById = new Map<string, number>();
      const queue: string[] = [];
      for (const id of connected) {
        if ((inDegree.get(id) ?? 0) === 0) {
          layerById.set(id, 0);
          queue.push(id);
        }
      }
      // 环路兜底
      if (queue.length === 0 && connected.size > 0) {
        const first = [...connected][0]!;
        layerById.set(first, 0);
        queue.push(first);
      }
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const curLayer = layerById.get(cur) ?? 0;
        for (const next of outgoing.get(cur) ?? []) {
          const prevLayer = layerById.get(next);
          if (prevLayer === undefined || curLayer + 1 > prevLayer) {
            layerById.set(next, Math.min(curLayer + 1, 12));
          }
          const deg = (inDegree.get(next) ?? 1) - 1;
          inDegree.set(next, deg);
          if (deg <= 0 && !queue.includes(next) && (layerById.get(next) ?? 0) < 12) {
            queue.push(next);
          }
        }
      }

      const columns = new Map<number, BlueprintNodeDTO[]>();
      const orphans: BlueprintNodeDTO[] = [];
      for (const node of snapshot) {
        if (!connected.has(node.id)) {
          orphans.push(node);
          continue;
        }
        const col = layerById.get(node.id) ?? 0;
        const list = columns.get(col) ?? [];
        list.push(node);
        columns.set(col, list);
      }

      let maxFlowY = 120;
      const sortedCols = [...columns.keys()].sort((a, b) => a - b);
      for (const col of sortedCols) {
        const list = columns.get(col) ?? [];
        for (let row = 0; row < list.length; row += 1) {
          const node = list[row]!;
          const y = 120 + row * 240;
          if (y > maxFlowY) maxFlowY = y;
          await store.updateNode(node.id, { x: 120 + col * 340, y });
        }
      }
      const orphanStartY = sortedCols.length > 0 ? maxFlowY + 280 : 120;
      for (let i = 0; i < orphans.length; i += 1) {
        const node = orphans[i]!;
        await store.updateNode(node.id, {
          x: 120 + (i % 4) * 320,
          y: orphanStartY + Math.floor(i / 4) * 240,
        });
      }
    }
    receipts.push({
      id: nextReceiptId(),
      label: mode === "flow" ? "已按流程拓扑整理画桌" : "已按网格整理画桌",
      detail: `共排布 ${snapshot.length} 张卡片`,
    });
    return JSON.stringify({ ok: true, mode, count: snapshot.length });
  }

  if (name === "diagnose_board") {
    const state = useBlueprintStore.getState();
    const report = diagnoseBoard(state.nodes, state.wires);
    for (const issue of report.issues.slice(0, 6)) {
      receipts.push({
        id: nextReceiptId(),
        label: issue.label,
        detail: issue.detail,
        ...(issue.nodeId ? { nodeId: issue.nodeId } : {}),
      });
    }
    return JSON.stringify(report);
  }

  if (name === "focus_card") {
    const code = typeof args.code === "string" ? args.code : "";
    const target = findNodeByRef(useBlueprintStore.getState().nodes, code);
    if (!target) return JSON.stringify({ ok: false, error: `未找到卡片 ${code}` });
    store.select(target.id);
    store.requestFocusNode(target.id);
    if (args.openDossier) store.openDossier(target.id);
    receipts.push({ id: nextReceiptId(), label: `定位 ${target.code}`, detail: target.title, nodeId: target.id });
    return JSON.stringify({ ok: true, code: target.code });
  }

  if (name === "create_schedules") {
    const items = Array.isArray(args.items) ? args.items : [];
    const scheduleStore = useScheduleStore.getState();
    const todayKey = toLocalDateKey(Date.now());
    const created: Array<{ id: string; date: string; time: string; title: string }> = [];
    for (const raw of items) {
      const item = raw as Record<string, unknown>;
      const title = typeof item.title === "string" && item.title.trim() ? item.title.trim() : "";
      if (!title) continue;
      const kind = normalizeScheduleKind(item.kind);
      const dateStr =
        typeof item.date === "string" && /^\d{4}-\d{1,2}-\d{1,2}$/.test(item.date.trim())
          ? item.date.trim().replace(/^(\d{4})-(\d{1,2})-(\d{1,2})$/, (_, y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`)
          : todayKey;
      const defaultTime = kind === "deadline" ? "18:00" : "09:00";
      const startTime =
        typeof item.startTime === "string" && /^\d{1,2}[:：]\d{1,2}$/.test(item.startTime.trim())
          ? item.startTime.trim().replace("：", ":")
          : defaultTime;
      const durationMin =
        typeof item.durationMin === "number" && Number.isFinite(item.durationMin)
          ? item.durationMin
          : kind === "deadline"
            ? 30
            : 60;
      const rawCat =
        item.category === "schedule" || item.category === "todo"
          ? (item.category as ScheduleCategory)
          : undefined;
      const category = resolveScheduleCategory({ category: rawCat, kind, allDay: item.allDay === true });
      const involvement = normalizeScheduleInvolvement(item.involvement);
      const assignee = typeof item.assignee === "string" && item.assignee.trim() ? item.assignee.trim() : undefined;
      onStep?.(`正在创建${category === "todo" ? "待办" : "日程"}「${title}」…`);
      let ev = scheduleStore.addManualEvent({
        title,
        summary: typeof item.summary === "string" ? item.summary.trim() : "",
        dateStr,
        startTime,
        durationMin,
        kind,
        category,
        involvement,
        assignee,
        allDay: item.allDay === true ? true : undefined,
        scope: "personal",
      });
      if (item.allDay === true || (typeof item.priority === "number" && Number.isFinite(item.priority))) {
        const prio =
          typeof item.priority === "number" && Number.isFinite(item.priority)
            ? (Math.max(1, Math.min(5, Math.round(item.priority))) as 1 | 2 | 3 | 4 | 5)
            : undefined;
        const patched = useScheduleStore.getState().updateEvent(ev.id, {
          ...(item.allDay === true ? { allDay: true } : {}),
          ...(prio ? { priority: prio } : {}),
        });
        if (patched) ev = patched;
      }
      const resolvedDate = toLocalDateKey(ev.startAtMs);
      const resolvedTime = ev.allDay ? "全天" : formatClock(ev.startAtMs);
      const createdEvId = ev.id;
      undoOps.push(async () => {
        useScheduleStore.getState().removeEvent(createdEvId);
      });
      created.push({ id: ev.id, date: resolvedDate, time: resolvedTime, title: ev.title });
      receipts.push({
        id: nextReceiptId(),
        label: `新建日程 ${resolvedDate} ${resolvedTime}`,
        detail: ev.title,
        scheduleDateKey: resolvedDate,
      });
    }
    return JSON.stringify({ ok: true, created });
  }

  if (name === "update_schedules") {
    const scheduleStore = useScheduleStore.getState();
    let acceptedAll = 0;
    if (args.acceptAllPending === true) {
      const pendingSnapshots = scheduleStore.events
        .filter((ev) => ev.scope === "personal" && ev.status === "pending")
        .map((ev) => ({ ...ev }));
      if (pendingSnapshots.length > 0) {
        onStep?.(`正在一键确认 ${pendingSnapshots.length} 条待确认日志…`);
        scheduleStore.acceptAllPending();
        acceptedAll = pendingSnapshots.length;
        undoOps.push(async () => {
          for (const prev of pendingSnapshots) useScheduleStore.getState().restoreEvent(prev);
        });
        receipts.push({
          id: nextReceiptId(),
          label: `已确认全部 ${pendingSnapshots.length} 条待确认日志`,
          detail: "已落入个人日程时间轴",
          scheduleDateKey: toLocalDateKey(Date.now()),
        });
      }
    }
    const updates = Array.isArray(args.updates) ? args.updates : [];
    const updated: Array<{ id: string; date: string; time: string; title: string }> = [];
    for (const raw of updates) {
      const item = raw as Record<string, unknown>;
      const ref = typeof item.ref === "string" ? item.ref : "";
      const target = findScheduleByRef(useScheduleStore.getState().events, ref);
      if (!target) continue;
      const prevEv = { ...target };
      onStep?.(`正在更新日程「${target.title}」…`);
      const prio =
        typeof item.priority === "number" && Number.isFinite(item.priority)
          ? (Math.max(1, Math.min(5, Math.round(item.priority))) as 1 | 2 | 3 | 4 | 5)
          : undefined;
      const next = useScheduleStore.getState().updateEvent(target.id, {
        ...(typeof item.title === "string" ? { title: item.title } : {}),
        ...(typeof item.summary === "string" ? { summary: item.summary } : {}),
        ...(typeof item.date === "string" ? { dateStr: item.date } : {}),
        ...(typeof item.startTime === "string" ? { startTime: item.startTime } : {}),
        ...(typeof item.durationMin === "number" ? { durationMin: item.durationMin } : {}),
        ...(typeof item.kind === "string" ? { kind: normalizeScheduleKind(item.kind) } : {}),
        ...(item.category === "schedule" || item.category === "todo" ? { category: item.category } : {}),
        ...(typeof item.involvement === "string" ? { involvement: normalizeScheduleInvolvement(item.involvement) } : {}),
        ...(typeof item.assignee === "string" ? { assignee: item.assignee } : {}),
        ...(typeof item.done === "boolean" ? { done: item.done } : {}),
        ...(item.accept === true ? { status: "confirmed" as const } : {}),
        ...(typeof item.allDay === "boolean" ? { allDay: item.allDay } : {}),
        ...(prio ? { priority: prio } : {}),
      });
      if (next) {
        undoOps.push(async () => {
          useScheduleStore.getState().restoreEvent(prevEv);
        });
        const dKey = toLocalDateKey(next.startAtMs);
        const tStr = next.allDay ? "全天" : formatClock(next.startAtMs);
        updated.push({ id: next.id, date: dKey, time: tStr, title: next.title });
        receipts.push({
          id: nextReceiptId(),
          label: item.done === true ? `已完成日程` : item.accept === true ? `已确认日志` : `已更新日程 ${dKey} ${tStr}`,
          detail: next.title,
          scheduleDateKey: dKey,
        });
      }
    }
    return JSON.stringify({ ok: true, acceptedAll, updated });
  }

  if (name === "delete_schedules") {
    const refs = Array.isArray(args.refs) ? args.refs : [];
    const deleted: string[] = [];
    for (const ref of refs) {
      if (typeof ref !== "string") continue;
      const target = findScheduleByRef(useScheduleStore.getState().events, ref);
      if (!target) continue;
      const prevEv = { ...target };
      onStep?.(`正在移除日程「${target.title}」…`);
      if (target.status === "pending") {
        useScheduleStore.getState().dismissPending(target.id);
      } else {
        useScheduleStore.getState().removeEvent(target.id);
      }
      undoOps.push(async () => {
        useScheduleStore.getState().restoreEvent(prevEv);
      });
      deleted.push(target.title);
      receipts.push({
        id: nextReceiptId(),
        label: target.status === "pending" ? "已驳回待确认日志" : "已删除日程",
        detail: target.title,
      });
    }
    return JSON.stringify({ ok: true, deleted });
  }

  if (name === "schedule_to_card") {
    const refs = Array.isArray(args.refs) ? args.refs : [];
    const created: Array<{ scheduleId: string; cardId: string; code: string; title: string }> = [];
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i];
      if (typeof ref !== "string") continue;
      const ev = findScheduleByRef(useScheduleStore.getState().events, ref);
      if (!ev) continue;
      const prevEv = { ...ev };
      onStep?.(`正在将日程「${ev.title}」转到画桌…`);
      const currentNodes = useBlueprintStore.getState().nodes;
      const upstream =
        typeof args.connectFromCode === "string"
          ? findNodeByRef(currentNodes, args.connectFromCode)
          : undefined;
      const spot = upstream
        ? { x: Math.round(upstream.x + 320), y: Math.round(upstream.y + i * 160) }
        : findFreeSpot(currentNodes, 0);
      const dateStr = toLocalDateKey(ev.startAtMs);
      const timeStr = ev.allDay ? "全天" : formatClock(ev.startAtMs);
      const durationMin = Math.max(15, Math.round((ev.endAtMs - ev.startAtMs) / 60_000));
      const node = await store.createNode({
        kind: "work",
        title: ev.title,
        summary: ev.summary || `${dateStr} ${timeStr}（来自日程日志）`,
        x: spot.x,
        y: spot.y,
        dueLabel: `${dateStr} ${timeStr}`,
        meta: encodeScheduleMeta(undefined, {
          kind: ev.kind,
          source: ev.source === "team" ? "manual" : ev.source,
          durationMin,
          priority: ev.priority,
          splittable: ev.kind === "flexible_task",
          locked: ev.kind === "course_anchor" || ev.kind === "fixed_event",
          startAtMs: ev.startAtMs,
          endAtMs: ev.endAtMs,
          originLabel: ev.originLabel,
        }),
      });
      if (!node) continue;
      useScheduleStore.getState().markLinkedNode(ev.id, node.id);
      const createdNodeId = node.id;
      undoOps.push(async () => {
        await useBlueprintStore.getState().deleteNode(createdNodeId);
        useScheduleStore.getState().restoreEvent(prevEv);
      });
      if (upstream) {
        const out = PIN_SLOTS[upstream.kind].find((p) => p.dir === "out");
        const input = PIN_SLOTS.work.find((p) => p.dir === "in" && p.type === out?.type);
        if (out && input) {
          await store.connect({
            fromNode: upstream.id,
            fromPin: out.id,
            toNode: node.id,
            toPin: input.id,
            type: out.type,
            meta: { fromSide: "right", toSide: "left" },
          });
        }
      }
      created.push({ scheduleId: ev.id, cardId: node.id, code: node.code, title: node.title });
      receipts.push({
        id: nextReceiptId(),
        label: `日志已转卡片 ${node.code}`,
        detail: `${dateStr} ${timeStr} · ${node.title}`,
        nodeId: node.id,
        undoToken: node.id,
      });
    }
    return JSON.stringify({ ok: true, created });
  }

  if (name === "search_workspace") {
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    const scope = args.scope === "cards" || args.scope === "schedules" ? args.scope : "all";
    if (!query) return JSON.stringify({ ok: false, error: "检索关键词不能为空" });
    onStep?.(`正在跨看板与日志检索「${query}」…`);

    const cards: Array<{ board: string; code: string; title: string; summary: string; status: string; dueLabel?: string }> = [];
    if (scope === "all" || scope === "cards") {
      const bp = useBlueprintStore.getState();
      const currentBoardName =
        bp.activeBoardScope === "team"
          ? bp.teamName || "当前团队看板"
          : bp.personalBoards.find((b) => b.id === bp.activeBoardId)?.name ?? "当前看板";
      const matchNode = (n: BlueprintNodeDTO, boardName: string) => {
        const stickies = parseStickyNotes(n.meta).map((s) => s.text).join(" ");
        const hay = `${n.code} ${n.title} ${n.summary ?? ""} ${n.ownerName ?? ""} ${n.dueLabel ?? ""} ${stickies}`.toLowerCase();
        if (hay.includes(query)) {
          cards.push({
            board: boardName,
            code: n.code,
            title: n.title,
            summary: (n.summary ?? "").slice(0, 80),
            status: statusLabel(n.status) ?? "待办",
            ...(n.dueLabel ? { dueLabel: n.dueLabel } : {}),
          });
        }
      };
      for (const n of bp.nodes) matchNode(n, currentBoardName);

      // 检索其他个人看板的本地快照（兼容已登录与匿名本地键）
      if (typeof localStorage !== "undefined") {
        for (const board of bp.personalBoards) {
          if (bp.activeBoardScope === "personal" && board.id === bp.activeBoardId) continue;
          try {
            let raw = localStorage.getItem(personalBoardSnapshotStorageKey(null, board.id));
            if (!raw) {
              const suffix = `:${board.id}`;
              for (let i = 0; i < localStorage.length; i += 1) {
                const k = localStorage.key(i);
                if (k && k.startsWith("heming.personal.board.snapshot.v1:") && k.endsWith(suffix)) {
                  raw = localStorage.getItem(k);
                  break;
                }
              }
            }
            if (!raw) continue;
            const snap = JSON.parse(raw) as { nodes?: BlueprintNodeDTO[] };
            if (Array.isArray(snap.nodes)) {
              for (const n of snap.nodes) matchNode(n, board.name);
            }
          } catch {
            /* 忽略损坏快照 */
          }
        }
      }
    }

    const schedules: Array<{ id: string; date: string; time: string; title: string; summary: string; status: string; done: boolean }> = [];
    if (scope === "all" || scope === "schedules") {
      for (const ev of useScheduleStore.getState().events) {
        if (ev.scope !== "personal") continue;
        const dKey = toLocalDateKey(ev.startAtMs);
        const hay = `${ev.title} ${ev.summary} ${ev.originLabel} ${dKey}`.toLowerCase();
        if (hay.includes(query)) {
          schedules.push({
            id: ev.id,
            date: dKey,
            time: ev.allDay ? "全天" : formatClock(ev.startAtMs),
            title: ev.title,
            summary: ev.summary.slice(0, 80),
            status: ev.status === "pending" ? "待确认" : "已确认",
            done: Boolean(ev.done),
          });
        }
      }
    }

    return JSON.stringify({
      ok: true,
      query,
      totalMatches: cards.length + schedules.length,
      cards: cards.slice(0, 20),
      schedules: schedules.slice(0, 20),
    });
  }

  if (name === "open_schedule_date") {
    const rawDate = typeof args.date === "string" ? args.date.trim() : "";
    const dm = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(rawDate);
    const dateKey = dm
      ? `${dm[1]}-${String(dm[2]).padStart(2, "0")}-${String(dm[3]).padStart(2, "0")}`
      : toLocalDateKey(Date.now());
    useScheduleStore.getState().setSelectedDateKey(dateKey);
    store.requestTopMenu("schedule");
    receipts.push({
      id: nextReceiptId(),
      label: `已切换到 ${dateKey}`,
      detail: "已展开日程时间轴",
      scheduleDateKey: dateKey,
    });
    return JSON.stringify({ ok: true, date: dateKey });
  }

  return JSON.stringify({ ok: false, error: `未知工具 ${name}` });
}

export async function runBlueprintAgent(
  prompt: string,
  options: {
    selectedNodes?: readonly BlueprintNodeDTO[];
    history?: readonly CapsuleMessage[];
    signal?: AbortSignal;
    onStep?: (step: string) => void;
  } = {},
): Promise<{
  text: string;
  receipts: CapsuleReceiptItem[];
  hasModel: boolean;
  turnUndoId?: string;
  turnUndoCount?: number;
}> {
  const profile = resolveCapsuleProfile();
  const state = useBlueprintStore.getState();

  if (!profile) {
    const health = diagnoseBoard(state.nodes, state.wires);
    return {
      text: `${health.summary}\n当前尚未连接可用模型，请先在下方胶囊的模型选择器中选择或配置模型，之后即可直接通过自然语言操控日程日志、建卡改卡、连线、贴便签或整理画桌。`,
      receipts: health.issues.slice(0, 4).map((issue) => ({
        id: nextReceiptId(),
        label: issue.label,
        detail: issue.detail,
        ...(issue.nodeId ? { nodeId: issue.nodeId } : {}),
      })),
      hasModel: false,
    };
  }

  const now = new Date();
  const live = formatLocalDateTime(now);
  const calendarTable = buildCalendarAnchorTable(live.dateStr);

  const frames = framesFromNodes(state.nodes);
  const frameByNode = new Map<string, string>();
  for (const frame of frames) {
    for (const id of frame.nodeIds) frameByNode.set(id, frame.title);
  }
  const frameLines = frames.map((f) => `- [${f.id}] 「${f.title}」（含 ${f.nodeIds.length} 张卡）`);

  const nodeLines = state.nodes.slice(0, 80).map((n) => {
    const stickies = parseStickyNotes(n.meta);
    const frameTitle = frameByNode.get(n.id);
    const cardType = isStickyCard(n)
      ? "便签卡"
      : n.meta?.cardType === "todo"
        ? "待办卡"
        : n.meta?.cardType === "resource"
          ? "资料卡"
          : "万能卡";
    return `- ${n.code} (${cardType})「${n.title}」状态:${statusLabel(n.status) ?? "待办"} 负责人:${n.ownerName || "待认领"}${n.dueLabel ? ` 截止:${n.dueLabel}` : ""}${frameTitle ? ` 分组:${frameTitle}` : ""}${stickies.length ? ` 附着便签:${stickies.length}张` : ""}${n.summary ? ` 摘要:${n.summary.slice(0, 60)}` : ""}`;
  });

  const codeById = new Map(state.nodes.map((n) => [n.id, n.code]));
  const wireLines = state.wires.slice(0, 80).map((w) => {
    const label = w.meta?.wireLabel ?? w.meta?.label;
    const color = w.meta?.wireColor ?? w.meta?.color;
    const width = w.meta?.wireWidth ?? w.meta?.width;
    const styleParts = [
      label ? `标签:${label}` : "",
      color ? `色:${color}` : "",
      width ? `粗:${width}` : "",
    ].filter(Boolean);
    return `- [${w.id}] ${codeById.get(w.fromNode) ?? w.fromNode} -> ${codeById.get(w.toNode) ?? w.toNode}${styleParts.length ? ` (${styleParts.join(", ")})` : ""}`;
  });

  const scheduleEvents = useScheduleStore
    .getState()
    .events.filter((ev) => ev.scope === "personal")
    .sort((a, b) => a.startAtMs - b.startAtMs);
  const pendingLogs = scheduleEvents.filter((ev) => ev.status === "pending");
  const upcomingConfirmed = scheduleEvents.filter((ev) => ev.status === "confirmed" && toLocalDateKey(ev.startAtMs) >= live.dateStr);
  const recentPast = scheduleEvents.filter((ev) => ev.status === "confirmed" && toLocalDateKey(ev.startAtMs) < live.dateStr).slice(-10);
  const visibleSchedules = [...pendingLogs, ...upcomingConfirmed, ...recentPast].slice(0, 50);
  const scheduleLines = visibleSchedules.map((ev) => {
    const dKey = toLocalDateKey(ev.startAtMs);
    const cat = resolveScheduleCategory(ev) === "todo" ? "待办" : "日程";
    const inv = normalizeScheduleInvolvement(ev.involvement);
    const invLabel = inv === "signup" ? "需报名" : inv === "delegate" ? `指派:${ev.assignee || "他人"}` : "本人";
    const tStr = ev.allDay ? "全天" : formatClock(ev.startAtMs);
    const st = ev.status === "pending" ? "待确认" : ev.done ? "已完成" : "已确认";
    const linked = ev.linkedNodeId ? ` 关联卡:${codeById.get(ev.linkedNodeId) ?? ev.linkedNodeId}` : "";
    const sum = ev.summary ? ` 摘要:${ev.summary.slice(0, 60)}` : "";
    return `- [${ev.id}] ${dKey} ${tStr} (${cat} · ${invLabel} · ${ev.kind} · ${st})「${ev.title}」${linked}${sum}`;
  });

  const selectedList = options.selectedNodes ?? [];
  const selectedText = selectedList.length > 0
    ? selectedList.map((n) => `${n.code}「${n.title}」`).join("、")
    : "无";

  const memberText = state.members.length > 0
    ? state.members.map((m) => m.displayName).join("、")
    : "无";

  const userProfileSection = formatUserAiProfilePrompt(useUserProfileStore.getState().profile);
  const systemPrompt = [
    `【当前时间】今天是 ${live.dateStr}（${live.weekday}），现在 ${live.timeStr.slice(0, 5)}。`,
    `【未来14天日历对照】${calendarTable}`,
    ...(userProfileSection ? ["", userProfileSection] : []),
    "",
    "你是「和鸣」全能工作流智能体，拥有直接操控以下三大模块的工具能力：",
    "1. **日程与日志**：新建日程/日志（create_schedules）、修改/改期/完成/一键确认待确认日志（update_schedules）、删除或驳回日志（delete_schedules）、将日程一键转到画桌卡片（schedule_to_card）、切换并打开日程日期面板（open_schedule_date）。",
    "2. **画桌卡片与分组**：批量建卡/便签/待办/资料卡（create_cards）、批量改卡（update_cards）、删卡（delete_cards）、贴/改/删便签（attach_sticky_note）、成组（group_cards）、重命名或解散分组（manage_frames）、按连线拓扑或网格自动排布（layout_board）、体检（diagnose_board）、聚焦卡片（focus_card）。",
    "3. **连线与流程关系**：批量建立带方向/标签/颜色/粗细的连线（connect_cards）、修改已有连线的标签/颜色/加粗（update_wires）、单条/批量/全量断开连线（disconnect_wire）。",
    "",
    "执行原则：",
    "- 当用户要求操作日志、日程、卡片、连线或分组时，直接调用对应工具完成（复杂任务可连续多步调用工具，例如先建卡再连线再排布，或先确认日志再转为画桌流程图），最后用简洁中文汇报实际完成的结果。",
    "- 涉及“今天/明天/后天/周X”等相对日期时，严格对照上方的【未来14天日历对照】换算为 YYYY-MM-DD。",
    "- 不要要求用户记命令，也不要空口答应而不调用工具。",
    "",
    `当前画桌共 ${state.nodes.length} 张卡、${state.wires.length} 条连线、${frames.length} 个分组；个人日程/日志共 ${scheduleEvents.length} 条（其中待确认 ${pendingLogs.length} 条）。`,
    `团队成员：${memberText}`,
    `当前选中/绑定上下文：${selectedText}`,
    "卡片列表：",
    nodeLines.join("\n") || "（空画桌）",
    "连线列表：",
    wireLines.join("\n") || "（无连线）",
    "分组列表：",
    frameLines.join("\n") || "（无分组）",
    "个人日程与日志列表：",
    scheduleLines.join("\n") || "（暂无日程或日志）",
  ].join("\n");

  const recentMessages: GatewayChatMessage[] = (options.history ?? [])
    .slice(-8)
    .map((m) => ({
      role: m.role === "user" ? ("user" as const) : ("assistant" as const),
      content: m.text,
    }));

  const messages: GatewayChatMessage[] = [
    { role: "system", content: systemPrompt },
    ...recentMessages,
    { role: "user", content: prompt },
  ];

  const base = profile.baseUrl!.replace(/\/+$/, "");
  const url = base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  const receipts: CapsuleReceiptItem[] = [];
  const undoOps: Array<() => Promise<void>> = [];

  const buildUndoMeta = () => {
    if (undoOps.length === 0) return {};
    const ops = [...undoOps];
    const turnUndoId = registerTurnUndo(async () => {
      for (let i = ops.length - 1; i >= 0; i -= 1) {
        await ops[i]!();
      }
    });
    return { turnUndoId, turnUndoCount: ops.length };
  };

  for (let round = 0; round < 8; round += 1) {
    if (options.signal?.aborted) break;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(profile.apiKey ? { Authorization: `Bearer ${profile.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: profile.model,
          temperature: 0.25,
          max_tokens: 2400,
          messages,
          tools: BLUEPRINT_TOOLS,
          tool_choice: "auto",
        }),
        signal: options.signal,
      });
    } catch {
      return {
        text: "API 设置连接失败，请检查模型配置或网络后重试。",
        receipts,
        hasModel: true,
        ...buildUndoMeta(),
      };
    }

    if (!res.ok) {
      return {
        text: `模型请求返回错误（${res.status}），可在胶囊模型选择器中切换其他模型重试。`,
        receipts,
        hasModel: true,
        ...buildUndoMeta(),
      };
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: GatewayToolCall[];
        };
      }>;
    };

    const msg = data.choices?.[0]?.message;
    if (!msg) break;

    const toolCalls = msg.tool_calls;
    if (!toolCalls || toolCalls.length === 0) {
      const content = msg.content?.trim();
      return {
        text: content || (receipts.length > 0 ? "已完成操作。" : "已处理。"),
        receipts,
        hasModel: true,
        ...buildUndoMeta(),
      };
    }

    messages.push({
      role: "assistant",
      content: msg.content ?? null,
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      if (options.signal?.aborted) break;
      const result = await executeToolCall(tc.function.name, tc.function.arguments, receipts, undoOps, options.onStep);
      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: result,
      });
    }
  }

  return {
    text: receipts.length > 0 ? `已完成 ${receipts.length} 项操作。` : "已处理完成。",
    receipts,
    hasModel: true,
    ...buildUndoMeta(),
  };
}
