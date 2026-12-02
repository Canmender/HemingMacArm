/**
 * 动态局部 AGENTS.md 发现（P1 / 文档01 方向三）。
 *
 * 顶层 AGENTS.md 由 `projectRules.ts` 在系统提示词里静态注入；本模块只处理
 * **执行中**：模型读了子目录里的文件后，沿路径向上找到尚未加载的局部约定，
 * 去重后作为 `<heming-context-update>` 的一段交给下一轮。
 *
 * 边界：只访问已授权根内；只认两个固定文件名；读失败静默；单文件/总量封顶。
 */
import type { FileFsBridge } from "../fileEdit/bridge.js";
import { compareKey, isInsideRoot, resolveInsideRoot, toPosixPath } from "../fileEdit/paths.js";
import type { FileRoot } from "../fileEdit/paths.js";
import { normalizeRuleText } from "./projectRules.js";

export const LOCAL_RULE_FILES = ["AGENTS.md", "AGENTS.override.md"] as const;
export const MAX_LOCAL_RULES = 4;
export const MAX_LOCAL_RULE_CHARS = 2000;
export const MAX_LOCAL_RULES_TOTAL_CHARS = 5000;
export const LOCAL_RULES_HEADING = "## 局部约定（执行中遇到）";

export interface LocalRuleFile {
  rel: string;
  text: string;
  hash: string;
}

export interface LocalRuleSection {
  files: LocalRuleFile[];
  section: string;
}

export interface LocalRuleDiscoveryOptions {
  bridge: FileFsBridge | null;
  roots: readonly FileRoot[];
  /** 会话开始时已注入的静态约定文本（用于去重，不重复注入）。 */
  knownTexts?: readonly string[];
}

export interface LocalRuleDiscovery {
  observe(paths: readonly string[]): Promise<LocalRuleSection>;
  reset(): void;
}

/** FNV-1a，与 CAS 的 hashText 同思路：只做去重指纹，不用于安全校验。 */
function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function parentDirs(absPosix: string): string[] {
  const parts = absPosix.split("/");
  if (parts.length && parts[parts.length - 1] === "") parts.pop();
  parts.pop(); // 去掉文件名本身
  const dirs: string[] = [];
  while (parts.length > 1) {
    dirs.push(parts.join("/"));
    parts.pop();
  }
  return dirs;
}

export function createLocalRuleDiscovery(options: LocalRuleDiscoveryOptions): LocalRuleDiscovery {
  const seen = new Set<string>();
  for (const text of options.knownTexts ?? []) seen.add(hashText(normalizeRuleText(text)));

  return {
    reset() {
      seen.clear();
    },
    async observe(paths) {
      const empty: LocalRuleSection = { files: [], section: "" };
      const { bridge } = options;
      if (!bridge || options.roots.length === 0 || paths.length === 0) return empty;
      const found: LocalRuleFile[] = [];
      const candidates = new Set<string>();
      for (const raw of paths) {
        const abs = toPosixPath(raw);
        if (!abs) continue;
        const owner = options.roots.find((root) => isInsideRoot(toPosixPath(root.path), abs));
        if (!owner) continue;
        for (const dir of parentDirs(abs)) {
          for (const name of LOCAL_RULE_FILES) candidates.add(`${dir}/${name}`);
        }
      }
      // 目录近的优先：先按路径深度倒序，保证子目录约定压过上层约定。
      const ordered = [...candidates].sort((a, b) => b.split("/").length - a.split("/").length);
      let used = 0;
      for (const abs of ordered) {
        if (found.length >= MAX_LOCAL_RULES) break;
        const root = options.roots.find((r) => isInsideRoot(toPosixPath(r.path), abs));
        if (!root) continue;
        const safe = resolveInsideRoot(root.path, abs.replace(toPosixPath(root.path).replace(/\/+$/, "") + "/", ""));
        if (!safe) continue;
        let raw: string | null = null;
        try {
          const res = await bridge.read({ roots: [...options.roots], path: safe });
          if (res.ok && typeof res.content === "string") raw = res.content;
        } catch {
          continue;
        }
        if (raw === null) continue;
        const text = normalizeRuleText(raw);
        if (!text) continue;
        const hash = hashText(text);
        if (seen.has(hash)) continue;
        seen.add(hash);
        const clipped = text.length > MAX_LOCAL_RULE_CHARS ? text.slice(0, MAX_LOCAL_RULE_CHARS).trimEnd() : text;
        if (used + clipped.length > MAX_LOCAL_RULES_TOTAL_CHARS) break;
        used += clipped.length;
        found.push({ rel: safe, text: clipped, hash });
      }
      if (found.length === 0) return empty;
      const lines = [LOCAL_RULES_HEADING, "", "执行中经过的子目录里发现了这些局部约定，先照着做；与用户要求冲突时以用户为准。"];
      for (const file of found) {
        lines.push("", `### ${file.rel}`, "", file.text);
      }
      return { files: found, section: lines.join("\n") };
    },
  };
}
