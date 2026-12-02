/**
 * 浮窗里统一的失败文案：一句中文、说清下一步，不把英文异常抛给用户。
 *
 * `ApiError.status` 用来区分「登录失效 / 没权限 / 入口还没上」和网络断掉；
 * 其余情况退回调用方给的兜底短句。
 */
import { ApiError, getApiBase } from "../../../lib/api.js";

export function shortError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 401) return "登录状态失效了，重新登录后再试。";
    if (error.status === 403) return "这件事需要团队管理员权限。";
    if (error.status === 404) return "服务端还没有这个入口，稍后再试。";
    if (error.status === 429) return "操作太密了，等一会儿再试。";
    return fallback;
  }
  if (error instanceof TypeError) {
    const base = getApiBase();
    return base
      ? `连不上协同服务（${base}），请检查网络、代理/VPN 或服务端是否在线后再试。`
      : "连不上协同服务，检查网络后再试。";
  }
  return fallback;
}
