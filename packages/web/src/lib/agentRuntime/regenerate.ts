/**
 * 单条消息重答（d.294）：把「这一轮」从对话里摘掉，再用同一句提问重跑一次。
 *
 * 为什么需要它：模型偶尔答偏、答一半被停、或者只是在错的前提上给了个像样的结论。
 * 以前的出路只有两条——自己往上翻着删、或者开一个新会话把上下文重讲一遍。
 * ChatGPT / Codex 这类工具的答案是第三条：**就在原地重答**。
 *
 * 这里只做「决定删哪些、重发什么」这件纯逻辑，不碰网络也不碰 store：
 * - 删的范围是**成对的**：那条提问 + 它之后的全部消息（含这条回答）。
 *   只删回答会留下一句「我问过但没人答」的提问，再把这句重新发一遍就重复了。
 * - 删的是**消息 id**而不是序号（与 `/rewind` 的对话那一半同一个理由：客户端可能只加载了
 *   最近一段，序号会删错别人）。
 * - 越靠后的消息删得越多，所以 `later` 交给界面去提示「这会一起删掉 N 条」——
 *   删除是不可撤销的（服务端没有软删除），不能默默做。
 *
 * 明确不支持的两种情况，宁可拒绝也不假装能重答：
 * - 提问带着附件：附件是单回合输入，重发只有文字会把文件丢掉，用户会以为「文件还在」；
 * - 这一轮之前没有用户提问（开场白 / 系统占位）。
 */

/** 判断只需要这几个字段，不绑死 Message 的完整形状（测试里手搓对象更省事）。 */
export interface RegenerateMessage {
  id: string;
  senderType: "user" | "agent";
  payload: { text?: string; file?: { id: string; name: string } };
}

export interface RegeneratePlan {
  /** 要重新发出去的那句提问（已 trim）。 */
  prompt: string;
  /** 要删掉的消息 id，从那条提问到会话末尾，按原顺序。 */
  ids: string[];
  /** 其中有几条排在这条回答之后（界面提示「会一起删掉 N 条」）。 */
  later: number;
}

export type RegenerateResult =
  | { ok: true; plan: RegeneratePlan }
  | { ok: false; reason: string };

const REASON_NO_USER = "这条前面没有你的提问（开场白或系统消息），没法重答。";
const REASON_FILE =
  "那一轮带着附件：重答只重发文字，会把附件丢掉。把附件重新发一次更稳妥。";
const REASON_EMPTY = "那一轮的提问是空的，没有可以重发的内容。";

/**
 * 给一条回答算出重答方案。`messages` 必须是这个会话当前的完整本地镜像（按时间顺序）。
 */
export function planRegenerate(
  messages: readonly RegenerateMessage[],
  messageId: string,
): RegenerateResult {
  const index = messages.findIndex((m) => m.id === messageId);
  if (index < 0) {
    return { ok: false, reason: "这条消息已经不在本地了（可能刚被删掉），刷新一下再试。" };
  }
  const target = messages[index]!;
  if (target.senderType === "user") {
    return { ok: false, reason: "重答只对它的回答用：选它下面那条。" };
  }
  // 往回找最近的一条提问。中间夹着别的消息（工具轨迹、另一条回答）也照退——
  // 这一轮真正开始的地方就是最近那句用户提问。
  let userIndex = -1;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (messages[i]!.senderType === "user") {
      userIndex = i;
      break;
    }
  }
  if (userIndex < 0) {
    return { ok: false, reason: REASON_NO_USER };
  }
  const asked = messages[userIndex]!;
  if (asked.payload.file) {
    return { ok: false, reason: REASON_FILE };
  }
  const prompt = (asked.payload.text ?? "").trim();
  if (!prompt) {
    return { ok: false, reason: REASON_EMPTY };
  }
  const ids = messages.slice(userIndex).map((m) => m.id);
  const later = Math.max(0, messages.length - 1 - index);
  return { ok: true, plan: { prompt, ids, later } };
}

/**
 * 一次 O(N) 正向扫描算出**所有**可重答消息的方案（REQ-010）。
 *
 * 为什么能一次扫完：`planRegenerate` 的三个输出都只取决于「最近那条用户提问」和
 * 「这条回答自己的位置」——
 * - `ids` 恒为 `messages.slice(提问下标)`，即整段消息的后缀，**跨轮继续延伸**；
 * - `prompt` 只取决于那条提问；
 * - `later` 只取决于回答下标。
 * 所以扫一遍记下当前提问的下标 / prompt / 可用性，每条回答就能 O(1) 建方案。
 * `ids` 用 access-time getter 从一次性构造的 `allIds` 里惰性切出并缓存：避免为
 * 每条消息都复制一个 O(N) 后缀数组（那会退化成 O(N²)），同时读到的仍是普通
 * `string[]`，与逐条调用 `planRegenerate` 的结果深度相等。
 *
 * 返回的 map 里**只放 planRegenerate 会返回 ok 的条目**；UI 侧 `map.get(id)` 为
 * undefined 与原来的 `outcome.ok === false` 等价。拒绝情形天然对应：
 * - 没有前置用户提问 → 还没记下提问下标 → 不进 map；
 * - 用户消息本身 / 附件 / 空提问 → 不进 map（附件和空提问还会让整段不可用）。
 */
export function buildRegeneratePlanMap(
  messages: readonly RegenerateMessage[],
): Map<string, RegeneratePlan> {
  const plans = new Map<string, RegeneratePlan>();
  const allIds: string[] = messages.map((message) => message.id);
  let askedAt = -1;
  let askedPrompt = "";
  let reason: string | null = null;

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.senderType === "user") {
      askedAt = i;
      if (message.payload.file) {
        reason = REASON_FILE;
      } else {
        askedPrompt = (message.payload.text ?? "").trim();
        reason = askedPrompt ? null : REASON_EMPTY;
      }
      continue;
    }
    if (askedAt < 0 || reason !== null) continue;
    // 固化本轮快照：后续循环会改写 askedAt/askedPrompt，方案里不能跟着变。
    const offset = askedAt;
    const prompt = askedPrompt;
    let ids: string[] | undefined;
    plans.set(message.id, {
      prompt,
      get ids() {
        if (!ids) ids = allIds.slice(offset);
        return ids;
      },
      later: messages.length - 1 - i,
    });
  }
  return plans;
}

/** 确认条上的文案：把「会删掉多少」说具体，别让用户点完才发现后面几轮没了。 */
export function describeRegenerateConfirm(plan: RegeneratePlan): string {
  if (plan.later === 0) return "把这个回答撤掉，用同一句提问重新答一次？";
  return `这条回答后面还有 ${plan.later} 条消息，会和它一起删掉，再用同一句提问重新答一次。继续？`;
}

/* ------------------------------------------------------------------ REQ-021 */

/**
 * 「编辑重发」的分叉方案（REQ-021）。
 *
 * 与 `planRegenerate` 的根本区别：**一条都不删**。旧的提问连同它后面的回答
 * 原封不动留在 `original` 快照里（分支 1）；新分支只复用 `sharedPrefixIds`
 * 那段历史，随后追加编辑后的提问与新回答。这样：
 * - 附件不再被拒绝——编辑只改文字，原附件照带进新分支；
 * - 「切回分支 1」是纯粹的视图切换，没有任何需要恢复的删除操作。
 */
export interface BranchEditPlan<
  F = NonNullable<RegenerateMessage["payload"]["file"]>,
> {
  /** 被编辑的用户消息 id。 */
  sourceMessageId: string;
  /** 它在完整消息列表里的下标。 */
  sourceIndex: number;
  /** 编辑点之前、两条分支共用的消息 id（不含被编辑消息）。 */
  sharedPrefixIds: string[];
  /** 旧分支独有的尾部 id（从被编辑消息到末尾），仅用于对照，不删除。 */
  oldTailIds: string[];
  /** 编辑后的提问（已 trim）。 */
  prompt: string;
  /** 原消息附件，原样带入新分支；没有则为 null。泛型保留调用方附件的完整字段。 */
  file: F | null;
  /** 分支 1 的完整快照（浅拷贝，id / payload 保真）。 */
  original: RegenerateMessage[];
}

export type BranchEditResult<F = NonNullable<RegenerateMessage["payload"]["file"]>> =
  | { ok: true; plan: BranchEditPlan<F> }
  | { ok: false; reason: string };

/**
 * 只针对「已经发出去的用户消息」建分叉方案；纯函数，不碰 store / 网络。
 * 泛型让调用方（带 mime/size 的真实 Message）拿回完整附件，不必在这里放宽校验。
 */
export function planBranchEdit<T extends RegenerateMessage = RegenerateMessage>(
  messages: readonly T[],
  messageId: string,
  editedText: string,
): BranchEditResult<NonNullable<T["payload"]["file"]>> {
  const sourceIndex = messages.findIndex((m) => m.id === messageId);
  if (sourceIndex < 0) {
    return { ok: false, reason: "这条消息已经不在本地了（可能刚被删掉），刷新一下再试。" };
  }
  const source = messages[sourceIndex]!;
  if (source.senderType !== "user") {
    return { ok: false, reason: "编辑重发只对已发送的用户消息用。" };
  }
  const prompt = editedText.trim();
  if (!prompt) {
    return { ok: false, reason: "编辑后的内容是空的，没有可以重新发出的提问。" };
  }
  return {
    ok: true,
    plan: {
      sourceMessageId: source.id,
      sourceIndex,
      sharedPrefixIds: messages.slice(0, sourceIndex).map((m) => m.id),
      oldTailIds: messages.slice(sourceIndex).map((m) => m.id),
      prompt,
      file: source.payload.file ?? null,
      original: messages.map((message) => ({
        id: message.id,
        senderType: message.senderType,
        payload: { ...message.payload },
      })),
    },
  };
}

/** 分支切换器上的标签文案（1 基编号）。 */
export function describeBranch(index: number, total: number): string {
  return `分支 ${index} / ${total}`;
}
