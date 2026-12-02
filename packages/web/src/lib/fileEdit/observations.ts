/**
 * P0-B Read-Before-Edit CAS（Compare-And-Swap）的观测账本。
 *
 * 为什么需要：模型「凭记忆」改一个它没读过的文件，或用几轮前的旧内容覆盖现在的
 * 磁盘，是最隐蔽的一类破坏——补丁格式全对、HITL 也放行，但用户没让改的部分没了。
 * 这里把**模型真正读到正文**这件事记成一次观测：
 * - `file_read` 成功读完 → 记录内容指纹；
 * - `file_write` / `file_edit` / `file_patch` 写盘前 → 比对当前内容指纹；
 * - 没有观测 → FS_NOT_OBSERVED；指纹变了 → FS_CONCURRENT_MODIFICATION。
 *
 * 注意：**只有 `file_read` 算观测**。写工具内部的「先读一眼」（判新建、对齐换行、
 * 干跑锚点）不算——否则「未读先改」的门禁会被工具自己伪造的观测绕过。
 *
 * 纯进程内状态，不落盘、不上行——符合「本地优先 / 服务端零明文」红线。
 */

import { compareKey } from "./paths.js";

/** 观测记录：只用内容指纹（桌面桥不返回 mtime，内容变化才是我们真正关心的）。 */
interface Observation {
  hash: string;
  at: number;
}

const observations = new Map<string, Observation>();

/** FNV-1a（字符串 UTF-16 码元），够快、够分散；不是安全哈希，只做「内容没变」判定。 */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  const s = typeof text === "string" ? text : String(text ?? "");
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** 统一的路径键：正斜杠 + 折叠 `.`/`..` + 大小写不敏感（Windows 盘符）。 */
function key(absPath: string): string {
  return compareKey(absPath);
}

/** 记录一次真实读取（内容来自完整的桥返回，不是被 file_read 切片后的正文）。 */
export function observeFile(absPath: string, content: string): void {
  observations.set(key(absPath), { hash: hashText(content), at: Date.now() });
}

/** 清掉一条观测（文件被删/改名时用）。 */
export function forgetFile(absPath: string): void {
  observations.delete(key(absPath));
}

/** 测试与会话重置用。 */
export function clearObservations(): void {
  observations.clear();
}

export type CasVerdict =
  | { ok: true }
  | { ok: false; code: "FS_NOT_OBSERVED" | "FS_CONCURRENT_MODIFICATION"; message: string };

/**
 * 写盘前的 CAS 判定。`currentContent` 是刚从磁盘读到的完整内容。
 *
 * 新文件（不存在）没有观测也允许写——那是创建，不是覆盖。
 */
export function checkBeforeWrite(
  absPath: string,
  currentContent: string | null,
): CasVerdict {
  if (currentContent === null) return { ok: true };
  const seen = observations.get(key(absPath));
  if (!seen) {
    return {
      ok: false,
      code: "FS_NOT_OBSERVED",
      message:
        `这个文件的当前内容没有被读过，不能改：${absPath}。` +
        "请先用 file_read 读到原文（要看哪一段就读哪一段），再按读到的内容重试；整份改动未写入任何文件。",
    };
  }
  const now = hashText(currentContent);
  if (now !== seen.hash) {
    return {
      ok: false,
      code: "FS_CONCURRENT_MODIFICATION",
      message:
        `这个文件在 ${new Date(seen.at).toISOString()} 被读过之后又变了：${absPath}。` +
        "为避免覆盖别人的改动，请先重新 file_read 当前内容，再基于新内容重试；整份改动未写入任何文件。",
    };
  }
  return { ok: true };
}
