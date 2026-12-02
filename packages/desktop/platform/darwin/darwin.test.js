"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const posix = require("node:path").posix;

const darwinPaths = require("./paths");
const darwinPowerSave = require("./power-save");
const darwinDataRoot = require("./data-root");
const shellEnv = require("./shell-env");
const processGroup = require("./process-group");
const island = require("./island");
const menu = require("./menu");
const screenCapture = require("./screen-capture");

test("paths: 系统软链前缀不会误杀合法工作区", () => {
  const aliases = {
    "/": "/",
    "/tmp": "/private/tmp",
    "/private/tmp": "/private/tmp",
    "/private/tmp/work": "/private/tmp/work",
    "/private/tmp/work/notes": "/private/tmp/work/notes",
    "/private/tmp/work/notes/a.txt": "/private/tmp/work/notes/a.txt",
  };
  const fsImpl = {
    realpathSync(p) {
      const key = posix.normalize(p);
      if (Object.prototype.hasOwnProperty.call(aliases, key)) return aliases[key];
      const err = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    },
  };
  const result = darwinPaths.assertNoSymlinkAncestor("/tmp/work", "/tmp/work/notes/new.txt", {
    fsImpl,
    pathImpl: posix,
  });
  assert.equal(result.ok, true);
  assert.equal(result.canonicalRoot, "/private/tmp/work");
  assert.equal(result.canonicalTarget, "/private/tmp/work/notes/new.txt");
});

test("paths: 工作区内部软链指向 /etc 时严格拦截", () => {
  const aliases = {
    "/": "/",
    "/tmp": "/private/tmp",
    "/private/tmp": "/private/tmp",
    "/private/tmp/work": "/private/tmp/work",
    "/private/tmp/work/escape": "/private/etc",
    "/private/etc": "/private/etc",
    "/private/etc/passwd": "/private/etc/passwd",
  };
  const fsImpl = {
    realpathSync(p) {
      const key = posix.normalize(p);
      if (Object.prototype.hasOwnProperty.call(aliases, key)) return aliases[key];
      const err = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    },
  };
  const result = darwinPaths.assertNoSymlinkAncestor("/tmp/work", "/tmp/work/escape/passwd", {
    fsImpl,
    pathImpl: posix,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /不在可写根内/);
});

test("paths: 盘符与越界相对路径一律拒绝", () => {
  assert.equal(darwinPaths.isWindowsAbsolute("C:/tmp/x"), true);
  assert.equal(darwinPaths.resolveInsideRoot("/Users/me/work", "C:/Windows", { pathImpl: posix }), null);
  assert.equal(darwinPaths.resolveInsideRoot("/Users/me/work", "../../etc/passwd", { pathImpl: posix }), null);
});

test("data-root: userData 覆盖生效，App Bundle 内部路径被兜住", () => {
  const base = { pathImpl: posix, env: {} };
  assert.equal(darwinDataRoot.resolveDataRoot({ ...base, userData: "/Users/me/Library/Application Support/Heming" }), "/Users/me/Library/Application Support/Heming");
  assert.equal(darwinDataRoot.isInsideAppBundle("/Applications/和鸣.app", "/Applications/和鸣.app/Contents/MacOS/Heming", posix), true);
  assert.equal(
    darwinDataRoot.resolveDataRoot({ ...base, userData: "/Applications/和鸣.app/Contents/Resources/data", execPath: "/Applications/和鸣.app/Contents/MacOS/Heming" }),
    "",
  );
  assert.equal(darwinDataRoot.resolveDataRoot({ ...base, env: { HEMING_DATA_ROOT: "/custom/root" }, userData: "/Users/me/Library/Application Support/Heming" }), "/custom/root");
});

test("data-root: 缓存与日志落 Caches / Logs", () => {
  assert.equal(darwinDataRoot.resolveAuxRoot("cache", { pathImpl: posix, home: "/Users/me", env: {} }), "/Users/me/Library/Caches/Heming");
  assert.equal(darwinDataRoot.resolveAuxRoot("logs", { pathImpl: posix, home: "/Users/me", env: {} }), "/Users/me/Library/Logs/Heming");
});

test("shell-env: 解析 login shell 输出并合并去重", () => {
  assert.equal(shellEnv.parseLoginPath("login hook\n/opt/homebrew/bin:/usr/bin"), "/opt/homebrew/bin:/usr/bin");
  const merged = shellEnv.mergePath("/opt/homebrew/bin:/usr/bin", "/usr/bin:/bin", shellEnv.DEFAULT_EXTRAS, {
    pathImpl: posix,
    home: "/Users/me",
  });
  assert.equal(merged, "/opt/homebrew/bin:/usr/bin:/usr/local/bin:/Users/me/.local/bin:/bin");
  assert.equal(shellEnv.parseLoginPath(""), "");
});

test("shell-env: probe 失败返回 null，resolver 合并并发请求", async () => {
  let calls = 0;
  const execFile = (_shell, _args, _opts, cb) => {
    calls += 1;
    setImmediate(() => cb(null, "/opt/homebrew/bin:/usr/bin", ""));
  };
  const resolver = shellEnv.createPathResolver({ execFile, ttlMs: 1000, now: () => 0 });
  const [a, b] = await Promise.all([resolver.get(), resolver.get()]);
  assert.equal(a, "/opt/homebrew/bin:/usr/bin");
  assert.equal(b, a);
  assert.equal(calls, 1);
  assert.equal(resolver.cachedValue, a);

  const failing = await shellEnv.probeLoginPath({
    execFile: (_s, _a, _o, cb) => cb(new Error("timeout"), "", ""),
  });
  assert.equal(failing, null);
});

test("shell-env: 子进程环境注入与能力诊断", () => {
  const env = shellEnv.buildChildEnv({
    env: { PATH: "/usr/bin:/bin" },
    loginPath: "/opt/homebrew/bin:/usr/bin",
    home: "/Users/me",
    pathImpl: posix,
  });
  assert.match(env.PATH, /^\/opt\/homebrew\/bin:/);
  assert.equal(env.HEMING_LOGIN_PATH, "/opt/homebrew/bin:/usr/bin");

  const report = shellEnv.diagnoseShellEnv({
    pathImpl: posix,
    pathValue: "/opt/homebrew/bin:/usr/bin",
    fsImpl: { existsSync: (p) => p === "/opt/homebrew/bin/node" },
    required: ["node", "git"],
  });
  assert.deepEqual(report, [
    { name: "node", found: "/opt/homebrew/bin/node", ok: true },
    { name: "git", found: "", ok: false },
  ]);
});

test("process-group: 负 pid 信号与双档强杀", () => {
  const killed = [];
  const killImpl = (pid, signal) => killed.push([pid, signal]);
  processGroup.killGroup(4321, "SIGTERM", killImpl);
  assert.deepEqual(killed[0], [-4321, "SIGTERM"]);
  assert.throws(() => processGroup.killGroup(-1, "SIGTERM", killImpl), TypeError);

  const child = { pid: 4321, exitCode: null, signalCode: null, kill: () => {} };
  assert.equal(processGroup.signalDarwinTree(child, { killGroup: killImpl }), "group");
  assert.equal(processGroup.signalDarwinEscalate(child, { killGroup: killImpl }), true);
  assert.deepEqual(killed, [
    [-4321, "SIGTERM"],
    [-4321, "SIGTERM"],
    [-4321, "SIGKILL"],
  ]);
});

test("island: 刘海推断、落点与全 Space 层级设置", () => {
  const notched = { bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 38, width: 1512, height: 944 } };
  assert.equal(island.hasNotch(notched), true);
  assert.equal(island.hasNotch({ bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 24, width: 1440, height: 876 } }), false);

  const bounds = island.islandBoundsForDarwin(notched.workArea, { display: notched });
  assert.equal(bounds.y, 52);
  assert.equal(bounds.x, 526);

  const calls = [];
  const win = {
    setAlwaysOnTop: (...args) => calls.push(["top", ...args]),
    setVisibleOnAllWorkspaces: (...args) => calls.push(["spaces", ...args]),
    setFocusable: (...args) => calls.push(["focus", ...args]),
    setIgnoreMouseEvents: (...args) => calls.push(["mouse", ...args]),
  };
  assert.deepEqual(island.applyIslandWindowHooks(win), ["alwaysOnTop", "allWorkspaces", "focusable", "mousePassthrough"]);
  assert.deepEqual(calls[1], ["spaces", true, { visibleOnFullScreen: true }]);
  assert.equal(island.islandWindowOptions(bounds).type, "panel");
});

test("menu: Edit 菜单具备全部 Cmd 编辑 role", () => {
  const template = menu.buildAppMenuTemplate({ appName: "和鸣", isDev: false, onAbout: () => {} });
  const edit = template.find((item) => item.label === "编辑");
  const roles = edit.submenu.filter((item) => item.role).map((item) => item.role);
  for (const role of ["undo", "redo", "cut", "copy", "paste", "selectAll"]) {
    assert.ok(roles.includes(role), `缺少 ${role}`);
  }
  assert.equal(menu.shortcutLabel("Ctrl+G", "darwin"), "⌘G");
  assert.equal(menu.shortcutLabel("Ctrl+G", "win32"), "Ctrl+G");
});

test("screen-capture: 拒绝权限时返回引导而不是崩溃", async () => {
  const blocked = await screenCapture.captureWithPermission({
    systemPreferences: { getMediaAccessStatus: () => "denied" },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "permission-denied");
  assert.match(blocked.message, /屏幕录制/);

  const granted = await screenCapture.captureWithPermission({
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    desktopCapturer: {
      getSources: async () => [
        {
          display_id: "1",
          thumbnail: {
            isEmpty: () => false,
            getSize: () => ({ width: 120, height: 80 }),
            toJPEG: () => Buffer.from("jpeg"),
          },
        },
      ],
    },
    display: { id: 1, bounds: { width: 120, height: 80 } },
  });
  assert.equal(granted.ok, true);
  assert.equal(Buffer.from(granted.jpeg).toString(), "jpeg");
});
test("power-save 用引用计数管理 macOS 防休眠锁", () => {
  const started = [];
  const stopped = [];
  const fake = {
    start: (type) => {
      assert.equal(type, "prevent-app-suspension");
      started.push(type);
      return 77;
    },
    stop: (id) => stopped.push(id),
  };
  const power = darwinPowerSave.createPowerSave({ platform: "darwin", blocker: fake });
  assert.equal(power.acquire("agent"), true);
  assert.equal(power.acquire("relay"), true);
  assert.equal(power.status().refs, 2);
  assert.equal(started.length, 1, "多个任务共用一把锁");
  assert.equal(power.release(), true);
  assert.equal(stopped.length, 0, "还有一个任务在跑，不能解锁");
  assert.equal(power.release(), true);
  assert.equal(stopped.length, 1);
  assert.deepEqual(stopped, [77]);
});

test("power-save 在非 macOS 上是安全空操作", () => {
  const power = darwinPowerSave.createPowerSave({ platform: "win32", blocker: { start: () => 1, stop: () => {} } });
  assert.equal(power.acquire("agent"), false);
  assert.equal(power.release(), false);
  assert.equal(power.status().supported, false);
});
