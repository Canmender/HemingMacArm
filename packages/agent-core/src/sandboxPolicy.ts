/**
 * 跨平台 OS 沙箱方案规划（文档01 方向二）。
 *
 * 本模块只做纯逻辑决策，不触碰 fs / path / 平台 API：
 * 平台与可用提供者由宿主探测后传入，这里负责选择方案、收窄权限并拒绝
 * 无法安全落地的请求——「沙箱不可用」永远返回失败，绝不静默放行。
 */
export type SandboxMode = "read-only" | "workspace-write" | "full-access";

export type SandboxProvider =
  | "windows-restricted-token"
  | "macos-sandbox-exec"
  | "linux-bwrap"
  | "linux-landlock";

export type SandboxEnforcement = "full" | "partial";

export interface SandboxPlan {
  mode: SandboxMode;
  provider: SandboxProvider;
  enforcement: SandboxEnforcement;
  readRoots: string[];
  writeRoots: string[];
  tempRoot?: string;
}

export type SandboxPlatform = "win32" | "darwin" | "linux";

export interface SandboxPlanOptions {
  platform: SandboxPlatform;
  mode: SandboxMode;
  /** 宿主实际探测到的可用提供者；空数组必须导致规划失败。 */
  providers: readonly SandboxProvider[];
  readRoots: string[];
  writeRoots: string[];
  tempRoot?: string;
}

export type SandboxPlanResult =
  | { ok: true; plan: SandboxPlan }
  | { ok: false; code: "SANDBOX_UNAVAILABLE" | "UNSUPPORTED_MODE"; reason: string };

/** 各平台的提供者首选项：Linux 优先 bwrap，退回 landlock。 */
const PROVIDER_PREFERENCE: Record<SandboxPlatform, readonly SandboxProvider[]> = {
  win32: ["windows-restricted-token"],
  darwin: ["macos-sandbox-exec"],
  linux: ["linux-bwrap", "linux-landlock"],
};

const MODE_LABELS: Record<SandboxMode, string> = {
  "read-only": "只读",
  "workspace-write": "工作区可写",
  "full-access": "完全访问",
};

/** 受保护路径：Git 钩子目录，以及 Heming 权限/钩子配置。 */
const PROTECTED_HOOKS = /(^|\/)\.git\/hooks(\/|$)/;
const PROTECTED_CONFIG = /(^|\/)\.heming\/(permissions|hooks)\.json(\/|$)/;

/**
 * 纯字符串路径归一化：反斜杠转正斜杠、去重分隔符、消解 . 与 ..、忽略大小写。
 * 不访问文件系统，因此不解析符号链接；只是给出比较用的规范形式。
 */
export function normalizePath(input: string): string {
  const slashed = input.replace(/\\/g, "/");
  const absolute = slashed.startsWith("/");
  const parts: string[] = [];
  for (const segment of slashed.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
      else if (!absolute) parts.push(segment); // 相对路径保留越界的 ..，不做静默放宽
      continue;
    }
    parts.push(segment);
  }
  return `${absolute ? "/" : ""}${parts.join("/")}`.toLowerCase();
}

/** candidate 是否落在 root 之内（含 root 自身），按路径段边界比较。 */
function isWithin(candidate: string, root: string): boolean {
  const child = normalizePath(candidate);
  const parent = normalizePath(root).replace(/\/+$/, "");
  // 根为 "/" 时任何绝对路径都在其中
  if (!parent) return child.startsWith("/") || /^[a-z]:\//.test(child);
  return child === parent || child.startsWith(`${parent}/`);
}

/** 绝对路径形态：正斜杠开头（含 UNC）或盘符开头。 */
function isAbsoluteLike(path: string): boolean {
  const slashed = path.replace(/\\/g, "/");
  return slashed.startsWith("/") || /^[a-z]:\//i.test(slashed);
}

export function planSandbox(options: SandboxPlanOptions): SandboxPlanResult {
  // mode 必须显式且合法；full-access 绝不作为缺省行为
  if (options.mode !== "read-only" && options.mode !== "workspace-write" && options.mode !== "full-access") {
    return { ok: false, code: "UNSUPPORTED_MODE", reason: "必须显式指定合法的沙箱模式" };
  }

  const preference = PROVIDER_PREFERENCE[options.platform];
  if (!preference) {
    return { ok: false, code: "SANDBOX_UNAVAILABLE", reason: `未知平台无法规划沙箱：${String(options.platform)}` };
  }
  const provider = preference.find((candidate) => options.providers.includes(candidate));
  if (!provider) {
    return {
      ok: false,
      code: "SANDBOX_UNAVAILABLE",
      reason: `平台 ${options.platform} 没有可用的沙箱提供者，拒绝在无沙箱状态下放行`,
    };
  }

  // read-only 强制清空写入根；其余模式原样保留，仅在比较时归一化
  let writeRoots = options.writeRoots;
  if (options.mode === "read-only") {
    writeRoots = [];
  } else if (options.mode === "workspace-write") {
    const outside = writeRoots.filter((root) => !options.readRoots.some((readRoot) => isWithin(root, readRoot)));
    if (outside.length > 0) {
      return {
        ok: false,
        code: "UNSUPPORTED_MODE",
        reason: `workspace-write 模式拒绝越权写入根：${outside.join(", ")}`,
      };
    }
  }

  const plan: SandboxPlan = {
    mode: options.mode,
    provider,
    // Windows 首期只能做到 partial 强制；其他平台为 full
    enforcement: options.platform === "win32" ? "partial" : "full",
    readRoots: options.readRoots,
    writeRoots,
    ...(options.tempRoot ? { tempRoot: options.tempRoot } : {}),
  };
  return { ok: true, plan };
}

/** .git/hooks/**、.heming/permissions.json、.heming/hooks.json 一律拒绝写入。 */
export function isProtectedPath(absPath: string): boolean {
  const normalized = normalizePath(absPath);
  return PROTECTED_HOOKS.test(normalized) || PROTECTED_CONFIG.test(normalized);
}

/** 写入路径分类：保护路径/根外 → deny，无法解析为绝对路径 → ask，根内 → allow。 */
export function classifyWritePath(path: string, readRoots: string[]): "allow" | "ask" | "deny" {
  if (isProtectedPath(path)) return "deny";
  if (!isAbsoluteLike(path)) return "ask";
  return readRoots.some((root) => isWithin(path, root)) ? "allow" : "deny";
}

/** 一句话中文描述，便于审批界面与日志展示。 */
export function describePlan(plan: SandboxPlan): string {
  const write = plan.mode === "read-only" ? "禁止写入" : `可写根 ${plan.writeRoots.length} 个`;
  const temp = plan.tempRoot ? `，临时目录 ${plan.tempRoot}` : "";
  return `${MODE_LABELS[plan.mode]}沙箱由 ${plan.provider} 提供，强制级别 ${plan.enforcement}，只读根 ${plan.readRoots.length} 个，${write}${temp}。`;
}
