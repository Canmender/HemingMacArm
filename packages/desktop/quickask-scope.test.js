"use strict";
// UPG-DESK-SELECT-001：随手问「全部 / 本库」范围筛选的静态契约。
//
// 链路：quick-ask.html（分段控件 + scope）→ quickAsk.js（preload 白名单）→
//       main.js（主进程校验后转发）→ 主窗口 web 侧 quickAskBridge（按库名过滤）。
// 这里只钉「每一棒都真的带上了 scope、且值被白名单化」，避免以后某一棒漏传导致
// 控件看起来能点、结果却不跟着变。

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");

const page = read("packages/desktop/quick-ask.html");
const preload = read("packages/desktop/quickAsk.js");
const main = read("packages/desktop/main.js");
const bridge = read("packages/web/src/lib/vault/quickAskBridge.ts");

test("quick-ask.html 有「全部 / 本库」分段控件，并把范围带进 ask()", () => {
  assert.match(page, /<div class="qa-seg" role="radiogroup" aria-label="检索范围"/);
  assert.match(page, /data-scope="all">全部<\/button>/);
  assert.match(page, /data-scope="current"[^>]*>本库<\/button>/);
  // 32px 选项 + 焦点环 0s 瞬入（taste_spec 的分段规格）
  assert.match(page, /\.qa-seg \[role="radio"\] \{\n[\s\S]{0,220}?height: 32px;/);
  assert.match(page, /\.qa-seg \[role="radio"\]:focus-visible \{\n[\s\S]{0,160}?transition-duration: 0s;/);
  // aria 状态由 setScope 统一维护（roving tabindex）
  assert.match(page, /el\.setAttribute\("aria-checked", on \? "true" : "false"\);/);
  assert.match(page, /el\.setAttribute\("tabindex", on \? "0" : "-1"\);/);
  assert.match(page, /setScope\("all", false\);/);
  // 左右/上下键在同一组里移动
  assert.match(page, /event\.key === "ArrowRight" \|\| event\.key === "ArrowDown"[\s\S]{0,120}?stepScope\(1\)/);
  assert.match(page, /event\.key === "ArrowLeft" \|\| event\.key === "ArrowUp"[\s\S]{0,120}?stepScope\(-1\)/);
  assert.match(page, /bridge\.ask\(question, \{ scope: currentScope \}\)/);
});

test("quickAsk.js 把 scope 白名单化后随请求发出", () => {
  assert.match(preload, /function ask\(question, options\)/);
  assert.match(preload, /const scope = options && options\.scope === "current" \? "current" : "all";/);
  assert.match(preload, /ipcRenderer\.send\(CH_QUERY, \{ requestId, question: text, scope \}\);/);
  // 超时/空问题也要回带 scope，否则浮窗状态文案会错
  assert.match(preload, /resolve\(\{ requestId, question: text, scope, hits: \[\], error: "检索超时，请重试" \}\);/);
  assert.match(preload, /Promise\.resolve\(\{ requestId: "", question: "", scope, hits: \[\], error: "请输入问题" \}\);/);
});

test("main.js 转发前把 scope 收敛成两档，并回带回错误分支", () => {
  assert.match(main, /const scope = payload && payload\.scope === "current" \? "current" : "all";/);
  assert.match(main, /if \(!postToMainWindow\("quickask:request", \{ requestId, question, scope \}\)\)/);
  assert.match(main, /postToQuickAskWindow\("quickask:results", \{\n\s*requestId,\n\s*question,\n\s*scope,/);
});

test("主窗口侧的检索桥按范围裁剪命中", () => {
  assert.match(bridge, /export type QuickAskScope = "all" \| "current";/);
  assert.match(bridge, /const scope: QuickAskScope = payload\?\.scope === "current" \? "current" : "all";/);
  assert.match(bridge, /const prefix = `\$\{name\}\/`;/);
  assert.match(bridge, /hit\.rel\.startsWith\(prefix\)/);
  assert.match(bridge, /const limit = scope === "current" \? QUICK_ASK_WIDE_LIMIT : QUICK_ASK_LIMIT;/);
});
