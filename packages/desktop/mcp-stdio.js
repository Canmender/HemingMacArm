"use strict";

/**
 * MCP stdio 传输桥（仅桌面端）：主进程拉起 MCP 服务子进程，用换行分隔的 JSON-RPC
 * 在 stdin/stdout 上通信。
 *
 * 为什么放主进程：渲染进程（sandbox）没有 child_process 权限；而且 MCP 服务是
 * 本机长期进程，生命周期应当跟窗口/应用走，不能随页面刷新泄漏。
 *
 * 安全约束：
 * - 只在桌面壳里可用（preload 暴露的通道）；
 * - 命令与参数由用户显式填写，落库前经过校验；这里再做一次类型/长度校验；
 * - 不使用 shell 拼接参数（shell:false）。
//   ★ 不要按旧注释的「Windows 下 .cmd 由调用方写成 npx.cmd」去做——实测那样会 EINVAL：
//     Node ≥18.20.2（CVE-2024-27980）对 shell:false 的 .cmd/.bat 直接拒绝执行。
//     正确做法是由 main.js 注入 local-runtime.js 的 planStdioSpawn，把 `npx` 翻译成
//     `node <npm>/bin/npx-cli.js`；解析（resolveExecutable）与「能否执行」是两件事，
//     不要在这里顺手开 shell。
 * - 子进程 stderr 只记录不解析（MCP 规范里 stdout 只放 JSON-RPC）。
 */

const fs = require("node:fs");
const path = require("node:path");
const { bundledEnv, resolveMcpCommand } = require("./bundled-runtime");
const { DEFAULT_GRACE_MS, teardownChild } = require("./child-kill");

/**
 * 连续多少次请求超时就回收这个 MCP 子进程。
 *
 * 合规实现超时前会回错误（或至少回 `notifications/cancelled` 的确认），
 * 连着几次一条消息都不回，基本等于这个进程的主循环已经卡死/假活：
 * 再留着它，之后每次工具调用都要白等一个完整超时。回收掉，下次调用重新拉起。
 */
const RECYCLE_AFTER_TIMEOUTS = 3;

/** 单条消息编码：MCP stdio 用换行分隔的 JSON-RPC。 */
function encodeMessage(obj) {
  return JSON.stringify(obj) + "\n";
}

/**
 * 从缓冲区里切出完整消息（纯函数，便于单测）：
 * 返回 `messages`（按行解析成功的 JSON）与 `rest`（最后一段不完整内容）。
 */
function extractMessages(buffer) {
  const parts = String(buffer).split("\n");
  const rest = parts.pop() ?? "";
  const messages = [];
  for (const line of parts) {
    const text = line.trim();
    if (!text) continue;
    try {
      messages.push(JSON.parse(text));
    } catch {
      // 非 JSON 行（服务端误写日志到 stdout）忽略，不影响后续消息
    }
  }
  return { messages, rest };
}

/** 命令合法性：非空、长度受限、不含换行（防止注入多行命令）。 */
function isValidCommand(command) {
  return typeof command === "string" && command.trim().length > 0 && command.length <= 512 && !/[\r\n]/.test(command);
}

function isValidArgs(args) {
  return (
    args === undefined ||
    (Array.isArray(args) && args.length <= 64 && args.every((a) => typeof a === "string" && a.length <= 1024))
  );
}

/** 单次请求超时的下限/上限（毫秒）。 */
const TIMEOUT_MIN_MS = 2_000;
const TIMEOUT_MAX_MS = 600_000;

/**
 * 解析单次请求超时：服务配置里写了就用（夹到 [2s, 600s]），否则用桥的缺省值。
 *
 * 为什么可配：`tools/call` 有的很快（读剪贴板），有的要几分钟（拉页面、跑构建）。
 * 写死 30s 会把后者当失败；写死 10 分钟又让「卡死」看起来像「一切正常」。
 */
function clampTimeout(requested, fallback) {
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) return fallback;
  return Math.min(TIMEOUT_MAX_MS, Math.max(TIMEOUT_MIN_MS, Math.round(requested)));
}

/**
 * 补全子进程的 PATH。
 *
 * 为什么需要：GUI 方式启动的 Electron 继承的是**启动时**的 PATH，
 * 而用户后装的工具（uv/uvx、npx 常在 D 盘或用户目录）往往不在其中。
 * 结果是 spawn 报 ENOENT，界面上只显示「连不上」，看不出是 PATH 问题。
 *
 * 这里把几个常见安装位置补进去（已存在的不重复加）：
 * - PATH 里已有的一切（不动）
 * - Python 的 Scripts 目录（uv/uvx/pipx 都装在这，版本化目录名也不同）
 * - node 的全局 bin 与 npm 全局前缀（npx）
 * - 用户的 .local\bin、.cargo\bin、.deno\bin（各类工具链默认位置）
 *
 * 只影响子进程的查找路径，不修改系统环境变量，也不放宽任何命令校验。
 */
function buildChildEnv(base) {
  if (process.platform === "darwin") {
    return require("./platform/darwin/shell-env").buildChildEnv({
      env: base,
      loginPath: base.HEMING_LOGIN_PATH || "",
      home: base.HOME || "",
      pathImpl: path,
    });
  }
  const pathKey =
    Object.keys(base).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const current = (base[pathKey] ?? "").split(path.delimiter).filter(Boolean);
  const seen = new Set(current.map((p) => p.toLowerCase()));

  const home = base.USERPROFILE || base.HOME || "";
  const appData = base.APPDATA || "";
  const extras = [];

  // 版本化的 Python 安装目录：D:\Python314\Scripts、C:\Users\x\AppData\Local\Programs\Python\Python314\Scripts
  const driveRoot = process.env.SystemDrive || "C:";
  if (process.env.SystemRoot) {
    for (let minor = 30; minor >= 8; minor--) {
      extras.push(`${process.env.SystemRoot}\\Python${minor}\\Scripts`);
    }
  }
  extras.push(`${driveRoot}\\Python314\\Scripts`);
  extras.push(`${driveRoot}\\Python313\\Scripts`);
  extras.push(`${driveRoot}\\Python312\\Scripts`);
  if (appData) {
    for (const minor of [14, 13, 12, 11, 10]) {
      extras.push(
        `${appData}\\Local\\Programs\\Python\\Python${minor}\\Scripts`,
        `${appData}\\Local\\Programs\\Python\\Python${minor}\\Scripts`,
      );
    }
  }
  if (appData) {
    extras.push(`${appData}\\npm`, `${appData}\\npm\\node_modules\\.bin`);
  }
  if (home) {
    extras.push(
      `${home}\\.local\\bin`,
      `${home}\\.cargo\\bin`,
      `${home}\\.deno\\bin`,
      `${home}\\AppData\\Roaming\\npm`,
      `${home}\\scoop\\shims`,
    );
  }
  if (process.env.ProgramFiles) extras.push(`${process.env.ProgramFiles}\\nodejs`);
  if (process.env["ProgramFiles(x86)"]) {
    extras.push(`${process.env["ProgramFiles(x86)"]}\\nodejs`);
  }

  const additions = extras.filter((p) => {
    if (!p || seen.has(p.toLowerCase())) return false;
    seen.add(p.toLowerCase());
    // 目录不存在就别塞进去：留着无效路径只会让 PATH 变长、排查变难
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  return additions.length ? { ...base, [pathKey]: [...current, ...additions].join(path.delimiter) } : base;
}

/**
 * 按 PATHEXT 的顺序解析可执行文件名：依次试 `.exe` → `.cmd` → `.bat` → **原名（兜底）**。
 *
 * ★ **原名必须放最后**（实测数据）：`npx`（无扩展名）是 **2073 字节的 shell 脚本**，
 * Windows 根本跑不了；真正的 `npx.cmd` 只有 538 字节。
 * 若按「原名优先」，找到的会是那个跑不了的脚本，然后报一个莫名其妙的错。
 * 所以顺序是：能被 Windows 执行的形态优先，原名只作最后兜底（Linux 上原名本身就是可执行文件）。
 *
 * 存在的理由（实测，Node v22.22.2，`shell:false`）：
 * ```
 * spawn("npx")     → ENOENT   （PATH 里没有无扩展名的可执行文件）
 * spawn("npx.cmd") → EINVAL   （Node ≥18.20.2 对 .cmd/.bat 直接拒绝执行，CVE-2024-27980 加固）
 * spawn("uvx")     → OK       （uvx 是 .exe，Node 自己补 PATHEXT）
 * spawn("uvx.exe") → OK
 * ```
 * 也就是说 `npx` 这种**真身是 .cmd 批处理**的命令，在 Windows 上必须先找到真实的
 * `npx.cmd` 才能谈得上怎么执行。
 *
 * ★ 本函数**只负责「找到正确的文件名」，不负责「能不能执行」**——
 * 解析出 `.cmd` 之后能否 spawn 是调用方与运行平台的事。
 * 把这两件事耦合在一起，后人手一滑就会把 `shell:true` 打开，
 * 而 Registry 装的是任意第三方包，开 shell 等于打开命令注入面。
 *
 * @param {string} cmd 逻辑命令名，如 `npx` / `uvx`
 * @param {string[]} pathEntries PATH 的各段
 * @param {(p: string) => boolean} [existsFn] 可注入的存在性判断（测试用）
 * @returns {string|null} 实际可执行文件名；找不到返回 null
 */
function resolveExecutable(cmd, pathEntries, existsFn) {
  const full = resolveExecutablePath(cmd, pathEntries, existsFn);
  return full ? path.basename(full) : null;
}

/**
 * 同上，但返回**绝对路径**。
 *
 * 为什么还要多这一个：Windows 上 libuv 查找可执行文件用的是**父进程**的 PATH
 * （`options.env` 里补的那些目录不参与搜索）。`buildChildEnv` 补全的 PATH 只影响
 * 子进程内部再调用工具时能不能找到，对我们自己 spawn 的那一条命令没用。
 * 所以「按补全后的 PATH 找到了」这件事必须落成绝对路径才算数——
 * 见 local-runtime.js 的 planStdioSpawn。
 */
function resolveExecutablePath(cmd, pathEntries, existsFn) {
  const exists = existsFn || ((p) => fs.existsSync(p));
  if (!cmd || typeof cmd !== "string") return null;
  // 顺序固定：.exe → .cmd → .bat → 原名（★ 原名放最后，见上方说明）
  const candidates =
    process.platform === "darwin" ? [cmd] : [`${cmd}.exe`, `${cmd}.cmd`, `${cmd}.bat`, cmd];
  for (const dir of pathEntries) {
    if (!dir) continue;
    for (const name of candidates) {
      const full = path.join(dir, name);
      try {
        if (exists(full)) return full;
      } catch {
        /* 单个路径探测失败就跳过，不影响其它目录 */
      }
    }
  }
  return null;
}

/**
 * 创建桥实例。`spawn` 可注入（测试里用假的子进程）。
 *
 * @param {object} deps
 * @param {(cmd: string, args: string[], opts: object) => any} deps.spawn
 * @param {number} [deps.timeoutMs] 单次请求超时
 * @param {() => number} [deps.now] 注入时钟（测试用）
 * @param {(...args: any[]) => void} [deps.log]
 * @param {(plan: {command:string, args:string[], env:object}) => {command?:string, args?:string[]}} [deps.planSpawn]
 *   把逻辑命令（`npx`/`uvx`）翻译成本机真正能执行的形态。★ 由 main.js 注入
 *   `local-runtime.planStdioSpawn` 而不是在这里直接 require —— 那边依赖本文件的
 *   `resolveExecutable`，互相 require 会成循环。
 * @param {boolean} [deps.isWindows] 注入平台（决定 spawn 是否 detached、走哪条杀进程分支）
 * @param {(child: any, deps: object) => Promise<{exited:boolean, via:string}>} [deps.teardown]
 *   子进程回收实现，缺省见 child-kill.teardownChild
 */
function createStdioBridge({
  spawn,
  timeoutMs = 30_000,
  now = () => Date.now(),
  log = () => {},
  planSpawn = null,
  isWindows = process.platform === "win32",
  teardown = teardownChild,
}) {
  /** serverId → { child, buffer, nextId, pending } */
  const servers = new Map();
  /** 进行中的回收：disposeAll 必须等完，stop 不等。 */
  const teardowns = new Set();

  const rejectAll = (entry, reason) => {
    for (const [, waiter] of entry.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    entry.pending.clear();
  };

  /**
   * 回应服务端发起的消息（MCP 规范允许服务端反过来请求客户端，如 roots/list、
   * sampling/createMessage、ping）。
   *
   * 以前这里直接 `continue`：服务端等不到回应就一直挂着，既会占住它的主循环
   * （后续 tools/call 全变慢/超时），也让用户看到莫名其妙的「工具调用超时」。
   * 我们现在没有实现这些能力，就按 JSON-RPC 规范明确回 -32601（方法未实现），
   * 让服务端立刻知道「这条路走不通」，而不是等它自己超时。
   */
  function answerServerMessage(entry, msg, serverId) {
    if (msg.id === undefined || msg.id === null) return; // 通知：无需回应
    const reply =
      msg.method === "ping"
        ? { jsonrpc: "2.0", id: msg.id, result: {} }
        : {
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: `和鸣暂不支持服务端发起的「${msg.method}」请求` },
          };
    try {
      entry.child.stdin.write(encodeMessage(reply));
    } catch (err) {
      log(`[mcp:${serverId}] 回应服务端请求失败：${err?.message ?? err}`);
      return;
    }
    if (msg.method !== "ping") log(`[mcp:${serverId}] 已拒绝服务端请求 ${msg.method}（未实现）`);
  }

  function start(serverId, config) {
    if (servers.has(serverId)) return servers.get(serverId);

    // 内置优先：预置里写的是 `uvx …`（开发态与降级时用），
    // 但打包后应指向包内的解释器与入口，用户无需装任何环境。
    // 这里按 serverId 重解析；解析不到就沿用原配置。
    const resolved = resolveMcpCommand({
      id: serverId,
      command: config?.command,
      args: config?.args,
    });
    const effective = resolved.bundled ? resolved : config;

    if (!isValidCommand(effective?.command)) throw new Error("stdio 启动命令不合法");
    if (!isValidArgs(effective?.args)) throw new Error("stdio 启动参数不合法");

    // bundledEnv 把内置运行时目录加进 PATH——
    // MCP 服务内部再调 python/uv 时用的也是包内那份，版本才不会漂。
    //
    // buildChildEnv 仍然照跑：它补的是 uv/npx/python 这类**系统工具**的位置。
    // 内置服务虽然用不到它们，但 Registry 装来的本地包服务（npx / uvx 起的）需要。
    // 省下那几次 existsSync 只有几毫秒，不值得为它加分支。
    const env = buildChildEnv(bundledEnv({ ...process.env, ...(effective.env ?? {}) }));

    // 翻译启动形态：Windows 上 npx 的真身是 .cmd，shell:false 下无法直接执行，
    // 必须换成 `node <npm>/bin/npx-cli.js …`。放在 env 之后是因为探测要看补全后的 PATH。
    // planSpawn 抛出的错误文案直接面向用户（「本机未找到 …」），这里不再包装。
    const plan = planSpawn ? planSpawn({ command: effective.command, args: effective.args ?? [], env }) : null;
    const command = plan?.command ?? effective.command;
    const args = plan?.args ?? effective.args ?? [];

    if (!isValidCommand(command)) throw new Error("stdio 启动命令不合法");
    if (!isValidArgs(args)) throw new Error("stdio 启动参数不合法");

    // detached 只给非 Windows：MCP 服务普遍再拉起孙子（npx → node → Chromium、
    // uvx → python），自成进程组后 kill(-pid) 才能连孙子一起收掉。
    const spawnOpts = {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env,
    };
    if (!isWindows) spawnOpts.detached = true;
    const child = spawn(command, args, spawnOpts);
    const entry = { child, buffer: "", nextId: 1, pending: new Map(), timeouts: 0 };
    servers.set(serverId, entry);

    child.stdout.setEncoding?.("utf8");
    child.stdout.on("data", (chunk) => {
      entry.buffer += chunk;
      const { messages, rest } = extractMessages(entry.buffer);
      entry.buffer = rest;
      for (const msg of messages) {
        if (!msg || typeof msg !== "object") continue;
        /**
         * 带 `method` 的是**服务端发起的消息**（请求或通知），不带 `method` 的才是
         * 我们请求的响应。两边的 id 空间相互独立，混着查会把服务端请求错认成
         * 我们某次请求的响应 —— 那个请求就永远等不到结果（表现为「工具调用超时」）。
         */
        if (typeof msg.method === "string") {
          answerServerMessage(entry, msg, serverId);
          continue;
        }
        if (msg.id === undefined || msg.id === null) continue; // 通知：无需配对
        const waiter = entry.pending.get(msg.id);
        if (!waiter) continue;
        clearTimeout(waiter.timer);
        entry.pending.delete(msg.id);
        // 回得来消息就说明进程还活着、主循环在转：连续超时计数清零。
        entry.timeouts = 0;
        if (msg.error) {
          waiter.reject(new Error(`${msg.error.message ?? "MCP 错误"}（code ${msg.error.code ?? "?"}）`));
        } else {
          waiter.resolve(msg.result);
        }
      }
    });
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk) => {
      const text = String(chunk).trim();
      if (text) log(`[mcp:${serverId}] ${text.slice(0, 500)}`);
    });
    child.on("exit", (code, signal) => {
      // stop()/回收是同步删旧 entry、异步收尾子进程；旧子进程的 exit 可能在
      // 新请求已经用同一 serverId 拉起替代进程之后才到。没有身份守卫会误删新 entry，
      // 让替代进程变成孤儿（无法 cancel/stop、反复重启、running()/idle() 失真）。
      if (servers.get(serverId) !== entry) return;
      servers.delete(serverId);
      rejectAll(entry, `MCP 进程已退出（code=${code ?? "null"} signal=${signal ?? "null"}）`);
    });
    child.on("error", (err) => {
      if (servers.get(serverId) !== entry) return;
      servers.delete(serverId);
      rejectAll(entry, `MCP 进程启动失败：${err.message}`);
    });
    return entry;
  }

  /**
   * 发一条 JSON-RPC 请求并等响应。
   * `config` 只在首次调用时用于拉起进程；已存在则忽略。
   *
   * `options.requestId` 由渲染层指定时就用它当 JSON-RPC id：用户点「中断」后
   * 渲染层要靠这个 id 调 `cancel()`（见下），自增 id 只留在主进程里的话，
   * 渲染层根本不知道要取消哪一条。
   */
  function request(serverId, config, method, params, options) {
    let entry = servers.get(serverId);
    if (!entry) entry = start(serverId, config);
    const supplied = options?.requestId;
    const id =
      Number.isInteger(supplied) && supplied > 0 ? supplied : entry.nextId++;
    if (id >= entry.nextId) entry.nextId = id + 1;
    const requestTimeout = clampTimeout(config?.timeoutMs, timeoutMs);
    /**
     * 渲染层重载/重连后它会从自己的起点重新分配 id，而主进程这边的在途请求
     * 还在——两个请求用了同一个 id 时，后一个会把前一个的等决条目盖掉，
     * 响应也会发给错的那个 promise。宁可明确报错，也不要静默错配。
     */
    if (entry.pending.has(id)) {
      return Promise.reject(
        new Error(
          `MCP stdio 请求 id 冲突（${id}）：渲染层分配的 id 与一条在途请求重复。` +
            "已拒绝这次调用，以免两个请求的响应互相错配。",
        ),
      );
    }
    const message = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.pending.delete(id);
        entry.timeouts += 1;
        /**
         * 超时不能只丢下就完：先按规范发 `notifications/cancelled` 告诉服务端
         * 「这次别做了」。合规实现会中止工具调用；不理会这条通知的实现会继续跑，
         * 所以文案必须说清「子进程里可能仍在执行」——否则用户以为已经停了，
         * 实际副作用照旧发生（删文件、发请求都发生过）。
         */
        try {
          entry.child.stdin.write(
            encodeMessage({
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: { requestId: id, reason: `请求超时（${Math.round(requestTimeout / 1000)}s）` },
            }),
          );
        } catch {
          /* 子进程已退出：没有可通知的对象 */
        }
        reject(
          new Error(
            `MCP stdio 请求超时（${Math.round(requestTimeout / 1000)}s）：${method}` +
              "（已通知服务端取消；若它不理会，子进程里可能仍在执行）",
          ),
        );
        /**
         * 连续超时到上限就回收：这个进程已经不回消息了（连错误都不回），
         * 留着它只会让后面每次调用都白白等满一个超时。stop 会关 stdin 并回收
         * 进程树，下一次 request 会重新拉起一个干净的子进程。
         */
        if (entry.timeouts >= RECYCLE_AFTER_TIMEOUTS) {
          entry.timeouts = 0;
          log(
            `[mcp:${serverId}] 连续 ${RECYCLE_AFTER_TIMEOUTS} 次请求超时，回收该 MCP 进程（下次调用会重新拉起）`,
          );
          stop(serverId);
        }
      }, requestTimeout);
      entry.pending.set(id, { resolve, reject, timer, startedAt: now() });
      try {
        entry.child.stdin.write(encodeMessage(message));
      } catch (err) {
        clearTimeout(timer);
        entry.pending.delete(id);
        reject(new Error(`写入 MCP 进程失败：${err.message}`));
      }
    });
  }

  /**
   * 取消一条在途请求（用户点了「中断」）。
   *
   * 和超时回收不同，这里**不杀进程**：同一个服务上别的调用可能还在跑，
   * 用户中断的只是这一条。按 MCP 规范先发 `notifications/cancelled` 告诉
   * 服务端「这条别做了」，再把待决 promise 以「已取消」拒绝，调用方立刻
   * 拿到确定结果，不用等到超时。合规实现会中止工具；不理会通知的实现会
   * 继续跑，所以文案同样要说清「服务端可能仍在执行」。
   *
   * @returns {boolean} 是否真有一条在途请求被取消
   */
  function cancel(serverId, requestId) {
    const entry = servers.get(serverId);
    if (!entry) return false;
    const waiter = entry.pending.get(requestId);
    if (!waiter) return false;
    entry.pending.delete(requestId);
    clearTimeout(waiter.timer);
    try {
      entry.child.stdin.write(
        encodeMessage({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId, reason: "用户中断" },
        }),
      );
    } catch {
      /* 子进程已退出：没有可通知的对象 */
    }
    waiter.reject(
      new Error("工具调用已取消（已通知服务端中止；若它不理会，服务端里可能仍在执行）"),
    );
    return true;
  }

  /** 只发通知（无响应），如 `notifications/initialized`。 */
  function notify(serverId, config, method, params) {
    let entry = servers.get(serverId);
    if (!entry) entry = start(serverId, config);
    const message = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    entry.child.stdin.write(encodeMessage(message));
  }

  /**
   * 发起一次进程树回收（不阻塞调用方）：MCP 服务的孙子进程比直接子进程更常见
   * （npx → node → 浏览器、uvx → python），只 kill 直接子进程等于留一窝孤儿。
   */
  function beginTeardown(targetChild, graceMs) {
    const run = (async () => {
      try {
        const result = await teardown(targetChild, { graceMs, isWindows });
        if (!result.exited) {
          log(`[mcp] 进程（PID ${targetChild?.pid ?? "?"}）回收未确认（via=${result.via}）`);
        }
      } catch (err) {
        log(`[mcp] 进程回收失败：${err?.message ?? err}`);
      } finally {
        teardowns.delete(run);
      }
    })();
    teardowns.add(run);
    return run;
  }

  function stop(serverId) {
    const entry = servers.get(serverId);
    if (!entry) return false;
    servers.delete(serverId);
    rejectAll(entry, "MCP 进程已被停止");
    try {
      // stdio 传输的礼貌关闭方式就是关 stdin：合规服务读到 EOF 会自己退出，
      // 而且它退出时会带走自己的孙子——比我们先杀父进程干净得多。
      entry.child.stdin?.end?.();
    } catch {
      /* 已退出 */
    }
    beginTeardown(entry.child, DEFAULT_GRACE_MS);
    return true;
  }

  /**
   * 应用退出时调用：停掉全部服务并**等到回收跑完**。
   * @returns {Promise<void>}
   */
  async function disposeAll() {
    for (const id of [...servers.keys()]) stop(id);
    while (teardowns.size > 0) {
      await Promise.allSettled([...teardowns]);
    }
  }

  function running() {
    return [...servers.keys()];
  }

  /** 既没有活进程也没有在途回收 ⇒ 退出时不用拦（见 main.js 的 will-quit）。 */
  function idle() {
    return servers.size === 0 && teardowns.size === 0;
  }

  return { start, request, cancel, notify, stop, disposeAll, running, idle };
}

module.exports = {
  clampTimeout,
  RECYCLE_AFTER_TIMEOUTS,
  buildChildEnv,
  createStdioBridge,
  encodeMessage,
  extractMessages,
  isValidCommand,
  isValidArgs,
  resolveExecutable,
  resolveExecutablePath,
};
