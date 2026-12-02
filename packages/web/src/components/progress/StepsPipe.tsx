import type { ProgressPhase, ProgressStep, ProgressStepStatus } from "../../lib/progress/model.js";
import { AlertIcon, CheckIcon, XIcon } from "../icons.js";
import { STEP_TONES, stepDuration } from "./status.js";

/**
 * 步骤时间线（UPG-CHAT-DESIGN-013）：把原来「动态流程图」与「任务步骤」两张卡
 * 合成一条 `.ui-pipe`。
 *
 * 为什么合：两者数据同源（`progress.steps`），之前并排渲染等于把同一份数据讲两遍，
 * 280px 侧栏里还各自套一层边框卡片（卡里再套工具卡，四层嵌套），密度和噪音双输。
 * 现在一行一步同时承载「顺序（竖向轨道）」「状态（点 + 状态词）」「耗时」「详情」，
 * 只有一个容器和一层发丝分隔线。
 *
 * 为什么保留竖向轨道：用户扫侧栏最想一眼看到的是「现在停在哪、还剩几步」，
 * 单靠列表行读不出顺序；轨道用 flex 列 + `border-l` 画，不需要绝对定位。
 *
 * 可达性：不再 `aria-hidden` 整张图。`<ol>` 本身有序，每行的状态词是文字
 * （进行中/完成/失败/已拒绝/等待确认），读屏逐个读即可，不需要额外拼一句话。
 */
export function StepsPipe({ steps, phase }: { steps: ProgressStep[]; phase: ProgressPhase }) {
  if (steps.length === 0) return null;

  return (
    <ol
      aria-label="本轮步骤时间线"
      data-testid="progress-flow"
      data-phase={phase}
      className="ui-pipe list-none"
    >
      {steps.map((step, index) => {
        const last = index === steps.length - 1;
        const tone = STEP_TONES[step.status];
        const duration = stepDuration(step);
        // 耗时优先；没有耗时但状态不是「完成」时补状态词（失败/拒绝/等待必须说出文字）。
        const meta = duration ?? (step.status === "ok" ? null : tone.label);
        return (
          <li key={step.id} data-testid={`progress-flow-node-${step.id}`} data-status={step.status}>
            {/* 左轨：状态点 + 连接线。线长跟随右侧内容高度，短步骤也不会断开。 */}
            <span className="flex w-4 shrink-0 flex-col items-center self-stretch" aria-hidden="true">
              <span className="mt-0.5 flex h-4 w-4 items-center justify-center">
                <StepStatusDot status={step.status} />
              </span>
              {last ? null : <span className="w-0 flex-1 border-l border-line-soft" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline gap-2">
                <span className="min-w-0 flex-1 break-words text-ui-sm leading-5 text-ink">
                  {step.label}
                </span>
                {meta ? (
                  <span className={`shrink-0 text-ui-sm leading-5 tabular-nums ${tone.text}`}>
                    {meta}
                  </span>
                ) : null}
              </span>
              {step.detail ? (
                <span className="mt-0.5 block truncate text-ui-sm leading-5 text-muted" title={step.detail}>
                  {step.detail}
                </span>
              ) : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * 状态点：18px 的圆形徽标，终态里面放一个描边图形，进行中/等待只用底色/虚线边。
 *
 * 为什么图形只给 ok/error/denied：这三个是「结果」，图形能让人不看文字也认出来；
 * running 与 waiting 靠颜色 + 呼吸/虚线已经足够区分，再塞图形会显得吵。
 *
 * 为什么导出：轨迹页签也要同一颗点；两处各画一份会让「同一个状态两种外观」慢慢长出来。
 * 放在这里而不是 `status.ts`，是因为 `status.ts` 是纯数据文件、不带 JSX。
 */
export function StepStatusDot({ status }: { status: ProgressStepStatus }) {
  const tone = STEP_TONES[status];
  return (
    <span
      className={`relative flex shrink-0 items-center justify-center rounded-full border ${tone.dot} ui-pipe__ico`}
      style={{ width: 18, height: 18 }}
      aria-hidden="true"
    >
      {status === "running" ? (
        <>
          {/* 1.5px 弧 700ms 线性转 + 3px 中心点；reduced-motion 下由全局兜底停转。 */}
          <svg
            width="18"
            height="18"
            viewBox="0 0 18 18"
            fill="none"
            className="absolute inset-0 animate-spin motion-reduce:animate-none [animation-duration:700ms] [animation-timing-function:linear]"
          >
            <path d="M16 9A7 7 0 0 0 9 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <span className="h-[3px] w-[3px] rounded-full bg-current" />
        </>
      ) : null}
      {status === "ok" ? <CheckIcon width={12} height={12} /> : null}
      {status === "error" ? <AlertIcon width={12} height={12} /> : null}
      {status === "denied" ? <XIcon width={12} height={12} /> : null}
    </span>
  );
}
