/**
 * pin 校验单测（node:test，tsx 载入；不依赖 vitest / 浏览器 / 网络）。
 * 运行：node --import tsx --test evals/runner/pinCheck.test.ts
 */
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import "./testShims.js";
import { fingerprintSnapshot, type PinFile } from "../../packages/web/src/lib/agentRuntime/snapshotPin.js";
import { checkSnapshotAgainstPin, checkPins, currentPromptSnapshot, formatPinResult, parsePin, PIN_FILES } from "./pinCheck.js";

test("静态 prompt/工具 pin 可由当前定义生成并通过校验（clean pass）", () => {
  const snapshot = currentPromptSnapshot();
  assert.ok(snapshot.systemPrompt.length > 100, "默认系统提示词应非空");
  assert.ok(snapshot.toolsJson?.includes("file_patch"), "核心工具声明应包含 file_patch");
  const pin = fingerprintSnapshot(snapshot);
  assert.deepEqual(checkSnapshotAgainstPin(snapshot, pin), []);
});

test("system 空白改动（多一个空格）即漂移", () => {
  const base = { systemPrompt: "你是小鸣。\n规则一" };
  const pin: PinFile = fingerprintSnapshot(base);
  const drift = checkSnapshotAgainstPin({ systemPrompt: "你是小鸣。 \n规则一" }, pin);
  assert.equal(drift.length, 1);
  assert.equal(drift[0]?.field, "systemPrompt");
  assert.notEqual(drift[0]?.expected, drift[0]?.actual);
});

test("工具 schema 键顺序变化不算漂移，但描述文字变化算漂移", () => {
  const a = JSON.stringify([{ type: "function", function: { name: "x", description: "甲", parameters: {} } }]);
  const b = JSON.stringify([{ function: { parameters: {}, description: "甲", name: "x" }, type: "function" }]);
  const pin = fingerprintSnapshot({ systemPrompt: "s", toolsJson: a });
  assert.deepEqual(checkSnapshotAgainstPin({ systemPrompt: "s", toolsJson: b }, pin), []);
  const c = a.replace("甲", "乙");
  const drift = checkSnapshotAgainstPin({ systemPrompt: "s", toolsJson: c }, pin);
  assert.equal(drift.length, 1);
  assert.equal(drift[0]?.field, "toolsJson");
});

test("parsePin 拒绝非法格式", () => {
  assert.throws(() => parsePin("not json", "x"), /不是合法 JSON/);
  assert.throws(() => parsePin('{"version":2,"systemHash":"abcd1234"}', "x"), /version 必须是 1/);
  assert.throws(() => parsePin('{"version":1,"systemHash":"zz"}', "x"), /systemHash/);
});

test("checkPins 逐文件报告：匹配 / 漂移 / 缺失，缺文件不等于通过", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "eval-pins-"));
  try {
    const snapshot = currentPromptSnapshot();
    const pin = fingerprintSnapshot(snapshot);
    await writeFile(path.join(dir, PIN_FILES.system), `${JSON.stringify({ ...pin, savedAt: "test" })}\n`, "utf8");
    // 故意写一个错误的 toolsHash
    await writeFile(path.join(dir, PIN_FILES.tools), JSON.stringify({ version: 1, systemHash: pin.systemHash, toolsHash: "deadbeef" }), "utf8");
    const result = await checkPins(dir, snapshot);
    assert.equal(result.ok, false);
    assert.equal(result.checks.length, 2);
    assert.equal(result.checks[0]?.drifts.length, 0, "system pin 应匹配");
    assert.equal(result.checks[1]?.drifts[0]?.field, "toolsJson");
    const report = formatPinResult(result).join("\n");
    assert.match(report, /指纹匹配/);
    assert.match(report, /toolsJson 漂移/);

    const empty = await checkPins(path.join(dir, "missing"), snapshot);
    assert.equal(empty.ok, false);
    assert.ok(empty.checks.every((c) => c.present === false));
    assert.match(formatPinResult(empty).join("\n"), /不存在/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
