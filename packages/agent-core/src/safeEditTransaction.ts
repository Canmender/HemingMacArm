/**
 * SafeEditTransaction：把「一轮里改了什么」收进一个可回滚的事务（G5 / SPEC §3.3.2）。
 *
 * 为什么要有它：文件工具（`file_*`）与命令工具（`run_command`）原本各走各的路径，
 * 命令产生的副作用（编译产物、格式化改动、脚本写入）完全落在 `worktree:diff` 之外，
 * 用户看到的「本轮改动」是残缺的。事务在**单轮第一次写文件或第一条命令之前**做一次
 * 懒隔离：Git 仓库里静默开一个窄工作树，之后所有文件读写与命令 `cwd` 都指向它，
 * 于是「合入 / 丢弃」能一并对命令副作用生效。
 *
 * 三条设计约束：
 * 1. **懒隔离**：只在真的要写/要跑命令时隔离。纯读会话不应该付出建工作树的代价。
 * 2. **诚实降级**：非 Git 仓库、detached HEAD、桌面桥不可用时**不假装隔离成功**——
 *    降级到 rewind checkpoint，并把 `degradedReason` 与执行过的命令如实记进 `summary()`，
 *    上层据此提示用户「本轮改动不能一次性回滚」。
 * 3. **零宿主依赖**：本模块只通过注入的 `deps` 说话（探测/创建/合入/丢弃都是回调），
 *    因此能放进 `@heming/agent-core` 被 Web 与 CLI 共用，也不碰任何 Electron/React API。
 *    信任域校验留在桌面主进程（`isTrustedSender`），这里绝不绕过。
 */

/** 事务状态机（SPEC §3.3.2）：`idle -> isolated (worktree | checkpoint) -> settled`。 */
export type SafeEditState = "idle" | "isolated" | "settled";

/** 隔离方式：窄工作树，或（降级）回溯检查点。 */
export type SafeEditIsolation = "worktree" | "checkpoint";

/** 收口结果：保留改动 / 丢掉改动。 */
export type SafeEditOutcome = "committed" | "rolled_back";

/** 最小化的根描述（与 Web 的 `FileRoot` 结构兼容，但不引入它的依赖）。 */
export interface SafeEditRoot {
  name: string;
  path: string;
  mode: "read" | "write";
}

/** `worktree:check` 的结构化返回（桌面端 `file-fs.js` 的同名通道）。 */
export interface SafeEditWorktreeProbe {
  ok: boolean;
  available?: boolean;
  code?: string;
  /** detached HEAD 下建工作树会丢失「当前分支」语义，因此不隔离。 */
  detached?: boolean;
  message?: string;
}

/** `worktree:create` 的结构化返回。 */
export interface SafeEditWorktreeCreated {
  ok: boolean;
  id?: string;
  path?: string;
  branch?: string;
  code?: string;
  message?: string;
}

/** 合入/丢弃的结构化返回。 */
export interface SafeEditWorktreeSettled {
  ok: boolean;
  merged?: boolean;
  cleaned?: boolean;
  code?: string;
  message?: string;
}

/** 隔离失败原因（写进 summary，供 UI 提示）。 */
export type SafeEditDegradedReason =
  | "not-a-git-repository"
  | "detached-head"
  | "worktree-unavailable"
  | "worktree-create-failed"
  | "no-write-root"
  | "bridge-missing";

export interface SafeEditTransactionDeps {
  /** 当前可写的根（首个 `mode === "write"` 的根作为隔离对象）。传入函数以便根可变。 */
  roots: () => SafeEditRoot[];
  /** 探测：是否能开窄工作树（对应 `worktree:check`）。 */
  checkWorktree: (input: { roots: SafeEditRoot[]; writeRoot: string }) => Promise<SafeEditWorktreeProbe>;
  /** 创建窄工作树（对应 `worktree:create`）。 */
  createWorktree: (input: { roots: SafeEditRoot[]; writeRoot: string }) => Promise<SafeEditWorktreeCreated>;
  /** 合入窄工作树（对应 `worktree:merge`）。降级隔离时不需要。 */
  mergeWorktree?: (input: { id: string }) => Promise<SafeEditWorktreeSettled>;
  /** 丢弃窄工作树（对应 `worktree:discard`）。降级隔离时不需要。 */
  discardWorktree?: (input: { id: string }) => Promise<SafeEditWorktreeSettled>;
  /** 非 Git 降级：打一个 rewind 检查点（可选；没有也能降级，只是少一层保护）。 */
  beginCheckpoint?: () => Promise<void> | void;
  /** 隔离成功后回调（UI 可据此提示「本轮改动在沙箱里」）。 */
  onIsolated?: (info: { isolation: SafeEditIsolation; worktreePath?: string; branch?: string }) => void;
  /** 降级回调（UI 应提示「本轮改动不能整体回滚」）。 */
  onDegraded?: (info: { reason: SafeEditDegradedReason; message: string }) => void;
}

/** `ensureIsolated` 的结果。 */
export type SafeEditIsolationResult =
  | { ok: true; isolation: SafeEditIsolation; worktreePath?: string; branch?: string; degradedReason?: undefined }
  | { ok: false; code: SafeEditDegradedReason; message: string };

/** `settle` 的结果。 */
export type SafeEditSettleResult =
  | { ok: true; outcome: SafeEditOutcome; skipped: true; message: string }
  | { ok: true; outcome: SafeEditOutcome; skipped: false; isolation: SafeEditIsolation; merged?: boolean; cleaned?: boolean }
  | { ok: false; outcome: SafeEditOutcome; code: string; message: string };

/** 单次事务最多记多少条命令/文件（防止长会话无限涨）。 */
export const MAX_SAFE_EDIT_COMMANDS = 200;
export const MAX_SAFE_EDIT_FILES = 500;

/** 事务摘要（`summary()`；给 UI/日志用，不含大对象）。 */
export interface SafeEditSummary {
  state: SafeEditState;
  isolation: SafeEditIsolation | null;
  worktreeId?: string;
  worktreePath?: string;
  branch?: string;
  writeRoot?: string;
  degradedReason?: SafeEditDegradedReason;
  degradedMessage?: string;
  commands: string[];
  files: string[];
  outcome?: SafeEditOutcome;
  /** 隔离是否真的覆盖了命令副作用（worktree 才是 true）。 */
  commandsIsolated: boolean;
}

/** 把绝对路径规整成「反斜杠 → 正斜杠、去尾斜杠」，只用于前缀比较。 */
function normalizePath(input: string): string {
  const slashed = input.replace(/\\/g, "/");
  const trimmed = slashed.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/** `child` 是否等于 `parent` 或在其内部（纯字符串前缀判断，大小写不敏感以适配 Windows）。 */
function isInside(parent: string, child: string): boolean {
  const root = normalizePath(parent).toLowerCase();
  const target = normalizePath(child).toLowerCase();
  if (target === root) return true;
  return target.startsWith(root.endsWith("/") ? root : `${root}/`);
}

/** 把根内路径映射到工作树内路径；根外路径原样返回（绝不越权改写）。 */
function remap(rootPath: string, worktreePath: string, target: string): string {
  if (!isInside(rootPath, target)) return target;
  const root = normalizePath(rootPath);
  const targetNorm = normalizePath(target);
  const base = normalizePath(worktreePath);
  // 用工作树路径自己的分隔符风格拼回去：Windows 上交给主进程的得是反斜杠路径。
  const separator = worktreePath.includes("\\") ? "\\" : "/";
  const joined = targetNorm.length === root.length ? base : `${base}${targetNorm.slice(root.length)}`;
  return joined.replace(/\//g, separator);
}

/**
 * 单轮安全编辑事务。一次 `attempt()`（一轮对话）一个实例；`ensureIsolated` 幂等，
 * 失败也不会卡住后续调用（后续调用继续走降级路径）。
 */
export class SafeEditTransaction {
  private readonly deps: SafeEditTransactionDeps;
  private currentState: SafeEditState = "idle";
  private currentIsolation: SafeEditIsolation | null = null;
  private worktreeId: string | undefined;
  private worktreePath: string | undefined;
  private branch: string | undefined;
  private writeRoot: string | undefined;
  private degradedReason: SafeEditDegradedReason | undefined;
  private degradedMessage: string | undefined;
  private outcome: SafeEditOutcome | undefined;
  private readonly commands: string[] = [];
  private readonly files: string[] = [];
  private isolationPromise: Promise<SafeEditIsolationResult> | null = null;

  constructor(deps: SafeEditTransactionDeps) {
    this.deps = deps;
  }

  get state(): SafeEditState {
    return this.currentState;
  }

  get isolation(): SafeEditIsolation | null {
    return this.currentIsolation;
  }

  /** 隔离后的工作树绝对路径（未隔离/降级时为空）。 */
  get isolatedPath(): string | undefined {
    return this.worktreePath;
  }

  /**
   * 懒隔离（幂等）：第一次写文件或第一条命令之前调用。
   *
   * 顺序：找可写根 → `worktree:check` → 非 Git/detached 降级 → `worktree:create` →
   * 失败降级。**任何一步失败都返回 `{ok:false}` 而不是抛异常**：工具调用方据此继续
   * 走「降级 + 记账」路径，不能因为隔离没成就让用户的写入失败。
   */
  async ensureIsolated(): Promise<SafeEditIsolationResult> {
    if (this.isolationPromise) return this.isolationPromise;
    if (this.currentState === "settled") {
      return { ok: false, code: "worktree-unavailable", message: "本轮事务已经收口，不能再隔离" };
    }
    this.isolationPromise = this.isolateOnce();
    return this.isolationPromise;
  }

  private async isolateOnce(): Promise<SafeEditIsolationResult> {
    let roots: SafeEditRoot[];
    try {
      roots = this.deps.roots();
    } catch {
      return this.degrade("bridge-missing", "拿不到工作区根：桌面桥不可用");
    }
    const writeRoot = roots.find((root) => root.mode === "write");
    if (!writeRoot) {
      return this.degrade("no-write-root", "没有可写根，本轮不建隔离");
    }
    this.writeRoot = writeRoot.path;

    let probe: SafeEditWorktreeProbe;
    try {
      probe = await this.deps.checkWorktree({ roots, writeRoot: writeRoot.path });
    } catch (error) {
      return this.degrade("worktree-unavailable", `探测工作树能力失败：${describeError(error)}`);
    }
    if (!probe.ok) {
      return this.degrade(
        probe.code === "not-a-git-repository" ? "not-a-git-repository" : "worktree-unavailable",
        probe.message || probe.code || "工作树能力不可用",
      );
    }
    if (probe.detached) {
      return this.degrade("detached-head", "当前是 detached HEAD，建工作树会丢失分支语义");
    }
    if (!probe.available) {
      return this.degrade(
        probe.code === "not-a-git-repository" ? "not-a-git-repository" : "worktree-unavailable",
        probe.message || "当前工作区不是 Git 仓库",
      );
    }

    let created: SafeEditWorktreeCreated;
    try {
      created = await this.deps.createWorktree({ roots, writeRoot: writeRoot.path });
    } catch (error) {
      return this.degrade("worktree-create-failed", `创建窄工作树失败：${describeError(error)}`);
    }
    if (!created.ok || !created.path) {
      return this.degrade(
        "worktree-create-failed",
        created.message || created.code || "创建窄工作树失败",
      );
    }

    this.currentState = "isolated";
    this.currentIsolation = "worktree";
    this.worktreeId = created.id;
    this.worktreePath = created.path;
    this.branch = created.branch;
    this.deps.onIsolated?.({ isolation: "worktree", worktreePath: created.path, branch: created.branch });
    return { ok: true, isolation: "worktree", worktreePath: created.path, branch: created.branch };
  }

  /** 降级到回溯检查点，并记录原因（绝不假装隔离成功）。 */
  private async degrade(reason: SafeEditDegradedReason, message: string): Promise<SafeEditIsolationResult> {
    this.currentState = "isolated";
    this.currentIsolation = "checkpoint";
    this.degradedReason = reason;
    this.degradedMessage = message;
    try {
      await this.deps.beginCheckpoint?.();
    } catch {
      // 检查点只是降级路径的补充保护：打不上不能反过来阻断编辑。
    }
    this.deps.onDegraded?.({ reason, message });
    return { ok: false, code: reason, message };
  }

  /**
   * 统一 `cwd`：已隔离到工作树时，把工作树内路径映射为工作树内的同一位置。
   *
   * 只映射**落在可写根内**的路径；根外路径原样返回——调用方（`run_command`）
   * 自己已经有根内校验，这里绝不扩大它的权限。
   */
  effectiveCwd(cwdAbs: string): string {
    if (this.currentIsolation !== "worktree" || !this.worktreePath || !this.writeRoot) return cwdAbs;
    return remap(this.writeRoot, this.worktreePath, cwdAbs);
  }

  /** 同 `effectiveCwd`，语义化给文件工具用。 */
  effectivePath(targetPath: string): string {
    return this.effectiveCwd(targetPath);
  }

  /** 记录一条将要执行（或已执行）的命令；降级时它是「本轮不能整体回滚」的证据。 */
  recordCommand(command: string): void {
    const text = typeof command === "string" ? command.trim() : "";
    if (!text) return;
    if (this.commands.includes(text)) return;
    if (this.commands.length >= MAX_SAFE_EDIT_COMMANDS) this.commands.shift();
    this.commands.push(text);
  }

  /** 记录一次文件改动（根内相对路径或绝对路径都接受，按原样去重保存）。 */
  recordFile(file: string): void {
    const text = typeof file === "string" ? file.trim() : "";
    if (!text) return;
    if (this.files.includes(text)) return;
    if (this.files.length >= MAX_SAFE_EDIT_FILES) this.files.shift();
    this.files.push(text);
  }

  /**
   * 收口：`committed` 合入改动，`rolled_back` 丢弃改动。
   *
   * 幂等：重复调用返回 `skipped`，绝不会对同一工作树做第二次合入/丢弃。
   * 未隔离过（纯读轮次）也直接返回 `skipped`，不产生任何 git 动作。
   */
  async settle(outcome: SafeEditOutcome): Promise<SafeEditSettleResult> {
    if (this.outcome) {
      return {
        ok: true,
        outcome: this.outcome,
        skipped: true,
        message: `本轮事务已经收口（${this.outcome}），忽略重复的 ${outcome}`,
      };
    }
    if (this.currentState === "idle" || !this.currentIsolation) {
      this.currentState = "settled";
      this.outcome = outcome;
      return { ok: true, outcome, skipped: true, message: "本轮没有发生写入，无需收口" };
    }

    const isolation = this.currentIsolation;
    if (isolation === "checkpoint") {
      // 降级路径没有工作树可合入；检查点由 rewind 层自己管，这里只把状态落定。
      this.currentState = "settled";
      this.outcome = outcome;
      return { ok: true, outcome, skipped: false, isolation };
    }

    const id = this.worktreeId;
    if (!id) {
      this.currentState = "settled";
      this.outcome = outcome;
      return { ok: false, outcome, code: "worktree-missing", message: "工作树会话 id 丢失，无法收口" };
    }
    const settleFn = outcome === "committed" ? this.deps.mergeWorktree : this.deps.discardWorktree;
    if (!settleFn) {
      return {
        ok: false,
        outcome,
        code: "bridge-missing",
        message: `桌面桥没有提供 ${outcome === "committed" ? "mergeWorktree" : "discardWorktree"}，不能收口`,
      };
    }
    let result: SafeEditWorktreeSettled;
    try {
      result = await settleFn({ id });
    } catch (error) {
      return { ok: false, outcome, code: "settle-failed", message: `收口失败：${describeError(error)}` };
    }
    if (!result.ok) {
      // 收口失败**不**把状态改成 settled：工作树还在，用户可以重试合入或手动丢弃。
      return { ok: false, outcome, code: result.code || "settle-failed", message: result.message || "收口失败" };
    }
    this.currentState = "settled";
    this.outcome = outcome;
    return {
      ok: true,
      outcome,
      skipped: false,
      isolation,
      merged: result.merged,
      cleaned: result.cleaned,
    };
  }

  /** 只读摘要：UI/日志据此说明本轮改动去了哪里、能不能整体回滚。 */
  summary(): SafeEditSummary {
    return {
      state: this.currentState,
      isolation: this.currentIsolation,
      ...(this.worktreeId ? { worktreeId: this.worktreeId } : {}),
      ...(this.worktreePath ? { worktreePath: this.worktreePath } : {}),
      ...(this.branch ? { branch: this.branch } : {}),
      ...(this.writeRoot ? { writeRoot: this.writeRoot } : {}),
      ...(this.degradedReason ? { degradedReason: this.degradedReason } : {}),
      ...(this.degradedMessage ? { degradedMessage: this.degradedMessage } : {}),
      commands: [...this.commands],
      files: [...this.files],
      ...(this.outcome ? { outcome: this.outcome } : {}),
      commandsIsolated: this.currentIsolation === "worktree",
    };
  }
}

/** 把未知错误压成一句人话（不泄露堆栈）。 */
function describeError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return "未知错误";
}

/** 便捷构造（与 `new SafeEditTransaction(deps)` 等价）。 */
export function createSafeEditTransaction(deps: SafeEditTransactionDeps): SafeEditTransaction {
  return new SafeEditTransaction(deps);
}
