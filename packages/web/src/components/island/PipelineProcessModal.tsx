/**
 * 透明过程浮窗：实时展示采集、脱敏、大语言模型调用（Prompt / 思考过程 / 原始输出）、
 * 日程编排与阅后即焚清理的全过程，避免黑盒体验。
 */

export interface ProcessStepEntry {
  id: string;
  time: string;
  status: "running" | "ok" | "error";
  title: string;
  detail?: string;
}

export interface LlmProcessTraceState {
  endpoint: string;
  model: string;
  messageCount: number;
  promptPreview: string;
  status?: number;
  durationMs?: number;
  reasoning?: string;
  rawContent?: string;
  parsedTitles?: string[];
}

export interface PipelineProcessModalProps {
  open: boolean;
  title: string;
  progress: { stage: string; percent: number; active: boolean; tone?: "normal" | "error" } | null;
  steps: ProcessStepEntry[];
  llmTrace: LlmProcessTraceState | null;
  onOpenSchedule?: () => void;
  onClose: () => void;
}

export function PipelineProcessModal({
  open,
  title,
  progress,
  steps,
  onOpenSchedule,
  onClose,
}: PipelineProcessModalProps) {
  if (!open) return null;

  const percent = progress?.percent ?? 0;
  const isError = progress?.tone === "error";

  return (
    <div
      className="v2-process-backdrop"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 90,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(20, 19, 17, 0.42)",
        pointerEvents: "auto",
      }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="处理过程详情"
        data-testid="pipeline-process-modal"
        className="v2-process-dialog"
        onClick={(event) => event.stopPropagation()}
        style={{
          width: "min(680px, calc(100vw - 32px))",
          maxHeight: "82vh",
          display: "flex",
          flexDirection: "column",
          background: "#1B1917",
          color: "#F5F2EB",
          border: "1px solid rgba(255, 255, 255, 0.12)",
          borderRadius: 20,
          boxShadow: "0 24px 60px rgba(0, 0, 0, 0.45)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "14px 18px",
            borderBottom: "1px solid rgba(255, 255, 255, 0.08)",
          }}
        >
          <div>
            <div style={{ fontSize: 10.5, letterSpacing: "0.18em", color: "#C84B31" }}>透明执行追踪</div>
            <strong style={{ fontSize: 15 }}>{title}</strong>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭过程浮窗"
            style={{
              background: "transparent",
              border: "1px solid rgba(255, 255, 255, 0.18)",
              color: "#F5F2EB",
              borderRadius: 999,
              padding: "4px 12px",
              cursor: "pointer",
              fontSize: 12,
            }}
          >
            关闭
          </button>
        </div>

        <div style={{ padding: "14px 18px", overflowY: "auto", display: "grid", gap: 14 }}>
          {progress ? (
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 6 }}>
                <span>{progress.stage}</span>
                <span>{percent}%</span>
              </div>
              <div
                role="progressbar"
                aria-label="流水线处理进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                style={{
                  height: 7,
                  borderRadius: 999,
                  background: "rgba(255, 255, 255, 0.12)",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    height: "100%",
                    width: `${percent}%`,
                    borderRadius: 999,
                    background: isError ? "#EF4444" : "#C84B31",
                    transition: "width 220ms ease",
                  }}
                />
              </div>
            </div>
          ) : null}

          <div>
            <div style={{ fontSize: 11.5, opacity: 0.68, marginBottom: 6 }}>执行步骤日志</div>
            {steps.length === 0 ? (
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: 10,
                  background: "rgba(255, 255, 255, 0.04)",
                  border: "1px dashed rgba(255, 255, 255, 0.14)",
                  fontSize: 12,
                  opacity: 0.78,
                  lineHeight: 1.5,
                }}
              >
                尚未开始采集。可在顶部「个人看板」中点击「更新日志（阅后即焚）」或「导入课表」，此处将实时显示本地采集、脱敏与大模型推理全过程。
              </div>
            ) : null}
            <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: 6 }}>
              {steps.map((step) => (
                <li
                  key={step.id}
                  style={{
                    padding: "8px 10px",
                    borderRadius: 10,
                    background: "rgba(255, 255, 255, 0.04)",
                    border: "1px solid rgba(255, 255, 255, 0.06)",
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <span
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: "50%",
                        flexShrink: 0,
                        background:
                          step.status === "error"
                            ? "#EF4444"
                            : step.status === "running"
                              ? "#F59E0B"
                              : "#4ADE80",
                      }}
                    />
                    <span style={{ opacity: 0.58, fontFamily: "monospace", fontSize: 11 }}>{step.time}</span>
                    <strong style={{ fontWeight: 500 }}>{step.title}</strong>
                  </div>
                  {step.detail ? (
                    <div style={{ marginTop: 4, paddingLeft: 15, opacity: 0.75, fontSize: 11.5 }}>
                      {step.detail}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: 8,
            padding: "12px 18px",
            borderTop: "1px solid rgba(255, 255, 255, 0.08)",
          }}
        >
          {onOpenSchedule ? (
            <button type="button" className="island-link-btn" onClick={onOpenSchedule}>
              查看个人日程
            </button>
          ) : null}
          <button type="button" className="island-hero-action" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
