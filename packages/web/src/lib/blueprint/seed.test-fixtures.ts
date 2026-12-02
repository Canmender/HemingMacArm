/**
 * 本机草图：服务端 2.0 端点未就绪（或尚未组队）时，画桌上先摆一版可读的示例。
 *
 * 为什么要示例而不是空态：共创桌的价值在「看得见依赖与撞车」，空画布什么都表达不了；
 * 但示例绝不能冒充团队真实数据——调用方会把 `localOnly` 标在画桌左上，
 * 卡片 `meta.sample = true`，用户把任何一张卡拖一下/改一下就成了自己的草图。
 */
import type { BlueprintNodeDTO, BlueprintSnapshotDTO, BlueprintWireDTO } from "../v2Contract.js";
import { LOCAL_TEAM_ID } from "../v2Api.js";

/** 示例卡片的固定时间戳：不吃系统时钟，快照稳定，单测与视觉回归都可复现。 */
const SAMPLE_AT = "2026-01-05T09:30:00.000Z";

interface SeedInput {
  id: string;
  kind: BlueprintNodeDTO["kind"];
  code: string;
  title: string;
  summary: string;
  ownerId: string | null;
  ownerName: string;
  status?: BlueprintNodeDTO["status"];
  dueLabel?: string;
  x: number;
  y: number;
  meta?: Record<string, string | number | boolean>;
}

const SEED_NODES: SeedInput[] = [
  {
    id: "sample-rule-1",
    kind: "rule",
    code: "RULE-01",
    title: "合流前必须跑全量测试",
    summary: "改动落在 packages/web 时，提交前跑一次 typecheck 与全量用例，红着不进主干。",
    ownerId: null,
    ownerName: "全队",
    x: -560,
    y: -212,
    meta: { sample: true, anchorPaths: "packages/web/**" },
  },
  {
    id: "sample-handoff-1",
    kind: "handoff",
    code: "#H-01",
    title: "会话刷新这条线的接力",
    summary: "已排除轮询方案；未决：刷新失败时是静默重试还是直接弹重连面板。",
    ownerId: "member-lin",
    ownerName: "林晚",
    x: -560,
    y: 96,
    meta: { sample: true },
  },
  {
    id: "sample-work-1",
    kind: "work",
    code: "#W-01",
    title: "会话续期在弱网下不再掉登录",
    summary: "刷新请求并发三次会互相顶掉，收敛成单飞；失败保留凭证走重连面板。",
    ownerId: "member-lin",
    ownerName: "林晚",
    status: "active",
    dueLabel: "周四",
    x: -196,
    y: -268,
    meta: { sample: true },
  },
  {
    id: "sample-work-2",
    kind: "work",
    code: "#W-02",
    title: "蓝图连线的前端校验与后端同口径",
    summary: "类型不匹配当场退暗，成环在松手时就拦住，不等服务端 409。",
    ownerId: "member-zhou",
    ownerName: "周叙",
    status: "active",
    x: -196,
    y: -108,
    meta: { sample: true },
  },
  {
    id: "sample-work-3",
    kind: "work",
    code: "#W-03",
    title: "外部平台统一提交入口",
    summary: "hmk_live_ 令牌提交的交付物落到待落印队列，来源平台与执行凭证一并记录。",
    ownerId: "member-shen",
    ownerName: "沈迟",
    status: "in_review",
    dueLabel: "明天",
    x: -196,
    y: 52,
    meta: { sample: true },
  },
  {
    id: "sample-review-1",
    kind: "review",
    code: "#R-01",
    title: "验收：续期链路的弱网回归",
    summary: "断网 30 秒、恢复后不重复刷新；凭证失效时才落登录页。",
    ownerId: "member-you",
    ownerName: "我",
    status: "in_review",
    x: 188,
    y: -232,
    meta: { sample: true },
  },
  {
    id: "sample-repo-1",
    kind: "repo",
    code: "REPO-01",
    title: "src/lib/session/",
    summary: "会话续期与凭证落盘；两个人同时改这里就会亮撞车警戒。",
    ownerId: null,
    ownerName: "全队",
    x: 188,
    y: -40,
    meta: { sample: true, path: "packages/web/src/lib/session/", repoFingerprint: "heming-web" },
  },
  {
    id: "sample-repo-2",
    kind: "repo",
    code: "REPO-02",
    title: "packages/server/src/blueprint",
    summary: "蓝图的 DAG 校验与解锁传播；改动要连带契约测试一起跑。",
    ownerId: null,
    ownerName: "全队",
    x: 188,
    y: 148,
    meta: { sample: true, path: "packages/server/src/blueprint/", repoFingerprint: "heming-web" },
  },
];

const SEED_WIRES: BlueprintWireDTO[] = [
  { id: "sample-wire-1", fromNode: "sample-rule-1", fromPin: "rule_out", toNode: "sample-work-1", toPin: "rule_in", type: "rule" },
  { id: "sample-wire-2", fromNode: "sample-rule-1", fromPin: "rule_out", toNode: "sample-work-2", toPin: "rule_in", type: "rule" },
  { id: "sample-wire-3", fromNode: "sample-work-1", fromPin: "flow_out", toNode: "sample-review-1", toPin: "flow_in", type: "flow" },
  { id: "sample-wire-4", fromNode: "sample-work-2", fromPin: "flow_out", toNode: "sample-review-1", toPin: "flow_in", type: "flow" },
  // 两条代码路径线连进同一个仓库模块：示例里就是要让「撞车警戒」看得见。
  { id: "sample-wire-5", fromNode: "sample-work-1", fromPin: "repo_out", toNode: "sample-repo-1", toPin: "repo_in", type: "repo" },
  { id: "sample-wire-6", fromNode: "sample-work-2", fromPin: "repo_out", toNode: "sample-repo-1", toPin: "repo_in", type: "repo" },
  { id: "sample-wire-7", fromNode: "sample-work-3", fromPin: "repo_out", toNode: "sample-repo-2", toPin: "repo_in", type: "repo" },
  { id: "sample-wire-8", fromNode: "sample-work-3", fromPin: "handoff_out", toNode: "sample-handoff-1", toPin: "handoff_in", type: "handoff" },
  { id: "sample-wire-9", fromNode: "sample-review-1", fromPin: "flow_out", toNode: "sample-work-3", toPin: "flow_in", type: "flow" },
];

export function sampleBlueprint(teamId: string = LOCAL_TEAM_ID): BlueprintSnapshotDTO {
  return {
    nodes: SEED_NODES.map((node) => ({
      ...node,
      teamId,
      nudgeCount: 0,
      updatedAt: SAMPLE_AT,
    })),
    wires: SEED_WIRES.map((wire) => ({ ...wire })),
    conflicts: [],
    memberLoads: [],
  };
}

/** 示例里出现的「人」——本机草图模式下悬浮看板按这些席位显示负荷。 */
export const SAMPLE_MEMBERS = [
  { userId: "member-you", displayName: "我", role: "owner" as const },
  { userId: "member-lin", displayName: "林晚", role: "member" as const },
  { userId: "member-zhou", displayName: "周叙", role: "member" as const },
  { userId: "member-shen", displayName: "沈迟", role: "member" as const },
];
