import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// macOS ARM64 端不携带 Windows 自绘安装器与开屏工作台素材；缺素材时跳过对应静态守卫。
function repoExists(rel: string): boolean {
  const candidates = [
    join(process.cwd(), "..", "..", rel),
    join(process.cwd(), "..", rel),
  ];
  return candidates.some((path) => {
    try {
      readFileSync(path);
      return true;
    } catch {
      return false;
    }
  });
}
const HAS_SETUP_ASSETS =
  repoExists("packages/setup/renderer/index.html") &&
  repoExists("scripts/make-installer-assets.py") &&
  repoExists("scripts/make-setup-assets.py");
const HAS_SPLASH_WORKBENCH =
  repoExists("splash-pipa-workbench/scripts/build_preview.py") &&
  repoExists("splash-pipa-workbench/preview/splash-combined.html");


// Shard 6（跨栈视觉）的第一批守卫：桌面端「随手问」浮窗是自包含 HTML，
// 不能 import 主 Web 的令牌模块，所以这里直接读文件断言（UPG-DESK-BADGE-001 / DESK-MOTION-001）。
function quickAskHtml(): string {
  const candidates = [
    join(process.cwd(), "..", "..", "packages", "desktop", "quick-ask.html"),
    join(process.cwd(), "..", "desktop", "quick-ask.html"),
  ];
  for (const path of candidates) {
    try {
      const raw = readFileSync(path, "utf8");
      return raw.replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error("找不到 packages/desktop/quick-ask.html");
}

describe("Editorial Ink 2.5：随手问浮窗品牌与动效（UPG-DESK-BADGE-001、MOTION-001）", () => {
  it("品牌标记与键帽：蓝点药丸换成方印 + 13px 键帽", () => {
    const html = quickAskHtml();
    // 旧 Tailwind 蓝调与旧几何必须彻底消失
    expect(html).not.toContain("#2563eb");
    expect(html).not.toContain("#60a5fa");
    expect(html).not.toContain('class="dot"');
    expect(html).not.toContain("font-size: 10px");
    expect(html).not.toContain("font-size: 11px");
    // 20px 朱砂描边方印「问」
    expect(html).toContain(".qa-seal {");
    expect(html).toContain('class="qa-seal" aria-hidden="true">问</span>');
    expect(html).toMatch(/\.qa-seal \{[\s\S]{0,220}width: 20px; height: 20px;/);
    expect(html).toMatch(/\.qa-seal \{[\s\S]{0,320}border: 1px solid var\(--seal\)/);
    // 键帽：Alt+Space / Esc 变成 <kbd class="qa-kbd">
    expect(html).toContain(".qa-kbd {");
    expect(html).toContain('data-qa-shortcut');
    expect(html).toContain('<kbd class="qa-kbd">Esc</kbd>');
    expect(html).toMatch(/\.qa-kbd \{[\s\S]{0,260}height: 22px;/);
    expect(html).toMatch(/\.qa-kbd \{[\s\S]{0,460}font-size: 13px;/);
    // 小标签按 .ui-chip 规格：22px / 6px 圆角 / 13px·500 / 4% 墨底 + 11% 内描边 + 6px 语义点
    expect(html).toMatch(/\.hit-badge \{[\s\S]{0,320}height: 22px;/);
    expect(html).toMatch(/\.hit-badge \{[\s\S]{0,320}border-radius: 6px;/);
    expect(html).toMatch(/\.hit-badge \{[\s\S]{0,420}font-size: 13px;/);
    expect(html).toMatch(/\.hit-badge \{[\s\S]{0,520}inset 0 0 0 1px color-mix\(in oklab, var\(--ink\) 11%, transparent\)/);
    expect(html).toMatch(/\.hit-badge::before \{[\s\S]{0,180}width: 6px; height: 6px;/);
    // 桌面原生页自包含：亮/暗两套 Editorial Ink 令牌内联在这份文件里
    expect(html).toContain("--action: #a63d2e;");
    expect(html).toMatch(/@media \(prefers-color-scheme: dark\) \{[\s\S]{0,240}--bg: #111214;/);
  });

  it("动效：入场错峰 / 内联转圈 / 加载语义 / 减少动效降级", () => {
    const html = quickAskHtml();
    expect(html).toContain("--m-in: 150ms;");
    expect(html).toContain("--m-ease-enter: cubic-bezier(.22, 1, .36, 1);");
    // 命中卡 200ms 入场 + 每项 20ms 错峰（最多 4 项）
    expect(html).toMatch(/\.hit \{[\s\S]{0,320}animation: qa-hit-in 200ms var\(--m-ease-enter\) both;/);
    expect(html).toContain("animation-delay: calc(var(--qa-i, 0) * 20ms);");
    expect(html).toContain("@keyframes qa-hit-in {");
    expect(html).toContain('card.style.setProperty("--qa-i", String(Math.min(index, 3)));');
    // 12px 内联转圈 + 700ms 节拍
    expect(html).toMatch(/\.qa-spin \{[\s\S]{0,260}width: 12px; height: 12px;/);
    expect(html).toContain("animation: qa-spin 700ms linear infinite;");
    // 加载态：.is-loading + aria-busy + spinner 同时开关，文案不换字
    expect(html).toContain("function setLoading(loading) {");
    expect(html).toContain('askButton.classList.toggle("is-loading", !!loading);');
    expect(html).toContain('askButton.setAttribute("aria-busy", loading ? "true" : "false");');
    expect(html).toContain("setLoading(true);");
    expect(html).toContain('<span class="qa-spin" aria-hidden="true" hidden></span><span>检索</span>');
    // 焦点环 0s 出现（不跟着过渡淡入）
    expect(html).toContain("outline: 2px solid var(--action); outline-offset: 2px;");
    // 减少动效：位移/循环动画全关
    expect(html).toContain("@media (prefers-reduced-motion: reduce) {");
    expect(html).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]{0,200}\.hit, \.qa-spin \{ animation: none; \}/);
  });
});

// 启动闪屏同样是自包含原生页（UPG-DESK-BADGE-002 / DESK-MOTION-002）。
function splashHtml(): string {
  const candidates = [
    join(process.cwd(), "..", "..", "packages", "desktop", "splash.html"),
    join(process.cwd(), "..", "desktop", "splash.html"),
  ];
  for (const path of candidates) {
    try {
      const raw = readFileSync(path, "utf8");
      return raw.replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error("找不到 packages/desktop/splash.html");
}

describe("Editorial Ink 3.0：5s 视频开屏（UPG-SPLASH-VIDEO-003）", () => {
  it("唯一视觉源是新 MP4，内嵌字形只做解码失败兜底", () => {
    const html = splashHtml();
    expect(html).toContain('src="./assets/splash-heming-5s.mp4"');
    expect(html).toContain("var VIDEO_MS = 5000;");
    expect(html).toContain(".wordmark.is-fallback {");
    expect(html).toContain("var prog = raw >= 1 ? 1 : 1 - Math.pow(1 - raw, 2.2);");
    expect(html).not.toContain("mix-blend-mode");
    expect(html).not.toContain("filter: invert(1)");
  });
});

describe("Editorial Ink 2.5：随手问按钮几何与结果选择（UPG-DESK-BUTTON-001、SELECT-001）", () => {
  it("按钮：关闭键 32×32 + 44 命中区 + 矢量叉，主键 44px，次级键 36px", () => {
    const html = quickAskHtml();
    // 关闭键：32×32 视觉 + ::after 撑到 44×44；不再是 16px 字号字形
    expect(html).toMatch(/header button \{[\s\S]{0,300}width: 32px; height: 32px;/);
    expect(html).toContain('header button::after { content: ""; position: absolute; inset: -6px; }');
    expect(html).not.toContain("font-size: 16px; line-height: 1");
    // 矢量 X：16px viewBox 24、1.5px 描边
    expect(html).toMatch(/<svg width="16" height="16" viewBox="0 0 24 24"[\s\S]{0,120}stroke-width="1\.5"/);
    expect(html).not.toMatch(/aria-label="收起">×</);
    // 主键：44px 高、15px/500
    expect(html).toMatch(/button\.primary \{[\s\S]{0,220}height: 44px; min-width: 92px;/);
    expect(html).toMatch(/button\.primary \{[\s\S]{0,420}font-size: 15px; font-weight: 500;/);
    expect(html).not.toContain("min-height: 40px; min-width: 76px;");
    // 次级键（转入主会话）：36px 高、14px、实底 --surface
    expect(html).toMatch(/\.hit-actions button \{[\s\S]{0,200}min-height: 36px;/);
    expect(html).toMatch(/\.hit-actions button \{[\s\S]{0,320}font-size: 14px; font-weight: 500;/);
    expect(html).toContain("background: var(--surface); color: var(--text);");
  });

  it("选择：结果列表是 listbox/option，上下键走位 + 回车转入 + 朱砂锚点", () => {
    const html = quickAskHtml();
    // 输入地板：继承 13px → 15px；焦点环 0s 硬描边
    expect(html).toContain("font-family: inherit; font-size: 15px; line-height: 1.5;");
    expect(html).toMatch(/textarea:focus \{[\s\S]{0,200}outline: 2px solid var\(--action\);/);
    expect(html).toContain("transition-duration: 0s;");
    expect(html).not.toContain("box-shadow: 0 0 0 2px color-mix");
    // 语义：listbox + option + 视觉隐藏标签
    expect(html).toContain('role="listbox" aria-label="检索结果"');
    expect(html).toContain('card.setAttribute("role", "option");');
    expect(html).toContain('aria-controls="results"');
    expect(html).toContain('<label class="sr-only" for="question">要检索的问题</label>');
    // 选中态：--subtle-3 底 + 2px 朱砂左锚点
    expect(html).toMatch(/\.hit\[aria-selected="true"\] \{[\s\S]{0,160}background: var\(--subtle-3\);/);
    expect(html).toContain("box-shadow: inset 2px 0 0 var(--seal);");
    // 键盘：上下键 + Enter 转入 + aria-activedescendant
    expect(html).toContain('if (event.key === "ArrowDown" || event.key === "ArrowUp") {');
    expect(html).toContain("setActive(activeIndex + (event.key === \"ArrowDown\" ? 1 : -1));");
    expect(html).toContain('input.setAttribute("aria-activedescendant", el.id);');
    expect(html).toContain("function transferHit(index) {");
    expect(html).toContain("if (activeIndex >= 0 && optionEls[activeIndex]) { transferHit(activeIndex); return; }");
  });
});

// 安装器（packages/setup）也是自包含页面：样式与主进程底色都在仓库里，直接读文件断言。
function setupText(rel: string): string {
  const candidates = [
    join(process.cwd(), "..", "..", "packages", "setup", rel),
    join(process.cwd(), "..", "setup", rel),
  ];
  for (const path of candidates) {
    try {
      return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error(`找不到 packages/setup/${rel}`);
}

function setupBytes(rel: string): number {
  const candidates = [
    join(process.cwd(), "..", "..", "packages", "setup", rel),
    join(process.cwd(), "..", "setup", rel),
  ];
  for (const path of candidates) {
    try {
      return readFileSync(path).length;
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error(`找不到 packages/setup/${rel}`);
}

describe.skipIf(!HAS_SETUP_ASSETS)("Editorial Ink 2.5：安装器纸面、暗色与字体（UPG-SETUP-BADGE-001、SETUP-DESIGN-001）", () => {
  const css = () => setupText("renderer/styles.css").replace(/\/\*[\s\S]*?\*\//g, "");

  it("品牌：朱砂方印 26×26，标签全部抬到 13px 地板，印章改实描边", () => {
    const style = css();
    // .brand-mark 从实心墨块变成 26×26 的朱砂描边方印（对齐 .ui-seal-stamp）
    expect(style).toMatch(/\.brand-mark \{[\s\S]{0,360}width: 26px;\s*height: 26px;/);
    expect(style).toMatch(/\.brand-mark \{[\s\S]{0,460}border: 1px solid var\(--seal\);/);
    expect(style).toMatch(/\.brand-mark \{[\s\S]{0,560}border-radius: 2px;/);
    expect(style).toMatch(/\.brand-mark \{[\s\S]{0,620}color: var\(--seal\);/);
    expect(style).not.toMatch(/\.brand-mark \{[\s\S]{0,200}background: var\(--ink\);/);
    // 10–10.5px 的「大字距全大写标签」全部消失
    expect(style).not.toContain("letter-spacing: 0.3em");
    expect(style).not.toContain("letter-spacing: 0.26em");
    expect(style).not.toContain("letter-spacing: 0.34em");
    expect(style).not.toContain("letter-spacing: 0.24em");
    // 标签地板：brand-kind / step-label / fact dt / note-sig / footline 都是 13px
    for (const rule of [".brand-kind {", ".step-label {", ".fact dt {", ".note-sig {", ".footline {"]) {
      expect(style).toMatch(new RegExp(`${rule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]{0,320}font-size: 13px;`));
    }
    // 整份样式表没有低于 13px 的字号
    const sizes = [...style.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => Number(m[1]));
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(13);
    // 印章：box-shadow 描边换成 1px 实描边，印面文字用 --on-seal（暗色下反成近墨色）
    expect(style).not.toContain("box-shadow: 0 0 0 1px rgba(166, 61, 46, 0.15)");
    expect(style).toContain("border: 1px solid color-mix(in oklab, var(--seal) 25%, transparent);");
    expect(style).toMatch(/\.seal \{[\s\S]{0,320}color: var\(--on-seal\);/);
  });

  it("暗色：跟随系统 + data-theme 出口，首帧窗口底色同步", () => {
    const style = css();
    expect(style).toContain(':root[data-theme="dark"] {');
    expect(style).toContain("@media (prefers-color-scheme: dark) {");
    expect(style).toContain(':root:not([data-theme="light"]) {');
    // 两份暗色变量必须一模一样：亮/暗底座、朱砂、印面字、窗口悬停底
    for (const token of [
      "--paper: #111214;",
      "--paper-raised: #1a1b1f;",
      "--ink: #f2f4f7;",
      "--muted: #9aa0a8;",
      "--seal: #e0785f;",
      "--on-seal: #101010;",
    ]) {
      expect(style.split(token).length - 1).toBe(2);
    }
    // 硬编码的亮色 rgba 只允许存在于亮色令牌定义里，别处一律走令牌（暗色下要翻成白描）
    expect(style.split("rgba(22, 22, 22").length - 1).toBe(2);
    expect(style).toContain("border: 1px solid var(--rule-soft);");
    expect(style).toContain("background: var(--hover-fill);");
    // 主进程首帧底色：跟随 nativeTheme，不会在暗色系统上闪一下纸白
    const main = setupText("main.js");
    expect(main).toMatch(/const \{[^}]*nativeTheme[^}]*\} = require\("electron"\);/);
    expect(main).toContain('backgroundColor: nativeTheme.shouldUseDarkColors ? "#111214" : "#f5f2ea",');
    expect(main).not.toContain('backgroundColor: "#f5f2ea",');
  });

  it("排版与字体：lede 15px、headline 36px、数字收到 38px，woff2 随安装器打包", () => {
    const style = css();
    expect(style).toMatch(/body \{[\s\S]{0,200}font-size: 14px;/);
    expect(style).toMatch(/\.lede \{[\s\S]{0,240}font-size: 15px;/);
    expect(style).toMatch(/\.lede \{[\s\S]{0,300}line-height: 1\.65;/);
    expect(style).toMatch(/\.headline \{[\s\S]{0,320}font-size: 36px;/);
    expect(style).toMatch(/\.headline \{[\s\S]{0,400}font-weight: 500;/);
    expect(style).toContain("letter-spacing: -0.025em;");
    // 72px 的数字比标题还大：收到 38px，让 headline 当主角
    expect(style).not.toContain("font-size: 72px");
    expect(style).toMatch(/\.metric-value \{ font-size: 38px;/);
    // 字体：与主 Web 同一份 woff2，三处 @font-face + 两个字族前置
    expect(style.split("@font-face {").length - 1).toBe(3);
    expect(style).toContain('src: url("./fonts/instrument-sans-latin.woff2") format("woff2");');
    expect(style).toContain('src: url("./fonts/dm-mono-400-latin.woff2") format("woff2");');
    expect(style).toContain('src: url("./fonts/dm-mono-500-latin.woff2") format("woff2");');
    expect(style).toContain('--font-body: "Instrument Sans",');
    expect(style).toContain('--font-mono: "DM Mono",');
    for (const file of ["instrument-sans-latin.woff2", "dm-mono-400-latin.woff2", "dm-mono-500-latin.woff2"]) {
      expect(setupBytes(`renderer/fonts/${file}`)).toBeGreaterThan(10000);
    }
  });
});

describe.skipIf(!HAS_SETUP_ASSETS)("Editorial Ink 2.5：安装器按钮与选择（UPG-SETUP-BUTTON-001、SETUP-SELECT-001）", () => {
  it("按钮：窗口键 36 视觉 / 44 命中 + 矢量图标，次级键 36 高，主键 15px 与真箭头", () => {
    const style = setupText("renderer/styles.css");
    const html = setupText("renderer/index.html");

    // 窗口按钮：36×36 视觉 + 外扩 4px 的命中区，图标换成 1.5px 描边 SVG
    expect(style).toMatch(/\.win-button \{\n  position: relative;\n  width: 36px;\n  height: 36px;/);
    expect(style).toMatch(/\.win-button::after \{\n  content: "";\n  position: absolute;\n  inset: -4px;\n\}/);
    expect(style).toMatch(/\.win-button svg path,[\s\S]{0,200}stroke-width: 1\.5;/);
    expect(html).not.toContain("&#215;");
    expect(html).not.toContain(">&#8212;</button>");
    expect((html.match(/<svg viewBox="0 0 24 24"/g) ?? []).length).toBe(3);

    // 次级按钮：从零内边距的下划线文字变成 36px 高的可点方块，命中区 44
    expect(style).toMatch(/\.text-button \{\n  appearance: none;\n  position: relative;[\s\S]{0,400}min-height: 36px;/);
    expect(style).toMatch(/\.text-button \{[\s\S]{0,700}padding: 0 14px;/);
    expect(style).toMatch(/\.text-button \{[\s\S]{0,900}font-size: 14px;\n  font-weight: 500;/);
    expect(style).toMatch(/\.text-button::after \{\n  content: "";\n  position: absolute;\n  inset: -4px;/);
    expect(style).not.toContain("text-decoration: underline;");
    // 文字动作变体：44px 命中区 + 只在悬停时画出的下划线
    expect(style).toMatch(/\.text-button\.is-link \{\n  min-height: 44px;/);
    expect(style).toContain("background-size: 0% 1px;");
    expect(style).toContain("background-size: calc(100% - 0.8em) 1px;");
    expect(html).toContain('<button class="text-button is-link" id="btn-quit" type="button">退出</button>');
    expect(html).toContain('<button class="text-button is-link" id="btn-cancel" type="button">取消</button>');

    // 主按钮：15px/500、8px 圆角、-1px 悬停、按下回弹、内联 SVG 箭头
    expect(style).toMatch(/\.primary-button \{[\s\S]{0,600}border-radius: 8px;/);
    expect(style).toMatch(/\.primary-button \{[\s\S]{0,800}font-size: 15px;\n  font-weight: 500;/);
    expect(style).toContain("letter-spacing: 0.02em;");
    expect(style).toContain("transform: translateY(-1px);");
    expect(style).toContain("transform: translateY(1px) scale(0.985);");
    expect(style).not.toContain('content: "\\2192"');
    expect((html.match(/class="m-arrow"/g) ?? []).length).toBe(3);
    expect(style).toMatch(/\.primary-button:hover \.m-arrow \.m-arrow-head \{\n  transform: translateX\(3px\);/);

    // 禁用态不再用「浅底 + 纸白字」（1.32:1）：换成有对比度的成对令牌，亮暗各一份
    expect(style.split("--btn-disabled-bg:").length - 1).toBe(3);
    expect(style).toContain("--btn-disabled-bg: #e3ded1;");
    expect(style).toContain("--btn-disabled-ink: #5a554c;");
    expect(style).toContain("--btn-disabled-bg: #2f3136;");
    expect(style).toContain("--btn-disabled-ink: #9aa0a8;");
    expect(style).toMatch(/\.primary-button\[disabled\] \{[\s\S]{0,120}background: var\(--btn-disabled-bg\);/);
  });

  it("选择：勾选框 20×20 朱砂实底，安装位置整行可点，明暗开关可记住", () => {
    const style = setupText("renderer/styles.css");
    const html = setupText("renderer/index.html");
    const js = setupText("renderer/app.js");

    // 勾选框：20×20 / 6px 圆角 / 48%→64% 墨边框 / 朱砂底 + 两段式勾
    expect(style).toMatch(/\.check \{\n  position: relative;[\s\S]{0,300}min-height: 44px;/);
    expect(style).toMatch(/\.check-box \{\n  flex: 0 0 auto;\n  width: 20px;\n  height: 20px;\n  border: 1px solid color-mix\(in oklab, var\(--ink\) 48%, transparent\);/);
    expect(style).toContain("border-radius: 6px;");
    expect(style).toContain(".check:hover .check-box {");
    expect(style).toContain("color-mix(in oklab, var(--ink) 64%, transparent)");
    expect(style).toMatch(/\.check input:checked \+ \.check-box \{\n  background: var\(--seal\);\n  border-color: var\(--seal\);/);
    expect(style).toMatch(/\.check input:checked \+ \.check-box::after \{\n  opacity: 1;\n  transform: rotate\(42deg\) scale\(1\);/);
    expect(style).toContain("border-right: 2px solid var(--on-seal);");
    expect(style).toMatch(/\.check input:focus-visible \+ \.check-box \{[\s\S]{0,120}outline: 2px solid var\(--seal\);/);

    // 安装位置：整行是一个 role=button，点哪里都能换目录
    expect(style).toMatch(/\.path-row \{[\s\S]{0,600}min-height: 48px;/);
    expect(style).toMatch(/\.path-row \{[\s\S]{0,900}border-radius: 8px;\n  cursor: pointer;/);
    expect(html).toContain('<div class="path-row" id="path-row" role="button" tabindex="0" aria-label="更改安装位置">');
    expect(js).toContain('$("path-row").addEventListener("click", chooseDirectory);');
    expect(js).toContain('if (event.key !== "Enter" && event.key !== " ") return;');
    // 内层「更改…」的 click 冒泡到整行，只绑定一次，不重复弹框
    expect(js).not.toContain('$("btn-choose").addEventListener("click", chooseDirectory);');

    // 标题栏明暗开关：默认跟随系统，手动切过就记住
    expect(html).toContain('id="btn-theme"');
    expect(html).toContain('aria-pressed="false"');
    expect(js).toContain('const THEME_KEY = "heming.setup.theme";');
    expect(js).toContain('document.documentElement.dataset.theme = theme;');
    expect(js).toContain('$("btn-theme").addEventListener("click", toggleTheme);');
    expect(js).toContain("initTheme();");

    // 换屏改成 180ms 纯透明度；减少动效里位移动画归零
    expect(style).toMatch(/\.screen\.is-current \{\n  display: block;\n  animation: screen-in 180ms/);
    expect(style).toMatch(/@keyframes screen-in \{\n  from \{ opacity: 0; \}/);
    expect(style).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]{0,400}\.text-button,[\s\S]{0,200}transition: none;/);
  });
});

describe.skipIf(!HAS_SETUP_ASSETS)("Editorial Ink 2.5：安装器动效（UPG-SETUP-MOTION-001）", () => {
  it("落章：过冲曲线（y2 = 1.2）换成项目入场曲线，起手幅度也收小", () => {
    const style = setupText("renderer/styles.css");

    // 基准 §3.2 禁止带过冲的弹性曲线；落章改成 280ms 的 ease-out 收笔
    expect(style).toContain("animation: seal-stamp 280ms cubic-bezier(0.22, 1, 0.36, 1) both;");
    expect(style).not.toContain("0.3, 1.2");
    expect(style).not.toMatch(/cubic-bezier\(\s*0?\.2,\s*0?\.8,\s*0?\.3,\s*1\.2\s*\)/);
    // 起手不再是 1.35 倍 + 12°，改成 1.16 倍 + 10°，落定仍是 -6°
    expect(style).toMatch(/@keyframes seal-stamp \{\n  from \{ opacity: 0; transform: rotate\(-10deg\) scale\(1\.16\); \}/);
    expect(style).toContain("to { opacity: 1; transform: rotate(-6deg) scale(1); }");
  });

  it("进度与预取走合成层；波浪能暂停，系统偏好运行期生效", () => {
    const style = setupText("renderer/styles.css");
    const html = setupText("renderer/index.html");
    const js = setupText("renderer/app.js");

    // 进度：width 动画（触发布局）改成 transform: scaleX(var(--p))
    expect(style).toMatch(/\.progress-fill \{\n  display: block;\n  width: 100%;\n  height: 100%;\n  background: var\(--ink\);\n  transform: scaleX\(var\(--p, 0\)\);\n  transform-origin: left center;/);
    expect(style).toMatch(/\.prefetch-fill \{\n  display: block;\n  width: 100%;[\s\S]{0,200}transform: scaleX\(var\(--p, 0\)\);/);
    expect(style).not.toContain("transition: width 240ms");
    // 不确定态自己带动画：减少动效时停在一条短段上，不能被 scaleX(0) 藏掉
    expect(style).toMatch(/\.progress\.indeterminate \.progress-fill \{[\s\S]{0,300}transform: none;/);

    // JS 侧只写自定义属性，不再碰 width
    expect(js).not.toContain("style.width =");
    expect(js).toContain('fill.style.setProperty("--p", String(clamped / 100));');
    expect(js).toContain('fill.style.removeProperty("--p");');
    expect(js).toContain('fill.style.setProperty("--p", "1");');

    // 波浪：1.5s 位移漂移换成 2.8s 只改透明度的呼吸，并给一个能停的开关
    expect(style).toContain("animation: dot-pulse 2.8s ease-in-out infinite;");
    expect(style).not.toContain("dot-drift");
    expect(style).toContain(".wave.is-paused .dot {\n  animation-play-state: paused;\n}");
    expect(style).toMatch(/\.wave-pause \{\n  position: relative;[\s\S]{0,400}min-height: 32px;/);
    expect(style).toMatch(/\.wave-pause::after \{\n  content: "";\n  position: absolute;\n  inset: -6px;/);
    expect(html).toContain('id="btn-wave-pause"');
    expect(js).toContain("function setWavePaused(paused) {");
    expect(js).toContain('$("btn-wave-pause").addEventListener("click", () => setWavePaused(!wavesPaused));');

    // 减少动效不再只在启动读一次：系统在安装途中改变也要跟着停/恢复
    expect(js).toContain('const query = window.matchMedia("(prefers-reduced-motion: reduce)");');
    expect(js).toContain('query.addEventListener("change"');
    expect(js).toContain("watchMotionPreference();");
    // 只恢复「因为系统偏好被停下」的那一次，不动用户自己按的暂停
    expect(js).toContain("} else if (pausedByPreference) {");
  });
});

// ── Shard 6 · 桌面标题栏与闪屏纸面（UPG-DESK-DESIGN-002 / DESIGN-003）──
// title-bar.js 是纯 Node 模块（不 require electron），闪屏是自包含 HTML，同样直接读文件断言。
function desktopText(rel: string): string {
  const candidates = [
    join(process.cwd(), "..", "..", "packages", "desktop", rel),
    join(process.cwd(), "..", "desktop", rel),
  ];
  for (const path of candidates) {
    try {
      return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error(`找不到 packages/desktop/${rel}`);
}

describe("Editorial Ink 2.5：桌面标题栏令牌与闪屏纸面（UPG-DESK-DESIGN-002、DESIGN-003）", () => {
  it("标题栏：暖纸三档 + 墨色符号，旧冷灰 #fafafa/#666666/#e8eaed 清零", () => {
    const js = desktopText("title-bar.js");
    // 浅色：标题栏取 --panel、窗口取 --subtle、符号取 --muted
    expect(js).toContain('const TITLE_BAR_COLOR = "#fbfaf7";');
    expect(js).toContain('const WINDOW_BACKGROUND = "#f7f6f2";');
    expect(js).toContain('const TITLE_BAR_SYMBOL_COLOR = "#6f6f6f";');
    // 暗色：标题栏取 --surface、窗口取 --subtle、符号取 --ink（不再是偏蓝的 #e8eaed）
    expect(js).toContain('const TITLE_BAR_COLOR_DARK = "#16171a";');
    expect(js).toContain('const WINDOW_BACKGROUND_DARK = "#111214";');
    expect(js).toContain('const TITLE_BAR_SYMBOL_COLOR_DARK = "#f2f4f7";');
    // 旧 Tailwind 遗留中性灰不再作为取值出现（注释里可以提到旧值，但不能出现在引号里被使用）
    expect(js).not.toMatch(/"(?:#fafafa|#666666|#e8eaed)"/);
  });

  it("闪屏：新 5s 视频使用 #fefefe 白底，且不显示跳过提示", () => {
    const js = desktopText("title-bar.js");
    const html = splashHtml();

    expect(js).toContain('const SPLASH_BACKGROUND_LIGHT = "#fefefe";');
    expect(js).toContain('const SPLASH_BACKGROUND_DARK = "#fefefe";');
    expect(html).toContain("--splash-bg: #fefefe;");
    expect(html).toContain('src="./assets/splash-heming-5s.mp4"');
    expect(html).not.toContain('id="skip-hint"');
    expect(html).not.toContain("按 Esc 跳过");
    expect(html).not.toContain("SKIP_HINT_DELAY_MS");
  });
});

// ── Shard 6 · 品牌位图生成器（UPG-DESK-BADGE-003）──
// 三个生成器是纯脚本（Python / Node），产物是提交进仓库的二进制，所以守卫落在两处：
// 脚本里的调色板与字体必须是令牌值，产物 PNG 的 IHDR 尺寸必须与脚本声明的倍率一致。
function repoText(rel: string): string {
  const candidates = [
    join(process.cwd(), "..", "..", rel),
    join(process.cwd(), "..", rel),
  ];
  for (const path of candidates) {
    try {
      return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error(`找不到 ${rel}`);
}

function repoBytes(rel: string): Buffer {
  const candidates = [
    join(process.cwd(), "..", "..", rel),
    join(process.cwd(), "..", rel),
  ];
  for (const path of candidates) {
    try {
      return readFileSync(path);
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error(`找不到 ${rel}`);
}

/** 从 PNG 的 IHDR 读宽高（IHDR 固定在 8 字节签名之后）。 */
function pngSize(buf: Buffer): { width: number; height: number } {
  expect(buf.subarray(1, 4).toString("ascii")).toBe("PNG");
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

describe("Editorial Ink 2.5：品牌位图生成器（UPG-DESK-BADGE-003）", () => {
  it.skipIf(!HAS_SETUP_ASSETS)("安装器素材：INK/SEAL 令牌化、弱化文字分亮暗两档、品牌字改宋体", () => {
    const py = repoText("scripts/make-installer-assets.py");
    // 调色板对齐 tokens：墨 #1a1a1a、纸 #f5f2ea、朱砂 #a63d2e
    expect(py).toContain('INK = "#1a1a1a"');
    expect(py).toContain('PAPER = "#f5f2ea"');
    expect(py).toContain('SEAL = "#a63d2e"');
    // 白底页头的弱化字必须用 MUTE_ON_LIGHT（5.02:1）；旧 #9a9b9f 只有 2.73:1
    expect(py).toContain('MUTE_ON_DARK = "#9aa0a8"');
    expect(py).toContain('MUTE_ON_LIGHT = "#6f6f6f"');
    expect(py).not.toMatch(/["']#9a9b9f["']/);
    expect(py).not.toContain('INK = "#17181a"');
    // 品牌字标走宋体系，黑体品牌字（msyhbd/ FONT_BOLD）退役
    expect(py).toContain('FONT_SERIF = "C:/Windows/Fonts/simsun.ttc"');
    expect(py).not.toContain("msyhbd");
    expect(py).not.toContain("FONT_BOLD");
    expect((py.match(/font\(FONT_SERIF/g) ?? []).length).toBeGreaterThanOrEqual(3);
    // 朱砂印章方块：实底 + 纸色宋体「和」，且 icon 与 sidebar 都用到
    expect(py).toContain("def seal_stamp(");
    expect(py).toMatch(/def seal_stamp\([\s\S]{0,260}fill=SEAL/);
    // 定义 1 处 + 侧栏实际调用 1 处（图标里是内联方块，不走 helper）
    expect((py.match(/seal_stamp\(/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("安装器素材：产物 icon.ico 仍含 7 档尺寸、侧栏/页头几何未变", () => {
    const ico = repoBytes("packages/desktop/build/icon.ico");
    // ICO 头：reserved=0, type=1, count=7
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(7);
    expect(ico.length).toBeGreaterThan(8000);
    const sidebar = repoBytes("packages/desktop/build/installerSidebar.bmp");
    // BMP 头里带 164×314（BITMAPINFOHEADER 在 18/22 字节处，小端；高度为负表示自上而下）
    expect(Math.abs(sidebar.readInt32LE(18))).toBe(164);
    expect(Math.abs(sidebar.readInt32LE(22))).toBe(314);
    const header = repoBytes("packages/desktop/build/installerHeader.bmp");
    expect(Math.abs(header.readInt32LE(18))).toBe(150);
    expect(Math.abs(header.readInt32LE(22))).toBe(57);
  });

  it.skipIf(!HAS_SETUP_ASSETS)("自绘安装器素材：FAINT 换 4.81:1、墨色对齐、品牌字改宋体", () => {
    const py = repoText("scripts/make-setup-assets.py");
    expect(py).toContain('INK = "#1a1a1a"');
    expect(py).toContain('FAINT = "#6f6a5e"');
    expect(py).not.toContain("#8a8578");
    expect(py).not.toContain('INK = "#161616"');
    expect(py).toContain('FONT_SERIF = "C:/Windows/Fonts/simsun.ttc"');
    expect(py).not.toContain("msyhbd");
    // 印章方块用朱砂底 + 纸白字（与 renderer 的 .seal 同一口径）
    expect(py).toContain('SEAL = "#a63d2e"');
    expect(py).toContain('ON_SEAL = "#fbfaf7"');
    expect(py).toMatch(/def seal_stamp\([\s\S]{0,260}fill=SEAL/);
    // splash 仍是 900×620 的 24 位 BMP
    const splash = repoBytes("packages/setup/build/splash.bmp");
    expect(Math.abs(splash.readInt32LE(18))).toBe(900);
    expect(Math.abs(splash.readInt32LE(22))).toBe(620);
    expect(splash.readUInt16LE(28)).toBe(24);
  });

  it("托盘图标：护底圆片（纸底 + 墨环 + 朱砂点），32 与 @2x 两档产物", () => {
    const mjs = repoText("scripts/make-widget-tray-icon.mjs");
    // 旧版单一 #3a3a3a 细环在深色托盘上约 1.6:1，必须换成高对比护底圆片
    expect(mjs).not.toContain("[58, 58, 58]");
    expect(mjs).toContain("plate: [251, 250, 247]");
    expect(mjs).toContain("ring: [26, 26, 26]");
    expect(mjs).toContain("dot: [166, 61, 46]");
    // 深色托盘变体保留在生成器里（尚未接线到 nativeTheme）
    expect(mjs).toContain("plate: [22, 23, 26]");
    expect(mjs).toContain("ring: [242, 244, 247]");
    expect(mjs).toContain("dot: [224, 120, 95]");
    expect(mjs).toContain('"--variant"');
    // 产物：32×32 与 64×64（@2x），都是 RGBA PNG
    const tray = repoBytes("packages/desktop/assets/widget-tray.png");
    expect(pngSize(tray)).toEqual({ width: 32, height: 32 });
    expect(tray[25]).toBe(6); // PNG color type 6 = RGBA
    const tray2x = repoBytes("packages/desktop/assets/widget-tray@2x.png");
    expect(pngSize(tray2x)).toEqual({ width: 64, height: 64 });
    // 代码生成的极简图标不该是几十 KB 的位图
    expect(tray.length).toBeLessThan(2048);
    expect(tray2x.length).toBeLessThan(4096);
  });
});

describe("Editorial Ink 2.5：安装器 NSIS 调色板与设计门禁收紧（UPG-DESK-DESIGN-004）", () => {
  it("NSIS 页面调色板：暖纸底 + 墨色字 + 朱砂进度条，自定义控件逐项设色", () => {
    const nsh = repoText("packages/desktop/build/installer.nsh");
    // MUI2 默认是系统白底黑字，必须显式改成产品的暖纸/墨/朱砂
    expect(nsh).toContain('!define MUI_BGCOLOR "F5F2EA"');
    expect(nsh).toContain('!define MUI_TEXTCOLOR "1A1A1A"');
    expect(nsh).toContain('!define MUI_INSTALLCOLORS "F5F2EA 1A1A1A"');
    expect(nsh).toContain('!define MUI_PROGRESSBAR "A63D2E"');
    // 覆盖 MUI 默认白底：旧口径里没有这组 define
    expect(nsh).not.toContain('MUI_BGCOLOR "FFFFFF"');
    // 必须写在 MUI2 展开之前（这里是 include 文件头部），否则页面宏读不到
    expect(nsh.indexOf('!define MUI_BGCOLOR "F5F2EA"')).toBeLessThan(nsh.indexOf("!macro customWelcomePage"));
    // nsDialogs 控件不吃 MUI_BGCOLOR：四个控件都要 SetCtlColors
    const colorCalls = nsh.match(/SetCtlColors /g) ?? [];
    expect(colorCalls.length).toBeGreaterThanOrEqual(4);
    expect(nsh).toMatch(/SetCtlColors \$hemingKeepDataCheckbox "1A1A1A" "F5F2EA"/);
    expect(nsh.indexOf("SetCtlColors")).toBeGreaterThan(nsh.indexOf("nsDialogs::Create"));
    // 位图资产仍挂在 electron-builder 的 nsis 配置里（三张 BMP + include）
    const pkg = repoText("packages/desktop/package.json");
    expect(pkg).toContain('"installerHeader": "installerHeader.bmp"');
    expect(pkg).toContain('"installerSidebar": "installerSidebar.bmp"');
    expect(pkg).toContain('"uninstallerSidebar": "uninstallerSidebar.bmp"');
    expect(pkg).toContain('"include": "installer.nsh"');
  });

  it.skipIf(!HAS_SETUP_ASSETS)("设计门禁：字号档位收口到 5、新增观察项、静态页纳入审计", () => {
    const audit = repoText("scripts/design-audit.mjs");
    // 旧口径 7 档已废弃：7 档说明页面里藏着「随手加的」字号
    expect(audit).toContain("fontTiers: 5,");
    expect(audit).not.toContain("fontTiers: 7,");
    // spec §4.4 的两条观察项：<13px 文本与 <44px 命中区（先记账，不判红）
    expect(audit).toContain("labelUnder13Count");
    expect(audit).toContain("hitUnder44Count");
    expect(audit).toContain("WARN_LIMITS");
    expect(audit).toContain("report.warnings");
    // 静态页目标：随手问浮窗 / 启动闪屏 / 自绘安装器，浅深 × 常规/减少动效
    expect(audit).toContain("const STATIC_TARGETS = [");
    expect(audit).toContain('"packages/desktop/quick-ask.html"');
    expect(audit).toContain('"packages/desktop/splash.html"');
    expect(audit).toContain('"packages/setup/renderer/index.html"');
    expect(audit).toContain('const REDUCED = flag("reduced");');
    expect(audit).toContain('{ name: "prefers-reduced-motion", value: motion }');
    // 减少动效下不许有还在跑的动画（占了媒体查询却不动 = 假支持）
    expect(audit).toContain('["运行中动画", m.runningAnimations, 0, "="]');
    expect(audit).toContain("document.getAnimations()");
    // 三个静态目标文件必须真实存在（file:// 打开的都是仓库内文件）
    expect(repoText("packages/desktop/quick-ask.html")).toContain("<main>");
    expect(repoText("packages/desktop/splash.html")).toContain("prefers-reduced-motion");
    expect(repoText("packages/setup/renderer/index.html")).toContain('class="headline"');
  });

  it("字号地板：12px 元信息与 16px 工具名收口到 13px，读屏专享文字不计入档位", () => {
    // 12px 违反 13px 标签地板；16px 混在 12/13px 的规则行里，让「高级」页凭空多出两档
    for (const file of [
      "packages/web/src/components/HitlPolicyCard.tsx",
      "packages/web/src/components/ContextSettingsCard.tsx",
      "packages/web/src/components/StorageUsageCard.tsx",
      "packages/web/src/components/ux/OnboardingCard.tsx",
    ]) {
      expect(repoText(file), `${file} 应改用 13px 档`).not.toContain("text-ui-xs");
    }
    // 12px 的另一个来源是 .ui-micro：旧首页曾用它放页脚元信息
    // （只看 className 里的用法——注释里提到旧值不算违规）。
    expect(repoText("packages/web/src/components/SettingsPage.tsx")).not.toMatch(/className="[^"]*ui-micro/);
    const hitl = repoText("packages/web/src/components/HitlPolicyCard.tsx");
    expect(hitl).not.toContain("font-mono text-body");
    expect(hitl).toContain("font-mono text-ui-sm");
    // 只给读屏器的文字（1px + clip）继承 body 16px 却永不绘制，必须从档位统计里剔除
    const audit = repoText("scripts/design-audit.mjs");
    expect(audit).toContain("const screenReaderOnly = (el) => {");
    expect(audit).toContain("if (screenReaderOnly(p)) {");
    expect(audit).toContain("hiddenTextCount: hiddenText,");
    // 收紧档位时要知道「这一档的字在哪个元素上」，否则只能瞎猜改哪个组件
    expect(audit).toContain("where: el.tagName.toLowerCase()");
    expect(audit).toContain("const ONLY_PAGE = arg(\"page\");");
  });
});

// 开屏工作台是自包含的静态页（单一真源是 scripts/build_preview.py，预览产物入库供直接打开）。
// spec 里写的是旧版 WebGL/atlas 版本，现在是 1080p 视频驱动，所以这一轮只做预览控件
// （主题分段控件 + 减弱动态开关 + 按钮几何），生成器与产物两处都要守住。
describe.skipIf(!HAS_SPLASH_WORKBENCH)("Editorial Ink 2.5：开屏工作台预览控件（UPG-SPLASH-SELECT-001、BUTTON-001）", () => {
  it("主题：单键循环换成 系统/浅色/深色 分段控件，令牌对齐暖纸与朱砂", () => {
    const py = repoText("splash-pipa-workbench/scripts/build_preview.py");
    // 地面从纯白换成暖纸：视频是白底墨画走 multiply 混合，纸色偏冷会露出一截白边
    expect(py).toContain("--splash-bg: #fbfaf7;");
    expect(py).not.toContain("--splash-bg: #ffffff;");
    expect(py).toContain("--seal: #a63d2e;");
    expect(py).toContain("--seal: #e0785f;");
    // 暗色墨色与其它栈对齐（旧值偏蓝的 #e8eaed）
    expect(py).toContain("--ink: #f2f4f7;");
    expect(py).not.toContain("--ink: #e8eaed;");
    // 三段单选：radiogroup + 三个 radio，系统档删属性、其余写 data-theme
    expect(py).toContain('role="radiogroup"');
    expect(py).toContain('data-theme-mode="system"');
    expect(py).toContain('data-theme-mode="light"');
    expect(py).toContain('data-theme-mode="dark"');
    expect(py).toContain("function applyThemeMode(mode) {");
    expect(py).toContain("if (mode === 'system') document.documentElement.removeAttribute('data-theme');");
    // 减弱动态开关：改 html 上的类，而不是改系统设置；运行期偏好变化也要跟上
    expect(py).toContain('id="btnReduced"');
    expect(py).toContain('role="switch"');
    expect(py).toContain("classList.toggle('is-reduced-motion')");
    expect(py).toContain("function syncReduced() {");
    expect(py).toContain("prefersReduced.addEventListener('change'");
    // 旧的单键循环控件必须清零
    expect(py).not.toContain('id="btnTheme"');
  });

  it("按钮：预览键 36px 高 / 13px / 圆角 8 + 44 命中区与朱砂焦点环", () => {
    const py = repoText("splash-pipa-workbench/scripts/build_preview.py");
    // 旧的 12px / 999px 药丸 / 28px 高控件清零
    expect(py).not.toContain(".preview-bar button {");
    expect(py).toContain(".pv-btn {");
    expect(py).toMatch(/\.pv-btn \{[\s\S]{0,220}height: 36px;/);
    expect(py).toMatch(/\.pv-btn \{[\s\S]{0,320}font-size: 13px;/);
    expect(py).toMatch(/\.pv-btn \{[\s\S]{0,420}border-radius: 8px;/);
    // 视觉 36 + inset -4 = 44 命中区；seg-btn 28 + inset -6 = 40，靠 ::after 补齐
    expect(py).toContain('.pv-btn::after { content: ""; position: absolute; inset: -4px; }');
    expect(py).toContain('.seg-btn::after { content: ""; position: absolute; inset: -6px; }');
    expect(py).toContain(".preview-bar :is(.seg-btn, .switch, .pv-btn):focus-visible {");
    expect(py).toContain("outline: 2px solid var(--seal);");
    // 分段控件是三态里唯一需要「选中即抬升」的，靠 aria-checked 表达
    expect(py).toContain('.seg-btn[aria-checked="true"] {');
    expect(py).toContain('.switch[aria-checked="true"] .switch-knob { transform: translateX(16px); }');
    // 生成物的脚本必须是合法的（f-string 里花括号错写成单写会直接语法错）
    const preview = repoText("splash-pipa-workbench/preview/splash-combined.html");
    expect(preview).toContain('class="preview-bar" role="group" aria-label="开屏预览控制"');
    expect(preview).toContain('role="radiogroup"');
    expect(preview).toContain(">系统</button>");
    expect(preview).toContain(">浅色</button>");
    expect(preview).toContain(">深色</button>");
    expect(preview).toContain('id="btnReplay"');
    expect(preview).toContain('class="ui-kbd"');
    // 预览产物里不能漏出双写花括号（那说明它被当成 f-string 直接渲染了）
    expect(preview).not.toContain("{{");
    expect(preview).not.toContain("}}");
    // 生成物必须已经按「系统偏好 OR 开关」判断减少动效
    expect(preview).toContain("document.documentElement.classList.contains('is-reduced-motion')");
  });
});

describe.skipIf(!HAS_SPLASH_WORKBENCH)("Editorial Ink 2.5：开屏动效令牌与减少动效（UPG-SPLASH-MOTION-001）", () => {
  it("动效收敛到两条令牌曲线，不再散落 ease 与自定义贝塞尔", () => {
    const py = repoText("splash-pipa-workbench/scripts/build_preview.py");
    // 两条曲线就是「进入」与「机械」，与 packages/web/src/lib/tokens.ts 的 MOTION 同源
    expect(py).toContain("--m-ease-enter: cubic-bezier(.22, 1, .36, 1);");
    expect(py).toContain("--m-ease: cubic-bezier(.2, .8, .2, 1);");
    expect(py).toContain("--m-press: 90ms;");
    // 粒子 / 核心 / 隐去的手写字都改用令牌
    expect(py).toMatch(/\.particle \{[^}]*transition: transform 1\.5s var\(--m-ease-enter\);/);
    expect(py).toMatch(/\.core \{[^}]*transition: transform 400ms var\(--m-ease-enter\);/);
    expect(py).toContain("transition: opacity 200ms var(--m-ease-enter);");
    // 旧写法清零
    expect(py).not.toContain("transition: transform 0.4s ease;");
    expect(py).not.toContain("cubic-bezier(0.22, 0.61, 0.36, 1)");
    expect(py).not.toContain("transition: opacity 200ms ease;");
  });

  it("减少动效下关掉过渡，并取消上一轮遗留的 rAF", () => {
    const py = repoText("splash-pipa-workbench/scripts/build_preview.py");
    const preview = repoText("splash-pipa-workbench/preview/splash-combined.html");
    for (const src of [py, preview]) {
      expect(src).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\{?\s*\.particle, \.core, \.wordmark\.fading, \.seal-dot \{\{? transition: none !important; \}\}?/);
      expect(src).toMatch(/html\.is-reduced-motion \.particle,\s*html\.is-reduced-motion \.core,\s*html\.is-reduced-motion \.wordmark\.fading,\s*html\.is-reduced-motion \.seal-dot \{\{? transition: none !important; \}\}?/);
      // 重播必须先取消上一轮 rAF，否则会去改已经被移出文档的粒子
      expect(src).toContain("var particleRaf = 0;");
      expect(src).toContain("cancelAnimationFrame(particleRaf)");
      // 「减少动效」写的 inline transition 必须清掉，否则切回正常动效后核心不再缩放
      expect(src).toContain("core.style.removeProperty('transition')");
    }
    // 生成物里不能残留双写花括号（f-string 写错的指纹）
    expect(preview).not.toContain("{{");
  });
});

describe.skipIf(!HAS_SPLASH_WORKBENCH)("Editorial Ink 2.5：开屏品牌印记（UPG-SPLASH-BADGE-001）", () => {
  it("焦点盘去掉径向光晕，改为平面圆盘；朱砂句点落在收笔处", () => {
    const py = repoText("splash-pipa-workbench/scripts/build_preview.py");
    const preview = repoText("splash-pipa-workbench/preview/splash-combined.html");
    for (const src of [py, preview]) {
      // 基准 §5.1 禁用径向光晕：令牌定义与 box-shadow 都要清零
      expect(src).not.toContain("--ink-shadow");
      expect(src).not.toContain("0 0 20px");
      // 32px 纯色平面焦点盘
      expect(src).toMatch(/\.core \{\{?\s*position: absolute;[\s\S]{0,220}?width: 32px; height: 32px;/);
      // 落款句点：位置取自 1080p 视频最后一帧的收笔处（0.951 / 0.506）
      expect(src).toMatch(/\.seal-dot \{\{?[\s\S]{0,300}?left: 96\.2%;/);
      expect(src).toMatch(/\.seal-dot \{\{?[\s\S]{0,400}?background: var\(--seal\);/);
      expect(src).toMatch(/\.seal-dot\.visible \{\{? opacity: 1; transform: scale\(1\); \}\}?/);
      // 手写 SVG 的朱砂句点契约节点（与 packages/desktop/splash.html 同名同坐标）
      expect(src).toContain('<circle class="wordmark-dot" id="wordmark-dot" cx="371" cy="101" r="4" />');
      expect(src).toMatch(/\.wordmark-dot \{\{? fill: var\(--seal\); stroke: none; \}\}?/);
    }
    // 生产版（覆盖桌面 splash 时）也要带上句点，否则桌面端那句「手写末尾有朱砂点」会丢
    const handoff = repoText("splash-pipa-workbench/handoff/splash.html");
    expect(handoff).toContain('id="sealDot"');
    expect(handoff).toContain('class="wordmark-dot"');
  });

  it("句点与核心同拍点亮，重播与减少动效都不落空", () => {
    const preview = repoText("splash-pipa-workbench/preview/splash-combined.html");
    expect(preview).toContain('<div class="seal-dot" id="sealDot" aria-hidden="true"></div>');
    // 与核心同一拍点亮
    expect(preview).toMatch(/getElementById\('core'\)\.classList\.add\('visible'\);[\s\S]{0,120}?getElementById\('sealDot'\)\.classList\.add\('visible'\);/);
    // 重播复位
    expect(preview).toContain("sealDot.classList.remove('visible')");
    expect(preview).toContain("sealDot.style.removeProperty('transition')");
    // 减少动效分支静态可见
    expect(preview).toContain("sealDot.style.transition = 'none'");
    expect(preview).toContain("sealDot.classList.add('visible')");
    // 减少动效下不做句点过渡
    expect(preview).toMatch(/\.wordmark\.fading, \.seal-dot \{ transition: none !important; \}/);
    expect(preview).not.toContain("{{");
  });
});

describe.skipIf(!HAS_SPLASH_WORKBENCH)("Editorial Ink 2.5：开屏版面与字体令牌（UPG-SPLASH-DESIGN-001）", () => {
  const generator = () => repoText("splash-pipa-workbench/scripts/build_preview.py");
  const preview = () => repoText("splash-pipa-workbench/preview/splash-combined.html");
  const handoff = () => repoText("splash-pipa-workbench/handoff/splash.html");

  it("字体：三份 woff2 随 assets/fonts 走，正文与键帽各走一条令牌", () => {
    for (const src of [generator(), preview(), handoff()]) {
      // 两条字体令牌与三个 @font-face（"Instrument Sans" 可变字重 + DM Mono 400/500）
      expect(src).toContain("--font-body:");
      expect(src).toContain("--font-mono:");
      expect(src.match(/@font-face/g)?.length).toBe(3);
      expect(src).toMatch(/@font-face \{\{?\s*font-family: "Instrument Sans"/);
      expect(src.match(/font-family: "DM Mono"/g)?.length).toBe(2);
      // 正文走令牌，且不再把系统栈写成首选
      expect(src).toContain("font-family: var(--font-body);");
      expect(src).not.toContain('font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;');
    }
    // 生成器用 video_prefix 拼路径；预览取 ../assets，生产版取 ./assets
    expect(generator()).toContain('src: url("{video_prefix}/fonts/instrument-sans-latin.woff2")');
    expect(preview()).toContain('url("../assets/fonts/instrument-sans-latin.woff2")');
    expect(handoff()).toContain('url("./assets/fonts/instrument-sans-latin.woff2")');
    for (const file of ["instrument-sans-latin.woff2", "dm-mono-400-latin.woff2", "dm-mono-500-latin.woff2"]) {
      expect(preview()).toContain(file);
      expect(handoff()).toContain(file);
      expect(repoBytes(`splash-pipa-workbench/assets/fonts/${file}`).length).toBeGreaterThan(10240);
    }
    // 键帽只在预览版出现，走等宽令牌
    expect(preview()).toContain("font-family: var(--font-mono);");
  });

  it("HANDOFF.md 补上接入必读：字体/句点重测/滤镜范围/旧描述失效", () => {
    const doc = repoText("splash-pipa-workbench/HANDOFF.md");
    expect(doc).toContain("## 3. 接入前必读：六个坑");
    expect(doc).toContain("assets/fonts/` 一起复制");
    expect(doc).toContain("视频一旦重新生成，这两个百分比必须重测");
    expect(doc).toContain("不能**提到 `.video-stage` 上");
    expect(doc).toContain("旧版描述已全部失效");
    expect(doc).toContain('"D:\\Heming\\splash-pipa-workbench\\assets\\fonts"');
    expect(doc).toContain("## 4. 主开发智能体接入步骤");
    expect(doc).toContain("## 5. 本地预览与自检");
    expect(doc).toContain("4.13 MB");
    expect(doc).toContain("8.67 MB");
  });
});

describe("Editorial Ink 2.5：信息中枢双主题令牌（UPG-INFO-DESIGN-001 前半）", () => {
  it("theme.py：亮暗两套调色板、QSS 全由令牌生成、旧蓝清零", () => {
    const py = repoText("packages/infohub/infohub/ui/theme.py");
    // 双主题同键，暗色走深灰墨而不是纯黑
    expect(py).toContain("PALETTES: dict[str, dict[str, str]] = {");
    expect(py).toContain('"light": {');
    expect(py).toContain('"dark": {');
    for (const hex of ["#f5f2ea", "#fbfaf7", "#a63d2e", "#1a1a1a", "#111214", "#16171a", "#f2f4f7", "#e0785f", "#9aa0a8"]) {
      expect(py).toContain(hex);
    }
    // 通用蓝一处都不许留
    for (const blue of ["#2f6fed", "#eaf1ff", "#2560d4", "#a9c0f5"]) {
      expect(py).not.toContain(blue);
    }
    // QSS 由令牌生成，系统主题探测与两套产物都在
    expect(py).toContain("def build_qss(dark: bool = False)");
    expect(py).toContain("QSS = build_qss(False)");
    expect(py).toContain("QSS_DARK = build_qss(True)");
    expect(py).toContain("def html_palette(dark: bool = False)");
    expect(py).toContain("def system_prefers_dark()");
    expect(py).toContain("def _fill(template: str, colors");
    // 模板主体里不允许出现裸色值——颜色只能走 @令牌
    const start = py.indexOf('_QSS_TEMPLATE = """');
    expect(start).toBeGreaterThan(0);
    const end = py.indexOf('"""', start + 20);
    const template = py.slice(start, end);
    expect(template).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(template).toContain("@subtle");
    expect(template).toContain("@seal");
  });

  it("四处接线：主窗/设置/智能体对话按系统主题生成样式，浏览器默认样式不再写死白底蓝链", () => {
    const main = repoText("packages/infohub/infohub/ui/main_window.py");
    expect(main).toContain("from .theme import build_qss, html_palette, system_prefers_dark");
    expect(main).toContain("self._dark = system_prefers_dark()");
    expect(main).toContain("self.setStyleSheet(build_qss(self._dark))");
    expect(main).not.toContain("self.setStyleSheet(QSS)");
    expect(main).toContain("_palette = html_palette(self._dark)");
    expect(main).not.toContain('"body { background:#ffffff; } a { color:#2f6fed; text-decoration:none; }"');

    const settings = repoText("packages/infohub/infohub/ui/settings.py");
    expect(settings).toContain("from .theme import build_qss, html_palette, system_prefers_dark");
    expect(settings).toContain("build_qss(self._dark)");

    const dialog = repoText("packages/infohub/infohub/ui/agent_dialog.py");
    expect(dialog).toContain("from .theme import build_qss, html_palette, system_prefers_dark");
    expect(dialog).toContain("self.setStyleSheet(build_qss(self._dark))");
    expect(dialog).toContain('"ok": ("完成", "success")');
    // 对话窗旧硬编码灰底与蓝字清零
    expect(dialog).not.toContain("#f7f8fa");
    expect(dialog).not.toContain("#6b7280");

    // 测试侧：双主题对比度与生成逻辑必须被显式锁住
    const tests = repoText("packages/infohub/tests/test_theme.py");
    expect(tests).toContain("def test_light_small_text_contrast_is_at_least_4_5");
    expect(tests).toContain("def test_dark_small_text_contrast_is_at_least_4_5");
    expect(tests).toContain("def test_qss_is_generated_from_palettes");
    expect(tests).toContain("def test_system_prefers_dark_is_boolean_and_does_not_raise_without_app");
  });
});


describe("Editorial Ink 2.5：信息中枢版面与主题收口（UPG-INFO-DESIGN-001 后半）", () => {
  it("聊天与简报改语义块，来源与正文颜色走调色板", () => {
    const main = repoText("packages/infohub/infohub/ui/main_window.py");

    // HTML4 表格气泡清零：收件/自发改用 div 后，表格与 bgcolor 不应再出现
    // 注释里提到旧写法不算，锚住真实标记与渲染属性
    expect(main).not.toContain("<td");
    expect(main).not.toContain("<table width");
    expect(main).not.toContain("cellpadding");
    expect(main).not.toContain("bgcolor=");

    // 来源色改语义令牌，未知来源落 muted
    expect(main).toContain('SOURCE_TONE = {"qq": "seal", "wechat": "success"}');
    expect(main).toContain("def source_color(source: str, colors: dict[str, str] | None = None) -> str:");
    expect(main).toContain('colors.get("muted", "#6f6f6f")');

    // 版面取当前主题调色板 + 品牌字体
    expect(main).toContain("def _html(self) -> dict[str, str]:");
    expect(main).toContain("html_palette(self._dark)");
    expect(main).toContain('setFamilies(["Instrument Sans", "Microsoft YaHei UI", "Segoe UI"])');
    expect(main).toContain("setPointSizeF(10.5)");

    // 旧硬编码色清零
    for (const hex of ["#2f6fed", "#1f2329", "#e9f1ff", "#d64545", "#8a6d3b", "#a0a6af", "#8b929c"]) {
      expect(main).not.toContain(hex);
    }
  });

  it("设置页状态色走调色板，主题扁平化，摘要稿取调色板", () => {
    const settings = repoText("packages/infohub/infohub/ui/settings.py");
    expect(settings).toContain("from .theme import build_qss, html_palette, system_prefers_dark");
    expect(settings).toContain("self._palette = html_palette(self._dark)");
    expect(settings).toContain("build_qss(self._dark)");
    expect(settings).toContain("def _tone(self, widget: QLabel, name: str) -> None:");
    // 静态方法里写 self 会在信号槽里抛 NameError 并把 Qt 进程 abort 掉，这里显式反锁
    expect(settings).not.toMatch(/@staticmethod\s+def _set_result/);
    for (const hex of ["#1f9d63", "#c0392b", "#b26a00", "#8b929c"]) {
      expect(settings).not.toContain(hex);
    }

    const theme = repoText("packages/infohub/infohub/ui/theme.py");
    // 页签从「下划线条 + 外框」改成分段胶囊，pane 不再有边框
    expect(theme).toContain("QTabWidget::pane { border: none; top: 0; }");
    expect(theme).toContain("QGroupBox { border: none; border-top: 1px solid @line; border-radius: 0; margin-top: 12px; padding: 10px 0 4px 0; color: @ink; }");

    const digest = repoText("packages/infohub/infohub/digest.py");
    expect(digest).toContain("def to_html(digest: Digest, palette: dict[str, str] | None = None) -> str:");
    expect(digest).toContain("from .ui.theme import html_palette");
    for (const hex of ["#f4f6fb", "#c0392b"]) {
      expect(digest).not.toContain(hex);
    }
  });
});

describe("Editorial Ink 2.5：信息中枢状态徽标与品牌茶标（UPG-INFO-BADGE-001）", () => {
  it("元信息标签抬到 13px 地板，品牌旁挂朱砂茶标", () => {
    const theme = repoText("packages/infohub/infohub/ui/theme.py");
    // 11px 的 #sectionTitle / #convMeta / 状态栏 / #hint 全部收口到 13px
    expect(theme).not.toContain("font-size: 11px");
    expect(theme).toContain("QLabel#sectionTitle { color: @muted; font-size: 13px; font-weight: 500; }");
    expect(theme).toContain("QLabel#convMeta { color: @muted; font-size: 13px; }");
    expect(theme).toContain("QStatusBar QLabel { color: @muted; font-size: 13px; }");
    expect(theme).toContain("QLabel#hint { color: @muted; font-size: 13px; }");
    // 茶标：朱砂底 + 纸色字，24×24 由 main_window 定
    expect(theme).toContain(
      "QLabel#sealStamp { color: @on_seal; background: @seal; border-radius: 6px; font-size: 13px; font-weight: 600; }",
    );
    // 语义软底令牌两套都要有（徽标背景用，不能拿正色铺满）
    expect(theme).toContain('"success_soft": "#eaf5ee"');
    expect(theme).toContain('"warn_soft": "#fdf3e3"');
    expect(theme).toContain('"danger_soft": "#fef3f2"');
    expect(theme).toContain('"success_soft": "#132a1c"');
    expect(theme).toContain('"danger_soft": "#2a0f0f"');

    const main = repoText("packages/infohub/infohub/ui/main_window.py");
    expect(main).toContain("def seal_icon(size: int = 32) -> QIcon:");
    expect(main).toContain('painter.drawText(pixmap.rect(), Qt.AlignCenter, "讯")');
    expect(main).toContain("stamp.setObjectName(\"sealStamp\")");
    expect(main).toContain("stamp.setFixedSize(24, 24)");
    // 托盘 + 窗口图标都用品牌茶标
    expect(main.match(/seal_icon\(32\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(main).not.toContain("SP_MessageBoxInformation");
  });

  it("来源徽标 22px 语义底，状态用色点而非 ✓/✗ 字符", () => {
    const main = repoText("packages/infohub/infohub/ui/main_window.py");
    // 22px 高 / 13px 字 / 6px 圆角 / 语义软底（第 113 轮起样式上收到 QSS，徽标只留 tone 属性）
    expect(main).toContain("badge_label.setFixedHeight(22)");
    expect(main).toContain('badge_label.setObjectName("rowBadge")');
    expect(main).toContain('badge_label.setProperty("tone", tone or "muted")');
    const themeSrc = repoText("packages/infohub/infohub/ui/theme.py");
    expect(themeSrc).toContain(
      "QLabel#rowBadge { border-radius: 6px; padding: 0 8px; font-size: 13px; font-weight: 500;",
    );
    expect(themeSrc).toContain(`QLabel#rowBadge[tone="seal"] {`);
    expect(main).toContain('tone: str = "",');
    // 三个来源列表（日程 / 会话 / 搜索）都显式传 tone
    expect(main.match(/tone=SOURCE_TONE\.get\(/g)?.length).toBe(3);
    // 状态栏与同步提示改用语义圆点
    expect(main).not.toContain("✓");
    expect(main).not.toContain("✗");
    expect(main).toContain("&#9679;");
    expect(main).toContain("tone_dot('success')");
    expect(main).toContain('mark = "● 已同步" if ok else "● 同步失败"');

    const tests = repoText("packages/infohub/tests/test_theme.py");
    expect(tests).toContain("def test_label_rules_use_13px_floor_and_a_brand_seal():");
    expect(tests).toContain("def test_semantic_soft_surfaces_keep_badge_text_readable():");
  });
});

describe("Editorial Ink 2.5：信息中枢动效基元（UPG-INFO-MOTION-001）", () => {
  it("动效基元自带减少动效开关，进度条走插值而不是系统跑马灯", () => {
    const motion = repoText("packages/infohub/infohub/ui/motion.py");
    expect(motion).toContain("SPI_GETCLIENTAREAANIMATION = 0x1042");
    expect(motion).toContain("SPIN_PERIOD_MS = 700");
    expect(motion).toContain("PROGRESS_EASE_MS = 240");
    expect(motion).toContain("def system_reduce_motion() -> bool:");
    expect(motion).toContain("class SpinnerBadge(QWidget):");
    expect(motion).toContain("class SmoothProgressBar(QProgressBar):");
    expect(motion).toContain("class ResultPill(QLabel):");
    expect(motion).toContain("def set_busy(widget: QWidget, busy: bool) -> None:");
    expect(motion).toContain("QEasingCurve.OutCubic");
    // 减少动效时冻结成静态环：不再启动计时器
    expect(motion).toMatch(/if running and not self\._reduced:\s*\n\s*self\._timer\.start\(\)/);
    expect(motion).toMatch(/start = -90\.0 if self\._reduced else -self\._angle/);

    const main = repoText("packages/infohub/infohub/ui/main_window.py");
    expect(main).toContain("from .motion import SmoothProgressBar, SpinnerBadge, set_busy");
    expect(main).toContain("self.progress = SmoothProgressBar()");
    expect(main).toContain("self.spinner = SpinnerBadge(size=16)");
    expect(main).toContain("self.progress.animate_to(current, total)");
    expect(main).toContain("self.progress.setVisible(False)");
    // 系统 indeterminate 跑马灯必须清零
    expect(main).not.toContain("setRange(0, 0)");
    expect(main).not.toContain("QProgressBar()");
  });

  it("测试/运行按钮有 rest→busy→done 状态机与语义胶囊", () => {
    const settings = repoText("packages/infohub/infohub/ui/settings.py");
    expect(settings).toContain("self.push_test_label = ResultPill()");
    expect(settings).toContain("self.llm_test_label = ResultPill()");
    expect(settings).toContain("self.push_spinner = SpinnerBadge(size=14)");
    expect(settings).toContain("self.llm_spinner = SpinnerBadge(size=14)");
    expect(settings).toContain("self.bot_spinner = SpinnerBadge(size=14)");
    expect(settings).toContain("set_busy(self.push_test_btn, True)");
    expect(settings).toContain("set_busy(self.llm_test_btn, True)");
    expect(settings).toContain("set_busy(self.bot_restart, True)");
    expect(settings).toContain('show_result("测试中…", "muted")');
    expect(settings).toContain('("已连接：" if ok else "失败：")');
    expect(settings).not.toContain("push_test_label.setText(");
    expect(settings).not.toContain("llm_test_label.setText(");

    const agent = repoText("packages/infohub/infohub/ui/agent_dialog.py");
    expect(agent).toContain("self.spinner = SpinnerBadge(size=14)");
    expect(agent).toContain("self.result_pill = ResultPill()");
    expect(agent).toContain("set_busy(self.run_btn, running)");
    expect(agent).toContain('"全部完成" if ok else "有用例失败"');

    const theme = repoText("packages/infohub/infohub/ui/theme.py");
    expect(theme).toContain("max-height: 3px; min-height: 3px");
    expect(theme).toContain("QLabel#resultPill {");
    expect(theme).toContain('QPushButton[busy="true"]');
    // 前缀坑：长令牌优先替换，否则 @success_soft 会被 @success 截断
    expect(theme).toContain("for key in sorted(colors, key=len, reverse=True):");

    const motionTests = repoText("packages/infohub/tests/test_motion.py");
    for (const name of [
      "def test_spinner_freezes_to_a_static_ring_when_reduced() -> None:",
      "def test_spinner_rotates_when_motion_is_allowed() -> None:",
      "def test_smooth_progress_interpolates_then_snaps_under_reduced_motion() -> None:",
      "def test_result_pill_carries_semantic_tone() -> None:",
      "def test_set_busy_drives_button_property_and_enabled_state() -> None:",
    ]) {
      expect(motionTests).toContain(name);
    }
    const themeTests = repoText("packages/infohub/tests/test_theme.py");
    expect(themeTests).toContain(
      "def test_motion_primitives_are_styled_and_tokens_fill_in_longest_first():",
    );
  });
});
describe("Editorial Ink 2.5：信息中枢选择控件与列表行（UPG-INFO-SELECT-001）", () => {
  it("下拉 / 勾选 / 数值 / 页签都换成纸墨样式", () => {
    const theme = repoText("packages/infohub/infohub/ui/theme.py");
    // 下拉框：36px 高、8px 圆角、右侧留出 26px 自绘箭头位
    expect(theme).toContain(
      "QComboBox { border: 1px solid @line; border-radius: 8px; padding: 6px 32px 6px 10px; background: @surface; color: @ink; min-width: 90px; min-height: 36px; }",
    );
    expect(theme).not.toContain("QComboBox::drop-down { border: none; width: 18px; }");
    expect(theme).toContain("QComboBox::drop-down { border: none; width: 26px; }");
    // 原生箭头关掉（高 DPI 下发虚），箭头由 controls.py 现画
    expect(theme).toContain("QComboBox::down-arrow { image: none; width: 0; height: 0; }");
    // 弹出列表必须显式上主题，否则会退回 Win32 白底 + 系统蓝选中
    expect(theme).toContain(
      "QComboBox QAbstractItemView { background: @panel; color: @ink; border: 1px solid @line; border-radius: 8px; padding: 4px; outline: none; selection-background-color: @seal_soft; selection-color: @seal; }",
    );
    expect(theme).toContain(
      "QCheckBox::indicator { width: 18px; height: 18px; border-radius: 5px; border: 1px solid @line_strong; background: @panel; }",
    );
    expect(theme).toContain(
      "QCheckBox::indicator:checked { background: @seal; border: 1px solid @seal; }",
    );
    expect(theme).toContain(
      "QSpinBox, QTimeEdit { border: 1px solid @line; border-radius: 8px; padding: 5px 28px 5px 8px; background: @surface; color: @ink; min-height: 36px; }",
    );
    expect(theme).toContain(
      "QSpinBox::up-button, QTimeEdit::up-button { subcontrol-origin: border; subcontrol-position: top right; width: 24px; border: none; background: transparent; }",
    );
    // 分段胶囊页签：--subtle 轨道 + 选中项抬成 --surface
    expect(theme).toContain("QTabBar { background: @subtle; border-radius: 8px; }");
    expect(theme).toContain(
      "QTabBar::tab:selected { background: @surface; color: @ink; font-weight: 500; }",
    );
    // 列表行改 objectName + tone 属性
    for (const name of ["rowTitle", "rowSub", "rowMeta", "rowBadge", "rowHeader"]) {
      expect(theme).toContain(`QLabel#${name} `);
    }
    expect(theme).toContain(`QLabel#rowBadge[tone="seal"] {`);
    expect(theme).toContain(`QLabel#rowBadge[tone="success"] {`);
  });

  it("控件换成自绘类，列表行不再内联样式", () => {
    const controls = repoText("packages/infohub/infohub/ui/controls.py");
    expect(controls).toContain("CONTROL_MIN_HEIGHT = 36");
    expect(controls).toContain("class ChevronComboBox(QComboBox):");
    expect(controls).toContain("class SealCheckBox(QCheckBox):");
    expect(controls).toContain("class SmoothSpinBox(_ChevronSpinMixin, QSpinBox):");
    expect(controls).toContain("class SmoothTimeEdit(_ChevronSpinMixin, QTimeEdit):");
    expect(controls).toContain("def _chevron(");
    // 对勾用 style().subElementRect 拿到真实指示器矩形再叠画，不写死坐标
    expect(controls).toContain("self.style().subElementRect(QStyle.SE_CheckBoxIndicator, option, self)");
    expect(controls).toContain("painter.drawPath(path)");

    const main = repoText("packages/infohub/infohub/ui/main_window.py");
    expect(main).toContain("from .controls import ChevronComboBox");
    expect(main).toContain("self.source_combo = ChevronComboBox()");
    expect(main).toContain("self.setMinimumHeight(52)");
    expect(main).toContain('self.title.setObjectName("rowTitle")');
    expect(main).toContain('self.subtitle.setObjectName("rowSub")');
    expect(main).toContain('detail_label.setObjectName("rowMeta")');
    expect(main).toContain('badge_label.setObjectName("rowBadge")');
    expect(main).toContain('badge_label.setProperty("tone", tone or "muted")');
    expect(main).toContain('header_label.setObjectName("rowHeader")');
    // 旧内联样式清零（子串特征来自原实现）
    expect(main).not.toContain("font-size:13px; font-weight:600;");
    expect(main).not.toContain('f"color:{color}; border:1px solid {color}');
    expect(main).not.toContain("QComboBox,");

    const settings = repoText("packages/infohub/infohub/ui/settings.py");
    // 第 114 轮把 import 拆成多行（多了 pressable），断言按新版写法
    expect(settings).toContain("from .controls import (");
    for (const cls of [
      "ChevronComboBox",
      "SealCheckBox",
      "SmoothSpinBox",
      "SmoothTimeEdit",
      "pressable",
    ]) {
      expect(settings).toContain(`    ${cls},`);
    }
    expect(settings).toContain("self.channel = ChevronComboBox()");
    expect(settings).toContain("self.notice_time = SmoothTimeEdit()");
    expect(settings.split("= SealCheckBox(").length - 1).toBe(6);
    expect(settings.split("= SmoothSpinBox()").length - 1).toBe(4);
    expect(settings).not.toContain("= QCheckBox(");
    expect(settings).not.toContain("= QSpinBox()");
    expect(settings).not.toContain("self.channel = QComboBox()");
    expect(settings).not.toContain("self.notice_time = QTimeEdit()");

    const themeTests = repoText("packages/infohub/tests/test_theme.py");
    expect(themeTests).toContain("def test_selects_checkboxes_and_tabs_use_editorial_styles():");
    const controlTests = repoText("packages/infohub/tests/test_controls.py");
    for (const name of [
      "def test_chevron_combo_paints_its_own_arrow():",
      "def test_seal_checkbox_draws_a_check_mark_when_checked():",
      "def test_spin_and_time_edits_paint_chevrons():",
      "def test_controls_still_paint_under_the_dark_stylesheet():",
    ]) {
      expect(controlTests).toContain(name);
    }
  });
});

describe("Editorial Ink 2.5：信息中枢按钮体系（UPG-INFO-BUTTON-001）", () => {
  it("按钮几何、焦点环与分段控件都有样式底", () => {
    const theme = repoText("packages/infohub/infohub/ui/theme.py");
    expect(theme).toContain(
      "QPushButton { border: 1px solid @line; background: @surface; color: @ink; border-radius: 8px; padding: 0 14px; min-height: 36px; font-size: 13px; font-weight: 500; }",
    );
    expect(theme).toContain("QPushButton:focus { border: 2px solid @seal; padding: 0 13px; }");
    expect(theme).toContain("QPushButton:checked { background: @seal_soft; border-color: @seal; color: @seal; font-weight: 600; }");
    expect(theme).toContain("QPushButton#primary:pressed { background: @seal_pressed; }");
    expect(theme).toContain("#segmentBar { background: @subtle; border-radius: 8px; }");
    expect(theme).toContain(
      "#segmentBar QPushButton:checked { background: @surface; color: @ink; font-weight: 500; }",
    );
    expect(theme).toContain("QToolButton::menu-indicator { image: none; width: 0; height: 0; }");
    expect(theme).toContain("QMenu::item:selected { background: @seal_soft; color: @seal; }");
    // 30px 高、7px 圆角的旧按钮必须清零
    expect(theme).not.toContain("border-radius: 7px; padding: 7px 13px;");
  });

  it("顶栏收敛成一个主 CTA + 同步菜单 + 互斥分段控件", () => {
    const main = repoText("packages/infohub/infohub/ui/main_window.py");
    expect(main).toContain('self.segment_bar.setObjectName("segmentBar")');
    expect(main).toContain("self.view_group = QButtonGroup(self)");
    expect(main).toContain("self.view_group.setExclusive(True)");
    for (const text of ['QPushButton("会话")', 'QPushButton("日程")', 'QPushButton("简报")']) {
      expect(main).toContain(text);
    }
    expect(main).toContain("self.conv_btn.setChecked(True)");
    expect(main).toContain("self.sync_menu = QMenu(self)");
    expect(main).toContain('self.sync_menu.addAction("只同步微信")');
    expect(main).toContain('self.sync_menu.addAction("只同步 QQ")');
    expect(main).toContain('self.sync_menu_btn = ChevronMenuButton("按来源")');
    expect(main).toContain("def _toggle_conversations(self, checked: bool = True) -> None:");
    expect(main).toContain("from .controls import ChevronComboBox, ChevronMenuButton, pressable");
    // 七个平铺按钮的老写法清零
    expect(main).not.toContain('self.wx_btn = QPushButton("同步微信")');
    expect(main).not.toContain('self.qq_btn = QPushButton("同步 QQ")');

    const controls = repoText("packages/infohub/infohub/ui/controls.py");
    expect(controls).toContain("def pressable(button):");
    expect(controls).toContain("class ChevronMenuButton(QToolButton):");
    expect(controls).toContain("self.setPopupMode(QToolButton.InstantPopup)");

    const settings = repoText("packages/infohub/infohub/ui/settings.py");
    expect(settings.split("pressable(").length - 1).toBe(7);
    const agent = repoText("packages/infohub/infohub/ui/agent_dialog.py");
    expect(agent.split("pressable(").length - 1).toBe(4);

    const mainTests = repoText("packages/infohub/tests/test_main_window.py");
    expect(mainTests).toContain(
      "def test_topbar_uses_one_cta_a_sync_menu_and_a_segment_group(self) -> None:",
    );
    const controlTests = repoText("packages/infohub/tests/test_controls.py");
    for (const name of [
      "def test_menu_button_paints_its_own_chevron_and_uses_pointer_cursor():",
      "def test_pressable_marks_buttons_as_clickable():",
    ]) {
      expect(controlTests).toContain(name);
    }
    const themeTests = repoText("packages/infohub/tests/test_theme.py");
    expect(themeTests).toContain("def test_buttons_segment_bar_and_menu_use_editorial_styles():");
  });
});

describe("启动时间轴改为新开屏 MP4 前 5s", () => {
  it("桌面端时间轴：视频 5000ms、无额外粒子段，且桌面闪屏与配置一致", () => {
    const config = repoText("packages/desktop/splash-config.js");
    for (const line of [
      "const VIDEO_MS = 5000;",
      "const GAP_MS = 0;",
      "const WAVE_MS = 1300;",
      "const BOOT_TOTAL_MS = VIDEO_MS + GAP_MS;",
    ]) {
      expect(config).toContain(line);
    }
    expect(config).toContain("5000ms");
    expect(config).not.toContain("const WRITE_MS = 3250;");

    const splash = desktopText ? desktopText("splash.html") : repoText("packages/desktop/splash.html");
    expect(splash).toContain("var VIDEO_MS = 5000;");
    expect(splash).toContain('src="./assets/splash-heming-5s.mp4"');
    expect(splash).not.toContain("WRITE_SEGMENT_MS");

    const mainTests = repoText("packages/desktop/main.test.js");
    expect(mainTests).toContain("启动动画完整播放前 5s 视频");
    expect(mainTests).toContain("assert.equal(BOOT_TOTAL_MS, 5000);");
    expect(mainTests).not.toContain("assert.equal(BOOT_TOTAL_MS, 6250);");
  });

  it("web 声波段保留 1.3s，不再渲染底部跳过提示", () => {
    const bootWave = repoText("packages/web/src/components/BootWave.tsx");
    expect(bootWave).toContain("const WAVE_MS = 1300;");
    expect(bootWave).toContain("const FALLBACK_MS = 12000;");
    expect(bootWave).toContain("export const SKIP_AFTER_MS = 3000;");
    expect(bootWave).not.toContain("boot-wave-skip-hint");
    expect(bootWave).not.toContain("点击任意处或按 Esc 跳过");
    expect(bootWave).not.toContain("const WAVE_MS = 550;");
    expect(bootWave).not.toContain("const FALLBACK_MS = 4000;");
    expect(bootWave).not.toContain("1.5s 封顶");

    const write = repoText("packages/web/src/components/WordmarkWrite.tsx");
    expect(write).toContain("export const WRITE_DRAW_MS = 500;");
    expect(write).toContain("export const WRITE_HOLD_MS = 120;");
  });
});

describe("Editorial Ink 2.5：随手问主题同步与品牌字体（UPG-DESK-DESIGN-001）", () => {
  it("浮窗跟随应用主题：?theme= 引导脚本 + 显式 data-theme 暗色块", () => {
    const html = quickAskHtml();

    // 主题来自主进程参数，而不是只看系统偏好
    expect(html).toContain('new URLSearchParams(location.search).get("theme")');
    expect(html).toContain('document.documentElement.setAttribute("data-theme", theme)');
    expect(html).toContain('html[data-theme="dark"] {');
    expect(html).toContain("color-scheme: dark;");

    // 无显式主题时才跟随系统（否则 data-theme="light" 会被系统暗色覆盖）
    expect(html).toMatch(/@media \(prefers-color-scheme: dark\) \{\s*html:not\(\[data-theme\]\) \{/);
    expect(html).toContain("--bg: #111214;");
    expect(html).toContain("--panel: #16171a;");
    expect(html).toContain("--seal: #e0785f;");

    // 旧冷灰与不再使用的阴影全部清零
    expect(html).not.toContain("--bg: #f6f7f9;");
    expect(html).not.toContain("--panel: #ffffff;");
    expect(html).not.toContain("#2563eb");
    expect(html).not.toContain("--shadow:");

    // 字号地板：正文抬到 14px，页面上没有任何 < 13px 的字
    expect(html).toContain("font: 14px/1.6 var(--font-display);");
    const sizes = [...html.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(0);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(13);
  });

  it("主进程按主题记忆开窗：底色、?theme= 与主题切换就地同步", () => {
    const main = repoText("packages/desktop/main.js");
    expect(main).toContain("function quickAskTheme() {");
    expect(main).toContain("return resolveTheme(currentTheme, nativeTheme.shouldUseDarkColors === true);");
    expect(main).toContain(
      "backgroundColor: windowBackgroundColor(currentTheme, nativeTheme.shouldUseDarkColors === true),",
    );
    expect(main).toContain(
      "void win.loadFile(QUICK_ASK_HTML, { query: { theme: quickAskTheme() } }).catch((error) => {",
    );
    expect(main).toContain('document.documentElement.setAttribute("data-theme", ${JSON.stringify(quickAskTheme())});');
    expect(main).not.toContain('backgroundColor: nativeTheme.shouldUseDarkColors ? "#1d2026" : "#f6f7f9",');

    // 浮窗变量必须声明在 applyThemeToWindows 首次调用之前（否则 TDZ），且只声明一次
    expect(main.split("let quickAskWindow = null;").length - 1).toBe(1);
    expect(main.indexOf("let quickAskWindow = null;")).toBeLessThan(main.indexOf("function applyThemeToWindows()"));

    // 品牌字体随 assets 打包（electron-builder files 含 assets/**/*）
    const desktopPkg = JSON.parse(repoText("packages/desktop/package.json")) as { build: { files: string[] } };
    expect(desktopPkg.build.files).toContain("assets/**/*");
    for (const name of [
      "instrument-sans-latin.woff2",
      "dm-mono-400-latin.woff2",
      "dm-mono-500-latin.woff2",
    ]) {
      expect(repoBytes(`packages/desktop/assets/fonts/${name}`).length).toBeGreaterThan(10000);
    }
    expect(quickAskHtml()).toContain('url("assets/fonts/instrument-sans-latin.woff2")');
    expect(quickAskHtml()).toContain('--font-mono: "DM Mono", ui-monospace');
  });
﻿});

describe("Editorial Ink 2.5：主窗原生菜单栏与关于页（UPG-DESK-SELECT-002）", () => {
  it("主窗收起 Win32 菜单栏，非 macOS 不挂应用菜单但补回窗口快捷键", () => {
    const main = desktopText("main.js").replace(/\r\n/g, "\n");

    // 自绘 40px 标题栏：主窗必须 autoHideMenuBar（随手问那个窗早就有，两处一起在 main.js 里）
    expect(main.split("autoHideMenuBar: true,").length - 1).toBe(2);
    const winOptions = main.slice(main.indexOf("const win = new BrowserWindow({"));
    expect(winOptions.slice(0, winOptions.indexOf("});"))).toContain("autoHideMenuBar: true,");

    // 非 macOS 直接把应用菜单摘掉（旧版按 Alt 会把「文件/编辑/视图」盖到标题栏上）
    expect(main).toContain(
      'if (process.platform !== "darwin") {\n      Menu.setApplicationMenu(null);',
    );
    expect(main).toContain('if (process.platform !== "darwin") bindShellShortcuts(win);');
    expect(main).toContain('win.webContents.on("before-input-event"');
    expect(main).toContain("win.webContents.toggleDevTools()");

    // 关于和鸣 → 应用内页面，不再弹系统对话框
    expect(main).toContain("function openAboutInApp()");
    expect(main).toContain(
      'win.webContents.send("widgets:open-page", { page: "settings", settingsTab: "about" })',
    );
    expect(main.split('label: "关于和鸣"').length - 1).toBe(2);
    expect(main).not.toContain('role: "about"');
    expect(main).not.toContain('dialog.showMessageBox({ type: "info"');
  });

  it("应用内「关于」页承接设置跳页", () => {
    // 旧 plugin-host 托盘菜单已随插件宿主移除；保留应用内设置/关于页的入口守卫。
    const island = repoText("packages/web/src/components/island/DynamicIslandHost.tsx");
    expect(island).toContain('useBlueprintStore.getState().openModal("settings")');
    const settings = repoText("packages/web/src/components/SettingsPage.tsx");
    expect(settings).toContain('{ id: "about", label: "关于" }');
    expect(settings).toContain("<AboutSection highlightedId={highlightId} />");
    expect(settings).toContain('className="ui-seal-stamp"');
  });
});

describe("Editorial Ink 2.5：随手问检索范围筛选（UPG-DESK-SELECT-001 后半）", () => {
  it("浮窗有「全部 / 本库」分段控件，32px 选项与 0s 焦点环", () => {
    const page = desktopText("quick-ask.html").replace(/\r\n/g, "\n");
    expect(page).toContain('<div class="qa-seg" role="radiogroup" aria-label="检索范围"');
    expect(page).toContain('data-scope="all">全部</button>');
    expect(page).toContain('data-scope="current"');
    expect(page).toContain(">本库</button>");
    expect(page).toMatch(/\.qa-seg \[role="radio"\] \{\n[\s\S]{0,220}?height: 32px;/);
    expect(page).toContain('.qa-seg [role="radio"][aria-checked="true"] {');
    expect(page).toMatch(/\.qa-seg \[role="radio"\]:focus-visible \{\n[\s\S]{0,160}?transition-duration: 0s;/);
    expect(page).toContain('el.setAttribute("aria-checked", on ? "true" : "false");');
    expect(page).toContain('el.setAttribute("tabindex", on ? "0" : "-1");');
    expect(page).toContain('setScope("all", false);');
    expect(page).toContain("bridge.ask(question, { scope: currentScope })");
    expect(page).toContain("本库没有命中，切到「全部」再试。");
  });

  it("scope 一路白名单化，主窗口按库名裁剪命中", () => {
    const preload = desktopText("quickAsk.js").replace(/\r\n/g, "\n");
    expect(preload).toContain("function ask(question, options)");
    expect(preload).toContain('const scope = options && options.scope === "current" ? "current" : "all";');
    expect(preload).toContain("ipcRenderer.send(CH_QUERY, { requestId, question: text, scope });");

    const main = desktopText("main.js").replace(/\r\n/g, "\n");
    expect(main).toContain('const scope = payload && payload.scope === "current" ? "current" : "all";');
    expect(main).toContain('if (!postToMainWindow("quickask:request", { requestId, question, scope })) {');

    const bridge = repoText("packages/web/src/lib/vault/quickAskBridge.ts");
    expect(bridge).toContain('export type QuickAskScope = "all" | "current";');
    expect(bridge).toContain('const scope: QuickAskScope = payload?.scope === "current" ? "current" : "all";');
    expect(bridge).toContain("const prefix = `${name}/`;");
    expect(bridge).toContain("hit.rel.startsWith(prefix)");
    expect(bridge).toContain('const limit = scope === "current" ? QUICK_ASK_WIDE_LIMIT : QUICK_ASK_LIMIT;');
    expect(bridge).toContain("还没打开知识库，先切到「全部」");
  });
});
