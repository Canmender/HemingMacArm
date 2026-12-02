/**
 * 桌面 `shell-run.js` → `ShellBridge` 形状的适配器（SPEC §3.4.1 的 bridge 子域，D.412.5 起）。
 *
 * 为什么这层在 core 而不是评测目录：
 * - 它只做**形状折算**（桌面主进程的返回值 → 渲染层桥的契约），不含任何评测语义；
 * - CLI、评测 runner 都要「真跑桌面那份主进程实现」（工作目录落可写根内、超时真杀进程树、
 *   输出限长），如果两边各抄一份，迟早出现「评测里安全、CLI 里跑飞」的缝；
 * - core 只声明桌面模块的最小结构契约（`desktop` 由宿主注入），不 import 任何桌面文件，
 *   因此 Node 侧包不会把 Electron 依赖拖进来。
 */

/** 桌面模块 `runCommand` 的成功/失败形状（只约束本层用到的字段）。 */
export type DesktopRunResult =
  | {
      ok: true;
      exitCode: number;
      stdout: string;
      stderr: string;
      truncated: boolean;
      durationMs: number;
      cwd: string;
    }
  | { ok: false; code: string; error: string };

/** 桌面模块 `readJobOutput` 的形状。 */
export type DesktopJobOutputResult =
  | {
      ok: true;
      jobId: string;
      running: boolean;
      exitCode: number | null;
      stdout: string;
      stderr: string;
      truncated: boolean;
      droppedBytes: number;
    }
  | { ok: false; code: string; error: string };

/** 桌面 `shell-run.js` 暴露的最小面（宿主用 `createRequire` 载入后传进来）。 */
export interface DesktopShellModuleLike {
  runCommand: (
    params: { runId?: string; roots: readonly unknown[]; cwd?: string; command: string; timeoutMs?: number },
    spawnImpl?: unknown,
  ) => Promise<DesktopRunResult>;
  cancelRun: (runId: string) => { ok: boolean; error?: string };
  startBackground: (params: {
    runId?: string;
    roots: readonly unknown[];
    cwd?: string;
    command: string;
  }) => Promise<{ ok: true; jobId: string; pid?: number; cwd: string } | { ok: false; code: string; error: string }>;
  readJobOutput: (jobId: string, waitMs?: number) => Promise<DesktopJobOutputResult>;
  killJob: (
    jobId: string,
  ) => { ok: true; jobId: string; killed: boolean; alreadyFinished: boolean } | { ok: false; code: string; error: string };
  listJobs: () => Array<{
    id: string;
    command: string;
    cwd: string;
    running: boolean;
    exitCode: number | null;
    startedAt: number;
    finishedAt: number | null;
    bytes: number;
    dropped: number;
  }>;
}

/** 桥的失败码：与 web 侧 `ShellBridge` 的稳定码同一套。 */
export type ShellBridgeFailureCode = "unknown-job" | "untrusted-sender" | "io" | "no-roots" | "outside-roots" | "spawn-failed" | "invalid-command";

export interface ShellBridgeRunRequest {
  runId?: string;
  roots: readonly unknown[];
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface ShellBridgeJobOutputRequest {
  jobId: string;
  waitMs?: number;
}

/** 桌面端的作业错误码只有几种，这里归一成渲染层同一套稳定码。 */
export function shellJobFailureCode(code: string): ShellBridgeFailureCode {
  switch (code) {
    case "unknown-job":
    case "untrusted-sender":
    case "io":
    case "no-roots":
    case "outside-roots":
    case "spawn-failed":
    case "invalid-command":
      return code;
    case "path-escape":
    case "invalid-path":
      return "outside-roots";
    default:
      return "io";
  }
}

export interface ShellBridgeFromDesktopOptions {
  desktop: DesktopShellModuleLike;
  /** 缺省由桌面模块自己生成（`local-<ts>-<seq>`）；测试要断言取消时传固定值。 */
  runId?: () => string;
}

/**
 * 把桌面 `shell-run.js` 适配成 `ShellBridge`。
 *
 * 返回对象与 web `lib/shell/bridge.ts` 的 `ShellBridge` 结构一致（多方法可选，缺了对应工具就不挂），
 * 这里不 import web 类型：core 不能依赖渲染层，宿主按结构赋值即可。
 */
export function createShellBridgeFromDesktop(options: ShellBridgeFromDesktopOptions) {
  const { desktop } = options;
  let seq = 0;
  return {
    async run(request: ShellBridgeRunRequest) {
      const runId = request.runId || options.runId?.() || `local-${Date.now()}-${seq++}`;
      const result = await desktop.runCommand({
        runId,
        roots: request.roots,
        command: request.command,
        ...(request.cwd ? { cwd: request.cwd } : {}),
        ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}),
      });
      if (result.ok) {
        return {
          ok: true as const,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          truncated: result.truncated,
          durationMs: result.durationMs,
          cwd: result.cwd,
        };
      }
      return { ok: false as const, code: result.code as never, error: result.error };
    },
    async cancel(runId: string) {
      const result = desktop.cancelRun(runId);
      return result.ok ? { ok: true as const } : { ok: false as const, code: "unknown-run" as const, error: result.error };
    },
    // d.180：后台作业四件（起 / 读增量 / 列 / 停）。必须走桌面真实实现，
    // 否则「起得来、轮询得到、杀得掉」只有单测证明，用户真用起来才发现不行。
    async start(request: Omit<ShellBridgeRunRequest, "timeoutMs" | "runId">) {
      const result = await desktop.startBackground({
        runId: options.runId?.() || `local-job-${Date.now()}-${seq++}`,
        roots: request.roots,
        command: request.command,
        ...(request.cwd ? { cwd: request.cwd } : {}),
      });
      if (!result.ok) {
        return { ok: false as const, code: shellJobFailureCode(result.code), error: result.error };
      }
      return {
        ok: true as const,
        jobId: result.jobId,
        ...(typeof result.pid === "number" ? { pid: result.pid } : {}),
        cwd: result.cwd,
      };
    },
    async jobOutput(request: ShellBridgeJobOutputRequest) {
      const result = await desktop.readJobOutput(request.jobId, request.waitMs);
      if (!result.ok) {
        return { ok: false as const, code: shellJobFailureCode(result.code), error: result.error };
      }
      return {
        ok: true as const,
        jobId: result.jobId,
        running: result.running,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: result.truncated,
        droppedBytes: result.droppedBytes,
      };
    },
    async jobs() {
      // 与 web 侧 `ShellBridge.jobs` 的契约一致：成功包一层 `{ ok: true, jobs }`，
      // 而不是裸数组（`command_list` 按 `ok` 判断通道是否可用）。
      return {
        ok: true as const,
        jobs: desktop.listJobs().map((job) => ({
          id: job.id,
          command: job.command,
          cwd: job.cwd,
          running: job.running,
          exitCode: job.exitCode,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
          bytes: job.bytes,
          dropped: job.dropped,
        })),
      };
    },
    async jobKill(request: { jobId: string }) {
      const result = desktop.killJob(request.jobId);
      if (!result.ok) {
        return { ok: false as const, code: shellJobFailureCode(result.code), error: result.error };
      }
      return { ok: true as const, jobId: result.jobId, killed: result.killed, alreadyFinished: result.alreadyFinished };
    },
  };
}
