import type { IslandModelAlertReason } from "./types.js";

/**
 * 模型侧中断的分类（P1）。
 *
 * 上游错误的原文五花八门：供应商直译的 HTTP 429、网关自己的「额度用尽」、
 * 路由层「没有可用模型」。岛不该照抄报文——它只回答一个问题：「我现在能不能继续」。
 * 所以这里把原文归成三档，文案由 `labels.ts` 负责，分类只做一次、可单测。
 */
const RATE_LIMIT = /429|rate[_\s-]?limit|too\s+many\s+requests|频繁|限流|请求过快/i;
const QUOTA = /额度|余额|配额|quota|insufficient|billing|欠费|用尽|exhausted/i;
const ROUTE = /路由|route|no\s+available|无可用|全部失败|provider.*(fail|error)|模型不可用/i;

/** 把一条上游错误原文归类；不是「模型侧中断」时返回 null（普通失败不该上岛）。 */
export function classifyModelAlertReason(message: string | null | undefined): IslandModelAlertReason | null {
  if (typeof message !== "string" || message.trim() === "") return null;
  if (RATE_LIMIT.test(message)) return "rate_limit";
  if (QUOTA.test(message)) return "quota_exhausted";
  if (ROUTE.test(message)) return "route_failed";
  return null;
}
