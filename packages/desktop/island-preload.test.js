/**
 * island-preload.js 沙箱审计（文档 03 §9 P2：island-preload 只暴露四个桥方法）。
 *
 * 岛窗是 `sandbox: true` 的透明置顶窗，一旦 preload 泄露 Node 能力，任何渲染层脚本
 * 都能读文件/起进程。这里按「静态白名单」守住边界，与 preload.test.js 同一思路：
 * 不 require electron，只读源码文本做断言。
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const PRELOAD_PATH = path.join(__dirname, "island-preload.js");
const SOURCE = fs.readFileSync(PRELOAD_PATH, "utf8");

test("island-preload：只 require electron 的 contextBridge/ipcRenderer", () => {
  const requires = [...SOURCE.matchAll(/require\(\s*"([^"]+)"\s*\)/g)].map((match) => match[1]);
  assert.deepEqual(requires, ["electron"]);
  assert.match(SOURCE, /const\s*\{\s*contextBridge,\s*ipcRenderer\s*\}\s*=\s*require\("electron"\)/);
  // sandbox preload 不能加加载本地模块（相对路径 require 会被沙箱拒绝）。
  assert.doesNotMatch(SOURCE, /require\(\s*["']\.\//);
});

test("island-preload：只使用 4 个 island 通道", () => {
  const constants = [...SOURCE.matchAll(/const\s+(CH_[A-Z_]+)\s*=\s*"([^"]+)"/g)].map(
    (match) => match[2],
  );
  assert.deepEqual(
    [...constants].sort(),
    ["island:action", "island:request-focus", "island:set-interactive", "island:snapshot"].sort(),
  );
  // 通道名只能来自模块常量，不能由外部参数决定走向。
  const calls = [...SOURCE.matchAll(/ipcRenderer\.(?:on|send|invoke)\(\s*([A-Za-z_]+)/g)].map(
    (match) => match[1],
  );
  assert.equal(calls.length, 4);
  for (const name of calls) assert.match(name, /^CH_[A-Z_]+$/);
});

test("island-preload：只暴露 __heming_islandUI 的四个方法且冻结", () => {
  const exposures = [...SOURCE.matchAll(/exposeInMainWorld\(\s*"([^"]+)"/g)].map(
    (match) => match[1],
  );
  assert.deepEqual(exposures, ["__heming_islandUI"]);
  assert.match(SOURCE, /Object\.freeze\(\{/);
  const start = SOURCE.indexOf("Object.freeze({") + "Object.freeze({".length;
  const block = SOURCE.slice(start, SOURCE.indexOf("}", start));
  const keys = block
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  assert.deepEqual(keys.sort(), ["onSnapshot", "requestFocus", "sendAction", "setInteractive"]);
});

test("island-preload：不含任何 Node/Shell 危险能力", () => {
  for (const banned of [
    "require(\"fs\")",
    "node:fs",
    "child_process",
    "spawn(",
    "exec(",
    "sendSync",
    "webContents",
    "process.env",
    "shell.",
  ]) {
    assert.ok(!SOURCE.includes(banned), `不应出现 ${banned}`);
  }
});

test("island-preload：onSnapshot 返回可注销函数，payload 原样交给渲染层", () => {
  assert.match(SOURCE, /function onSnapshot\(/);
  assert.match(SOURCE, /listeners\.delete\(handler\)/);
  assert.match(SOURCE, /ipcRenderer\.on\(CH_SNAPSHOT,/);
});
