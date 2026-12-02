/**
 * Prompt / Schema 防漂移锁（P2 / 文档01 方向六）。
 *
 * KV Cache 的前提是「system 段逐字节稳定、工具 Schema 语义稳定」。
 * 这里给出与运行时无关的规范化与指纹函数：evals / bench 可在 CYPRESS 之外
 * 读同一份实现，比对时 system 要求字节一致，tools 只忽略键顺序。
 */
export interface PromptSnapshot {
  systemPrompt: string;
  toolsJson?: string;
}

export interface PinFile {
  version: 1;
  systemHash: string;
  toolsHash?: string;
  savedAt?: string;
}

/** 稳定序列化：键按字典序排列，数组保留顺序（Schema 中数组顺序有语义）。 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

/** FNV-1a（32 位，十六进制），与本地规则去重同源；足够做漂移检测，不用于安全签名。 */
export function hashSnapshotText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function fingerprintSnapshot(snapshot: PromptSnapshot): PinFile {
  return {
    version: 1,
    systemHash: hashSnapshotText(snapshot.systemPrompt),
    ...(snapshot.toolsJson === undefined
      ? {}
      : { toolsHash: hashSnapshotText(stableStringify(JSON.parse(snapshot.toolsJson) as unknown)) }),
  };
}

export interface PinDrift {
  field: "systemPrompt" | "toolsJson";
  expected: string;
  actual: string;
}

export function compareSnapshotPin(snapshot: PromptSnapshot, pin: PinFile): PinDrift[] {
  const actual = fingerprintSnapshot(snapshot);
  const drifts: PinDrift[] = [];
  if (actual.systemHash !== pin.systemHash) {
    drifts.push({ field: "systemPrompt", expected: pin.systemHash, actual: actual.systemHash });
  }
  if (pin.toolsHash && actual.toolsHash !== pin.toolsHash) {
    drifts.push({ field: "toolsJson", expected: pin.toolsHash, actual: actual.toolsHash ?? "" });
  }
  return drifts;
}
