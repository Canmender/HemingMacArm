"use strict";
/**
 * POSIX 进程组回收（platform/darwin/process-group.js）
 *
 * macOS 上 detached 子进程是新进程组的组长，杀父进程会留下 MCP / npx 的孙进程。
 * 这里统一以 -pid 发信号，并复用基准仓 child-kill 的「礼貌退出 → 组信号 → 强杀」状态机。
 */
const { signalTree, signalEscalate, teardownChild, createChildReclaimer } = require("../../child-kill");

/** 向整个进程组发信号；pid 必须为正整数（负数会被当成非法的 -(-pid)）。 */
function killGroup(pid, signal, killImpl = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) throw new TypeError("进程组 id 非法");
  return killImpl(-pid, signal);
}

/**
 * macOS 版回收：强制 isWindows=false，并替换默认 killGroup。
 */
function teardownDarwinChild(child, deps = {}) {
  const killImpl = deps.killImpl || process.kill;
  return teardownChild(child, {
    ...deps,
    isWindows: false,
    killGroup: (pid, signal) => killImpl(pid, signal),
  });
}

module.exports = {
  DEFAULT_GRACE_MS: 1500,
  killGroup,
  signalDarwinTree: (child, deps = {}) => signalTree(child, { ...deps, isWindows: false }),
  signalDarwinEscalate: (child, deps = {}) => signalEscalate(child, { ...deps, isWindows: false }),
  teardownDarwinChild,
  createChildReclaimer,
};