/**
 * REQ-024：从 ChatPage 抽出的无状态/自包含原语——纯函数、附件气泡、流式气泡。
 * 它们只依赖外部模块与传入参数，不读 ChatPage 的局部 state，因此可独立测试与复用。
 */
import { type CSSProperties, type JSX, useEffect, useRef, useState } from "react";
import type { Conversation, Message } from "@heming/shared";
import { useChatStore, type AgentStreamState, type ToolTrace, type TranscriptStep } from "../../store/chat.js";
import type { ChatMessage } from "../../lib/llmClient.js";
import { docFileBlock } from "../../lib/docs/parse.js";
import { downloadEncryptedFile, fetchFileBlobUrl } from "../../lib/api.js";
import { FOCUS_RING_TIGHT } from "../../lib/a11y/focus.js";
import { FileIcon, PauseIcon, PlayIcon } from "../icons.js";
import { Button } from "../ui/Button.js";
import { AgentStreamBubble } from "../AgentStreamBubble.js";
import { ImageLightbox } from "./ImageLightbox.js";
/**
 * 智能体会话 → 显示名与头像（侧栏会话列表与标题栏共用）。
 * d.54 起会话只剩「用户 ↔ 智能体」一种，三态联合已成历史。
 */
export function convLabel(c: Conversation): { name: string; avatar?: string; group: boolean } {
  return { name: c.agent.name, avatar: c.agent.avatar ?? undefined, group: false };
}
/** 输入栏（文本行）高度：默认比单行大一些，用户可拖动上沿调整，写 localStorage 持久化。 */

export const COMPOSER_HEIGHT_KEY = "heming.chat.composerHeight.v1";
// d.346：默认与上下限一起加高——96px 只够两行，长提问一进来就要滚；
// 聊天页的高频动作是「写长一点」，所以给它四行左右的默认高度。
export const DEFAULT_COMPOSER_HEIGHT = 144;
export const MIN_COMPOSER_HEIGHT = 96;
export const MAX_COMPOSER_HEIGHT = 480;

/** 夹住输入栏高度（拖拽与读存储共用；非法值回落默认）。 */
export function clampComposerHeight(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_COMPOSER_HEIGHT;
  return Math.min(MAX_COMPOSER_HEIGHT, Math.max(MIN_COMPOSER_HEIGHT, Math.round(n)));
}
/**
 * 历史里最多回放的轮数。
 *
 * ★ 以前是 `slice(-30)`：第 31 条以前的消息**在进摘要之前就被丢掉**了，
 * 用户翻旧账时模型对更早的约定毫无印象（而且摘要也救不回来——它根本没看到）。
 * 放宽到 120，超出的部分由 `prepareHistory` 压缩成摘要，而不是在这里静默消失。
 */
export const HISTORY_MESSAGE_WINDOW = 120;

/** 单轮最多回放多少次工具调用（历史只做参考，别把整轮工具流水搬进提示词）。 */
export const HISTORY_TOOLS_PER_TURN = 8;

/** 单条工具结果进历史时的字符上限。 */
export const HISTORY_TOOL_TEXT_MAX = 1200;

/**
 * 单条工具**参数**进历史时的字符上限。
 *
 * `arguments` 可以是几万字符（写文件、批量改代码），而预算估算要按它算 token；
 * 超长的不截断就等于让一条历史把整轮预算吃掉。截断后**仍是合法 JSON**：
 * 部分供应商（Anthropic 风格）会校验历史 tool_use 的 input，塞半截 JSON 会整轮 400。
 */
export const HISTORY_TOOL_ARGS_MAX = 4000;

/** 把工具参数压进历史长度上限：短的照原样，长的换成一句合法 JSON 说明。 */
export function historyToolArgs(args: string): string {
  const raw = args.trim() || "{}";
  if (raw.length <= HISTORY_TOOL_ARGS_MAX) return raw;
  return JSON.stringify({ note: "（这次调用的参数过长，历史里已省略原文；它做了什么见下面那条工具结果。）" });
}

/**
 * 把一次工具调用还原成「给模型看的历史文本」。
 *
 * 关键在于**别丢**：模型不知道上一轮查过什么，就会重复查、或者把已核实的事实重新猜
 * （用户看到的「逻辑链断了」）。拒绝/中断也要留下痕迹，否则模型会以为那次调用成功了。
 */
export function historyToolText(trace: ToolTrace): string {
  if (trace.status === "denied") {
    // 被拒的不是只有「用户拒绝」：hooks / 记住的规则 / 闸门异常对模型的含义完全不同，
    // 一律写成用户拒绝会让它去劝用户，而不是改参数或看检查结果。
    if (trace.denyCause === "hook") return "（工作区 hooks 拒绝了这次调用，工具未执行。）";
    if (trace.denyCause === "rule") return "（命中记住的拒绝规则，工具未执行。）";
    if (trace.denyCause === "gate") return "（确认流程异常，工具未执行。）";
    return "（用户拒绝了这次调用，工具未执行。）";
  }
  if (trace.status === "running") return "（这次调用被中断，没有拿到结果。）";
  const raw = trace.result ?? "";
  if (!raw) return trace.status === "error" ? "（工具执行失败，没有返回内容。）" : "（工具执行完成，没有返回内容。）";
  let clipEnd = HISTORY_TOOL_TEXT_MAX;
  // d.412 回归：按 UTF-16 单位切会在 emoji 中间劈出落单代理，喂给模型的历史文本必须是合法标量。
  if (
    raw.length > HISTORY_TOOL_TEXT_MAX &&
    clipEnd > 0 &&
    raw.charCodeAt(clipEnd - 1) >= 0xd800 &&
    raw.charCodeAt(clipEnd - 1) <= 0xdbff &&
    raw.charCodeAt(clipEnd) >= 0xdc00 &&
    raw.charCodeAt(clipEnd) <= 0xdfff
  ) {
    clipEnd -= 1;
  }
  const clipped =
    raw.length > HISTORY_TOOL_TEXT_MAX ? `${raw.slice(0, clipEnd)}\n…（结果过长，已截断）` : raw;
  return trace.status === "error" ? `（工具执行失败）\n${clipped}` : clipped;
}
/**
 * 附件气泡（图片缩略图 / 文件卡）：content 路由 authOnly，裸 src/href 会 401 →
 * 挂载时走鉴权 blob 拿 objectURL，卸载或换附件时 revoke（含「fetch 还没回来就已卸载」的
 * 竞态：取到即弃），防 objectURL 内存泄漏。加载失败（401/网络/解密失败）给可见占位，
 * 不渲染断链的 <img>/<a>。
 * E2E Task 5：payload.file.key 存在（消息附件已加密）→ downloadEncryptedFile 鉴权取密文
 * 并解密成 Blob 再建 objectURL；无 key（legacy 明文附件 / 右栏投递）→ fetchFileBlobUrl
 * 明文直通（规格 §2.4：无 key 照旧显示）。
 */
export function AttachmentPreview({
  file,
}: {
  file: { id: string; name: string; mime: string; size: number; key?: string };
}): JSX.Element | null {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  /** 失败后的重试计数：+1 让下面 effect 重新拉取（附件下载失败必须能重试）。 */
  const [reloadKey, setReloadKey] = useState(0);
  /** 图片放大（A6）：气泡内是受限缩略图，点击看原图；Esc/点遮罩关闭。 */
  const [zoomOpen, setZoomOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    let owned: string | null = null; // 本 effect 实例持有的 objectURL（闭包内跨 then/cleanup 可见）
    setUrl(null);
    setFailed(false);
    const load: Promise<string> = file.key
      ? downloadEncryptedFile(file.id, file.key, file.mime).then((b) => URL.createObjectURL(b))
      : fetchFileBlobUrl(file.id);
    load
      .then((u) => {
        if (!alive) {
          URL.revokeObjectURL(u); // 晚到的结果：无人再用，直接销
          return;
        }
        owned = u;
        setUrl(u);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      if (owned) URL.revokeObjectURL(owned);
    };
  }, [file.id, file.key, file.mime, reloadKey]);

  if (failed) {
    return (
      <div
        role="alert"
        className="mt-1 flex items-center gap-2 rounded-md border border-line bg-surface px-2 py-1.5 text-ui-sm text-muted"
      >
        <FileIcon width={16} height={16} />
        <span className="min-w-0 truncate">{file.name}</span>
        <span className="shrink-0 text-ui-sm text-muted">加载失败</span>
        {/* UPG-CHAT-BUTTON-008：重试从 24px 手写小药丸升成 <Button size="sm">（32px / 36px 命中）。 */}
        <Button type="button" size="sm" variant="ghost" className="shrink-0" onClick={() => setReloadKey((k) => k + 1)}>
          重试
        </Button>
      </div>
    );
  }
  // UPG-CHAT-DESIGN-009：鉴权取 blob 期间不再 `return null`——图片从「什么都没有」突然
  // 变成 160px 高缩略图，会把下面每条消息往上顶一截（CLS）。先按目标形状占位。
  if (!url) {
    return file.mime.startsWith("image/") ? (
      <div
        className="ui-skeleton mt-1 h-28 w-44 rounded-lg"
        aria-busy="true"
        aria-label="图片加载中"
      />
    ) : (
      <div className="ui-skeleton mt-1 h-9 w-56 rounded-md" aria-busy="true" aria-label="附件加载中" />
    );
  }
  return file.mime.startsWith("image/") ? (
    <>
      <button
        type="button"
        aria-label={`查看图片 ${file.name}`}
        className="ui-thumb mt-1 block max-w-full cursor-zoom-in rounded-lg"
        onClick={() => setZoomOpen(true)}
      >
        <img src={url} alt={file.name} className="max-h-40 rounded-lg object-cover" />
      </button>
      {zoomOpen ? (
        <ImageLightbox
          src={url}
          alt={file.name}
          dialogLabel="查看图片"
          caption={`${file.name} · ${(file.size / 1024).toFixed(1)} KB`}
          imageTestId="image-lightbox"
          onClose={() => setZoomOpen(false)}
        />
      ) : null}
    </>
  ) : (
    <a
      href={url}
      download={file.name}
      className="mt-1 flex items-center gap-2 rounded-md border border-line bg-surface px-2 py-1.5 text-ui-sm hover:bg-subtle-2"
    >
      <FileIcon width={16} height={16} />
      <span className="min-w-0 truncate">{file.name}</span>
      <span className="shrink-0 text-ui-xs text-muted">
        {(file.size / 1024).toFixed(1)} KB
      </span>
    </a>
  );
}

/**
 * 音频气泡（Task 5）：audio/* 附件在 image 分支之前路由到此——鉴权取 blob 后渲染
 * `<audio controls>` 播放器，替代通用文件卡。blob 生命周期与 AttachmentPreview 同款：
 * 晚到即销 + cleanup revoke（防 objectURL 泄漏），加载失败给可见占位不出断链播放器。
 * E2E Task 5：fileKey 存在 → 解密后渲染（下载面同 key 判别；无 key 走明文 blob）。
 */
export function AudioBubble({
  fileId,
  fileKey,
  mime = "audio/webm",
}: {
  fileId: string;
  fileKey?: string;
  mime?: string;
}): JSX.Element | null {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState("");
  // UPG-CHAT-DESIGN-010：不再暴露浏览器原生 `<audio controls>` 的灰药丸，
  // 播放条自己画。audio 元素本身保留（sr-only），它才是真正的播放器与无障碍锚点。
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [current, setCurrent] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    let revoked: string | null = null; // 本 effect 实例持有的 objectURL（闭包内跨 then/cleanup 可见）
    let alive = true;
    setUrl(null);
    setErr("");
    const load: Promise<string> = fileKey
      ? downloadEncryptedFile(fileId, fileKey, mime).then((b) => URL.createObjectURL(b))
      : fetchFileBlobUrl(fileId);
    void load
      .then((u) => {
        if (!alive) {
          URL.revokeObjectURL(u); // 晚到的结果：无人再用，直接销
          return;
        }
        revoked = u;
        setUrl(u);
      })
      .catch((e) => {
        if (alive) setErr((e as Error).message);
      });
    return () => {
      alive = false;
      if (revoked) URL.revokeObjectURL(revoked);
    };
  }, [fileId, fileKey, mime]);

  if (err) return <div role="alert" className="ui-alert ui-alert-danger mt-1">音频加载失败：{err}</div>;
  if (url === null) return null;
  const ratio = duration > 0 ? Math.min(1, current / duration) : 0;
  const mmss = (value: number) => {
    if (!Number.isFinite(value) || value <= 0) return "0:00";
    const total = Math.round(value);
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
  };
  const toggle = () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play?.();
    } else {
      el.pause();
    }
  };
  return (
    <div
      className="mt-1 flex w-full max-w-[300px] items-center gap-2.5 rounded-xl border border-line-soft bg-surface px-2.5 py-2"
      data-testid="audio-player"
    >
      <audio
        ref={audioRef}
        src={url}
        aria-label="语音消息"
        data-testid="audio-bubble"
        className="sr-only"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setCurrent(0);
        }}
        onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)}
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
      />
      <button
        type="button"
        onClick={toggle}
        aria-label={playing ? "暂停语音" : "播放语音"}
        className={`ui-hit inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-line-soft bg-panel text-ink transition-colors hover:bg-subtle-2 hover:text-ink ${FOCUS_RING_TIGHT}`}
      >
        {playing ? <PauseIcon width={16} height={16} /> : <PlayIcon width={16} height={16} />}
      </button>
      <div
        role="progressbar"
        aria-label="语音播放进度"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(current)}
        className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-subtle-3"
      >
        <div
          className="ui-bar-fill h-full rounded-full bg-accent"
          style={{ "--ratio": ratio } as CSSProperties}
        />
      </div>
      <span className="shrink-0 text-ui-sm tabular-nums text-muted">
        {mmss(playing || current > 0 ? current : duration)}
      </span>
    </div>
  );
}

/**
 * 消息 → 上下文行（d.187）：`/compact` 与上下文用量指示必须用同一口径。
 *
 * 为什么抽成函数：两处都要「e2e 解不开的不算（与提示词同口径）、文档正文拼进同一条、
 * 空内容不算」。任何一处单独改口径，用户看到的用量数字就会与真正发出去的内容对不上。
 */
export function contextRowsOf(msgs: Message[], plainOf: Record<string, unknown>): ChatMessage[] {
  const rows: ChatMessage[] = [];
  for (const m of msgs) {
    if (m.enc === "e2e" && !plainOf[m.id]) continue;
    const docText = m.payload.file?.text;
    const content = docText
      ? `${m.payload.text}\n\n${docFileBlock(m.payload.file!.name, docText)}`
      : m.payload.text;
    if (!String(content ?? "").trim()) continue;
    rows.push({ role: m.senderType === "user" ? "user" : "assistant", content });
  }
  return rows;
}

/**
 * 极简对话页。
 *
 * d.147 外壳重构后它只被 `AssistantPage` 以「整页」形态挂载：顶部一条细栏里
 * 是返回（清空当前会话）与对话标题（h2，喂给读屏与设计审计的第二级标题），
 * 右侧是通道状态、会话进度开关与搜索入口（导出与「选择消息」已随 d.147.4.89.11 移除）。
 */
/**
 * 流式条目签名（d.372）：`id:状态:智能体` 用逗号连起来。
 *
 * 父组件拿它当订阅值——只有「多了一条 / 少了一条 / 状态变了」才变，
 * 正文与思考增长不改签名，于是整页不再每帧重渲染（正文交给 `StreamTail`）。
 */
export function streamSignatureOf(streaming: Record<string, AgentStreamState>, convId: string): string {
  let out = "";
  for (const [id, s] of Object.entries(streaming)) {
    if (s.conversationId !== convId) continue;
    out += `${id}:${s.status}:${s.agentId},`;
  }
  return out;
}

/**
 * 把累计的思考、正文与工具轨迹按「第几次工具调用」切成 step 序列（d.350 起用于分步呈现）。
 *
 * 思考按 `marks`（每次工具开始时累计思考长度）切段；正文按 `answerMarks`（每次工具开始时
 * 累计正文长度）切段。两组分界点一一对应同一个工具，于是每段「思考 → 回答 → 工具」都能
 * 落在真实先后顺序上，回答不再被整体摆到所有步骤下方。
 *
 * `answer`/`answerMarks` 不传时行为与旧版完全一致（只产 think/tool）——历史消息的落盘
 * 转录走这条路，正文仍由消息体单独渲染，不会与步骤重复。
 */
export function buildStreamSteps(
  reasoning: string | undefined,
  tools: ToolTrace[] | undefined,
  marks: number[] | undefined,
  answer?: string,
  answerMarks?: number[],
): TranscriptStep[] {
  const thinkText = reasoning ?? "";
  const answerText = answer ?? "";
  const list = tools ?? [];
  const cuts = (marks ?? []).filter((m) => Number.isFinite(m) && m >= 0 && m <= thinkText.length);
  const answerCuts = (answerMarks ?? []).filter(
    (m) => Number.isFinite(m) && m >= 0 && m <= answerText.length,
  );
  const steps: TranscriptStep[] = [];
  let thinkFrom = 0;
  let answerFrom = 0;
  const slots = Math.max(
    cuts.length,
    list.length,
    thinkText.trim() || answerText.trim() ? 1 : 0,
  );
  for (let i = 0; i < slots; i += 1) {
    const thinkTo = i < cuts.length ? cuts[i]! : i === 0 ? thinkText.length : thinkFrom;
    const answerTo =
      i < answerCuts.length ? answerCuts[i]! : i === 0 ? answerText.length : answerFrom;
    const thinkSeg = thinkText.slice(thinkFrom, thinkTo).trim();
    const answerSeg = answerText.slice(answerFrom, answerTo).trim();
    if (thinkSeg) steps.push({ kind: "think", text: thinkSeg });
    if (answerSeg) steps.push({ kind: "answer", text: answerSeg });
    thinkFrom = Math.max(thinkFrom, thinkTo);
    answerFrom = Math.max(answerFrom, answerTo);
    const tool = list[i];
    if (tool) steps.push({ kind: "tool", toolId: tool.id });
  }
  const thinkTail = thinkText.slice(thinkFrom).trim();
  const answerTail = answerText.slice(answerFrom).trim();
  if (thinkTail && steps[steps.length - 1]?.kind !== "think") {
    steps.push({ kind: "think", text: thinkTail });
  }
  if (answerTail) steps.push({ kind: "answer", text: answerTail });
  return steps;
}

/**
 * 消息列表尾部的流式气泡（d.372）。
 *
 * 自己订阅 `streaming`，正文每帧只重渲染这一小块；父组件只订阅签名。
 * 气泡长高时调一次 `onGrow`（父组件里是「贴底或亮新消息」的副作用，不触发父组件重渲染）。
 */
export function StreamTail({
  convId,
  nameOf,
  marksRef,
  answerMarksRef,
  onGrow,
  onRetry,
  onRevealPath,
}: {
  convId: string;
  nameOf: (agentId: string) => string;
  marksRef: { current: Record<string, number[]> };
  answerMarksRef?: { current: Record<string, number[]> };
  onGrow: () => void;
  onRetry: (streamId: string) => void;
  onRevealPath?: (path: string) => void;
}) {
  // 直接订阅整张表：每帧换引用，代价只是这一小块重渲染（父组件订阅的是签名）。
  // 不要在这里用 `useShallow` 包 `Object.entries(...)`——每次都是新数组，
  // shallow 比不过，`useSyncExternalStore` 会判定快照一直在变而无限重渲。
  const streaming = useChatStore((s) => s.streaming);
  const entries = Object.entries(streaming).filter(([, v]) => v.conversationId === convId);
  const streamOwner = useChatStore((s) => s.streamOwner);
  const grow = entries.reduce((n, [, v]) => n + (v.text?.length ?? 0) + (v.reasoning?.length ?? 0), 0);
  useEffect(() => {
    onGrow();
  }, [grow, onGrow]);
  return (
    <>
      {entries.map(([id, s]) => (
        <AgentStreamBubble
          key={id}
          name={nameOf(s.agentId)}
          text={s.text}
          reasoning={s.reasoning}
          tools={s.tools}
          steps={buildStreamSteps(
            s.reasoning,
            s.tools,
            marksRef.current[id],
            s.text,
            answerMarksRef?.current[id],
          )}
          attempts={s.attempts}
          status={s.status}
          errorMessage={s.errorMessage}
          onRetry={streamOwner[id] && s.status === "error" ? () => onRetry(id) : undefined}
          {...(onRevealPath ? { onRevealPath } : {})}
        />
      ))}
    </>
  );
}
