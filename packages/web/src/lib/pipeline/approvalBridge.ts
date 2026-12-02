/**
 * agent-pipeline 审批协议 ↔ 本地 AgentServerRequest 的转换器（doc01 方向五）。
 *
 * 两边的审批长得不一样：Python 流水线给的是 `{call_id, tool, arguments, timeout_s}`，
 * 本地强类型协议要的是 `{type:"approval/request", requestId, name, arguments, seq}`。
 * 与其在 UI 里写两套确认卡，这里做纯转换——注意它只产出本地事件，绝不上行服务端。
 */
import type { AgentServerRequest, ThreadId, TurnId } from "@heming/shared";
import type { PipelineApproval } from "./client.js";

export interface ApprovalBridgeContext {
  threadId: ThreadId;
  turnId: TurnId;
  /** 单调序号；同一轮多条审批必须递增。 */
  startSeq?: number;
  createdAt?: string;
}

export interface ApprovalBridgeResult {
  request: AgentServerRequest;
  /** 审批通过后回填给流水线服务的 call_id。 */
  callId: string;
}

/** 流水线 arguments 可能是字符串也可能是对象；统一成协议要求的 JSON 字符串。 */
export function stringifyApprovalArguments(args: unknown): string {
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return "{}";
  }
}

export function createApprovalBridge(context: ApprovalBridgeContext): {
  toServerRequest: (approval: PipelineApproval, offset?: number) => ApprovalBridgeResult;
} {
  const base = context.startSeq ?? 0;
  return {
    toServerRequest(approval, offset = 0) {
      const callId = String(approval.call_id ?? "").trim();
      const name = String((approval as { tool?: unknown }).tool ?? "").trim();
      if (!callId || !name) {
        throw new Error("流水线审批缺少 call_id 或 tool，拒绝生成无效确认卡");
      }
      const seq = base + Math.max(0, offset);
      return {
        callId,
        request: {
          type: "approval/request",
          threadId: context.threadId,
          turnId: context.turnId,
          seq,
          ...(context.createdAt ? { createdAt: context.createdAt } : {}),
          requestId: `pipeline:${callId}`,
          name,
          arguments: stringifyApprovalArguments(approval.arguments),
          reason: `流水线请求批准（超时 ${Number(approval.timeout_s ?? 0) || 0} 秒）`,
        },
      };
    },
  };
}
