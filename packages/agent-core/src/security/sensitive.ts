/**
 * 敏感信息形状识别（G7 / SPEC §3.4.1：核心逻辑下沉到 `@heming/agent-core`）。
 *
 * 为什么要在 core 里：HITL 分类（`hitl/classify.ts`）与自我修改护栏
 * （`lib/selfEdit/guards.ts`）必须用**同一套正则**，否则迟早漂移成
 * 「一条通道能拦、另一条拦不住」。下沉后两边都从这里取，只有一份真源。
 *
 * 本文件刻意零依赖：没有 DOM、没有 localStorage、没有 zustand。
 *
 * 这些形状**永不落盘**——不是「怕被自己读到」，而是它们一旦进了技能/记忆/日志，
 * 就会跟着每一次模型调用被复制到别处，清不干净。
 */

/**
 * 敏感信息模式：密钥、口令、令牌、私钥。
 */
export const SENSITIVE_PATTERNS: RegExp[] = [
  /(sk-[A-Za-z0-9]{12,})/,
  /(ghp_[A-Za-z0-9]{20,})/,
  /(AKIA[0-9A-Z]{12,})/,
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----)/,
  // ★ 必须带 `i` 标志：`Bearer` 是 HTTP 认证头的标准写法（首字母大写），
  //   小写匹配漏掉的恰恰是**最常见的那种**。
  /(bearer\s+[A-Za-z0-9._-]{16,})/i,
  /((?:api[_ -]?key|token|secret|password|passwd|密码|口令|密钥)\s*[:=：]\s*\S{6,})/i,
  // 中文里密钥与取值之间常不用「:=」而用「是/为」。
  // 取值必须**以 ≥6 个 ASCII 字符（数字/字母/符号）开头**：
  // JS 的 `\S` 也匹配汉字，写 `\S{6,}` 会把「密码是重要的，别写进记忆」这种
  // 正常句子当成口令；而真正的口令/密钥一定是字母数字混合的。
  /(?:密码|口令|密钥|passwd|password)\s*(?:是|为|\bis\b|\bare\b)\s*(?=[A-Za-z0-9!@#$%^&*()_+\-=./?]{6,})/i,
];

/** 文本是否疑似含密钥/口令。多个字段时传数组，任一命中即整条拒绝。 */
export function containsSensitive(text: unknown): boolean {
  const raw = typeof text === "string" ? text : String(text ?? "");
  return SENSITIVE_PATTERNS.some((re) => re.test(raw));
}
