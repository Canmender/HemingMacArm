"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { VIDEO_MS, GAP_MS, WAVE_MS, BOOT_TOTAL_MS } = require("./splash-config");
const html = fs.readFileSync(path.join(__dirname, "splash.html"), "utf8");

test("新开屏只使用原视频前 5s MP4，素材真实存在", () => {
  assert.ok(html.includes('<video class="splash-video" id="splashVideo" playsinline preload="auto"'));
  assert.ok(html.includes('src="./assets/splash-heming-5s.mp4"'));
  const video = path.join(__dirname, "assets", "splash-heming-5s.mp4");
  assert.ok(fs.existsSync(video), "5s 开屏视频缺失：" + video);
  assert.ok(fs.statSync(video).size > 2 * 1024 * 1024, "开屏视频过小，可能被占位文件顶替");
});

test("启动时间轴按截取后的 5s 全长，不再叠加旧粒子段", () => {
  assert.equal(VIDEO_MS, 5000);
  assert.equal(GAP_MS, 0);
  assert.equal(WAVE_MS, 1300);
  assert.equal(BOOT_TOTAL_MS, 5000);
  assert.ok(html.includes(`var VIDEO_MS = ${VIDEO_MS};`));
  assert.ok(!html.includes("WRITE_SEGMENT_MS"));
  assert.ok(!html.includes("animateParticles("));
});

test("视频在当前基础上放大 10% 至视口 55%，底色无缝融合", () => {
  assert.ok(html.includes("--splash-bg: #fefefe;"));
  assert.match(
    html,
    /\.video-stage\s*\{[\s\S]{0,280}inset:\s*0;[\s\S]{0,260}width:\s*min\(55vw, calc\(55vh \* 16 \/ 9\), 1408px\);[\s\S]{0,140}aspect-ratio:\s*16 \/ 9;/,
  );
  assert.match(html, /\.splash-video\s*\{[\s\S]{0,220}object-fit:\s*contain;[\s\S]{0,180}background:\s*#fefefe;/);
  assert.ok(html.includes(".video-stage::after"));
  assert.ok(html.includes("box-shadow: inset 0 0 28px 10px var(--splash-bg);"));
  assert.ok(!html.includes("mix-blend-mode"));
  assert.ok(!html.includes("filter: invert(1)"));
});

test("下方不出现跳过提示，也不再有跳过提示延迟逻辑", () => {
  assert.ok(!html.includes('id="skip-hint"'));
  assert.ok(!html.includes("SKIP_HINT_DELAY_MS"));
  assert.ok(!html.includes("按 Esc 跳过"));
  assert.ok(!html.includes("点击任意处或按 Esc 跳过"));
});

test("视频必须解包在 asar 外（Chromium 的 media 栈无法在 asar 里 seek）", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
  const unpack = pkg.build.asarUnpack || [];
  assert.ok(unpack.some((pattern) => pattern.startsWith("assets/")), "视频必须解包在 asar 外");
  assert.ok(unpack.includes("splash.html"), "splash.html 必须与视频保持同目录真实文件");
});

test("视频起不来时退回内嵌 SVG，不留空画面", () => {
  assert.ok(html.includes("videoEl.addEventListener('error', useWordmarkFallback);"));
  assert.ok(html.includes("playPromise.catch(useWordmarkFallback);"));
  assert.ok(html.includes("function useWordmarkFallback()"));
  assert.ok(html.includes("wordmark.classList.add('is-fallback')"));
  assert.match(html, /\.wordmark \{[\s\S]{0,300}opacity: 0;/);
  assert.ok(html.includes(".wordmark.is-fallback {"));
});

test("减少动效停在视频最后一帧并立即收尾", () => {
  const fn = html.slice(html.indexOf("function applyReducedMotion"));
  assert.ok(fn.includes("videoEl.pause();"));
  assert.ok(fn.includes("videoEl.currentTime = Math.max(0, videoEl.duration - 0.05);"));
  assert.ok(fn.includes("reportDone();"));
});

test("只依赖最小 splash preload，并直接使用原视频声音", () => {
  assert.ok(html.includes("window.hemingSplash"));
  assert.ok(!html.includes("window.heming."));
  assert.ok(!html.includes("AudioContext"));
  assert.ok(html.includes("videoEl.muted = false;"));
  assert.ok(html.includes("videoEl.volume = 1;"));
});
