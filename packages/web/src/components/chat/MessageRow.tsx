/**
 * 单条历史消息行（REQ-010）：
 *
 * 从 ChatPage 的 `windowedMessages.map(...)` 里原样抽出这一行的渲染逻辑，包一层
 * `React.memo`。为什么值得单独成文件：输入草稿每敲一个字都会重渲染 ChatPage，
 * 而消息行只依赖消息本身与少量布尔状态——memo 之后这些行全部跳过重渲染，
 * 击键延迟回到 O(1)（详见架构文档 §三 bottleneck 1）。
 *
 * 为了真的命中 memo，所有 props 都必须稳定：
 * - `message` / `regenPlan` / `regenConfirmPlan` 来自记忆化的消息列表与 plan map；
 * - 其余都是原始值或模块级稳定引用；
 * - 回调在 ChatPage 里用 `useCallback` 包装（内部转调 ref，永远不因草稿变化而换引用）。
 */
import { Fragment, memo, type JSX, useMemo } from "react";
import type { Message, MessagePayload } from "@heming/shared";
import { transcriptOf } from "../../store/chat.js";
import {
  MessageProcess,
  ReasoningBlock,
  ToolTraceGroup,
} from "../AgentStreamBubble.js";
import { ChatChart } from "../ChatChart.js";
import { MarkdownMessage } from "../MarkdownMessage.js";
import { Button } from "../ui/Button.js";
import { extractCharts, stripChartFences } from "../../lib/charts/spec.js";
import { formatClock, formatDayClock, needsTimeSeparator } from "../../lib/formatTime.js";
import {
  describeRegenerateConfirm,
  type RegeneratePlan,
} from "../../lib/agentRuntime/regenerate.js";

type FileAttachment = NonNullable<MessagePayload["file"]>;

export type AttachmentPreviewComponent = (props: { file: FileAttachment }) => JSX.Element | null;
export type AudioBubbleComponent = (props: {
  fileId: string;
  fileKey?: string;
  mime?: string;
}) => JSX.Element | null;

export interface MessageRowProps {
  message: Message;
  mine: boolean;
  showSeparator: boolean;
  /** 已由 ChatPage 用 buildRegeneratePlanMap 算好；null = 不可重答。 */
  regenPlan: RegeneratePlan | null;
  highlighted: boolean;
  regenBusy: boolean;
  /** 本会话正在本地生成时不允许重答（避免删掉正在写的那轮）。 */
  canRegenerate: boolean;
  copied: boolean;
  regenConfirmPlan: RegeneratePlan | null;
  undecryptable: boolean;
  onAskRegenerate: (messageId: string, plan: RegeneratePlan) => void;
  onCopyMessage: (message: Message) => void;
  onRegenerateFrom: (plan: RegeneratePlan, messageId: string) => void;
  onCancelRegenerate: () => void;
  AttachmentPreview: AttachmentPreviewComponent;
  AudioBubble: AudioBubbleComponent;
}

function MessageRowImpl({
  message: m,
  mine,
  showSeparator,
  regenPlan,
  highlighted,
  regenBusy,
  canRegenerate,
  copied,
  regenConfirmPlan,
  undecryptable,
  onAskRegenerate,
  onCopyMessage,
  onRegenerateFrom,
  onCancelRegenerate,
  AttachmentPreview,
  AudioBubble,
}: MessageRowProps): JSX.Element {
  // 转录 / 图表 / 去围栏 Markdown 都只跟这条消息的文本有关，text 不变就不重算。
  const transcript = useMemo(() => (mine ? undefined : transcriptOf(m)), [m, mine]);
  const text = m.payload.text;
  const chartSpecs = useMemo(() => extractCharts(text), [text]);
  const plainText = useMemo(() => stripChartFences(text), [text]);
  const messageCharts = useMemo(
    () => chartSpecs.map((c, i) => ({ key: `${m.id}-chart-${i}`, spec: c.spec })),
    [chartSpecs, m.id],
  );

  /**
   * P1-4：重答 / 复制从右侧竖列收成消息底部一条左对齐的水平微操作条。
   * 仍用 ui-reveal（opacity）而不是 hidden：hover 显隐不能把按钮移出键盘 Tab 序。
   */
  const messageActions =
    regenPlan || (m.payload.text?.length ?? 0) > 0 ? (
      <div className="ui-reveal mt-1 flex items-center gap-1">
        {regenPlan ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="重新回答这一轮"
            title={
              regenPlan.later > 0
                ? `这条后面还有 ${regenPlan.later} 条消息，重答会一起删掉`
                : "撤掉这个回答，用同一句提问重新答一次"
            }
            disabled={regenBusy || !canRegenerate}
            /* UPG-CHAT-BUTTON-008：不再是手写小药丸；busy 态走 Button 的转圈，
               不再把文案在「重答 / 重答中…」之间换字（换字会抖宽度）。 */
            busy={regenBusy}
            className="ui-hit ui-reveal shrink-0"
            onClick={() => onAskRegenerate(m.id, regenPlan)}
          >
            重答
          </Button>
        ) : null}
        {(m.payload.text?.length ?? 0) > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label="复制消息"
            className="ui-hit ui-reveal shrink-0"
            onClick={() => onCopyMessage(m)}
          >
            {copied ? "已复制" : "复制"}
          </Button>
        ) : null}
      </div>
    ) : null;

  /** 正文块：用户输入与助手输出共用（markdown + 图表 + 附件；e2e 解不开时是占位）。 */
  const messageBody = undecryptable ? (
    // E2E Task 4 / 设计 §8：解不开的信封渲染占位（不吞不崩），且不进 LLM 提示词。
    // 文案不写「密钥缺失」：设备钥匙通常还在，缺的是这条消息所属链的窗口钥匙。
    // 三类来源并列写全（换设备 / 本机清过缓存 / 生成中途退出），别只列其中一类。
    <div
      className="text-muted"
      title="本机没有这条消息对应的解密密钥：可能来自其他设备、本机缓存被清理过，或这条消息在生成时被中断。"
    >
      本机解不开这条消息
      <span className="ml-1">
        （可能来自其他设备、本机缓存被清理，或消息在生成时被中断）
      </span>
    </div>
  ) : (
    <>
      <MarkdownMessage text={plainText} />
      {/* 图表：正文里的 ```chart 围栏块渲染成卡片（正文已剥离围栏） */}
      {messageCharts.map((c) => (
        <ChatChart key={c.key} spec={c.spec} />
      ))}
      {/* 附件：audio/* 先于 image/文件卡路由到播放器气泡（Task 5） */}
      {m.payload.file ? (
        m.payload.file.mime.startsWith("audio/") ? (
          <AudioBubble
            fileId={m.payload.file.id}
            fileKey={m.payload.file.key}
            mime={m.payload.file.mime}
          />
        ) : (
          <AttachmentPreview file={m.payload.file} />
        )
      ) : null}
    </>
  );

  return (
    <Fragment>
      {/* A4：间隔 ≥5 分钟或跨天的消息之间插一条时间分隔（首条渲染的消息也带，定位阅读段起点） */}
      {showSeparator ? (
        <div className="mb-4 flex justify-center">
          <span className="text-ui-xs text-muted">{formatDayClock(m.createdAt)}</span>
        </div>
      ) : null}
      {/* 消息行（d.126-C）：不展示头像、不用左右气泡；按「普通 agent 工具输出」排列——
          用户输入是一块浅底提示，助手输出是「正文 + 思考块 + 工具调用块」顺次转录
          （旧消息没有后两块 → 只渲染正文，不占位也不崩）。 */}
      <div
        id={`msg-${m.id}`}
        className={`group relative mb-6 flex items-start gap-2${mine ? " justify-end" : ""}${
          highlighted ? " rounded-lg bg-warn-soft ring-1 ring-warn-line" : ""
        }`}
      >
        <div
          data-message-bubble=""
          className={`min-w-0 text-ui-md leading-relaxed ${
            mine ? "max-w-[80%]" : "flex-1"
          }`}
        >
          {mine ? (
            // 用户输入：右对齐浅底气泡。UPG-CHAT-DESIGN-014：圆角从 24px 药丸
            // 收到 16px 并补 1px 发丝描边——24px 圆角在 80% 宽的气泡上会把两端压成
            // 「药丸」，和全站 8/12/20 的阶梯对不上；描边让浅底在暖纸上有个边界。
            <div
              className="rounded-2xl border border-line-soft bg-subtle-3 px-4 py-2.5"
              title={formatClock(m.createdAt)}
            >
              {messageBody}
              {messageActions}
            </div>
          ) : (
            // 助手输出：全宽、无气泡；署名/时间极小弱化 + 思考块 + 工具轨迹 + 正文
            <div>
              <div className="mb-1 flex items-baseline gap-2 text-ui-xs leading-4 text-muted">
                <time dateTime={m.createdAt} className="ml-auto shrink-0 tabular-nums">
                  {formatClock(m.createdAt)}
                </time>
              </div>
              {transcript?.steps && transcript.steps.length > 0 ? (
                <MessageProcess steps={transcript.steps} tools={transcript.tools ?? []} />
              ) : (
                <>
                  {transcript?.thinking ? (
                    <ReasoningBlock text={transcript.thinking} streaming={false} />
                  ) : null}
                  {transcript?.tools && transcript.tools.length > 0 ? (
                    <ToolTraceGroup tools={transcript.tools} />
                  ) : null}
                </>
              )}
              <div className="mt-1.5 break-words text-ui-base leading-7">{messageBody}</div>
              {messageActions}
            </div>
          )}
        </div>
      </div>
      {/* d.294 重答确认：删掉后面几条是不可撤销的，所以中间那条要问一句再动手。 */}
      {regenConfirmPlan ? (
        <div
          role="group"
          aria-label="重答确认"
          className="mb-4 flex flex-wrap items-center justify-end gap-2 text-ui-sm text-body"
        >
          <span>{describeRegenerateConfirm(regenConfirmPlan)}</span>
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={() => onRegenerateFrom(regenConfirmPlan, m.id)}
          >
            确认重答
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onCancelRegenerate}>
            取消
          </Button>
        </div>
      ) : null}
    </Fragment>
  );
}

/** REQ-010：草稿输入导致的 ChatPage 重渲染不应穿透到任何一条历史消息行。 */
export const MessageRow = memo(MessageRowImpl);
