/**
 * Expanded 卡片的 HITL 待审批视图（P1：岛内直接裁决）。
 *
 * 安全红线（文档 §4.4 场景二，对齐 `ToolApprovalModal` 审计结论）：
 * 1. 默认聚焦「全部拒绝」；多项调用逐项复选框默认不勾选，绝不做「一键全部允许」；
 * 2. 单条调用才给「允许执行」主操作（朱砂印），多项时主操作是「允许所选（N）」且未选即禁用；
 * 3. 顶部写清来自哪个会话/智能体，风险标签分级；
 * 4. 内嵌最多 8 行 diff 摘要，超出引导回会话看完整 Diff；
 * 5. 主窗 `ToolApprovalModal` 已打开时（`mainModalBlocking`）不渲染任何裁决按钮，
 *    只提示「在下方弹窗处理」，避免画面上同时出现两处审批入口。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { HitlCall } from "../../../lib/hitl/types.js";
import type { ChangePreview } from "../../../lib/hitl/preview.js";
import type { HitlVerdictLike, IslandHitlActivity } from "../../../lib/island/types.js";

const RISK_LABEL: Record<string, string> = {
  read: "读取",
  write: "写入",
  danger: "危险",
};

/** 岛内拒绝时统一写进 verdict 的说明，主窗弹窗与审计日志里能看到来源。 */
const ISLAND_DENY_REASON = "用户在灵动岛拒绝了这项操作";

function previewOf(activity: IslandHitlActivity): ChangePreview | null {
  for (const call of activity.calls) {
    const preview = activity.previews[call.id];
    if (preview && preview.lines.length > 0) return preview;
  }
  return null;
}

function lineSign(kind: "add" | "del" | "ctx"): string {
  if (kind === "add") return "+";
  if (kind === "del") return "-";
  return " ";
}

function callName(call: HitlCall): string {
  return call.displayName || call.name;
}

/**
 * 勾选项 → 一次性 `decide({ verdicts })` 载荷。
 * 未勾选的调用一律 deny（默认不放行），只在用户显式勾选/点「允许执行」时 allow。
 */
function buildVerdicts(calls: readonly HitlCall[], allowed: ReadonlySet<string>): HitlVerdictLike[] {
  return calls.map((call) =>
    allowed.has(call.id)
      ? { callId: call.id, decision: "allow" as const }
      : { callId: call.id, decision: "deny" as const, reason: ISLAND_DENY_REASON },
  );
}

export interface HitlIslandCardProps {
  activity: IslandHitlActivity;
  /** 主窗是否已经打开审批弹窗：打开时岛内不给裁决入口（单真源）。 */
  mainModalBlocking?: boolean;
  /** 用户给出裁决；由宿主转成 `hitl:decide` 远端动作。 */
  onDecide?: (verdicts: HitlVerdictLike[]) => void;
}

export function HitlIslandCard({ activity, mainModalBlocking = false, onDecide }: HitlIslandCardProps) {
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const denyRef = useRef<HTMLButtonElement | null>(null);
  const preview = previewOf(activity);
  const calls = activity.calls;
  const single = calls.length === 1;
  const selectedCount = useMemo(() => calls.filter((call) => checked.has(call.id)).length, [calls, checked]);
  const canDecide = !!onDecide && !mainModalBlocking;

  // 展开放开时把焦点落在安全键上（「全部拒绝」），而不是任何「允许」。
  useEffect(() => {
    if (!canDecide) return;
    denyRef.current?.focus();
  }, [canDecide, activity.id]);

  const toggle = (callId: string) => {
    setChecked((current) => {
      const next = new Set(current);
      if (next.has(callId)) next.delete(callId);
      else next.add(callId);
      return next;
    });
  };

  const decide = (allowed: ReadonlySet<string>) => {
    onDecide?.(buildVerdicts(calls, allowed));
  };

  return (
    <div className="island-card">
      <p className="island-meta">
        来自会话「{activity.conversationLabel}」 · 由「{activity.agentName}」动手
      </p>
      {mainModalBlocking ? (
        <p className="island-note island-note--warn">
          待审批（{calls.length}）· 已在下方的审批弹窗中处理，这里不再重复提供裁决入口。
        </p>
      ) : null}
      <ul className="island-call-list">
        {calls.map((call) => (
          <li key={call.id} className="island-call">
            {single ? null : (
              <input
                type="checkbox"
                className="island-call-check"
                checked={checked.has(call.id)}
                disabled={!canDecide}
                aria-label={`允许「${callName(call)}」`}
                onChange={() => toggle(call.id)}
              />
            )}
            <span className={`island-risk island-risk--${call.risk}`}>{RISK_LABEL[call.risk] ?? "操作"}</span>
            <span className="island-call-name">
              {callName(call)}
              {call.summary ? <span className="island-call-summary">{call.summary}</span> : null}
            </span>
          </li>
        ))}
      </ul>
      {preview ? (
        <div className="island-diff" aria-label={`文件改动预览 ${preview.path ?? ""}`}>
          {preview.path ? <p className="island-diff-path island-mono">{preview.path}</p> : null}
          {preview.lines.slice(0, 8).map((line, index) => (
            <span key={`${index}-${line.kind}`} className={`island-diff-line island-diff-${line.kind} island-mono`}>
              {lineSign(line.kind)}
              {line.text}
            </span>
          ))}
          {preview.truncated || preview.lines.length > 8 ? (
            <p className="island-meta">预览已截断，完整 diff 请到会话中查看</p>
          ) : null}
        </div>
      ) : null}
      {canDecide ? (
        <div className="island-decide">
          {single ? (
            <button type="button" className="island-btn island-btn--primary" onClick={() => decide(new Set([calls[0]!.id]))}>
              允许执行
            </button>
          ) : (
            <button
              type="button"
              className="island-btn island-btn--primary"
              disabled={selectedCount === 0}
              onClick={() => decide(checked)}
            >
              {selectedCount === 0 ? "勾选要允许的项" : `允许所选（${selectedCount}）`}
            </button>
          )}
          <button
            ref={denyRef}
            type="button"
            className="island-btn island-btn--ghost"
            onClick={() => decide(new Set())}
          >
            全部拒绝
          </button>
        </div>
      ) : null}
      <p className="island-note">
        {mainModalBlocking
          ? "裁决以主窗弹窗为准；任一端给出结果后另一端立即收口。"
          : single
            ? "允许前请先确认参数与改动预览；默认不预选任何允许项。"
            : "默认不勾选任何允许项；未勾选的操作在提交时会按拒绝处理。"}
      </p>
    </div>
  );
}
