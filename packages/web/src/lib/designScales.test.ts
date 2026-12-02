import { describe, expect, it } from "vitest";

const UI_CSS_FILES = ["index.css", "styles/ui-layout-primitives.css", "styles/ui-controls-primitives.css", "styles/ui-motion-primitives.css"];
function readUiCss(): string {
  return UI_CSS_FILES.map((rel) => readFileSync(join(process.cwd(), "src", rel), "utf8")).join("\n");
}
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";

/**
 * 设计刻度的回归守卫（d.141）。
 *
 * 背景：审计（docs/v2-minimal-refactor/RULES.md）里最难收的是「六维度无刻度」——
 * 字号 `text-[11px]/[12px]/[13px]` 混写到 641 处、动效 100/150/160/200/280/300/500 七值、
 * 图标 10/11/13/15/17/22 散落。d.141 用 codemod 一次性换成刻度类
 * （`text-ui-*` / `text-num-*` / `duration-fast|base|slow` / 图标 12·14·16·18·20·24），
 * 但「换一次」不等于「以后不再写」——这类回归没有任何运行时表现，只有下一个读到
 * 那一行的人才会发现，所以钉成测试。
 *
 * 刻度定义在 `src/index.css` 的 `@theme`；新增刻度请先加 token，再用刻度类。
 */

const SRC = "src";

/** 旧插件宿主页已从 2.0 主壳移除；相关静态视觉守卫仅在文件恢复时启用。 */
const HAS_PLUGIN_PAGES = existsSync(join(process.cwd(), SRC, "components", "PluginsPage.tsx"));
const pluginDescribe = HAS_PLUGIN_PAGES ? describe : describe.skip;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) {
      // generated/ 是构建产物（changelog 快照），历史文本里允许出现旧类名。
      // 注意：按目录名判断，不要拿拼好的路径去匹配 `generated[\\/]`——
      // 目录自身结尾没有分隔符（Windows 反斜杠），会漏。
      if (ent.name === "generated") continue;
      sourceFiles(p, out);
    } else if (/\.(ts|tsx)$/.test(ent.name) && !/\.test\.tsx?$/.test(ent.name)) {
      out.push(p);
    }
  }
  return out;
}

const files = sourceFiles(join(process.cwd(), SRC));

describe("设计刻度：字号只用 text-ui-* / text-num-*", () => {
  it("源码里不再出现 text-[Npx] 字面量（除测试与 generated）", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const matches = text.match(/text-\[\d+px\]/g);
      if (matches) offenders.push(`${file}: ${[...new Set(matches)].join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });

  it("index.css 的主题里确实声明了刻度 token（防止类名还在、token 被删）", () => {
    const css = readUiCss();
    for (const token of [
      "--text-ui-xs",
      "--text-ui-sm",
      "--text-ui-md",
      "--text-ui-base",
      // 2026-11-14 审计 A4：第二级标题（16px）不再是「一次性字号」。
      "--text-ui-block",
      "--text-ui-lg",
      "--text-ui-xl",
      "--text-num-sm",
      "--text-num-md",
      "--text-num-lg",
      "--transition-duration-fast",
      "--transition-duration-base",
      "--transition-duration-slow",
      "--ease-out-soft",
    ]) {
      expect(css, `缺少 @theme token ${token}`).toContain(token);
    }
  });
});

describe("设计刻度：动效只用三档", () => {
  it("源码里不再出现 duration-100/150/160/200/280/300/500", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const matches = text.match(/\bduration-(?:100|150|160|200|280|300|500)\b/g);
      if (matches) offenders.push(`${file}: ${[...new Set(matches)].join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });

  /* 2026-11-14 第二轮新增：`duration-[160ms]` 这类 arbitrary 值能绕过上面那条按类名匹配的守卫。
   * 导航轨曾经就是 duration-[160ms] 与 NAV_MOTION_MS=160 双写，值不在 120/180/280 三档里，
   * 改一处忘一处时没有任何东西会红。现在只允许 duration-{fast,base,slow}。 */
  it("不允许 arbitrary 毫秒值（duration-[NNNms]）", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const matches = text.match(/\bduration-\[\d+m?s\]/g);
      if (matches) offenders.push(`${file}: ${[...new Set(matches)].join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });
});

describe("设计刻度：行高只走命名档", () => {
  /*
   * A5（d.146）：行高从 5 种手写像素值（14/17/26/1.75 等）收成
   * leading-tight/snug/normal + 长文 `leading-reading`（@theme 里的 --leading-reading: 1.75）。
   * 手写 `leading-[17px]` 的问题是：它跟着字号一起漂——字号从 11 改到 12 以后，
   * 17px 这段行高就不再是原来那个视觉密度，而且没人会去回过头改它。
   *
   * 字面量行高一律禁止：长文要 1.75 就写 leading-reading（token 化过一次），
   * 其余用 Tailwind 的命名档。
   */
  it("不再出现 leading-[…] 字面量", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const hits = [...new Set(readFileSync(file, "utf8").match(/\bleading-\[[^\]]+\]/g) ?? [])];
      if (hits.length > 0) offenders.push(`${file}: ${hits.join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });

  it("@theme 里登记了 --leading-reading（长文行高）", () => {
    const css = readUiCss();
    expect(css).toMatch(/--leading-reading:\s*1\.75;/);
  });
});

describe("设计刻度：图标尺寸落在 12/14/16/18/20/24", () => {
  it("width/height 成对出现时同值且落在栅格上", () => {
    const grid = new Set([12, 14, 16, 18, 20, 24]);
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/width=\{(\d+)\}\s+height=\{(\d+)\}/g)) {
        const w = Number(m[1]);
        const h = Number(m[2]);
        if (w <= 32 && h <= 32 && (w !== h || !grid.has(w))) offenders.push(`${file}: width={${w}} height={${h}}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

/*
 * ── 2026-11-14 审计后新增的守卫（P1-9）──────────────────────────────
 *
 * 上面三组守的是「刻度不许写死」；下面四组守的是**已经收口的东西不许再分叉**：
 * 字重、第二级标题、键帽、分段控件。每一条都对应审计里一处「同一语义三套外观」。
 */

describe("设计刻度：字重不许回到 700（口径 = 500/600）", () => {
  it("font-bold 最多 5 处（键帽数字/表格首列等豁免位）", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const count = (text.match(/\bfont-bold\b/g) ?? []).length;
      if (count > 0) offenders.push(`${file}: ${count}`);
    }
    // 报错信息要能直接看出「还剩哪几处」，所以打整个列表而不是只打数量
    expect(offenders.join("\n")).toBe("");
  });
});

describe("设计刻度：页内第二级标题必须有层级", () => {
  it("<h2> 不许用元信息字号（ui-micro / text-ui-xs）——标题不能比正文小", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/<h2\b[^>]*>/g)) {
        if (/ui-micro|text-ui-xs/.test(m[0])) offenders.push(`${file}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("设计刻度：键帽只有一份实现", () => {
  it("除 ui/Kbd.tsx 外不许手写 <kbd>", () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (file.endsWith(`ui${sep}Kbd.tsx`)) continue;
      const text = readFileSync(file, "utf8");
      if (/<kbd\b/.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});

describe("设计刻度：分段控件只有一份实现", () => {
  it("不再出现 .plugin-segment（plugin-segment / plugin-segment-item 类名）", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const hits = [...new Set(text.match(/\bplugin-segment[a-z-]*/g) ?? [])];
      if (hits.length > 0) offenders.push(`${file}: ${hits.join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });
});

describe("设计刻度：语义色只走命名类", () => {
  /*
   * C5（d.145）：颜色 token 以前有一部分只存在于 CSS 变量，ClassName 写不出来，
   * 于是全仓攒了 567 处 `bg-[var(--surface)]` 之类的字面量。tailwind.config.js 补齐
   * token 后用 codemod 换成命名类（`bg-surface` / `text-danger` / `border-warn-line`），
   * 编译结果完全等价，但类名能被 Tailwind 的排序、变体与阅读者理解。
   *
   * 这条守卫拦的是「新写的代码又回到字面量」：token 已在 config 里登记，
   * 就没有理由再手拼 arbitrary value。
   */
  it("已登记的语义色不许再写 bg-/text-/border-[var(--…)] 字面量", () => {
    const tokens = [
      "line", "line-soft", "line-strong", "muted", "ink", "panel", "surface",
      "subtle", "subtle-2", "subtle-3", "subtle-4", "body", "placeholder",
      "danger", "danger-soft", "danger-line", "danger-on",
      "warn", "warn-soft", "warn-line",
      "success", "success-soft", "success-line", "success-on",
      "info", "info-soft", "info-line", "scrim",
      "console-bg", "console-ink", "mark-bg", "mark-ink",
      "chart-1", "chart-2", "chart-grid", "chart-label",
      "avatar-1", "avatar-2", "avatar-3", "avatar-4", "avatar-5", "avatar-6", "avatar-on",
      "heming-accent", "heming-on-accent", "editorial-rule", "editorial-surface",
    ];
    const utility = "(?:bg|text|border|ring|ring-offset|outline|fill|stroke|divide|from|via|to)";
    const re = new RegExp(`${utility}-\\[var\\(--(?:${tokens.join("|")})\\)\\]`, "g");
    // 先自检正则本身：否则写错一个转义，这条守卫会永远绿。
    expect("bg-[var(--surface)]".match(re)).not.toBeNull();
    expect("border-[var(--warn-line)]".match(re)).not.toBeNull();
    expect("bg-[var(--chat-gutter)]".match(re)).toBeNull(); // 间距 token 不在此列

    const offenders: string[] = [];
    for (const file of files) {
      const hits = [...new Set(readFileSync(file, "utf8").match(re) ?? [])];
      if (hits.length > 0) offenders.push(`${file}: ${hits.slice(0, 4).join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });
});

/*
 * ── REQ-026：编辑部品牌 token + De-boxing 之后的残留守卫 ────────
 * 上面的字号守卫只扫 .ts/.tsx；ui-* 组件类的字号写在 index.css 里，
 * 曾经 .ui-table th 还留着 text-[11px]、input 留着 text-[13px]。
 * 两边必须都钉住，否则「源码过了、CSS 没过」。
 */
describe("REQ-026：暖纸朱砂 token 与旧字号残留", () => {
  const css = readUiCss();

  it("index.css 不再出现 text-[Npx] 字面量（11/13 已收进 --text-ui-*）", () => {
    const hits = [...new Set(css.match(/text-\[\d+px\]/g) ?? [])];
    expect(hits).toEqual([]);
  });

  it("暖纸/朱砂/衬线 token 齐备，且暗色 seal 是提亮变体", () => {
    expect(css).toMatch(/--subtle:\s*#f7f6f2;/i);
    expect(css).toMatch(/--panel:\s*#fbfaf7;/i);
    expect(css).toMatch(/--seal:\s*#a63d2e;/i);
    expect(css).toMatch(/--editorial-rule:\s*#9a5a33;/i);
    expect(css).toMatch(/--font-display:\s*var\(--heming-font-display\)/);
    expect(css).toMatch(/--heming-font-display:[^;]*Songti SC/);
    // #a63d2e 在暗底 #16171a 上只有 2.84:1，暗色必须换 token 值（#e0785f ≈ 5.99:1）。
    // 从第一个 --seal 之后找暗色段：文件头注释与 :root 上方注释都提到过这个选择器。
    const darkStart = css.indexOf('[data-theme="dark"]', css.indexOf("--seal:"));
    expect(darkStart).toBeGreaterThan(-1);
    const rootSeal = css.slice(0, darkStart).match(/--seal:\s*(#[0-9a-f]{6})/i)?.[1];
    const darkSeal = css.slice(darkStart).match(/--seal:\s*(#[0-9a-f]{6})/i)?.[1];
    expect(rootSeal?.toLowerCase()).toBe("#a63d2e");
    expect(darkSeal).toBeDefined();
    expect(darkSeal?.toLowerCase()).not.toBe(rootSeal?.toLowerCase());
  });

  it("WikiGraphView 不再写死 AI 紫，节点标签 ≥12px 且字重 ≤600", () => {
    const graph = readFileSync(join(process.cwd(), SRC, "components", "WikiGraphView.tsx"), "utf8");
    expect(graph).not.toContain("#8b5cf6");
    expect((graph.match(/var\(--chart-[1-4]\)/g) ?? []).length).toBeGreaterThanOrEqual(4);
    const sizes = [...graph.matchAll(/fontSize=\{(\d+(?:\.\d+)?)\}/g)].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(0);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(12);
    expect(graph).not.toMatch(/fontWeight=\{(?:700|800|900)\}/);
  });
});

/*
 * ── d.413 REQ-004：失效类名 / 未定义 CSS 变量的回归守卫 ────────
 *
 * 这些 token 在 Tailwind config / index.css 里都不存在，写上去没有任何视觉生效，
 * 且审查时极易被误认为「已经处理过」。编译器不会报错，所以只能靠静态扫描钉住。
 */
describe("设计刻度：禁止失效 token 回归", () => {
  it("源码里不再出现那些已下线的类名与变量", () => {
    // 故意拆开拼：让仓库级 grep 守卫也能保持 0 命中（守卫自身不能成为误报源）。
    const dead = [
      ["bg-subtle", "1"].join("-"),
      ["text-heming", "accent"].join("-"),
      ["", "heming-warn"].join("--"),
      ["", "heming-line-soft"].join("--"),
    ];
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      const hits = dead.filter((token) => text.includes(token));
      if (hits.length > 0) offenders.push(`${file}: ${hits.join(", ")}`);
    }
    expect(offenders.join("\n")).toBe("");
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级：基础令牌层回归守卫 ──────────────────────
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-CORE-DESIGN-001/002）
 * 这些约束（三层底色、发丝描边、暗色顶高光、零回弹非对称动效、禁用模糊光晕）
 * 没有运行时报错，只能靠静态扫描钉住，防止后续改动让升级悄然倒退。
 */
describe("Editorial Ink 2.5：基础令牌层不倒退", () => {
  const css = readUiCss();

  it("三层底色与发丝描边 token 齐备（浅色）", () => {
    for (const token of [
      "--g-main: #f7f6f2",
      "--g-alt: #efede7",
      "--g-dark: #141517",
      "--c-border: color-mix(in oklab, var(--ink) 9%, transparent)",
      "--m-ease: cubic-bezier(0.2, 0.8, 0.2, 1)",
      "--btn-h: 44px",
    ]) {
      expect(css, `缺少 Editorial Ink token ${token}`).toContain(token);
    }
  });

  it("暗色三层底色与 1px 顶部内高光齐备", () => {
    expect(css).toContain("--g-main: #111214");
    expect(css).toContain("--g-alt: #1a1c20");
    expect(css).toMatch(/--card-top-hi:\s*oklch\(1 0 0 \/ 0\.06\)/);
  });

  it("卡片静止态只有发丝描边 + 顶高光，无模糊投影", () => {
    // 先剥掉注释——历史注释里会引用旧投影值作为「为什么改」的说明，不算生效声明。
    const card = (css.match(/\.ui-card \{[^}]*\}/)?.[0] ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(card).toContain("var(--c-border)");
    expect(card).toContain("inset 0 1px 0 var(--card-top-hi)");
    expect(card).not.toMatch(/0 4px 14px|blur|rgba\(/);
  });

  it("主按钮 hover 用混色而非 opacity，且带非对称按压 transform", () => {
    const primaryHover = css.match(/\.ui-btn-primary:hover[^{]*\{[^}]*\}/)?.[0] ?? "";
    expect(primaryHover).toContain("color-mix");
    expect(primaryHover).not.toContain("opacity: 0.88");
    expect(css).toContain("translateY(1px) scale(0.985)");
  });

  it("eyebrow 不再使用 tracked ALL-CAPS", () => {
    const eyebrow = css.match(/\.ui-eyebrow,[\s\S]*?\.ui-stat-label \{[^}]*\}/)?.[0] ?? "";
    expect(eyebrow).not.toContain("text-transform: uppercase");
    expect(eyebrow).not.toContain("letter-spacing: 0.08em");
  });

  it("BootWave 波前不再用 radial-gradient 模糊光晕", () => {
    const wave = readFileSync(join(process.cwd(), SRC, "components", "BootWave.tsx"), "utf8");
    expect(wave).not.toContain("radial-gradient(circle, color-mix");
    expect(wave).toContain("border: 1px solid");
  });

  it("登录页使用 v2 蓝图地面，并保留明暗主题的纸墨对比", () => {
    const login = readFileSync(join(process.cwd(), SRC, "components", "LoginPage.tsx"), "utf8");
    const loginCss = readFileSync(join(process.cwd(), SRC, "styles", "v2-login.css"), "utf8");
    expect(login).toContain("v2-login");
    expect(login).not.toMatch(/bg-ink/);
    expect(loginCss).toMatch(/\.v2-login \{[^}]*background: var\(--v2-ground\)/);
    expect(loginCss).toMatch(/\.v2-login \{[^}]*color: var\(--v2-ink\)/);
  });

  it("正文自检类 .ui-body 达到 16px 绝对下限，标题为 500 字重", () => {
    const body = css.match(/\.ui-body \{[^}]*\}/)?.[0] ?? "";
    expect(body).toContain("text-ui-body");
    expect(css).toContain("--text-ui-body: 16px");
    const section = css.match(/\.ui-section-title \{[^}]*\}/)?.[0] ?? "";
    expect(section).toContain("font-medium");
    expect(section).not.toContain("font-semibold");
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第三轮：CHAT BADGE 徽标族回归守卫 ───────────
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-CHAT-BADGE-006..015）
 * 共享 .ui-chip 基元的几何（22px/6px/13px·500 + 6px 状态点）、语义态、
 * 呼吸/旋转动效与 reduced-motion 降级都没有运行时报错，只能静态钉住。
 */
describe("Editorial Ink 2.5：CHAT BADGE 徽标族不倒退", () => {
  const css = readUiCss();

  it(".ui-chip 基元达到 22px 高 / 6px 圆角 / 13px·500 且带 6px 状态点", () => {
    const chip = (css.match(/\.ui-chip \{[^}]*\}/)?.[0] ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(chip).toContain("height: 22px");
    expect(chip).toContain("border-radius: 6px");
    expect(chip).toContain("font-weight: 500");
    expect(chip).toContain("font-variant-numeric: tabular-nums");
    const dot = css.match(/\.ui-chip::before \{[^}]*\}/)?.[0] ?? "";
    expect(dot).toContain("width: 6px");
    expect(dot).toContain("height: 6px");
  });

  it("语义态徽标齐备（accent/warn/ok/danger/plain/live）", () => {
    for (const variant of ["plain", "accent", "warn", "ok", "danger", "live"]) {
      expect(css, `缺少 .ui-chip--${variant}`).toContain(`.ui-chip--${variant}`);
    }
  });

  it("呼吸点与旋转指示器时长收敛，且 reduced-motion 下静止/隐藏", () => {
    expect(css).toContain("animation: ui-chip-pulse 1.6s ease-in-out infinite");
    expect(css).toContain("animation: ui-spin-rotate 700ms linear infinite");
    const reduced = css.slice(css.indexOf("prefers-reduced-motion"));
    expect(reduced).toContain(".ui-chip--live::before");
    expect(reduced).toContain(".ui-spin");
    expect(reduced).toContain("animation: none !important");
  });

  it("「我的任务」角标用 18px 圆形 + 11px 字，不再是无下限的 4 单位", () => {
    const page = readFileSync(
      join(process.cwd(), SRC, "components", "chat", "ConversationSurface.tsx"),
      "utf8",
    );
    const badge = (page.match(/data-testid="my-task-badge"[\s\S]*?>/)?.[0] ?? "");
    expect(badge).toContain("min-w-[18px]");
    expect(badge).toContain("ui-count-badge");
    expect(css).toContain(".ui-count-badge");
    expect(badge).not.toContain("min-w-4");
    expect(badge).not.toContain("font-semibold");
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第四轮：SELECT 选择控件族回归守卫 ───────────
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-CORE-SELECT-001/002/004）
 * 共享 .ui-select/.ui-check/.ui-radio/.ui-switch* 皮肤与 40×24 开关都是静态声明，
 * 没有运行时报错；钉住它们防止原生控件皮肤与 44px 命中区无声倒退。
 */
describe("Editorial Ink 2.5：SELECT 选择控件族不倒退", () => {
  const css = readUiCss();

  it("统一选择控件皮肤齐备（select/check/radio/switch）", () => {
    for (const cls of [".ui-select", ".ui-select--sm", ".ui-check", ".ui-radio", ".ui-switch", ".ui-switch-input"]) {
      expect(css, `缺少 ${cls}`).toContain(cls);
    }
  });

  it("select 高度达到 40px 且带 0s 焦点环 + 等宽数字", () => {
    const sel = (css.match(/\.ui-select \{[^}]*\}/)?.[0] ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(sel).toContain("h-10");
    expect(sel).toContain("appearance-none");
    expect(sel).toContain("font-variant-numeric: tabular-nums");
    expect(css).toMatch(/\.ui-select:focus-visible \{[^}]*outline: 2px solid var\(--heming-accent\)/);
  });

  it("checkbox/radio 为 20px 几何体，选中态勾号从 0.7 放大到 1", () => {
    const check = css.match(/\.ui-check::before \{[^}]*\}/)?.[0] ?? "";
    expect(check).toContain("scale(0.7)");
    expect(css).toContain("transform: translateY(-1px) rotate(-45deg) scale(1)");
    expect(css).toMatch(/\.ui-check,\s*\.ui-radio \{[^}]*size-5/);
  });

  it("关态开关轨道用 >=3.3:1 混色（不再是写死的 #d8d8d8/#3a3d43）", () => {
    expect(css).not.toContain("--switch-off: #d8d8d8");
    expect(css).not.toContain("--switch-off: #3a3d43");
    expect(css.match(/--switch-off: color-mix\(in oklab, var\(--ink\) 48%/g)?.length).toBe(2);
  });

  it("Switch 基元升到 40×24 / 18px 滑块 / 44px 命中区", () => {
    const sw = readFileSync(join(process.cwd(), SRC, "components", "ui", "Switch.tsx"), "utf8");
    expect(sw).toContain("h-[24px]");
    expect(sw).toContain("w-[40px]");
    expect(sw).toContain("h-[18px]");
    expect(sw).toContain("after:-inset-y-[10px]");
    expect(sw).toContain("translate-x-[19px]");
    expect(sw).not.toContain("left-[16px]");
  });

  it("设置类高频原生控件已收口到统一皮肤", () => {
    for (const [file, cls] of [
      ["components/settings/MemorySettingsPanel.tsx", "ui-check"],
      ["components/NetworkPolicyCard.tsx", "ui-radio"],
      ["components/HitlPolicyCard.tsx", "ui-radio"],
      ["components/ToolApprovalModal.tsx", "ui-check"],
      ["components/ux/UnboundModelNotice.tsx", "ui-select"],
    ] as const) {
      const src = readFileSync(join(process.cwd(), SRC, file), "utf8");
      expect(src, file).toContain(cls);
    }
  });
});


/*
 * ── Editorial Ink 2.5 视觉升级第六轮：循环节拍与折叠动效回归守卫 ───────────────
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-MODEL-MOTION-001/003）
 * 循环节拍稳定，展开动效只动合成层。
 */
describe("Editorial Ink 2.5：循环节拍与折叠动效不倒退", () => {
  const css = readUiCss();


  it("循环节拍 token 落在 2.4s–3.2s，呼吸点引用 --m-cycle", () => {
    const cycle = css.match(/--m-cycle:\s*([\d.]+)s/)?.[1];
    expect(cycle, "--m-cycle 应存在").toBeDefined();
    expect(Number(cycle)).toBeGreaterThanOrEqual(2.4);
    expect(Number(cycle)).toBeLessThanOrEqual(3.2);
    expect(css).toMatch(/\.rta-live-dot \{[^}]*animation: rta-live var\(--m-cycle\)/s);
  });

  it("折叠展开只动 opacity/transform，reduced-motion 下 opacity 120ms", () => {
    expect(css).toContain("@keyframes ui-disclosure-in");
    const frame = css.match(/@keyframes ui-disclosure-in \{[^@]*?\}/)?.[0] ?? "";
    expect(frame).toContain("opacity: 0");
    expect(frame).toContain("transform: translateY(-4px)");
    expect(css).toMatch(/\.ui-disclosure\[open\] > :not\(summary\) \{[^}]*animation: ui-disclosure-in var\(--m-panel\)/s);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?ui-disclosure-fade var\(--m-close\)/);
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第七轮：异步反馈与微交互回归守卫 ─────────────
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-MODEL-MOTION-002/005）
 * 骨架形状匹配 + 1.8s 微光；卡片 hover 仅精确指针 + 按压；进度条 scaleX 零布局抖动。
 */
describe("Editorial Ink 2.5：异步反馈与微交互不倒退", () => {
  const css = readUiCss();

  it("骨架从整块呼吸改 1.8s 微光，且 reduced-motion 静止", () => {
    expect(css).toContain("@keyframes ui-skeleton-shimmer");
    expect(css).not.toContain("@keyframes ui-skeleton-pulse");
    const frame = css.match(/@keyframes ui-skeleton-shimmer \{[^@]*?\}/)?.[0] ?? "";
    expect(frame).toContain("background-position");
    expect(css).toMatch(/\.ui-skeleton \{[\s\S]*?animation: ui-skeleton-shimmer 1\.8s linear infinite/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.ui-skeleton \{[\s\S]*?animation: none/);
    // 形状匹配行占位基元存在
    expect(css).toContain(".ui-skeleton-row");
  });


  it("卡片 hover 只在精确指针门控，且有按压下沉", () => {
    // :hover 抬升必须落在 (hover:hover) and (pointer:fine) 内
    const gated = css.match(/@media \(hover: hover\) and \(pointer: fine\) \{[\s\S]*?\.ui-card-interactive:hover \{[^}]*transform: translateY\(-2px\)/);
    expect(gated, "卡片抬升须在精确指针媒体查询内且为 -2px").toBeTruthy();
    expect(css).toMatch(/\.ui-card-interactive:active \{[^}]*transform: translateY\(1px\) scale\(0\.985\)/s);
  });

  it("进度条用 --ratio + scaleX，零 width 布局动画", () => {
    expect(css).toMatch(/\.ui-bar-fill \{[^}]*transform-origin: left center;[^}]*transform: scaleX\(var\(--ratio, 0\)\)/s);
    expect(css).toMatch(
      /\.ui-bar-fill \{[^}]*transition: transform var\(--m-panel\) var\(--m-ease\)/s,
    );
  });
});


/*
 * ── Editorial Ink 2.5 视觉升级第九轮：品牌标记 / 状态图标 / 箭头回归守卫 ────
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-MODEL-BADGE-003/004/005）
 */

/*
 * ── Editorial Ink 2.5 视觉升级第十轮：页签 FLIP / 面板入场 / 异步按钮状态机 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-MODEL-MOTION-004/006）
 */
describe("Editorial Ink 2.5：页签 FLIP 与异步按钮不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");


  it("FLIP 指示条：基元量选中项写 --tab-x/--tab-w，CSS 只动 transform", () => {
    // UPG-CHAT-MOTION-012：量位置的逻辑从 PageTabs 抽到 ui/TabIndicator（四个页签栏共用）。
    const primitive = read("components/ui/TabIndicator.tsx");
    expect(primitive).toContain("useLayoutEffect");
    expect(primitive).toContain('[aria-selected="true"]');
    expect(primitive).toMatch(/--tab-x/);
    expect(primitive).toMatch(/--tab-w/);
    expect(primitive).toContain("m-tab-ind");
    const tabs = read("components/layout/PageTabs.tsx");
    expect(tabs).toContain("useTabIndicator(active)");
    expect(tabs).toContain("<TabIndicator");
    const css = read("index.css");
    expect(css).toMatch(/\.m-tab-ind \{[^}]*transform: translateX\(var\(--tab-x[^}]*scaleX\(var\(--tab-w/s);
    expect(css).toMatch(/\.m-tab-ind \{[^}]*transition: transform var\(--m-slide\)/s);
  });


  it("异步按钮宽度保持：标签留 DOM + is-wait/is-done 覆盖层", () => {
    const css = read("index.css");
    expect(css).toMatch(/\.ui-btn\.is-wait > \.ui-btn-label[\s\S]{0,80}opacity: 0/);
    expect(css).toMatch(/\.ui-btn-state \{[^}]*position: absolute[\s\S]{0,200}opacity: 0/s);
    const button = read("components/ui/Button.tsx");
    expect(button).toContain("ui-btn-label");
    expect(button).toContain("ui-btn-state");
    expect(button).toContain("done?: boolean");
    expect(button).toContain('<CheckIcon');
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第十一轮：S4 KNOW 字面符号 → 矢量/CSS ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-BADGE-001/002/005/009、MOTION-003/006）
 */
describe("Editorial Ink 2.5：知识库字面符号不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("脏标记 ● / 关闭 × / 清空 × / 置顶 📌 都换成矢量或 CSS 点", () => {
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toMatch(/aria-label="未保存"[\s\S]{0,180}rounded-full bg-warn/);
    expect(page).not.toMatch(/>\s*●\s*</);
    expect(page).toMatch(/aria-label=\{`关闭标签[^`]*`\}[\s\S]{0,320}<XIcon/);
    expect(page).not.toMatch(/>×</);
    const search = read("components/knowledge/SearchPanel.tsx");
    expect(search).toContain("<XIcon");
    expect(search).not.toMatch(/>×</);
    const team = read("components/knowledge/TeamKnowledgeView.tsx");
    expect(team).toContain("<PinIcon");
    expect(team).not.toContain("📌");
  });

  it("图谱缩放 −/＋ 换矢量图标、孤儿计数走 ui-chip--warn", () => {
    const graph = read("components/WikiGraphView.tsx");
    expect(graph).toContain("<MinusIcon");
    expect(graph).toContain("<PlusIcon");
    expect(graph).not.toMatch(/>−</);
    expect(graph).not.toMatch(/>＋</);
    expect(graph).toMatch(/ui-chip ui-chip--warn[\s\S]{0,80}孤儿页/);
  });

  it("图谱 hover 高亮接线（setHover 被真正调用）、位移走动效令牌", () => {
    const graph = read("components/WikiGraphView.tsx");
    expect(graph).toMatch(/onMouseEnter=\{\(\) => setHover\(/);
    expect(graph).toMatch(/onFocus=\{\(\) => setHover\(/);
    expect(graph).toContain("transform var(--m-in) var(--m-ease)");
    expect(graph).not.toContain("transform .15s ease");
  });

  it("右栏折叠箭头补 transition-transform，FileTree 目录箭头保留旋转过渡", () => {
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toMatch(/rightOpen \? "rotate-180"[\s\S]{0,20}transition-transform|transition-transform[\s\S]{0,40}rightOpen \? "rotate-180"/);
    const tree = read("components/knowledge/FileTree.tsx");
    expect(tree).toMatch(/ChevronIcon[\s\S]{0,200}transition-transform/);
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第十二轮：S4 KNOW 状态徽标与键帽 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-BADGE-003/004/006/007/008）
 */
describe("Editorial Ink 2.5：知识库状态徽标不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("只读徽标统一到 ui-chip（去掉 rounded-sm 手写胶囊）", () => {
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toContain('ui-chip ui-chip--note">只读来源</span>');
    expect(page).not.toMatch(/rounded-sm bg-subtle-3[^\n]*只读来源/);
    const canvas = read("components/knowledge/canvas/CanvasPane.tsx");
    expect(canvas).toContain('ui-chip ui-chip--plain">只读</span>');
    expect(canvas).not.toMatch(/rounded-sm border border-line[^\n]*text-ui-xs[^\n]*只读/);
  });

  it("索引中/篇笔记走 ui-chip（spinner + tabular 数字）", () => {
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toMatch(/ui-chip ui-chip--plain[\s\S]{0,60}<span className="ui-spin"/);
    expect(page).toMatch(/索引中 \{Math\.round\(store\.indexProgress \* 100\)\}%/);
    expect(page).toMatch(/ui-chip ui-chip--ok[\s\S]{0,60}篇笔记/);
    expect(page).not.toContain("正在建索引");
  });

  it("WikiChip 与嵌入/图片失败 chip 走语义色调", () => {
    const preview = read("components/knowledge/PreviewPane.tsx");
    expect(preview).toMatch(/rounded-md border px-1\.5 py-0\.5[^\n]*text-ui-sm font-medium/);
    expect(preview).toContain("border-info-line bg-info-soft text-info");
    expect(preview).toContain("border-warn-line bg-warn-soft text-warn");
    expect(preview).toContain('ui-chip--danger');
    expect(preview).toContain('ui-chip--warn');
    expect(preview).not.toMatch(/rounded-sm border px-1 py-0 align-baseline/);
  });

  it("BacklinkPane 计数胶囊 + outlink 状态 chip + WikiPanel 标签", () => {
    const back = read("components/knowledge/BacklinkPane.tsx");
    expect(back).toMatch(/h-5 min-w-5 items-center justify-center rounded-full[^\n]*tabular-nums/);
    expect(back).toContain('ui-chip ui-chip--warn">锚点未命中</span>');
    expect(back).toContain('ui-chip ui-chip--ok">已解析</span>');
    expect(back).toContain('ui-chip">未解析</span>');
    const wiki = read("components/WikiPanel.tsx");
    expect(wiki).toContain('ui-chip ui-chip--plain shrink-0');
    expect(wiki).not.toMatch(/rounded-sm border border-line px-1 text-ui-xs/);
  });

  it("快捷键串用 Kbd 键帽（KnowledgePage / EditorPane / QuickOpen / CanvasPane）", () => {
    for (const rel of [
      "components/knowledge/KnowledgePage.tsx",
      "components/knowledge/EditorPane.tsx",
      "components/knowledge/QuickOpen.tsx",
      "components/knowledge/canvas/CanvasPane.tsx",
    ]) {
      expect(read(rel), `${rel} 应使用 Kbd`).toContain("<Kbd>");
    }
    const quick = read("components/knowledge/QuickOpen.tsx");
    expect(quick).toContain("<Kbd>↑↓</Kbd>");
    expect(quick).toContain("<Kbd>Enter</Kbd>");
    expect(quick).toContain("<Kbd>Esc</Kbd>");
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第十三轮：S4 KNOW 异步加载反馈 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-MOTION-005）
 */
describe("Editorial Ink 2.5：知识库异步加载反馈不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("共享 .ui-loading 基元存在且含 spinner + reduced-motion 静态降级", () => {
    const css = read("index.css");
    expect(css).toMatch(/\.ui-loading \{[\s\S]{0,80}inline-flex items-center gap-2/);
    expect(css).toMatch(/\.ui-loading > \.ui-spin \{[\s\S]{0,80}animation: none/);
  });

  it("EditorPane / TeamKnowledgeView 加载态用 ui-skeleton 占位块", () => {
    const editor = read("components/knowledge/EditorPane.tsx");
    expect(editor).toMatch(/ui-spin[\s\S]{0,180}编辑器加载中/);
    expect(editor).toMatch(/aria-busy="true"/);
    expect((editor.match(/ui-skeleton/g) || []).length).toBeGreaterThanOrEqual(3);
    expect(editor).toContain('aria-busy="true"');
    const team = read("components/knowledge/TeamKnowledgeView.tsx");
    expect(team).toContain("正在拉文档…");
    expect((team.match(/ui-skeleton/g) || []).length).toBeGreaterThanOrEqual(3);
    expect(team).toContain('aria-busy="true"');
  });

  it("SearchPanel / StandardCheckDialog / PreviewPane 加载文案配 .ui-spin", () => {
    const search = read("components/knowledge/SearchPanel.tsx");
    expect(search).toMatch(/ui-loading[\s\S]{0,220}正在搜索…/);
    const check = read("components/knowledge/StandardCheckDialog.tsx");
    expect(check).toMatch(/ui-loading[\s\S]{0,220}正在检查…/);
    const preview = read("components/knowledge/PreviewPane.tsx");
    expect(preview).toMatch(/ui-spin[\s\S]{0,120}嵌入加载中/);
    expect(preview).toMatch(/ui-spin[\s\S]{0,120}图片加载中/);
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第十四轮：S4 KNOW 浮层入场与悬停微交互 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-MOTION-001 / 007）
 */
describe("Editorial Ink 2.5：浮层入场与悬停微交互不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = readUiCss();

  it("浮层菜单入场：ui-menu-pop 关键帧 + 两处菜单挂载", () => {
    expect(css).toContain("@keyframes ui-menu-pop");
    expect(css).toMatch(/\.ui-menu-pop \{[^}]*animation: ui-menu-pop var\(--m-panel\) var\(--m-ease-enter\)/s);
    expect(css).toContain(".ui-menu-pop--right");
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toContain('className="ui-menu-pop ui-menu-pop--right');
    expect(page).toMatch(/role="menu"[\s\S]{0,120}ui-menu-pop--right/);
    const tree = read("components/knowledge/FileTree.tsx");
    expect(tree).toContain('className="ui-menu-pop fixed');
  });

  it("外链下划线绘制动画 + 减少动效常显", () => {
    expect(css).toContain(".ui-link-underline");
    expect(css).toMatch(/background-size: 0% 1px/);
    expect(css).toMatch(/@media \(hover: hover\) and \(pointer: fine\)[\s\S]*?\.ui-link-underline:hover[\s\S]{0,120}background-size: 100% 1px/);
    const preview = read("components/knowledge/PreviewPane.tsx");
    expect(preview).toMatch(/className="ui-link-underline text-info"/);
    expect(preview).not.toMatch(/underline underline-offset-2 hover:text-info/);
  });

  it("搜索提示条淡入 + 画布节点描边悬停过渡", () => {
    const search = read("components/knowledge/SearchPanel.tsx");
    expect(search).toContain('ui-panel-enter flex flex-wrap');
    const canvas = read("components/knowledge/canvas/CanvasPane.tsx");
    expect(canvas).toContain('className="ui-canvas-node cursor-pointer"');
    expect(css).toMatch(/\.ui-canvas-node rect \{[^}]*transition: stroke var\(--m-in\)/s);
    expect(css).toMatch(/\.ui-canvas-node\[data-selected="false"\]:hover rect/);
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第十五轮：S4 KNOW 选择器命中区 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-SELECT-006 / 007）
 */
describe("Editorial Ink 2.5：知识库选择器命中区不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("QuickOpen 选项行 36px + 圆角 + 激活态 2px 强调左边栏", () => {
    const quick = read("components/knowledge/QuickOpen.tsx");
    expect(quick).toContain("mx-1.5 flex min-h-9 cursor-pointer");
    expect(quick).toContain("rounded-md px-2.5 py-1.5");
    expect(quick).toContain("before:w-0.5 before:rounded-full before:bg-heming-accent");
    expect(quick).toContain('ui-chip ui-chip--plain">{matchKindLabel(note.matchKind)}');
    expect(quick).not.toContain('items-baseline gap-2 px-3 py-1.5');
  });

  it("搜索语法提示按钮用 32px ui-filter-chip（不再拿展示件 ui-chip 承载点击）", () => {
    const search = read("components/knowledge/SearchPanel.tsx");
    expect(search).toContain('className="ui-filter-chip font-mono"');
    expect(search).not.toMatch(/ui-chip cursor-pointer hover:border-line-strong/);
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第十六轮：S4 KNOW 密集列表行 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-SELECT-008）
 * 文件树 / 标签列表 / 标签过滤笔记列表统一 32px 行高 + 6px 圆角 + 2px 强调左边栏。
 */
describe("Editorial Ink 2.5：知识库密集列表行不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("FileTree 行 32px + 圆角 + 激活态强调左边栏", () => {
    const tree = read("components/knowledge/FileTree.tsx");
    expect(tree).toContain("relative flex min-h-8 w-full items-center");
    expect(tree).toContain("rounded-md py-1 pr-1");
    expect(tree).toContain("before:w-0.5 before:rounded-full before:bg-heming-accent");
    expect(tree).not.toContain("min-h-[26px]");
    expect(tree).not.toMatch(/rounded-sm py-\[3px\]/);
  });

  it("TagPanel 行 32px + 计数徽标改 ui-chip", () => {
    const tag = read("components/knowledge/TagPanel.tsx");
    expect(tag).toContain("relative flex min-h-8 w-full items-center");
    expect(tag).toContain("before:w-0.5 before:rounded-full before:bg-heming-accent");
    expect(tag).toContain("ui-chip ui-chip--plain ml-auto shrink-0 tabular-nums");
  });

  it("标签过滤笔记行 32px + 过渡 + 强调左边栏", () => {
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toContain("relative block min-h-8 w-full truncate rounded-md px-2 py-1");
    expect(page).toMatch(/min-h-8 w-full truncate rounded-md px-2 py-1 text-left text-ui-md transition-colors/);
    expect(page).not.toMatch(/block w-full truncate rounded-sm px-2 py-\[3px\]/);
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第十七轮：S4 KNOW 图标按钮收口 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-BUTTON-004 / 005）
 * 图谱缩放控件与文件树行内/头部按钮改走 IconButton / Button 基元，命中区 >= 32px。
 */
describe("Editorial Ink 2.5：知识库图标按钮基元化不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("图谱缩放控件走 IconButton/Button + 边界禁用 + 浮层阴影基元", () => {
    const graph = read("components/WikiGraphView.tsx");
    expect(graph).toContain('import { IconButton } from "./ui/IconButton.js"');
    expect(graph).toContain('label="缩小图谱"');
    expect(graph).toContain('label="放大图谱"');
    expect(graph).toContain("disabled={viewport.zoom <= MIN_ZOOM}");
    expect(graph).toContain("disabled={viewport.zoom >= MAX_ZOOM}");
    expect(graph).toContain("ui-overlay-shadow absolute bottom-2 right-2 flex items-center gap-1 rounded-xl");
    expect(graph).not.toMatch(/<button[\s\S]{0,200}aria-label="缩小图谱"/);
    expect(graph).not.toMatch(/<button[\s\S]{0,200}rounded-sm px-1\.5 py-0\.5 text-ui-xs/);
  });

  it("文件树头部新建按钮走 IconButton，行内更多操作走 ui-row-action", () => {
    const tree = read("components/knowledge/FileTree.tsx");
    expect(tree).toContain('import { IconButton } from "../../components/ui/IconButton.js"');
    expect(tree).toContain('label="新建笔记（库根）"');
    expect(tree).toContain("ui-row-action ml-0.5 h-7 w-7");
    expect(tree).not.toMatch(/ui-hit flex h-6 w-6 items-center justify-center rounded-sm/);
    expect(tree).not.toMatch(/hidden h-5 w-5 shrink-0 items-center justify-center rounded-sm/);
  });

  it("行内操作按钮：精细指针淡出、触摸常显，且不用 display:none 摘掉 Tab 序", () => {
    const css = readUiCss();
    expect(css).toContain(".ui-row-action {");
    expect(css).toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\s*\.ui-row-action \{\s*opacity: 0;/);
    expect(css).toMatch(/\.group:hover \.ui-row-action,\s*\.ui-row-action:focus-visible \{\s*opacity: 1;/);
    // 禁用 display 方案：会让键盘 Tab 顺序跳过入口
    expect(css).not.toMatch(/\.ui-row-action \{[^}]*display: none/);
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第十八轮：S4 KNOW 老式按钮收口 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-BUTTON-001 / 002 / 003）
 * 画布工具条与 Wiki 面板临时按钮统一走 Button / IconButton，同排按钮等高。
 */
describe("Editorial Ink 2.5：知识库老式按钮收口不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("画布工具条走 Button/IconButton，去掉手拼 toolbarButton 类", () => {
    const canvas = read("components/knowledge/canvas/CanvasPane.tsx");
    expect(canvas).toContain('import { Button } from "../../ui/Button.js"');
    expect(canvas).toContain('import { IconButton } from "../../ui/IconButton.js"');
    expect(canvas).toContain('label="缩小画布"');
    expect(canvas).toContain('label="放大画布"');
    expect(canvas).toContain("const toolbarGroup =");
    expect(canvas).not.toMatch(/rounded-sm border border-line px-2 py-1 text-ui-xs leading-4/);
    // 缩放/复位不再用「缩小」「放大」这种裸文本按钮（读屏名要说明对象）
    expect(canvas).not.toMatch(/className=\{toolbarButton\}/);
  });

  it("Wiki 临时新建按钮走 Button，且 btnGhost 已删除", () => {
    const wiki = read("components/WikiPanel.tsx");
    expect(wiki).toContain('aria-label={`新建${KIND_LABEL[k]}`}');
    expect(wiki).toContain("leadingIcon={<PlusIcon width={14} height={14} />}");
    expect(wiki).not.toContain("const btnGhost");
    expect(wiki).not.toMatch(/className=\{`ui-hit inline-flex items-center gap-1 \$\{btnGhost\}`\}/);
  });

  it("Wiki 删除确认页脚同排按钮等高 + 页面删除按钮有破坏性语义", () => {
    const wiki = read("components/WikiPanel.tsx");
    expect(wiki).toMatch(/size="md" variant="ghost"[^>]*>\s*取消/);
    expect(wiki).toMatch(/size="md" variant="danger"/);
    expect(wiki).not.toMatch(/size="sm" variant="danger"/);
    expect(wiki).toContain("text-danger hover:border-danger-line hover:bg-danger-soft hover:text-danger");
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第十九轮：S4 KNOW 编辑器排版与团队文档语义 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-DESIGN-004 / 006）
 * 展示字重上限 600、正文 14px 地板、搜索命中走 mark 令牌、标题层级不跳级。
 */
describe("Editorial Ink 2.5：知识库编辑器排版与团队文档语义不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("CodeMirror 高亮字重 ≤600，正文 14px 地板", () => {
    const ed = read("components/knowledge/editorCodeMirror.ts");
    expect(ed).toContain('fontWeight: "600"');
    expect(ed).not.toContain('fontWeight: "700"');
    expect(ed).not.toContain('fontWeight: "800"');
    expect(ed).toMatch(/fontSize: "14px"/);
    expect(ed).not.toMatch(/fontSize: "13px"/);
  });

  it("搜索命中用 mark 令牌，聚焦指示不靠默认蓝框", () => {
    const ed = read("components/knowledge/editorCodeMirror.ts");
    expect(ed).toContain('backgroundColor: "var(--mark-bg)"');
    expect(ed).toContain('color: "var(--mark-ink)"');
    expect(ed).not.toContain("var(--warn-soft, rgba(245, 158, 11, 0.25))");
    // 编辑器自身 outline:none 必须由外层容器补齐可见焦点环
    expect(ed).toContain('"&.cm-focused": { outline: "none" }');
    const pane = read("components/knowledge/EditorPane.tsx");
    expect(pane).toContain("ui-editor-focus");
    const css = read("index.css");
    expect(css).toMatch(/\.ui-editor-focus:focus-within \{[^}]*box-shadow: inset 0 0 0 2px/);
  });

  it("团队文档标题不跳级到 h1，收藏提示有语义", () => {
    const team = read("components/knowledge/TeamKnowledgeView.tsx");
    expect(team).not.toMatch(/<h1[ \n]/);
    expect(team).toMatch(/<h2 className="truncate text-ui-xl/);
    expect(team).toContain('kind: "success"');
    expect(team).toContain('kind: "danger"');
    expect(team).toContain('kind: "warn"');
    expect(team).toContain('role={favNotice.kind === "success" ? "status" : "alert"}');
    expect(team).toContain("ui-alert-success");
    expect(team).not.toMatch(/favNotice \? <p className="ui-caption mt-1 text-muted">/);
  });
});
/*
 * ── Editorial Ink 2.5 视觉升级第二十轮：S4 KNOW 搜索条与三栏壳层 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-DESIGN-002 / 003）
 * 搜索必须能看出是搜索（放大镜 + 32px 高），抽屉遮罩必须走语义 --scrim。
 */
describe("Editorial Ink 2.5：知识库搜索条与三栏壳层不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("三条侧栏搜索统一走 .ui-search（放大镜 + 32px 高，不再压到 h-7）", () => {
    const css = read("index.css");
    expect(css).toMatch(/\.ui-search \{[^}]*\}/);
    expect(css).toMatch(/\.ui-search-icon \{[^}]*position: absolute|pointer-events: none/);
    expect(css).toMatch(/\.ui-search > \.ui-input \{[^}]*padding-left: 32px/);
    expect(css).toMatch(/\.ui-search-bar:focus-within \{[^}]*border-color: var\(--ink\)/);

    for (const rel of [
      "components/knowledge/SearchPanel.tsx",
      "components/knowledge/TagPanel.tsx",
      "components/knowledge/TeamKnowledgeView.tsx",
    ]) {
      const src = read(rel);
      expect(src).toContain("ui-search");
      expect(src).toContain("ui-search-icon");
      expect(src).toContain("<SearchIcon");
      // 旧的 28px 搜索框不许回来
      expect(src).not.toMatch(/ui-input h-7/);
    }
  });

  it("快速切换命令条有放大镜、44px 高与 Esc 键帽", () => {
    const qo = read("components/knowledge/QuickOpen.tsx");
    expect(qo).toContain("ui-search-bar h-11");
    expect(qo).toContain("<SearchIcon");
    expect(qo).toMatch(/<Kbd className="shrink-0">Esc<\/Kbd>/);
    expect(qo).not.toMatch(/w-full border-b border-line px-3\.5 py-2\.5/);
  });

  it("抽屉遮罩走 --scrim，页脚不重复编辑器状态栏的快捷键", () => {
    const css = read("index.css");
    expect(css).toMatch(/\.bg-scrim \{[^}]*background-color: var\(--scrim\)/);
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toContain("bg-scrim");
    expect(page).not.toContain("bg-ink/30");
    // 库级页脚只留 ⌘/Ctrl+O；⌘/Ctrl+S / ⌘/Ctrl+F 归编辑器状态栏
    expect(page).toContain("<Kbd>{MOD_KEY}</Kbd><Kbd>O</Kbd> 快速切换");
    expect(page).not.toContain("<Kbd>{MOD_KEY}</Kbd><Kbd>F</Kbd> 编辑器内搜索");
  });
});
/*
 * ── Editorial Ink 2.5 视觉升级第二十一轮：S4 KNOW 空态统一 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md（UPG-KNOW-DESIGN-001）
 * 六处空态全部走 EmptyState 基元（.ui-empty + 40px 图标砖），不许再手拼居中模板。
 */
describe("Editorial Ink 2.5：知识库空态统一不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("EmptyState 基元仍提供图标砖/标题/说明/操作四段", () => {
    const c = read("components/ui/EmptyState.tsx");
    expect(c).toContain("ui-empty");
    expect(c).toContain("ui-icon-tile");
    expect(c).toContain("ui-empty-title");
    expect(c).toContain("ui-empty-desc");
    expect(c).toContain("ui-empty-actions");
  });

  it("知识库五处空态走 EmptyState，不再手拼居中版式", () => {
    for (const rel of [
      "components/knowledge/FileTree.tsx",
      "components/knowledge/PreviewPane.tsx",
      "components/knowledge/TeamKnowledgeView.tsx",
      "components/knowledge/KnowledgePage.tsx",
      "components/WikiPanel.tsx",
    ]) {
      const src = read(rel);
      expect(src).toContain("EmptyState");
      expect(src).toContain("<EmptyState");
      expect(src).toContain("icon={<");
    }
    // 旧版四种手拼空态写法一律清掉
    expect(read("components/knowledge/FileTree.tsx")).not.toContain("px-2 py-6 text-center");
    expect(read("components/knowledge/PreviewPane.tsx")).not.toContain("flex h-full items-center justify-center p-6");
    expect(read("components/knowledge/TeamKnowledgeView.tsx")).not.toMatch(/items-center justify-center gap-2 px-6 text-center/);
    expect(read("components/WikiPanel.tsx")).not.toContain("ui-caption\">\n                {query ?");
  });
});
/*
 * ── Editorial Ink 2.5 视觉升级第二十二轮：S4 KNOW 嵌套地面 / 画布焦点 / 语义提示 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md
 * （UPG-KNOW-DESIGN-005 / 007 / 008）
 */
describe("Editorial Ink 2.5：知识库嵌套地面与画布焦点不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("嵌入块与内层代码块不再共用同一地面（DESIGN-005）", () => {
    const p = read("components/knowledge/PreviewPane.tsx");
    // 嵌入块改编辑部引用块：左侧 editorial 竖线 + bg-panel
    expect(p).toContain("border-editorial-rule bg-panel");
    expect(p).not.toContain("rounded-lg border border-line-soft bg-subtle p-2.5");
    // 围栏代码块仍是 bg-subtle（与 --panel 拉开一档）
    expect(p).toContain("rounded-lg border border-line bg-subtle p-2 font-mono");
  });

  it("Markdown 表格走 .ui-table（表头 13px 地板 + 横向发丝线）", () => {
    const p = read("components/knowledge/PreviewPane.tsx");
    expect(p).toContain('className="ui-table text-ui-sm"');
    expect(p).not.toContain("border border-line-soft bg-subtle-2 px-1.5 py-1 text-left font-semibold");
    const css = readUiCss()
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/\.ui-table th \{[^}]*text-ui-sm/);
    expect(css).toMatch(/\.ui-table td \{[^}]*text-ui-sm/);
    expect(css).not.toMatch(/\.ui-table th \{[^}]*text-ui-xs/);
  });

  it("画布节点不再用透明 outline 抹掉焦点，选中态走主题强调色（DESIGN-007）", () => {
    const c = read("components/knowledge/canvas/CanvasPane.tsx");
    expect(c).not.toContain('outline: "2px solid transparent"');
    expect(c).not.toContain('selected ? "var(--heat-3)"');
    expect(c).toContain("ui-canvas-focus-halo");
    expect(c).toContain('stroke="var(--focus-ring-color)"');
    expect(c).toContain('selected ? "var(--heming-accent)"');
    const css = readUiCss()
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/\.ui-canvas-focus-halo \{[^}]*opacity: 0/);
    expect(css).toMatch(/\.ui-canvas-node:focus-visible \.ui-canvas-focus-halo \{[^}]*opacity: 1/);
    // 浮层不透明 + 投影，不与底层节点糊在一起
    expect(c).toContain("rounded-xl border border-line-soft bg-surface p-1");
    expect(c).toContain("ui-overlay-shadow");
  });

  it("语义提示条不再一律中性灰（DESIGN-008）", () => {
    const std = read("components/knowledge/StandardCheckDialog.tsx");
    expect(std).toContain('report.frontmatterChecked ? "ui-alert-success" : "ui-alert-warn"');
    // 中性灰只留给「没跑检查」那一种状态，通过/部分通过都不许再灰
    expect(std.match(/ui-alert ui-alert-muted/g)?.length ?? 0).toBe(1);
    const wiki = read("components/WikiPanel.tsx");
    expect(wiki).toContain("ui-alert ui-alert-warn mb-2");
    expect(wiki).toContain('msg.kind === "error" ? "ui-alert-danger" : "ui-alert-success"');
    expect(wiki).not.toContain("rounded-lg bg-warn-soft px-2.5 py-1.5");
    expect(wiki).not.toContain('mb-2 ui-caption ${msg.kind === "error"');
  });
});

/*
 * ── Editorial Ink 2.5 视觉升级第二十三轮：S4 KNOW 属性表 / 菜单边界 / 文本域基元 ──
 * 升级规范：docs/v2-minimal-refactor/RULES.md
 * （UPG-KNOW-DESIGN-010 / 011）
 */
describe("Editorial Ink 2.5：知识库属性表与浮层边界不倒退", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("属性表走 .ui-table，多值属性渲染成 chip 而不是顿号拼串（DESIGN-010）", () => {
    const b = read("components/knowledge/BacklinkPane.tsx");
    expect(b).toContain('className="ui-table text-ui-sm"');
    expect(b).not.toContain("w-full border-collapse text-ui-sm");
    expect(b).not.toContain('value.join("、")');
    expect(b).toContain("ui-chip ui-chip--plain");
    expect(b).toContain("flex flex-wrap gap-1");
  });

  it("文件树右键菜单按视口夹取坐标，不再贴边裁掉（DESIGN-011）", () => {
    const f = read("components/knowledge/FileTree.tsx");
    expect(f).toContain("useLayoutEffect");
    expect(f).toContain("getBoundingClientRect");
    expect(f).toContain("window.innerWidth - rect.width - margin");
    expect(f).toContain("window.innerHeight - rect.height - margin");
    expect(f).toMatch(/Math\.min\(Math\.max\(margin, menu\.x\), maxX\)/);
    expect(f).toMatch(/Math\.min\(Math\.max\(margin, menu\.y\), maxY\)/);
  });

  it("Wiki 页面正文文本域走 .ui-textarea 基元，不再手拼圆角/描边/焦点类（DESIGN-011）", () => {
    const w = read("components/WikiPanel.tsx");
    expect(w).toContain("ui-textarea min-h-0 flex-1 resize-none font-mono");
    expect(w).not.toContain("rounded-lg border border-line-strong px-2.5 py-2 font-mono");
    const css = readUiCss()
      .replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/\.ui-textarea \{[^}]*rounded-md/);
    expect(css).toMatch(/\.ui-textarea \{[^}]*min-h-\[72px\]/);
  });
});
describe("Editorial Ink 2.5：知识库表单字段与菜单/清除键（DESIGN-009、BUTTON-006/007/008）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");

  it("对话框字段：标签 13px/500 与说明文案分层，输入框 36px（窄屏 44px）", () => {
    const sheet = css();
    expect(sheet).toMatch(/\.ui-field-label \{[^}]*text-ui-sm font-medium text-ink/);
    expect(sheet).toMatch(/\.ui-field-input \{[^}]*h-9/);
    expect(sheet).toMatch(/\.ui-field-hint \{[^}]*text-ui-sm text-muted/);
    expect(sheet).toMatch(/@media \(max-width: 639px\) \{[\s\S]{0,120}\.ui-field-input \{[\s\S]{0,60}h-11/);
    // 两个弹窗都走基元，不再把标签和说明都写成 ui-caption
    for (const rel of [
      "components/knowledge/NewNoteDialog.tsx",
      "components/knowledge/PromptDialog.tsx",
    ]) {
      const src = read(rel);
      expect(src).toContain("ui-field-label");
      expect(src).toContain("ui-field-input");
      expect(src).not.toMatch(/<span className="ui-caption">[\s\S]{0,40}笔记名/);
    }
  });

  it("新建/重命名弹窗：空值不再只是按钮置灰，补 aria-invalid + 危险提示", () => {
    for (const rel of [
      "components/knowledge/NewNoteDialog.tsx",
      "components/knowledge/PromptDialog.tsx",
    ]) {
      const src = read(rel);
      expect(src).toContain("aria-invalid={invalid || undefined}");
      expect(src).toContain("role=\"alert\"");
      expect(src).toContain("ui-alert-danger");
    }
  });

  it("页头 CTA 与同排 32px 控件齐平；清除/标签关闭/反链触发键改基元（BUTTON-006）", () => {
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toMatch(/size="md" variant="primary"[\s\S]{0,300}新建笔记/);
    expect(page).not.toContain("ui-link h-5 ui-hit");
    expect(page).not.toContain("h-6 w-5 items-center justify-center rounded-sm");
    expect(page).toMatch(/flex h-6 w-6 shrink-0 items-center justify-center rounded-md/);
    // 窄屏反链触发键：IconButton + --shadow-raised，而不是手写 32×32 + shadow-sm
    expect(page).toContain('label="打开反链面板"');
    expect(page).toContain("shadow-[var(--shadow-raised)]");
    expect(page).not.toContain("rounded-lg border border-line-soft bg-surface text-muted shadow-sm");
  });

  it("搜索清除键 28px 圆角 + 32px 命中区（BUTTON-007）", () => {
    const sheet = css();
    expect(sheet).toMatch(/\.ui-search-clear \{[^}]*h-7 w-7[^}]*rounded-md/);
    expect(sheet).toMatch(/\.ui-search-clear::after \{[^}]*inset: -2px/);
    expect(sheet).toMatch(/\.ui-search > \.ui-input \{[^}]*padding-right: 36px/);
    expect(sheet).not.toContain("absolute right-1 inline-flex h-6 w-6 items-center justify-center rounded-sm");
  });

  it("两个浮层菜单：32px 菜单项 + 前置图标 + ↓↑/Home/End roving focus（BUTTON-008）", () => {
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toContain("flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5");
    expect(page).not.toMatch(/className="ui-hit block w-full rounded-sm px-2 py-1\.5/);
    expect(page).toContain("onKeyDown={onMoreMenuKeyDown}");
    expect(page).toMatch(/event\.key === "ArrowDown"[\s\S]{0,400}% items\.length/);
    // 首个菜单项在打开时获得焦点
    expect(page).toMatch(/moreRef\.current\?\.querySelector<HTMLElement>\('\[role="menuitem"\]'\)\?\.focus\(\)/);

    const tree = read("components/knowledge/FileTree.tsx");
    expect(tree).toContain("flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1.5");
    expect(tree).not.toContain("flex w-full items-center rounded-sm px-2.5 py-1");
    expect(tree).toContain("onKeyDown={(event) => {");
    expect(tree).toMatch(/\[role="menuitem"\]:not\(\[aria-disabled="true"\]\)/);
    // 菜单项有 14px 前置图标（新建/新建文件夹/重命名/删除/在资源管理器中显示）
    expect(tree).toMatch(/<PlusIcon width=\{14\} height=\{14\} aria-hidden="true" \/>/);
    expect(tree).toMatch(/<TrashIcon width=\{14\} height=\{14\} aria-hidden="true" \/>, danger: true/);
  });
});
describe("Editorial Ink 2.5：知识库分段控件与页签统一（SELECT-003/004/005）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  it("编辑模式三态与图谱两个切换组都收口到 .ui-segment-group / .ui-segment（SELECT-003）", () => {
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toContain('aria-label="编辑模式"');
    expect(page).toContain('className="ui-segment-group shrink-0"');
    expect(page).toMatch(/className="ui-segment"/);
    // 三态此前是 Button，选中态实心强调色填充；不应再回到 Button 组件
    expect(page).not.toMatch(/aria-label="编辑模式"[\s\S]{0,120}<Button/);
    // 编辑模式不再使用 ui-btn 的紧凑尺寸
    expect(page).not.toMatch(/编辑模式[\s\S]{0,600}ui-btn-sm/);

    const graph = read("components/knowledge/GraphPane.tsx");
    expect(graph).toContain('role="group" aria-label="图谱范围"');
    expect(graph).toContain('role="group" aria-label="局部跳数"');
    expect(graph).toContain('className="ui-segment-group"');
    expect(graph).not.toContain('from "../../components/ui/Button.js"');
  });

  it("左栏文件/搜索/标签是真 tablist：aria-selected + roving tabIndex + ←→ 切换（SELECT-004）", () => {
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toContain('role="tablist"');
    expect(page).toContain('aria-label="侧栏视图"');
    expect(page).toContain('className="ui-segment-group flex shrink-0 rounded-none border-b border-line-soft px-1.5 py-1"');
    expect(page).toMatch(/aria-selected=\{tab === "files" \? true : undefined\}|aria-selected=\{tab === tab\}|aria-selected=\{/);
    expect(page).toMatch(/tabIndex=\{tab === "files" \? 0 : -1\}|tabIndex=\{/);
    expect(page).toMatch(/event\.key !== "ArrowLeft"[\s\S]{0,120}ArrowRight/);
    expect(page).toContain('className="ui-segment flex-1 justify-center"');
  });

  it("WikiPanel 视图切换改用分段控件，不再盒状描边 + 实心 bg-ink 选中（SELECT-005）", () => {
    const panel = read("components/WikiPanel.tsx");
    expect(panel).toContain('role="tablist" aria-label="知识库视图" className="ui-segment-group"');
    expect(panel).toContain('className="ui-segment"');
    expect(panel).not.toContain("flex overflow-hidden rounded-lg border border-line");
    expect(panel).not.toContain("bg-ink font-semibold text-accent-on");
  });

  it("反链面板页签：32px 行高 + 2px 底部强调下划线 + 窄容器横向滚动淡出（SELECT-005）", () => {
    const pane = read("components/knowledge/BacklinkPane.tsx");
    expect(pane).toContain('className="ui-tab-scroll flex shrink-0 items-center gap-0.5 border-b border-line-soft px-1.5"');
    expect(pane).toContain('className="ui-tab"');
    expect(pane).not.toContain("rounded-sm px-1.5 py-1 text-ui-xs");

    const sheet = css();
    expect(sheet).toMatch(/\.ui-tab-scroll \{[^}]*overflow-x-auto/);
    expect(sheet).toMatch(/\.ui-tab-scroll \{[^}]*mask-image: linear-gradient/);
    expect(sheet).toMatch(/\.ui-tab \{[^}]*min-h-8[^}]*px-2\.5[^}]*text-ui-sm/);
    expect(sheet).toMatch(/\.ui-tab\[aria-selected="true"\]::after \{[^}]*height: 2px/);
    expect(sheet).toMatch(/\.ui-tab\[aria-selected="true"\]::after \{[^}]*background-color: var\(--heming-accent\)/);
  });
});


describe("Editorial Ink 2.5：自绘下拉选择基元与六处原生 select 迁移（SELECT-001/002）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  it("基元用 combobox + listbox + activedescendant，而不是外观换皮的原生 select", () => {
    const sheet = read("components/ui/Select.tsx");
    expect(sheet).toContain('role="combobox"');
    expect(sheet).toContain('aria-haspopup="listbox"');
    expect(sheet).toContain('role="listbox"');
    expect(sheet).toContain('role="option"');
    expect(sheet).toContain("aria-activedescendant");
    // 焦点留在触发器上：选项用 mousedown preventDefault，不当成可聚焦目标
    expect(sheet).toContain("onMouseDown={(event) => event.preventDefault()}");
    expect(sheet).toContain("tabIndex={-1}");
  });

  it("键盘完备：↓/↑、Home/End、Enter/Space、Esc、首字母 typeahead", () => {
    const sheet = read("components/ui/Select.tsx");
    for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "Enter", "Escape", "Tab"]) {
      expect(sheet).toContain(`case "${key}"`);
    }
    expect(sheet).toContain("typeahead");
    expect(sheet).toContain("startsWith(lowered)");
  });

  it("触发器 32/40px 两档 + 1px --line-strong 描边；弹层 shadow-overlay + menu-pop 入场", () => {
    const sheet = read("components/ui/Select.tsx");
    expect(sheet).toMatch(/size === "sm" \? "h-8" : "h-10"/);
    expect(sheet).toContain("ui-select-trigger");
    expect(sheet).toContain("ui-select-pop ui-menu-pop");

    const style = css();
    expect(style).toMatch(/\.ui-select-trigger \{[^}]*border-color: var\(--line-strong\)/);
    expect(style).toMatch(/\.ui-select-trigger--open,[\s\S]{0,120}border-color: var\(--ink\)/);
    expect(style).toMatch(/\.ui-select-trigger:disabled \{[^}]*bg-subtle text-muted/);
    expect(style).toMatch(/\.ui-select-pop \{[^}]*box-shadow: var\(--shadow-overlay\)/);
    expect(style).toMatch(/\.ui-select-option \{[^}]*min-h-8[^}]*text-ui-sm/);
  });

  it("知识库切换与发布目标改用基元并保留个人/团队分组", () => {
    const page = read("components/knowledge/KnowledgePage.tsx");
    expect(page).toContain("const sourceGroups = useMemo(");
    expect(page).toContain('label: "Obsidian 本地库"');
    expect(page).toContain('label: "云端知识库"');
    expect(page).toContain('label="切换知识库"');
    expect(page).toContain('label="选择发布到的团队"');
    // 三处原生 select 全部迁走
    expect(page).not.toContain("<select");
    expect(page).not.toContain("<optgroup");
  });

  it("弹窗与 WikiPanel 的模板/类别选择也迁到基元（含空值占位）", () => {
    const newNote = read("components/knowledge/NewNoteDialog.tsx");
    expect(newNote).toContain('label="模板"');
    expect(newNote).toContain('placeholder="空白笔记"');
    expect(newNote).not.toContain("<select");


    const wiki = read("components/WikiPanel.tsx");
    expect(wiki).toContain('label="页面类别"');
    expect(wiki).toContain("className=\"w-[108px] shrink-0\"");
    expect(wiki).not.toContain("<select");
  });
});


describe("Editorial Ink 2.5：聊天页入场与加载态不倒退（UPG-CHAT-MOTION-001/002/003、SELECT-005）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");

  it("浮层入场基元：一个 keyframe + 三个起手位移，reduced-motion 下静止", () => {
    const style = css();
    expect(style).toMatch(/\.ui-enter-pop \{[^}]*animation: ui-enter-pop var\(--m-panel\) var\(--m-ease-enter\) both/);
    expect(style).toMatch(/@keyframes ui-enter-pop \{[\s\S]*?transform: var\(--enter-from, translateY\(6px\)\)/);
    expect(style).toMatch(/\.ui-pop-enter \{[^}]*--enter-from: translateY\(6px\) scale\(0\.98\)/);
    expect(style).toMatch(/\.ui-drop-enter \{[^}]*--enter-from: translateY\(-4px\)/);
    expect(style).toMatch(/\.ui-slide-enter \{[^}]*--enter-from: translateX\(12px\)/);
    expect(style).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.ui-enter-pop,[\s\S]{0,200}animation: none !important/);
  });

  it("浮条抬手反馈只在精确指针门控上抬，按下 90ms 收一下", () => {
    const style = css();
    expect(style).toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\s*\.ui-lift:hover \{[^}]*transform: translateY\(-1px\)/);
    expect(style).toMatch(/\.ui-lift:active \{[^}]*transform: translateY\(1px\) scale\(0\.985\)[^}]*transition-duration: var\(--m-press\)/);
    expect(style).toMatch(/\.ui-lift:hover,\s*\.ui-lift:active \{\s*transform: none !important/);
  });

  it("首屏骨架按消息形态占位，不再用等宽呼吸块", () => {
    const src = read("components/chat/ConversationSurface.tsx").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(src).toContain("MESSAGE_SKELETON_ROWS");
    expect(src).toContain("w-[62%]");
    expect(src).toContain("w-[38%]");
    expect(src).toContain("w-[54%]");
    expect(src).toContain("animationDelay");
    expect(src).toContain("i * 120");
    expect(src).not.toContain("animate-pulse");
  });

  it("三个输入区浮层与 EmojiPicker 都有入场", () => {
    // 第三十七轮把「更多操作 / 安全范围 / 语音输入方式」三个浮层收口到 MenuPopover，
    // 入场动画因此从内联类串搬到基元面板上（.ui-menu-pop，200ms --m-ease-enter）。
    const src = read("components/chat/ConversationSurface.tsx");
    expect(src.match(/<MenuPopover/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(read("components/ui/MenuPopover.tsx")).toContain("ui-menu-pop");
    expect(read("components/EmojiPicker.tsx")).toContain("ui-enter-pop ui-pop-enter");
  });

  it("搜索条与命中列表落下、回底浮条可抬起、右侧栏滑入", () => {
    const src = read("components/chat/ConversationSurface.tsx");
    expect(src).toMatch(/ui-enter-pop ui-drop-enter [^"]*border-b border-line-soft bg-subtle-2/);
    expect(src).toMatch(/ui-enter-pop ui-drop-enter max-h-44 overflow-y-auto/);
    expect(src).toMatch(/ui-enter-pop ui-pop-enter ui-lift[^"]*absolute bottom-4 right-4/);
    expect(read("components/ProgressPanel.tsx")).toContain("ui-enter-pop ui-slide-enter");
  });

  it("上下文折叠说明走 .ui-disclosure，无原生三角与 40% 底色", () => {
    const src = read("components/chat/ConversationSurface.tsx");
    const at = src.indexOf('data-testid="context-fold-marker"');
    const win = src.slice(at - 200, at + 400);
    expect(win).toContain("ui-disclosure");
    expect(win).toContain("ui-disclosure-chevron");
    expect(win).not.toContain("bg-subtle/40");
  });
});

describe("Editorial Ink 2.5：聊天子面板控件与徽标不倒退（UPG-CHAT-SELECT-007/008、BADGE-016/017）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");

  it("FileEditCard 的三处二选一走分段控件，不再有原生 <select>", () => {
    const src = read("components/FileEditCard.tsx");
    expect(src).not.toContain("<select");
    expect(src).toContain('role="group"');
    expect(src).toContain("ui-segment-group");
    expect(src).toMatch(/aria-label=\{`\$\{root\.name\} 读写模式`\}/);
    expect(src).toContain('aria-label="新根的读写模式"');
    expect(src).toContain('aria-label="越界处理方式"');
    expect(src).toContain('aria-pressed={root.mode === "write"}');
    expect(src).toContain('aria-pressed={config.outOfRoot === "ask"}');
  });

  it("勾选框 44×44 命中区 + 独立状态点（1.6s 呼吸，reduced-motion 静止）", () => {
    const style = css();
    expect(style).toMatch(/\.ui-check::after,\s*\.ui-radio::after \{[^}]*position: absolute;[^}]*inset: -6px -12px/);
    expect(style).toMatch(/\.ui-live-dot \{[^}]*width: 6px;[^}]*animation: ui-chip-pulse 1\.6s ease-in-out infinite/);
    expect(style).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.ui-live-dot,[\s\S]{0,200}animation: none !important/);
  });

  it("四个同级标签统一到 .ui-chip，不再各画一套几何", () => {
    expect(read("components/JobPanel.tsx")).toMatch(/ui-chip shrink-0 \$\{job\.running \? "ui-chip--warn ui-chip--live" : "ui-chip--plain"\}/);
    expect(read("components/chat/ArtifactPreviewPanel.tsx")).toContain("ui-chip ui-chip--plain shrink-0");
    expect(read("components/FileEditCard.tsx")).toMatch(/ui-chip \$\{rule\.effect === "deny" \? "ui-chip--danger" : "ui-chip--ok"\}/);
    expect(read("components/FileRefPicker.tsx")).toMatch(/ui-chip shrink-0 \$\{item\.kind === "note" \? "ui-chip--note" : "ui-chip--plain"\}/);
    const all = [
      read("components/JobPanel.tsx"),
      read("components/chat/ArtifactPreviewPanel.tsx"),
      read("components/FileRefPicker.tsx"),
    ].join("\n");
    expect(all).not.toContain("rounded-full bg-warn-soft px-1.5");
    expect(all).not.toContain("rounded-sm bg-subtle-3 px-1 py-0.5");
    expect(all).not.toContain("rounded border px-1 py-0.5 text-ui-xs");
  });

  it("TurnProgressLine 状态点走 .ui-live-dot，模型徽标 13px 且不透光", () => {
    const src = read("components/TurnProgressLine.tsx");
    expect(src).toContain("ui-live-dot");
    expect(src).not.toContain("animate-pulse");
    expect(src).not.toContain("text-muted/80");
    expect(src).toMatch(/ui-chip ui-chip--plain shrink-0 truncate" data-testid="turn-progress-model"/);
  });
});

describe("Editorial Ink 2.5：聊天页切换器与补全浮层不倒退（UPG-CHAT-SELECT-010/011/012）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("右侧面板页签与全站一级页签同一套（PAGE_TABLIST + pageTabClass）", () => {
    const src = read("components/ProgressPanel.tsx");
    expect(src).toContain('import { PAGE_TABLIST, pageTabClass } from "../lib/ui/tabStyles.js";');
    expect(src).toContain("${PAGE_TABLIST} relative shrink-0 border-b border-line-soft px-2");
    expect(src).toContain("pageTabClass(tab === \"progress\")");
    expect(src).toContain("pageTabClass(tab === \"artifacts\")");
    // 手绘的 12px 下划线页签必须消失
    expect(src).not.toContain("border-b-2 px-2 py-1.5 text-ui-xs");
  });

  it("产物预览的「预览 / 源码」走分段控件，不再自绘小药丸", () => {
    const src = read("components/chat/ArtifactPreviewPanel.tsx");
    // UPG-CHAT-MOTION-012：tablist 多挂了 ref/data-indicator/relative 与滑块，改为分段断言。
    expect(src).toContain('aria-label="产物查看方式"');
    expect(src).toContain('className="ui-segment-group relative shrink-0"');
    expect(src).toContain("<TabIndicator style={indicatorStyle} variant=\"pill\" />");
    expect(src).toMatch(/aria-selected=\{mode === "preview"\}[\s\S]{0,120}className="ui-segment"/);
    expect(src).toMatch(/aria-selected=\{mode === "source"\}[\s\S]{0,120}className="ui-segment"/);
    expect(src).not.toContain("rounded-sm px-2 py-0.5 text-ui-xs");
    // 复制/下载不再是裸 text-ui-xs 小方块
    expect(src).toContain('aria-label="复制产物源码"');
    expect(src).toContain('variant="ghost"');
  });

  it("轨迹工具栏：三种语义三种控件（搜索 / 筛选开关 / 二选一分段）", () => {
    const src = read("components/chat/TrajectoryView.tsx");
    expect(src).toContain('className="ui-search w-64 shrink-0"');
    expect(src).toContain("ui-search-icon");
    expect(src).toContain('aria-label="清空轨迹搜索"');
    expect(src).toContain("ui-search-clear");
    expect(src).toMatch(/aria-pressed=\{onlyFailed\}[\s\S]{0,320}className="ui-filter-chip disabled:opacity-50"/);
    expect(src).toMatch(/role="group" aria-label="时长显示方式" className="ui-segment-group shrink-0"/);
    expect(src).toContain("aria-pressed={equal}");
    // 四个开关共用 28px 展示胶囊的旧写法必须消失
    expect(src).not.toContain("ui-chip h-7");
    expect(src).not.toContain('aria-label="时长按等宽显示"');
  });

  it("@ 补全与斜杠命令浮层同一套壳：overlay 阴影 + 40px 行 + 左锚点 + 键帽脚标", () => {
    const ref = read("components/FileRefPicker.tsx");
    expect(ref).toContain("ui-overlay-shadow ui-enter-pop ui-drop-enter absolute bottom-full left-0 z-30");
    expect(ref).toContain("rounded-xl border border-line bg-panel p-1");
    expect(ref).not.toContain("shadow-xl");
    expect(ref).toContain("min-h-10 w-full items-center gap-2 rounded-lg px-2.5 py-1.5");
    expect(ref).toContain("before:w-0.5 before:rounded-full before:bg-heming-accent");
    // 键位提示做成脚标而不是「可点的一行」
    expect(ref).not.toContain("Esc 关闭补全");
    expect(ref).toMatch(/<Kbd className="ml-1\.5">Esc<\/Kbd>/);
    expect(ref).toContain('label="关闭补全"');

    const slash = read("components/SlashCommandMenu.tsx");
    expect(slash).toContain("ui-overlay-shadow ui-enter-pop ui-drop-enter overflow-hidden rounded-xl border border-line bg-panel p-1");
    expect(slash).toContain("min-h-10 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5");
    expect(slash).toContain("before:w-0.5 before:rounded-full before:bg-heming-accent");
    expect(slash).toContain("import { Kbd } from \"./ui/Kbd.js\";");
    expect(slash).toMatch(/<Kbd className="ml-1\.5">Enter<\/Kbd>/);
  });
});

describe("Editorial Ink 2.5：输入区横幅与按钮主次不倒退（UPG-CHAT-DESIGN-017、UPG-CHAT-BUTTON-013）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  /** 输入区上方这八条横幅 + 作业清单：壳必须全部走同一个基元。 */
  const BANNERS = [
    "components/GoalBar.tsx",
    "components/PlanReadyBar.tsx",
    "components/JobReadyBar.tsx",
    "components/ResumeBar.tsx",
    "components/RoundLimitHint.tsx",
    "components/SessionChangesBar.tsx",
    "components/SubagentRuns.tsx",
    "components/JobPanel.tsx",
    "components/TurnUndoBar.tsx",
  ];

  it("横幅基元只有一个壳：1.5rem 侧边距 + rounded-lg + hairline + 13px + 6px 语义点", () => {
    const banner = read("components/chat/ComposerBanner.tsx");
    expect(banner).toContain('role="status"');
    expect(banner).toContain('aria-live="polite"');
    expect(banner).toContain("mx-chat-gutter mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border px-3 py-2 text-ui-sm text-ink");
    // 五档语调：neutral/accent/info/warn/danger，底色只用这几支 token
    for (const tone of ["neutral", "accent", "info", "warn", "danger"]) {
      expect(banner).toContain(`${tone}:`);
    }
    expect(banner).toContain("border-line-soft bg-subtle-2");
    expect(banner).toContain("border-warn-line bg-warn-soft");
    expect(banner).toContain("border-danger-line bg-danger-soft");
    // 6px 语义点：不允许再写 8px/10px 的「圆点装饰」
    expect(banner).toContain("h-1.5 w-1.5 rounded-full");
  });

  it("八条横幅全部改走 ComposerBanner，且不再各自手拼壳（mx-3/mx-4、rounded-md、text-ui-md）", () => {
    for (const file of BANNERS) {
      const src = read(file);
      expect(src, `${file} 没有走 ComposerBanner`).toContain("<ComposerBanner");
      expect(src, `${file} 仍手拼旧的横幅壳`).not.toMatch(/className="mx-[34] (mb|mt)-/);
      expect(src, `${file} 正文仍是 text-ui-md`).not.toMatch(/text-ui-md[^\n]*text-ink/);
    }
    // JobPanel 巨大的说明块也不再自造 rounded-md 壳（改由基元给）
    expect(read("components/JobPanel.tsx")).not.toContain('<div role="status"');
  });

  it("按钮主次不再扁平：推进动作升 primary，收起/继续讨论/清除/保留降文字变体", () => {
    const button = read("components/ui/Button.tsx");
    expect(button).toContain('"primary" | "ghost" | "danger" | "text"');
    const style = css();
    expect(style).toContain(".ui-btn-text {");
    expect(style).toMatch(/\.ui-btn-text:hover:not\(:disabled\) \{[^}]*color: var\(--ink\)/);

    // 主推进：等用户按一下才继续的四条
    for (const file of [
      "components/PlanReadyBar.tsx",
      "components/JobReadyBar.tsx",
      "components/ResumeBar.tsx",
      "components/RoundLimitHint.tsx",
    ]) {
      expect(read(file), `${file} 的主推进按钮没升 primary`).toContain('variant="primary"');
    }
    expect(read("components/PlanReadyBar.tsx")).toMatch(/variant="primary"[^>]*>\s*接受计划，开始执行/);
    // 二次动作：文字变体
    expect(read("components/PlanReadyBar.tsx")).toMatch(/variant="text"[^>]*>\s*继续讨论/);
    expect(read("components/GoalBar.tsx")).toMatch(/variant="text"[^>]*>\s*清除/);
    expect(read("components/TurnUndoBar.tsx")).toMatch(/variant="text"[^>]*>\s*保留/);
    expect(read("components/RoundLimitHint.tsx")).toMatch(/variant="text"[^>]*>\s*收起/);
    // 撤回是 tonal warn（有底色、不抢主按钮）
    expect(read("components/TurnUndoBar.tsx")).toContain("border-warn-line bg-warn-soft text-ink");
  });

  it("上下文用量条补上 tabular-nums 与统一侧边距", () => {
    const meter = read("components/ContextMeter.tsx");
    expect(meter).toContain("px-chat-gutter");
    expect(meter).toContain("tabular-nums");
    expect(meter).not.toContain("px-4 pb-1 text-right");
  });
});

describe("Editorial Ink 2.5：聊天输入容器与横幅地面不倒退（UPG-CHAT-DESIGN-001/002/005）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");

  it("输入容器收口到 .ui-composer-shell：20px 圆角 + 9% 发丝描边 + 静止态零模糊阴影 + 聚焦朱砂环", () => {
    const style = css();
    // 圆角阶梯必须在令牌里，组件才能引用 var(--r-lg)
    expect(style).toMatch(/--r-sm: 8px;/);
    expect(style).toMatch(/--r-lg: 20px;/);
    expect(style).toContain(".ui-composer-shell {");
    expect(style).toContain("border-radius: var(--r-lg);");
    expect(style).toContain("border: 1px solid var(--c-border);");
    // 暗色靠 1px 顶部内高光分层，不靠模糊投影
    expect(style).toMatch(/\[data-theme="dark"\] \.ui-composer-shell \{[^}]*box-shadow: inset 0 1px 0 oklch\(1 0 0 \/ 0\.06\)/);
    expect(style).toMatch(/\.ui-composer-shell:focus-within \{[^}]*0 0 0 1px var\(--heming-accent\)/);
    expect(style).toMatch(/\.ui-composer-shell:focus-within \{[^}]*0 0 0 4px color-mix\(in oklab, var\(--heming-accent\) 14%/);

    const runtime = read("components/chat/ConversationSurface.tsx");
    expect(runtime).toContain('className="ui-composer-shell"');
    // 旧的手写 24px 圆角 + rgba 双层阴影必须消失（先剥注释：注释里提到旧值不应误报）
    const runtimeCode = runtime.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(runtimeCode).not.toContain("rounded-[24px]");
    expect(runtimeCode).not.toContain("0_18px_40px");
    expect(runtimeCode).not.toContain("inset_0_1px_0_rgba(255,255,255");
  });

  it("输入区字号回到地板：composer 16px、周边小字 13px，不再有 12px", () => {
    const runtime = read("components/chat/ConversationSurface.tsx");
    expect(runtime).toContain("text-ui-body leading-6");
    expect(runtime).not.toContain("text-ui-xs");
    expect(runtime).not.toContain("text-ui-base leading-7");
  });

  it("横幅不再与外层 gutter 叠加双缩进：E2E 告警走 .ui-alert 骨架", () => {
    const runtime = read("components/chat/ConversationSurface.tsx");
    expect(runtime).toContain('className="ui-alert ui-alert-danger mb-2"');
    // 旧的 mx-6 + 手搓 border-l-2 border-danger 组合已消失
    expect(runtime).not.toContain("mx-6 mt-2");
    expect(runtime).not.toContain("border-l-2 border-danger bg-danger-soft");
  });

  it("收起的草稿提示是「卡片」而不是虚线框：1px 描边 + 2px 左 warn 规则线", () => {
    const runtime = read("components/chat/ConversationSurface.tsx");
    expect(runtime).toContain("border-l-2 border-l-warn bg-panel");
    expect(runtime).not.toContain("border-dashed border-line-strong bg-subtle/40");
  });
});

describe("Editorial Ink 2.5：思考块地面、流式光标与折叠可达性不倒退（UPG-CHAT-DESIGN-014、MOTION-008、BUTTON-011）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  const bubble = () => read("components/AgentStreamBubble.tsx").replace(/\/\*[\s\S]*?\*\//g, "");

  it("思考/工具外套从虚线圆角盒改成 2px 左竖线，且不再对中文用斜体", () => {
    const style = css();
    expect(style).toContain(".ui-stream-fold {");
    expect(style).toMatch(/\.ui-stream-fold\s*\{[^}]*border-left: 2px solid var\(--line\)/);
    const src = bubble();
    // 虚线 + 圆角 + 浅底三层叠加没了；中文思考块也不该斜体（CJK 没有真斜体，只会被拉歪）
    expect(src).not.toContain("border-dashed");
    expect(src).not.toContain("italic");
    expect(src.match(/ui-stream-fold/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it("流式光标是末块伪元素而不是拼进 Markdown 的方块字符，减少动效下常亮", () => {
    const style = css();
    expect(style).toMatch(/\.markdown-body\.is-streaming > :last-child::after\s*\{[^}]*content: ""/);
    expect(style).toMatch(/@keyframes ui-caret-blink/);
    expect(style).toMatch(/@keyframes ui-caret-blink\s*\{[\s\S]*?50% \{ opacity: 0\.25; \}/);
    // 减少动效：光标常亮，不做呼吸
    expect(style).toMatch(
      /\.ui-caret,\s*\.markdown-body\.is-streaming > :last-child::after\s*\{\s*animation: none !important;/,
    );
    expect(read("components/MarkdownMessage.tsx")).toContain("is-streaming");
    // 源码里再不该出现那个方块字符（拼进 source 会切断未闭合的 markdown token）
    expect(bubble()).not.toContain("\u258c");
  });

  it("失败原因收进 .ui-alert 语义条，不再裸 text-warn", () => {
    const src = bubble();
    expect(src).toContain("ui-alert ui-alert-danger");
    expect(src).not.toContain('className="mt-0.5 text-warn" title={errorMessage}');
  });

  it("折叠面板只做 opacity + translateY 入场，且工具卡自带展开箭头", () => {
    const src = bubble();
    expect(src.match(/ui-enter-pop ui-drop-enter/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(src).toMatch(/group-open\/tool:rotate-90/);
    // 绝不靠动画 height/max-height 展开
    expect(src).not.toMatch(/transition-\[height|transition-\[max-height/);
  });

  it("「定位」是 28px tonal 次级按钮 + 14px 文件夹图标，不是 12px 无底文字", () => {
    const src = bubble();
    expect(src).toContain("FolderOpenIcon width={14} height={14}");
    expect(src).toContain(
      "inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-soft bg-surface px-1.5 text-ui-sm",
    );
    expect(src).not.toContain("ui-hit rounded-sm px-1 text-ui-xs");
  });

  it("文字开关升到 13px/500 且带命中区与悬停底色，不再是无内边距下划线", () => {
    const src = bubble();
    expect(src).not.toContain("underline underline-offset-2 hover:text-ink");
    expect(src.match(/ui-hit[^\n]*rounded-md px-2 py-1 text-ui-sm font-medium/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it("用户气泡收到 16px 圆角 + 发丝描边，不再是 24px 药丸", () => {
    const row = read("components/chat/MessageRow.tsx").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(row).toContain("rounded-2xl border border-line-soft bg-subtle-3");
    expect(row).not.toContain("rounded-3xl");
  });
});

describe("Editorial Ink 2.5：Markdown 阅读面与图片灯箱不倒退（UPG-CHAT-DESIGN-015、MOTION-014、DESIGN-009）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  // 只剥「行首就是 /*」的块注释：源码里 `/api/files/*` 这类字符串会被朴素正则误吞，
  // 把后面整段 JSX（含灯箱与骨架）一起删掉。
  const strip = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "");
  const md = () => strip(read("components/MarkdownMessage.tsx"));
  const prims = () => strip(read("components/chat/ChatPrimitives.tsx"));
  const lightbox = () => strip(read("components/chat/ImageLightbox.tsx"));

  it("标题档位不再倒挂：22 / 18 / 16 三档，500 字重", () => {
    expect(css()).toContain("--text-ui-h1: 22px;");
    const src = md();
    expect(src).toContain("text-ui-h1 font-medium leading-tight");
    expect(src).toContain("text-ui-block font-medium leading-snug");
    expect(src).toContain("text-ui-body font-medium leading-snug");
    // 旧档位：h1 18px / h2 15px / h3 14px（h3 比正文还小）
    expect(src).not.toContain("text-ui-block font-semibold");
    expect(src).not.toContain("text-ui-base font-semibold");
    expect(src).not.toContain("text-ui-md font-semibold");
  });

  it("表格只留横向发丝线：表头 line-strong、行间 line-soft，没有四边格线", () => {
    const src = md();
    expect(src).toContain("border-b border-line-strong px-2.5 py-1.5 text-left text-ui-sm font-medium text-muted");
    expect(src).toContain("border-b border-line-soft px-2.5 py-1.5 align-top");
    expect(src).not.toContain("border border-line-soft bg-subtle-2 px-1.5 py-1");
    expect(src).not.toContain("border border-line-soft px-1.5 py-1 align-top");
  });

  it("高亮换色走 150ms 淡入，且两种渲染的内边距/字体度量完全一致", () => {
    const style = css();
    expect(style).toContain(".ui-code-fade {");
    expect(style).toMatch(/@keyframes ui-code-fade[\s\S]{0,80}opacity: 0\.7/);
    // 减少动效下不做淡入（模块里两处：基元定义 + reduced-motion 关停）
    expect(style.match(/\.ui-code-fade/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    const src = md();
    expect(src).toContain("ui-code-fade overflow-x-auto p-3 font-mono text-ui-sm leading-relaxed");
    expect(src).toContain("overflow-x-auto p-3 font-mono text-ui-sm leading-relaxed text-body");
    // shiki 自带 <pre> 的默认内边距必须压平，否则高亮那一刻会「长高」
    expect(src).toContain("[&_pre]:!p-0");
    expect(src).toContain("[&_pre]:!bg-transparent");
    // 复制键固定最小宽度：文案从「复制」跳到「已复制」不会把标题栏挤动
    expect(src).toContain("min-w-[3.25rem]");
  });

  it("图片灯箱收口到一处：--scrim 遮罩 + 44px 关闭键，两处调用点共用", () => {
    const box = lightbox();
    expect(box).toContain("ui-lightbox-scrim");
    expect(box).toContain('label="关闭大图"');
    expect(box).toContain("h-11 w-11");
    expect(box).toContain("useModalA11y(panelRef");
    expect(md()).toContain('from "./chat/ImageLightbox.js"');
    expect(md()).toContain("<ImageLightbox");
    expect(prims()).toContain('from "./ImageLightbox.js"');
    expect(prims()).toContain("<ImageLightbox");
    // 旧的 bg-black/75 一次性遮罩不许回潮
    expect(md()).not.toContain("bg-black/75");
    expect(prims()).not.toContain("bg-black/75");
  });

  it("附件解密期间按目标形状占位，不再整块 return null 造成 CLS", () => {
    const src = prims();
    expect(src).toContain("ui-skeleton mt-1 h-28 w-44 rounded-lg");
    expect(src).toContain("ui-skeleton mt-1 h-9 w-56 rounded-md");
    expect(src).not.toContain("if (!url) return null;");
  });
});

describe("Editorial Ink 2.5：动效节奏与指针门控不倒退（UPG-CHAT-MOTION-009/010/011/006）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const strip = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "");
  const css = () => readUiCss();

  it("三条进度条都走 scaleX + --ratio，不再动画 width（MOTION-009）", () => {
    const style = css();
    const at = style.indexOf(".ui-bar-fill {");
    expect(at).toBeGreaterThan(0);
    const bar = style.slice(at, at + 420);
    expect(bar).toContain("transform: scaleX(var(--ratio, 0))");
    expect(bar).toContain("transition: transform var(--m-panel) var(--m-ease)");

    const progress = strip(read("components/ProgressPanel.tsx"));
    const todo = strip(read("components/TodoPanel.tsx"));
    for (const src of [progress, todo]) {
      expect(src).toContain("ui-bar-fill");
      expect(src).toContain('"--ratio"');
    }
    expect(progress).not.toContain("transition-all duration-base");
    expect(todo).not.toContain("transition-all");
    // 上下文页签（UPG-CHAT-DESIGN-011）已把重复的单色整条删掉，只留按来源拆开的分段条，
    // 所以这里反过来断「它不该再有 ui-bar-fill」与「不该有宽度动画」。
    const context = strip(read("components/chat/ContextView.tsx"));
    expect(context).not.toContain("ui-bar-fill");
    expect(context).not.toContain("transition-[width]");
  });

  it("循环节拍统一：跑动点 1.6s、转圈 700ms（MOTION-009）", () => {
    // `//` 行注释里会提到旧类名，先剥掉再断言「实现里不再用」。
    const code = (src: string) => strip(src).replace(/^\s*\/\/.*$/gm, "");
    const bubble = code(read("components/AgentStreamBubble.tsx"));
    expect(bubble).toContain("ui-live-dot");
    expect(bubble).not.toContain("animate-pulse");
    const flow = strip(read("components/progress/StepsPipe.tsx"));
    expect(flow).toContain("[animation-duration:700ms]");
    expect(flow).not.toContain("[animation-duration:1s]");
    const badge = strip(read("components/RunningTurnBadge.tsx"));
    expect(badge).toContain("[animation-duration:700ms]");
  });

  it("悬停显隐带指针门控与非对称时长，触屏常显（MOTION-011）", () => {
    const style = css();
    const revealAt = style.indexOf(".ui-reveal {");
    expect(revealAt).toBeGreaterThan(0);
    const reveal = style.slice(revealAt, revealAt + 900);
    expect(reveal).toContain("@media (hover: hover) and (pointer: fine)");
    expect(reveal).toContain("pointer-events: none");
    expect(reveal).toContain("transition-duration: var(--m-out)");
    expect(reveal).toContain(".group:hover .ui-reveal");
    expect(style).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[\s\S]{0,200}\.ui-reveal,[\s\S]{0,80}transition: none/,
    );

    const row = strip(read("components/chat/MessageRow.tsx"));
    expect(row).toContain("ui-reveal");
    expect(row).not.toContain("opacity-0 transition-opacity");

    const rail = strip(read("components/assistant/ConversationRail.tsx"));
    expect(rail).toContain("ui-reveal");
    expect(rail).not.toContain("transition-[width]");
    expect(rail).not.toContain("group-hover:opacity-100");
    // 浮层与搜索条补 200ms 入场（宽度瞬时切换后，动效落到真正弹出的那一层）
    expect(rail).toContain("ui-menu-pop");
    expect(rail).toContain("ui-enter-pop ui-drop-enter relative mx-2");
  });

  it("减少动态效果时平滑滚动与焦点环都立刻停/出现（MOTION-006）", () => {
    const runtime = strip(read("components/chat/ConversationSurface.tsx"));
    expect(runtime).toContain('window.matchMedia("(prefers-reduced-motion: reduce)").matches');
    expect(runtime).toContain('prefersReduced ? "auto" : "smooth"');
    expect(runtime).toContain("ui-reveal-soft");
    expect(runtime).not.toContain("justify-center opacity-0 transition-opacity");

    const style = css();
    const focusAt = style.indexOf(".ui-composer-shell:focus-within");
    expect(focusAt).toBeGreaterThan(0);
    expect(style.slice(focusAt, focusAt + 260)).toContain("transition-duration: 0s");
  });
});
describe("Editorial Ink 2.5：输入区字面符号矢量化不倒退（UPG-CHAT-BADGE-001..005）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const strip = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
  const runtime = () => strip(read("components/chat/ConversationSurface.tsx"));
  const icons = () => strip(read("components/icons.tsx"));

  it("安全范围：警示/盾牌/折角/选中都走矢量图标，裸字形清零", () => {
    const src = runtime();
    for (const glyph of ["\u26a0", "\u26e8", "\u25be", "\u2713", "\u25c9", "\u25cb"]) {
      expect(src, `输入区不应再出现裸字形 ${glyph}`).not.toContain(glyph);
    }
    expect(src).not.toContain("&lt;");
    expect(src).not.toContain("&gt;");
    expect(src).toContain("<AlertIcon width={16} height={16} />");
    expect(src).toContain("<ShieldIcon width={16} height={16} />");
    expect(src).toContain("<CheckIcon width={14} height={14} />");
  });

  it("计划模式用清单图标 + 6px 状态点，展开触发器统一 ChevronIcon（BADGE-002/003）", () => {
    const src = runtime();
    expect(src).toContain("<ListChecksIcon width={16} height={16} />");
    // 第三十七轮把内联的 bg-accent / bg-muted/60 三元收口成二态开关基元的点：
    // 颜色由 .ui-toggle-pill[aria-pressed] 统一驱动，组件里只剩一个语义类。
    expect(src).toContain('className="ui-toggle-pill__dot"');
    // 未绑定模型时补 14px 警告图标
    expect(src).toMatch(/unboundAgent \? \(\s*<span aria-hidden="true" className="shrink-0 text-warn">\s*<AlertIcon width=\{14\} height=\{14\} \/>/);
    // 折角箭头随展开状态翻转
    expect(src).toContain("safetyOpen ? \"-rotate-90\" : \"rotate-90\"");
    expect(src).toContain("<ChevronIcon width={14} height={14} className=\"rotate-180\" />");
  });

  it("发送/停止图标集中到 icons.tsx，输入区不再内联一次性 svg（BADGE-005）", () => {
    const lib = icons();
    expect(lib).toContain("export const ArrowUpIcon");
    expect(lib).toContain("export const StopSquareIcon");
    const src = runtime();
    expect(src).toContain("<ArrowUpIcon width={16} height={16} aria-hidden=\"true\" />");
    expect(src).toContain("<StopSquareIcon width={14} height={14} aria-hidden=\"true\" />");
    // 旧实现：一次性 16×16 svg（描边 1.6）与 CSS 方块停止标记
    expect(src).not.toContain("strokeWidth=\"1.6\"");
    expect(src).not.toContain("rounded-[2px] bg-current");
  });

  it("分支切换有 28px 命中区、等宽计数与按压反馈（BADGE-004 / BUTTON-001）", () => {
    const src = runtime();
    expect(src).toContain('aria-label="上一个分支"');
    expect(src).toContain('aria-label="下一个分支"');
    expect(src).toMatch(/aria-label="上一个分支"\s*className=\{[^}]*h-7 w-7[^"]*active:scale-\[0\.96\][^"]*disabled:opacity-35/);
    expect(src).toContain('className="font-medium tabular-nums text-ink"');
  });
});
describe("Editorial Ink 2.5：输入区状态动效与按压反馈不倒退（UPG-CHAT-MOTION-004/005）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const strip = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
  const runtime = () => strip(read("components/chat/ConversationSurface.tsx"));
  const css = () => readUiCss();

  it("识别/录音/上传三个异步态各有可动信号（MOTION-004）", () => {
    const src = runtime();
    // 识别中：1.6s 呼吸点
    expect(src).toMatch(/<span aria-hidden="true" className="ui-live-dot" \/>\s*<span role="status">识别中/);
    // 录音中：同节拍但 danger 语义色
    expect(src).toContain('<span aria-hidden="true" className="ui-live-dot ui-live-dot--danger" />');
    // 上传中：12px 转圈
    expect(src).toMatch(/<span aria-hidden="true" className="ui-spin shrink-0" \/>\s*<span>上传中/);
    // 三个状态行与提示条都有入场
    expect(src.match(/ui-enter-pop ui-drop-enter/g)?.length ?? 0).toBeGreaterThanOrEqual(6);

    const style = css();
    const liveAt = style.indexOf(".ui-live-dot {");
    const dangerAt = style.indexOf(".ui-live-dot--danger {");
    expect(liveAt).toBeGreaterThan(0);
    // 变体必须排在基类之后，否则 background 会被基类覆盖
    expect(dangerAt).toBeGreaterThan(liveAt);
    expect(style.slice(dangerAt, dangerAt + 90)).toContain("background-color: var(--danger)");
  });

  it("输入区按钮走统一按压基元：精细指针才抬起、90ms 回弹（MOTION-005）", () => {
    const style = css();
    const at = style.indexOf(".ui-composer-btn {");
    expect(at).toBeGreaterThan(0);
    const block = style.slice(at, at + 800);
    expect(block).toContain("transition-duration: var(--m-out)");
    expect(block).toContain("@media (hover: hover) and (pointer: fine)");
    expect(block).toContain("transform: translateY(-1px)");
    expect(block).toContain("transition-duration: var(--m-in)");
    expect(block).toContain("transform: translateY(1px) scale(0.985)");
    expect(block).toContain("transition-duration: var(--m-press)");
    expect(block).toContain("@media (prefers-reduced-motion: reduce)");

    const src = runtime();
    // 五个输入区按钮全部挂基元，且不再用会盖掉 transform 的 transition-colors / transition-opacity
    expect(src.match(/ui-composer-btn/g)?.length ?? 0).toBeGreaterThanOrEqual(5);
    expect(src).not.toMatch(/px-2 text-ui-sm transition-colors/);
    expect(src).not.toContain("text-surface transition-opacity");
  });

  it("AssistantPage 首句提交按钮有 busy 转圈，失败提示走语义条（MOTION-005 / BUTTON-007）", () => {
    // 2.0 里「首句页」已并入对话浮板，同一个输入壳承担首句与后续轮次。
    const src = strip(read("components/chat/ConversationSurface.tsx"));
    expect(src).toContain("ui-composer-btn ui-composer-send");
    expect(src).toContain("ui-spin");
    expect(src).not.toContain('className="mt-2 text-ui-sm text-danger"');
  });
});
describe("Editorial Ink 2.5：菜单弹层与二态开关不倒退（UPG-CHAT-SELECT-001/002/003/004）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const strip = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
  const runtime = () => strip(read("components/chat/ConversationSurface.tsx"));
  const menu = () => strip(read("components/ui/MenuPopover.tsx"));
  const css = () => readUiCss();

  it("三个输入区浮层都走 MenuPopover，全屏隐形遮罩已清零（SELECT-001/002）", () => {
    const src = runtime();
    // 手搓的 fixed inset-0 遮罩按钮必须彻底消失：它会吞掉同层其他控件的点击。
    expect(src).not.toContain("fixed inset-0");
    expect(src).not.toContain("关闭更多操作");
    expect(src).not.toContain("关闭安全范围菜单");
    // 更多操作 / 安全范围 / 语音输入方式三处菜单全部收口到基元。
    expect(src.match(/<MenuPopover/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(src).toContain('label="更多操作菜单"');
    expect(src).toContain('label="安全范围"');
    expect(src).toContain('label="语音输入方式"');
    // 焦点归还给触发器
    expect(src).toContain("returnFocusTo={attachTriggerRef}");
    expect(src).toContain("returnFocusTo={safetyTriggerRef}");

    const shell = menu();
    expect(shell).toContain('role="menu"');
    expect(shell).toContain("aria-orientation=\"vertical\"");
    expect(shell).toContain("document.addEventListener(\"pointerdown\"");
    expect(shell).toContain("document.addEventListener(\"keydown\"");
    expect(shell).toContain("ArrowDown");
    expect(shell).toContain("returnFocusTo?.current?.focus()");
    // 面板表面从 bg-surface 收到 bg-panel（暗色下与输入框地面区分开）
    expect(shell).toContain("border-line-soft bg-panel");
  });

  it("安全范围三档是 menuitemradio（不是带 aria-checked 的 menuitem）", () => {
    const src = runtime();
    expect(src).toContain('role="menuitemradio"');
    expect(src).toContain("aria-checked={safetyScope === scope}");
    // 菜单行高统一到 36px（min-h-9），旧 py-1.5 单行 32px 不再单独出现。
    // d.02 §3.5 把「+」菜单从 7 项收到 3 项（上传 / 工作区文件 / 语音），
    // 这里剩下的 5 行 = 语音双选项 2 行 + 安全范围三档 3 行。
    const rows = src.match(/min-h-9 w-full items-center gap-2 rounded-lg px-2\.5/g)?.length ?? 0;
    expect(rows).toBeGreaterThanOrEqual(5);
  });

  it("计划模式是二态开关药丸：关闭态发丝边、开启态朱砂淡底 + 内环 + 实心点（SELECT-003）", () => {
    const style = css();
    const at = style.indexOf(".ui-toggle-pill {");
    expect(at).toBeGreaterThan(0);
    const block = style.slice(at, at + 1200);
    expect(block).toContain("min-height: 2rem");
    expect(block).toContain("border-color: var(--line-soft)");
    expect(block).toContain('.ui-toggle-pill[aria-pressed="true"]');
    expect(block).toContain("color-mix(in oklab, var(--heming-accent) 13%, transparent)");
    expect(block).toContain("color-mix(in oklab, var(--heming-accent) 28%, transparent)");
    expect(block).toContain("box-shadow: inset 0 0 0 1px");
    expect(block).toContain(".ui-toggle-pill__dot");
    expect(block).toContain("background-color: var(--heming-accent)");

    const src = runtime();
    expect(src).toContain("ui-toggle-pill");
    expect(src).toContain("ui-toggle-pill__dot");
    // 旧实现：实心 bg-subtle-3 + text-accent，暗色下几乎看不出开启
    expect(src).not.toContain('planMode ? "bg-subtle-3 text-accent"');
  });

  it("模型切换触发器有 dialog 语义与边框药丸（未绑定时走 warn 语义）", () => {
    const src = runtime();
    expect(src).toContain('aria-haspopup="dialog"');
    expect(src).toContain("aria-expanded={modelSwitcherOpen}");
    expect(src).toContain('border-warn-line bg-warn-soft text-warn');
    expect(src).toContain('border-line-soft bg-surface text-ink hover:bg-subtle-2');
  });
});
describe("Editorial Ink 2.5：消息级与输入区按钮基元化不倒退（UPG-CHAT-BUTTON-002/003/004/005/006）", () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), "src", rel), "utf8");
  const strip = (src: string) =>
    src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
  const rules = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  const runtime = () => strip(read("components/chat/ConversationSurface.tsx"));

  it("中断草稿的两个动作走 Button 主次分级，不再用 24px 裸按钮", () => {
    const src = runtime();
    expect(src).toContain('size="sm"');
    expect(src).toContain('variant="primary"');
    expect(src).toContain('variant="ghost"');
    expect(src).toContain("继续生成");
    expect(src).toContain("丢弃草稿");
    expect(src).not.toContain("ui-btn h-6 px-2");
    expect(src).not.toContain("接着跑");
    expect(src).not.toContain("丢弃这半截");
  });

  it("动作行两颗轻键补 32px 命中区，行距让开不互相盖住", () => {
    const src = runtime();
    expect(src).toContain('data-testid="composer-actions"');
    expect(src).toMatch(/composer-actions[^\n]*gap-2/);
    expect(src).not.toMatch(/composer-actions[^\n]*gap-1\.5/);
    expect(src).toContain("ui-hit ui-composer-btn inline-flex h-8 w-8");
    expect(src).toContain("ui-hit ui-composer-btn inline-flex h-8 min-w-0");
  });

  it("发送键换成朱砂实底令牌，且触屏 44px、桌面 40px", () => {
    const src = runtime();
    const sheet = rules();
    expect(src).toContain("ui-composer-send");
    expect(src).toContain("h-11 w-11");
    expect(src).toContain("sm:h-10 sm:w-10");
    expect(src).not.toContain("bg-ink text-surface hover:opacity-90");
    expect(sheet).toContain(".ui-composer-send {");
    expect(sheet).toContain("background-color: var(--heming-accent)");
    expect(sheet).toContain("color: var(--heming-on-accent)");
    expect(sheet).toMatch(/\.ui-composer-send:hover:not\(:disabled\) \{[^}]*color-mix/);
    expect(sheet).toMatch(/\.ui-composer-send:active:not\(:disabled\) \{[^}]*color-mix/);
    expect(src).toContain("hover:border-danger-line hover:bg-danger-soft hover:text-danger");
  });

  it("两处移除键统一 24px 圆盘 + 32px 命中区 + 按下回弹", () => {
    const src = runtime();
    // 第五十二轮把两个移除键收到 .ui-chip 药丸里，视觉 20px（命中区仍靠 .ui-hit 撑到 32px）
    const hits = src.match(/ui-hit flex h-5 w-5 shrink-0 items-center justify-center rounded-full/g) ?? [];
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(src).not.toContain("ui-hit rounded-sm text-muted hover:text-ink");
    expect(src).not.toMatch(/ui-hit flex h-6 w-6[^\n]*rounded-md text-muted/);
    expect(src).toContain("active:scale-95");
  });

  it("回底浮标 36px 高、两个内联小键升到 .ui-link 的 32px 命中区", () => {
    const src = runtime();
    expect(src).toContain("absolute bottom-4 right-4 z-10 flex h-9 items-center gap-1.5 rounded-full");
    expect(src).toContain("px-3.5");
    expect(src).not.toContain("bg-surface px-3 py-1 text-ui-sm text-body ui-overlay-shadow");
    expect(src).toContain("ui-link mt-1");
    expect(src).toContain("ui-link rounded-md");
    expect(src).not.toContain("mt-1 ui-caption text-muted hover:text-ink");
    expect(src).not.toContain("rounded-sm underline-offset-2 hover:underline");
  });
});

describe("Editorial Ink 2.5：异步提交按钮固定宽度不倒退（UPG-CHAT-BUTTON-009、MOTION-015）", () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), "src", rel), "utf8");
  const strip = (src: string) =>
    src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

  it("ContextView 的四类按钮全部走 Button 基元，手搓配色清零（BUTTON-009）", () => {
    const src = strip(read("components/chat/ContextView.tsx"));
    expect(src).not.toContain("ui-btn ui-btn-sm underline");
    expect(src).not.toContain("bg-ink text-accent-on");
    expect(src).not.toContain("bg-danger text-danger-on");
    expect(src).not.toContain("ui-btn mt-2 h-7 px-2 text-ui-xs");
    const buttons = src.match(/<Button/g) ?? [];
    expect(buttons.length).toBeGreaterThanOrEqual(4);
    expect(src).toContain('variant="primary"');
    expect(src).toContain('variant="ghost"');
    expect(src).toContain("border-danger-line bg-danger-soft text-danger");
  });

  it("压缩中走 busy 态：文案不换字、留 spinner、宽度不抖（MOTION-015）", () => {
    const src = strip(read("components/chat/ContextView.tsx"));
    expect(src).toContain("busy={compacting}");
    expect(src).toContain("现在压缩");
    expect(src).not.toContain("压缩中…");
    // 旧实现是裸 button + 文案换字 + 手写 aria-busy
    expect(src).not.toContain('aria-busy={compacting}');
  });

  it("撤回按钮同样走 busy 态，不再换字（MOTION-015）", () => {
    const src = strip(read("components/TurnUndoBar.tsx"));
    expect(src).toContain("busy={busy}");
    expect(src).toContain("busy={busy || rowBusy}");
    expect(src).not.toContain("正在撤回…");
    expect(src).not.toContain("撤回中…");
    expect(src).toContain('aria-label="撤回本轮改动"');
  });

  it("图表导出/打开两颗按钮走 Button + busy，不再只降透明度（MOTION-015）", () => {
    const src = strip(read("components/ChatChart.tsx"));
    expect(src).toContain('import { Button } from "./ui/Button.js";');
    expect(src).toContain("busy={busy}");
    expect(src).not.toContain("ui-btn ui-btn-sm ui-btn-ghost");
    const buttons = src.match(/<Button/g) ?? [];
    expect(buttons.length).toBeGreaterThanOrEqual(2);
  });
});

describe("Editorial Ink 2.5：语音播放条与缩略推近不倒退（UPG-CHAT-DESIGN-010、MOTION-013）", () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), "src", rel), "utf8");
  const strip = (src: string) =>
    src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");

  it("音频气泡不再露原生 controls：自绘播放键 + 进度条 + 等宽时长（DESIGN-010）", () => {
    const src = strip(read("components/chat/ChatPrimitives.tsx"));
    expect(src).not.toMatch(/<audio[\s\S]{0,120}?controls/);
    expect(src).toContain('data-testid="audio-player"');
    expect(src).toContain('aria-label={playing ? "暂停语音" : "播放语音"}');
    expect(src).toContain('aria-label="语音播放进度"');
    expect(src).toContain("ui-bar-fill");
    expect(src).toContain("tabular-nums");
    // 音频元素本身保留，作为播放器与无障碍锚点
    expect(src).toContain('data-testid="audio-bubble"');
    expect(src).toContain('className="sr-only"');
  });

  it("缩略图走 .ui-thumb 容器：放大被裁掉、不挤动相邻内容（MOTION-013）", () => {
    const prims = strip(read("components/chat/ChatPrimitives.tsx"));
    expect(prims).toContain('className="ui-thumb mt-1 block max-w-full cursor-zoom-in rounded-lg"');
    const md = strip(read("components/MarkdownMessage.tsx"));
    expect(md).toContain('className="ui-thumb my-1 block max-w-full cursor-zoom-in rounded-lg"');
  });

  it("灯箱整屏入场：0.97 -> 1 缩放，只用 transform/opacity（MOTION-013）", () => {
    const box = strip(read("components/chat/ImageLightbox.tsx"));
    expect(box).toContain("ui-lightbox-scrim ui-enter-pop ui-lightbox-enter");
    const sheet = css();
    expect(sheet).toContain(".ui-lightbox-enter");
    expect(sheet).toContain("--enter-from: scale(0.97)");
  });

  it("缩略推近的时长与门控：600ms 进 / 400ms 出、精确指针、减少动效静止（MOTION-013）", () => {
    const sheet = css();
    expect(sheet).toContain(".ui-thumb > img");
    expect(sheet).toContain("transition: transform 400ms var(--m-ease)");
    expect(sheet).toContain("transform: scale(1.03)");
    expect(sheet).toContain("transition-duration: 600ms");
    expect(sheet).toContain("(hover: hover) and (pointer: fine)");
    expect(sheet).toMatch(/prefers-reduced-motion: reduce[\s\S]{0,400}\.ui-thumb > img[\s\S]{0,200}transition: none !important/);
  });
});

describe("Editorial Ink 2.5：侧栏与对话框选态对比不倒退（UPG-CHAT-SELECT-014）", () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), "src", rel), "utf8");
  const strip = (src: string) =>
    src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

  it("产物列表行 40px 高，选态 bg-subtle-3 + 2px 朱砂左锚点", () => {
    const src = strip(read("components/chat/ArtifactPreviewPanel.tsx"));
    expect(src).toContain("min-h-10");
    expect(src).toContain("bg-subtle-3 font-medium text-ink");
    expect(src).toContain("before:bg-heming-accent");
    // 旧实现：选中态与未选中行的 hover 同为 bg-subtle-2，量级分不开
    expect(src).not.toContain('"border-accent bg-subtle-2 text-ink"');
    expect(src).not.toContain("hover:text-body");
  });

  it("变更文件列表行 40px 高，选态与 hover 拉开量级", () => {
    const src = strip(read("components/ChangeDiffDialog.tsx"));
    expect(src).toContain("min-h-10");
    expect(src).toContain("bg-subtle-3 font-medium text-ink");
    expect(src).toContain("before:bg-heming-accent");
    expect(src).toContain("hover:bg-subtle-2 hover:text-ink");
    expect(src).not.toContain('"bg-subtle-2 text-body"');
  });

  it("任务行有描边 hover、箭头图标与 3px 位移，裸 → 清零", () => {
    const src = strip(read("components/MyTasksDialog.tsx"));
    expect(src).toContain('import { ArrowRightIcon } from "./icons.js";');
    const arrows = src.match(/<ArrowRightIcon/g) ?? [];
    expect(arrows.length).toBe(2);
    expect(src).toContain("group-hover:translate-x-[3px]");
    expect(src).toContain("hover:border-line-strong");
    expect(src).toContain("motion-reduce:group-hover:translate-x-0");
    // 裸 Unicode 箭头与 12px 小字都已清零
    expect(src).not.toContain("\u2192");
    expect(src).not.toContain("text-ui-xs");
  });
});

describe("Editorial Ink 2.5：页签切换 FLIP 滑块不倒退（UPG-CHAT-MOTION-012）", () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), "src", rel), "utf8");
  const strip = (src: string) =>
    src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
  const css = () => readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");

  it("指示条基元只碰 transform，240ms 走 --m-ease-io，减少动效下静止", () => {
    const sheet = css();
    expect(sheet).toContain("transform: translateX(var(--tab-x, 0px)) scaleX(var(--tab-w, 0))");
    expect(sheet).toContain("transition: transform var(--m-slide) var(--m-ease-io)");
    // pill 变体：药丸形状、贴组内边距、浅色底 + 浮起阴影
    expect(sheet).toContain(".m-tab-ind--pill");
    expect(sheet).toContain("border-radius: 999px");
    expect(sheet).toContain("box-shadow: var(--shadow-raised)");
    // 段内选中项自己的底色要关掉，否则滑块被盖住
    expect(sheet).toContain('.ui-segment-group[data-indicator="pill"] .ui-segment[aria-selected="true"]');
    // 减少动效列表里必须有指示条
    const reduced = sheet.slice(sheet.indexOf("prefers-reduced-motion: reduce"));
    expect(reduced).toContain(".m-tab-ind");
  });

  it("会话视图 / 右侧面板 / 产物查看方式三处都挂上滑块", () => {
    const orchestration = strip(read("components/chat/OrchestrationBar.tsx"));
    expect(orchestration).toContain("useTabIndicator(view)");
    expect(orchestration).toContain("<TabIndicator");
    expect(orchestration).toContain("relative");

    const panel = strip(read("components/ProgressPanel.tsx"));
    expect(panel).toContain("useTabIndicator(tab)");
    expect(panel).toContain("<TabIndicator");
    expect(panel).toContain("relative shrink-0 border-b border-line-soft px-2");

    const artifacts = strip(read("components/chat/ArtifactPreviewPanel.tsx"));
    expect(artifacts).toContain("useTabIndicator(mode)");
    expect(artifacts).toContain('variant="pill"');
    expect(artifacts).toContain('data-indicator="pill"');
    expect(artifacts).toContain("ui-segment-group relative shrink-0");
  });

  it("页面级页签复用同一基元，不再各量各的", () => {
    const pageTabs = strip(read("components/layout/PageTabs.tsx"));
    expect(pageTabs).toContain("useTabIndicator(active)");
    expect(pageTabs).toContain("<TabIndicator style={indicatorStyle} />");
    // 旧实现自己在 PageTabs 里量 offsetLeft
    expect(pageTabs).not.toContain("offsetLeft");
    const primitive = strip(read("components/ui/TabIndicator.tsx"));
    expect(primitive).toContain("export function useTabIndicator");
    expect(primitive).toContain("export function TabIndicator");
    expect(primitive).toContain("getBoundingClientRect");
    expect(primitive).toContain('aria-hidden="true"');
  });
});

describe("Editorial Ink 2.5：会话内搜索与模型单选不倒退（UPG-CHAT-SELECT-006、SELECT-009）", () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), "src", rel), "utf8");
  const strip = (src: string) =>
    src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

  it("会话内搜索：输入框是 combobox，命中列表是 listbox/option（SELECT-006）", () => {
    const src = strip(read("components/chat/ConversationSurface.tsx"));
    expect(src).toContain('role="combobox"');
    expect(src).toContain('aria-autocomplete="list"');
    expect(src).toContain("aria-activedescendant");
    expect(src).toContain('aria-controls={searchRows.length > 0 ? "chat-search-hit-list" : undefined}');
    expect(src).toContain('id="chat-search-hit-list"');
    expect(src).toContain('role="listbox"');
    expect(src).toContain('role="option"');
    expect(src).toContain("aria-selected={active}");
    // 行高 40px、选中行 2px 朱砂锚点；整行 bg-warn-soft 的旧高亮已清零
    expect(src).toContain("min-h-10");
    expect(src).toContain("before:bg-heming-accent");
    expect(src).not.toContain("bg-warn-soft text-ink");
  });

  it("会话内搜索：上下键与回车走同一套步进（SELECT-006）", () => {
    const src = strip(read("components/chat/ConversationSurface.tsx"));
    expect(src).toContain('e.key === "ArrowDown" || e.key === "ArrowUp"');
    expect(src).toContain('goSearch(e.key === "ArrowDown" ? 1 : -1)');
    expect(src).toMatch(/e\.key === "ArrowDown"[\s\S]{0,120}e\.preventDefault\(\)/);
  });

  it("模型单选：18px 自绘单选圈 + 2px 朱砂锚点 + 44px 行高（SELECT-009）", () => {
    const src = strip(read("components/ModelSwitcher.tsx"));
    expect(src).toContain("min-h-11");
    expect(src).toContain("bg-subtle-3 font-medium text-ink");
    expect(src).toContain("before:bg-heming-accent");
    expect(src).toContain("h-[18px] w-[18px]");
    expect(src).toContain("border-heming-accent");
    expect(src).toContain("h-2 w-2 rounded-full bg-heming-accent");
    // 裸对勾字符与 12px 小字都已清零
    expect(src).not.toContain("\u2713");
    expect(src).not.toContain("text-ui-xs");
  });

  it("模型单选：选中态与 hover 拉开量级，不再同为 bg-subtle-2（SELECT-009）", () => {
    const src = strip(read("components/ModelSwitcher.tsx"));
    expect(src).toContain('"border-line bg-subtle-3 font-medium text-ink before:absolute');
    expect(src).toContain('"border-transparent text-ink hover:bg-subtle-2"');
    expect(src).not.toContain('"border-line bg-subtle-2 text-ink"');
  });
});

describe("Editorial Ink 2.5：工作区选择菜单与行操作不倒退（UPG-CHAT-SELECT-013）", () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), "src", rel), "utf8");
  const strip = (src: string) =>
    src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

  it("工作区选择菜单抽成共享件，收起态与展开态共用同一组选项", () => {
    const src = strip(read("components/assistant/ConversationRail.tsx"));
    expect(src).toContain("function WorkspacePickerMenu(");
    // 两个入口渲染同一个共享件，收起态不再是一份残缺的手写菜单
    expect((src.match(/<WorkspacePickerMenu/g) ?? []).length).toBe(2);
    expect(src).not.toContain("-mt-1 max-h-[280px]");
    expect(src).toContain("min-h-10 w-full items-center gap-2 rounded-md px-2 py-1.5");
    expect(src).toContain('const PICKER_ROW_CURRENT = "bg-subtle-3 font-medium text-ink";');
    // 选中项的对勾是朱砂色（text-accent），不是已下线的 text-heming-accent
    expect(src).toContain('className="shrink-0 text-accent"');
    // 菜单与触发器之间留 6px，不再压在按钮上
    expect(src).toContain('className="left-2 right-2 top-full mt-1.5"');
  });

  it("行操作菜单项 36px 高、带紧凑焦点环，删除项是 tonal danger", () => {
    const src = strip(read("components/assistant/ConversationRail.tsx"));
    expect(src).toContain(
      '"flex min-h-9 w-full items-center rounded-md px-2.5 py-1 text-left transition-colors duration-fast motion-reduce:transition-none"',
    );
    expect(src).toContain('text-body hover:bg-subtle-2 hover:text-ink');
    expect(src).toContain('text-danger hover:bg-danger-soft hover:text-danger');
    // 旧的无焦点环 28px 行已清零
    expect(src).not.toContain("block w-full rounded-sm px-2 py-1 text-left hover:bg-subtle-3");
  });
});

describe("Editorial Ink 2.5：对话阅读列宽统一不倒退（UPG-CHAT-DESIGN-003、DESIGN-007）", () => {
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("列宽令牌与容器基元：800px 阅读列 + 1040px 表格宽档", () => {
    const source = css();
    expect(source).toContain("--chat-col-max: 800px;");
    expect(source).toContain("--chat-col-wide: 1040px;");
    expect(source).toContain("max-width: min(100%, var(--chat-col-max));");
    expect(source).toContain("max-width: min(100%, var(--chat-col-wide));");
  });

  it("正文行宽 66ch 且开启 text-wrap: pretty（表格/代码块不受限）", () => {
    const source = css();
    expect(source).toContain("text-wrap: pretty;");
    expect(source).toContain("max-width: 66ch;");
  });

  it("空状态页与会话页共用同一列宽与同一个输入壳（不再 600px 跳 1080px）", () => {
    // 2.0 没有独立空状态页；对话浮板里的会话就是唯一入口，列宽口径只此一份。
    const runtime = read("components/chat/ConversationSurface.tsx");
    // 消息流与输入区用阅读列，轨迹/上下文用宽档
    expect((runtime.match(/className="ui-chat-col"/g) ?? []).length).toBe(2);
    expect((runtime.match(/className="ui-chat-col ui-chat-col--wide"/g) ?? []).length).toBe(2);
    // 1080px 手写列宽已清零
    expect(runtime).not.toContain("1080px");
  });
});

describe("Editorial Ink 2.5：分支切换与首句 CTA 不倒退（UPG-CHAT-BUTTON-001、BUTTON-007）", () => {
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("分支切换：28px 图标键 + 8px 间距 + 显式焦点环，编辑重发升 13px 药丸", () => {
    const runtime = read("components/chat/ConversationSurface.tsx");
    // 分支条里两颗 Chevron 键是 h-7 w-7（28px），并带 FOCUS_RING_TIGHT
    expect(runtime).toContain('data-testid="branch-switcher"');
    expect(runtime).toContain('className="flex items-center gap-2" data-testid="branch-switcher"');
    expect((runtime.match(/ui-hit inline-flex h-7 w-7/g) ?? []).length).toBe(2);
    expect(runtime).toContain("active:scale-[0.96]");
    expect(runtime).toContain("disabled:opacity-35");
    // 编辑重发不再是 rounded-sm + px-1 的裸文字链接
    expect(runtime).toContain("min-h-7 items-center rounded-md px-2.5 text-ui-sm");
    expect(runtime).not.toContain("ui-hit rounded-sm px-1 hover:text-ink");
  });

  it("首句 CTA 与会话页对齐：圆形 40px 朱砂发送键 + 转圈 busy，重试升 36px 带图标", () => {
    // 2.0 取消了独立首句页：会话只有一条路（对话浮板），首句与后续轮次共用同一枚发送键。
    const runtime = read("components/chat/ConversationSurface.tsx");
    expect(runtime).toContain("ui-composer-btn ui-composer-send");
    expect(runtime).toContain("rounded-full");
    expect(runtime).toContain("sm:h-10 sm:w-10");
    expect(runtime).toContain("ui-spin");
    expect(runtime).toContain("disabled:opacity-40");
    expect(runtime).not.toContain('<Button type="submit"');
  });
});

describe("Editorial Ink 2.5：按钮基础反馈与审批层级不倒退（UPG-CHAT-BUTTON-014）", () => {
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("全局按钮高度升档：sm 32px（命中 36px）/ md 36px，且保留 -1px 抬升与 90ms 按压", () => {
    const source = css();
    expect(source).toContain("@apply relative h-8 px-2.5 text-ui-sm;");
    expect(source).toContain("height: max(100%, 2.25rem);");
    expect(source).toContain("@apply h-9 px-3;");
    expect(source).toContain("transform: translateY(-1px);");
    expect(source).toContain("transform: translateY(1px) scale(0.985);");
    expect(source).toContain("transition-duration: var(--m-press);");
    // primary hover 走 color-mix，不再是 opacity 洗淡
    expect(source).toContain("color-mix(in oklab, var(--heming-accent) 86%, var(--ink))");
    expect(source).not.toContain("opacity: 0.88");
  });

  it("审批弹窗：拒绝推到最左且是灰底次级，放行才是 primary", () => {
    const modal = read("components/ToolApprovalModal.tsx");
    // 拒绝键：mr-auto 推左 + tonal secondary
    expect(modal).toContain("mr-auto border-line-strong bg-subtle-2 text-ink");
    // 三个动作各有各的层级：拒绝 ghost+tonal、本会话允许 ghost、允许选中 primary
    expect(modal).toContain('variant="primary"');
    expect(modal).toContain("本会话内允许所选");
    expect(modal).toContain("全部拒绝");
    // 拒绝键不再用默认 ghost 无差别外观
    expect(modal).not.toContain('<Button ref={denyRef} variant="ghost" onClick={denyAll}>');
  });
});

describe("Editorial Ink 2.5：文件卡与轨迹行按钮收口不倒退（UPG-CHAT-BUTTON-010、BUTTON-015）", () => {
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("FileEditCard：全部清空走 <Button>，待确认态换 danger 变体并有 aria-live 播报", () => {
    const file = read("components/FileEditCard.tsx");
    expect(file).toContain('aria-live="polite"');
    expect(file).toContain('variant={clearArmed ? "danger" : "ghost"}');
    expect(file).toContain("再点一次确认清空");
    // 手写小按钮的旧类串清零
    expect(file).not.toContain("rounded-sm px-2 py-0.5 text-ui-xs ui-hit");
    // 13px 地板：这个卡片里不再有 12px 可读文案
    expect(file).not.toContain("text-ui-xs");
  });

  it("TrajectoryView：唯一展开入口是行内按钮（带 Chevron），行上不再挂 onClick", () => {
    const view = read("components/chat/TrajectoryView.tsx");
    // 嵌套可点区域已拆：行级 onClick 与 stopPropagation 都清零
    expect(view).not.toContain("event.stopPropagation();");
    expect(view).not.toContain("cursor-pointer border-b border-line-soft align-baseline");
    const toggle = view.slice(view.indexOf('data-testid="trajectory-row-toggle"'), view.indexOf('data-testid="trajectory-row-toggle"') + 1200);
    expect(toggle).toContain("ui-hit flex w-full items-center gap-1.5");
    expect(toggle).toContain("<ChevronIcon");
    expect(toggle).toContain("rotate-90");
  });

  it("ArtifactPreviewPanel：复制/下载是带图标与命中区的按钮，不是无边框小字", () => {
    const panel = read("components/chat/ArtifactPreviewPanel.tsx");
    expect(panel).toContain("leadingIcon={<CopyIcon width={14} height={14} />}");
    expect(panel).toContain("leadingIcon={<DownloadIcon width={14} height={14} />}");
    expect(panel).toContain('aria-label="复制产物源码"');
    expect(panel).toContain('aria-label="下载产物单文件"');
  });
});

describe("Editorial Ink 2.5：聊天内联碎片按钮收口不倒退（UPG-CHAT-BUTTON-008）", () => {
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("消息行重答/复制：走 <Button>，busy 用转圈而不是换字", () => {
    const row = read("components/chat/MessageRow.tsx");
    expect(row).toContain("busy={regenBusy}");
    expect(row).not.toContain("重答中…");
    // 手写小药丸的旧类串清零
    expect(row).not.toContain("rounded-md border border-line bg-surface px-1.5 py-0.5 text-ui-sm");
    // 两颗按钮仍保留 hover 显隐（ui-reveal）与 32px 虚命中区
    expect((row.match(/ui-hit ui-reveal shrink-0/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("审批弹窗「回到该会话」与附件「重试」不再是 24px 手写小药丸", () => {
    const modal = read("components/ToolApprovalModal.tsx");
    expect(modal).not.toContain("rounded-sm border border-line bg-surface px-2 py-0.5 text-ui-xs");
    expect(modal).toContain("回到该会话\n");

    const prim = read("components/chat/ChatPrimitives.tsx");
    expect(prim).not.toContain("rounded-sm border border-line px-1.5 py-0.5 text-ui-xs");
    expect(prim).toContain('<Button type="button" size="sm" variant="ghost" className="shrink-0"');
    expect(prim).toContain("重试");
  });

  it("代码块预览/复制键 28px 视觉 + 32px 命中区，文案仍是 13px", () => {
    const md = read("components/MarkdownMessage.tsx");
    expect(md).toContain("ui-hit inline-flex h-7 min-w-[3.25rem]");
    expect(md).toContain("text-ui-sm font-medium");
  });
});

describe("Editorial Ink 2.5：进度侧栏步骤时间线不倒退（UPG-CHAT-DESIGN-013）", () => {
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");

  it("流程图与步骤列表合流成一条 .ui-pipe，同一份 steps 只渲染一次", () => {
    const panel = read("components/ProgressPanel.tsx");
    expect(panel).toContain("StepsPipe");
    expect(panel).toContain("<StepsPipe steps={progress.steps}");
    // 两段旧标题（各渲染一遍 steps）已合并为一段
    expect(panel).not.toContain("动态流程图");
    expect(panel).not.toContain("任务步骤");
    expect(panel).toContain("步骤时间线");
    // 旧的两个组件文件已删除，避免两套时间线再分叉
    const files = readdirSync(join(process.cwd(), "src", "components", "progress"));
    expect(files).not.toContain("FlowDiagram.tsx");
    expect(files).not.toContain("StepsList.tsx");
  });

  it(".ui-pipe 是单层容器 + 发丝分隔线，不再卡片套卡片", () => {
    const pipe = read("components/progress/StepsPipe.tsx");
    expect(pipe).toContain('className="ui-pipe list-none"');
    // 旧实现各自套一层 rounded-lg border bg-surface 的卡片
    expect(pipe).not.toContain("rounded-lg border border-line-soft bg-surface");
    // 时间线不再 aria-hidden 掉整张图（DESIGN-012 同类缺陷）
    expect(pipe).not.toContain('aria-hidden="true">\n        <ol');
    expect(pipe).toContain('aria-label="本轮步骤时间线"');
    const style = css();
    expect(style).toContain(".ui-pipe {");
    expect(style).toMatch(/\.ui-pipe \{[\s\S]{0,160}border-line-soft/);
    expect(style).toMatch(/\.ui-pipe \{[\s\S]{0,200}background-color: var\(--subtle\)/);
    expect(style).toMatch(/\.ui-pipe > li \+ li \{[\s\S]{0,80}border-top: 1px solid var\(--line-soft\)/);
  });

  it("窄栏文案到 13px 地板，段标题 13px/500", () => {
    const panel = read("components/ProgressPanel.tsx");
    expect(panel).not.toContain("text-ui-xs");
    expect(panel).toContain('<h3 className="mb-2 text-ui-sm font-medium text-muted">{title}</h3>');
  });
});

describe("Editorial Ink 2.5：轨迹时间线可达与窄容器折叠不倒退（UPG-CHAT-DESIGN-012）", () => {
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");

  it("时间线是键盘可达的 toolbar：可 Tab、aria-pressed、32px 命中", () => {
    const view = read("components/chat/TrajectoryView.tsx");
    expect(view).toContain('role="toolbar"');
    expect(view).toContain('aria-label="轮次时间线"');
    // 旧缺陷：整条时间线 aria-hidden + 每个键 tabIndex={-1}，键盘完全按不到
    expect(view).not.toMatch(/data-testid="trajectory-timeline"\s*\n?\s*aria-hidden/);
    expect(view).not.toContain("tabIndex={-1}");
    expect(view).toContain("aria-pressed={selected === turn.index}");
    expect(view).toContain("min-h-8 min-w-0 flex-1 flex-col justify-end");
  });

  it("轨迹表不再硬固定列宽，窄容器折成两行且只剩横向发丝线", () => {
    const view = read("components/chat/TrajectoryView.tsx");
    expect(view).not.toContain("table-fixed");
    expect(view).toContain("ui-traj-table");
    expect(view).toContain('className="ui-traj overflow-hidden rounded-lg border border-line-soft"');
    const style = css();
    expect(style).toMatch(/\.ui-traj \{[\s\S]{0,80}container-type: inline-size/);
    expect(style).toContain("@container (max-width: 540px)");
    expect(style).toMatch(/\.ui-traj-table tr\.ui-traj-row \{[\s\S]{0,320}grid-template-areas:/);
    // 表头在窄容器里让位（整宽交给内容那行），而非继续压成一条缝
    expect(style).toMatch(/@container \(max-width: 540px\) \{[\s\S]{0,220}\.ui-traj-table thead/);
  });

  it("轨迹视图全文案到 13px 地板", () => {
    expect(read("components/chat/TrajectoryView.tsx")).not.toContain("text-ui-xs");
  });
});

describe("Editorial Ink 2.5：输入容器不再卡里套卡不倒退（UPG-CHAT-DESIGN-004）", () => {
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8")
      .replace(/\r\n/g, "\n")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("辅助动作条（撤回本轮改动、接着做）都在 .ui-composer-shell 之外", () => {
    const runtime = read("components/chat/ConversationSurface.tsx");
    const shellAt = runtime.indexOf('className="ui-composer-shell"');
    const undoAt = runtime.indexOf("<TurnUndoBar");
    const resumeAt = runtime.indexOf("<ResumeBar");
    expect(shellAt).toBeGreaterThan(0);
    // 两条横幅必须先于输入容器出现——容器里只留输入本身
    expect(undoAt).toBeGreaterThan(0);
    expect(undoAt).toBeLessThan(shellAt);
    expect(resumeAt).toBeGreaterThan(0);
    expect(resumeAt).toBeLessThan(shellAt);
    // 旧的内层带边框包裹层已删
    expect(runtime).not.toContain("border-b border-line-soft/70 px-2 pb-2 pt-2");
  });

  it("排队插话压成发丝分隔的状态行，不再是一张带边框小卡", () => {
    const runtime = read("components/chat/ConversationSurface.tsx");
    expect(runtime).toContain("border-b border-line-soft bg-subtle/50 px-4 py-1.5");
    expect(runtime).not.toContain("rounded-md border border-line-soft bg-subtle px-3 py-1");
  });

  it("待发附件与引用文件都是 .ui-chip 药丸，不再是带边框子卡", () => {
    const runtime = read("components/chat/ConversationSurface.tsx");
    expect(runtime).toContain("ui-chip ui-chip--plain flex max-w-full items-center gap-1.5 py-0 pl-2 pr-1");
    expect(runtime).toContain("ui-chip ui-chip--plain inline-flex max-w-[240px] items-center gap-1 py-0 pl-2 pr-1");
    expect(runtime).not.toContain("rounded-lg border border-line bg-subtle-2 py-1 pl-2 pr-1");
  });
});

describe("Editorial Ink 2.5：会话栏窄栏解压与层级不倒退（UPG-CHAT-DESIGN-016）", () => {
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8")
      .replace(/\r\n/g, "\n")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("268px 栏里缩进收到 8px，时间与「更多」叠同一格不再挤标题", () => {
    const rail = read("components/assistant/ConversationRail.tsx");
    // 行缩进 20 → 8px
    expect(rail).toContain("group relative ml-2 flex items-center");
    expect(rail).not.toContain("group relative ml-5 flex items-center");
    // 行内右侧留出 56px 给「时间 / ⋯」同一格
    expect(rail).toContain("rounded-lg px-2.5 py-2 pr-14 text-left");
    // 时间戳脱离流内布局，绝对定位在同一格里
    expect(rail).toContain('data-testid="conv-row-time"');
    expect(rail).toContain("ui-row-time pointer-events-none absolute right-2 top-1/2");
    // 「更多」也绝对定位，悬停时盖住时间而不是新占一格
    expect(rail).toContain("absolute right-1 top-1/2 -translate-y-1/2 rounded-md p-1 text-muted");
  });

  it("栏头「工作区」与组标签拉开层级，收起键换面板图标", () => {
    const rail = read("components/assistant/ConversationRail.tsx");
    expect(rail).toContain('text-ui-sm font-medium tracking-[0.01em] text-ink">工作区</h2>');
    // 收起态的开合键不再用方向箭头（箭头读作「展开这一组」，不是「开合面板」）
    expect(rail).toContain("<PanelLeftIcon width={16} height={16}");
  });

  it("栏底错误走语义提示条，不再是裸红字", () => {
    const rail = read("components/assistant/ConversationRail.tsx");
    expect(rail).toContain("ui-alert ui-alert-danger mx-2 mb-2");
    expect(rail).not.toContain("border-t border-line-soft px-3 py-2 text-ui-sm text-danger");
  });
});

describe("Editorial Ink 2.5：上下文页签冗余进度与行内混排不倒退（UPG-CHAT-DESIGN-011）", () => {
  const view = () =>
    readFileSync(join(process.cwd(), "src", "components", "chat", "ContextView.tsx"), "utf8")
      .replace(/\r\n/g, "\n")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("占用环只用主题令牌，没有硬编码十六进制兜底色", () => {
    const src = view();
    expect(src).toContain("var(--heming-accent)");
    expect(src).toContain("var(--warn)");
    expect(src).toContain('stroke="var(--line-soft)"');
    // 兜底色在暗色主题下会掉色，必须清零
    expect(src).not.toContain("#d97706");
    expect(src).not.toContain("#2563eb");
    expect(src).not.toContain("#e5e7eb");
  });

  it("同一个百分比只画一次：环 + 唯一一条分段 progressbar", () => {
    const src = view();
    // 整条单色进度条与分段条重复，单色那条已删
    expect(src).not.toContain("ui-bar-fill");
    const bars = src.match(/role="progressbar"/g) ?? [];
    expect(bars).toHaveLength(1);
    // 唯一那条就是分段条（四项图例仍在同一个 testid 块里）
    expect(src).toContain('data-testid="context-breakdown"');
    expect(src).toContain('aria-label="上下文窗口占用"');
  });

  it("回合与记忆行改发丝分隔，不再是一条条带边框小卡", () => {
    const src = view();
    expect(src).toContain("border-b border-line-soft py-1.5 text-ui-sm last:border-b-0");
    expect(src).toContain("border-b border-line-soft pb-2 text-ui-sm last:border-b-0");
    expect(src).not.toContain("rounded-md border border-line-soft px-2 py-1.5 text-ui-sm");
  });

  it("召回编辑/遗忘单独一行，输入框不再混排进正文", () => {
    const src = view();
    // 动作区是块级一行（div），不是紧跟正文的行内 span
    expect(src).toContain("<div data-recall-run={runId}");
    expect(src).not.toContain("<span data-recall-run={runId}");
    expect(src).toContain('className="ui-input h-8 w-full max-w-[16rem] text-ui-sm"');
    expect(src).not.toContain('className="ml-1 inline-flex gap-1"');
  });

  it("这一页签没有 12px 文案（13px 地板）", () => {
    expect(view()).not.toContain("text-ui-xs");
  });
});

describe("Editorial Ink 2.5：浮层地面与窄屏抽屉不倒退（UPG-CHAT-DESIGN-006）", () => {
  const style = () =>
    readUiCss()
      .replace(/\r\n/g, "\n")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "");
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8").replace(/\r\n/g, "\n");

  it("浮层地面走 --panel + 发丝描边 + 投影，暗色补顶部内高光", () => {
    const c = style();
    const at = c.indexOf(".ui-float {");
    expect(at).toBeGreaterThan(0);
    const block = c.slice(at, at + 260);
    expect(block).toContain("border: 1px solid var(--line-soft)");
    expect(block).toContain("background-color: var(--panel)");
    expect(block).toContain("box-shadow: var(--shadow-overlay)");
    const dark = c.slice(c.indexOf('[data-theme="dark"] .ui-float {'), c.indexOf('[data-theme="dark"] .ui-float {') + 200);
    expect(dark).toContain("inset 0 1px 0 oklch(1 0 0 / 0.06)");
  });

  it("三处浮层壳换成 .ui-float，不再用与输入框同色的 bg-surface", () => {
    expect(read("components/EmojiPicker.tsx")).toContain("ui-float rounded-xl p-2");
    expect(read("components/NotificationCenter.tsx")).toContain("ui-float rounded-xl");
    expect(read("components/AccountMenu.tsx")).toContain("ui-float rounded-lg p-1 text-ui-sm");
    // 旧写法（浮层壳同时带 bg-surface 与 ui-overlay-shadow）清零
    for (const rel of ["components/EmojiPicker.tsx", "components/NotificationCenter.tsx", "components/AccountMenu.tsx"]) {
      const src = read(rel);
      expect(src).not.toContain("border border-line bg-surface p-2 ui-overlay-shadow");
      expect(src).not.toContain("border-line-soft bg-surface ui-overlay-shadow");
      expect(src).not.toContain("border-line bg-surface p-1 text-ui-sm ui-overlay-shadow");
    }
  });

  it("进度栏在 <768px 变浮层抽屉，桌面宽度偏好仍生效", () => {
    const src = read("components/ProgressPanel.tsx");
    expect(src).toContain("max-md:fixed max-md:inset-y-0 max-md:right-0 max-md:z-40");
    expect(src).toContain("max-md:!w-[min(100vw,360px)]");
    expect(src).toContain("max-md:bg-panel");
    // 抽屉化后桌面端仍是并排列 + 可拖宽：内联宽度与手柄都在
    expect(src).toContain("style={{ width: effectiveWidth }}");
    expect(src).toContain('data-testid="progress-resize-handle"');
    // 窄屏没有可拖的边界，手柄必须藏起来（否则浮层上多一个抓不到东西的竖条）
    expect(src).toContain("cursor-col-resize touch-none select-none max-md:hidden");
  });
});

describe("Editorial Ink 2.5：对话框差异槽线与输入高度不倒退（UPG-CHAT-DESIGN-018）", () => {
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), "src", rel), "utf8").replace(/\r\n/g, "\n");
  const css = () =>
    readUiCss()
      .replace(/\r\n/g, "\n")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "");

  it("差异槽线基元：13px mono、行号列 1px 发丝分隔、<440px 折单槽", () => {
    const c = css();
    const at = c.indexOf(".ui-diff {");
    expect(at).toBeGreaterThan(0);
    const block = c.slice(at, at + 520);
    expect(block).toContain("container-type: inline-size");
    expect(block).toContain("font-size: var(--text-ui-sm)");
    expect(block).toContain("border: 1px solid var(--line-soft)");
    expect(block).toContain("background-color: var(--panel)");
    const gutter = c.slice(c.indexOf(".ui-diff-no--new {"), c.indexOf(".ui-diff-no--new {") + 160);
    expect(gutter).toContain("border-right: 1px solid var(--line-soft)");
    const narrow = c.slice(c.indexOf("@container (max-width: 440px) {"));
    expect(narrow).toContain(".ui-diff-no,");
    expect(narrow).toContain("text-indent: -0.75rem");
  });

  it("改动对照弹窗用基元，不再手写 12px 行距", () => {
    const src = read("components/ChangeDiffDialog.tsx");
    expect(src).toContain("ui-diff ");
    expect(src).toContain("ui-diff-row");
    expect(src).toContain("ui-diff-no--new");
    expect(src).toContain("ui-diff-text");
    // 12px 文案与手写行距清零（13px 地板）
    expect(src).not.toContain("text-ui-xs");
    expect(src).not.toContain("py-[1px]");
    expect(src).not.toContain("whitespace-pre-wrap break-all");
  });

  it("弹窗里的输入框抬到 40px，统一走 .ui-input", () => {
    expect(read("components/assistant/WorkspaceDialog.tsx")).toContain("ui-input h-10 min-w-0 flex-1 font-mono text-ui-sm");
    const picker = read("components/FileRefPicker.tsx");
    expect(picker).toContain('className="ui-input h-10 w-full text-ui-sm"');
    // 手写的边框输入壳清零
    expect(picker).not.toContain("rounded-md border border-line bg-surface px-2 py-1.5 text-ui-sm text-ink");
  });
});

pluginDescribe("Editorial Ink 2.5：插件页徽标与状态点收口（UPG-PLG-BADGE-001/002/004/005）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const strip = (src: string) =>
    src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");
  const css = () => readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");

  it("插件图标砖统一成瓷片语言：11px 圆角 / 表面混色底 / 发丝边 / 微投影，尺寸只有 40 与 32 两档", () => {
    const sheet = css();
    expect(sheet).toContain("border-radius: 11px;");
    expect(sheet).toContain("color-mix(in oklab, var(--surface) 72%, var(--subtle))");
    expect(sheet).toContain("box-shadow: 0 1px 2px rgb(0 0 0 / 0.04);");
    expect(sheet).toContain('[data-theme="dark"] .plugin-icon-tile');
    expect(sheet).toContain("inset 0 1px 0 oklch(1 0 0 / 0.06);");
    expect(sheet).toContain(".plugin-icon-tile--compact");
    expect(sheet).toContain("border-radius: 9px;");
    // 磁贴尺寸只剩卡片/弹窗 40px 与紧凑头 32px 两档。
    const tiles = ["PluginCard", "BundlePluginCard", "UnitListView", "InstallDialog"].map((name) =>
      strip(read(`components/plugins/${name}.tsx`)),
    );
    for (const src of tiles) {
      expect(src).toContain('className="plugin-icon-tile h-10 w-10 text-ui-md"');
      expect(src).not.toContain("plugin-icon-tile h-9 w-9");
    }
    for (const name of ["SystemPluginCard", "PluginBundlePage"]) {
      const src = strip(read(`components/plugins/${name}.tsx`));
      expect(src).toContain("plugin-icon-tile plugin-icon-tile--compact h-8 w-8");
      expect(src).not.toContain("plugin-icon-tile h-7 w-7");
    }
  });

  it("清单差异徽标走 .ui-chip 语义变体，不再写死亮色粉彩", () => {
    const src = strip(read("components/plugins/shared.tsx"));
    expect(src).not.toContain("emerald-");
    expect(src).not.toContain("amber-");
    expect(src).not.toContain("red-50");
    expect(src).not.toContain("text-ui-xs");
    expect(src).toContain("add: \"ui-chip--ok\"");
    expect(src).toContain("change: \"ui-chip--warn\"");
    expect(src).toContain("remove: \"ui-chip--danger\"");
    expect(src).toContain("ui-chip ui-numeric");
    // 行标题也抬到 13px 地板。
    expect(src).toContain('<div className="text-ui-sm text-body">');
  });

  it("启用状态从裸圆点升级成 .ic-state（6px 点 + 13px 词），旧 .plugin-dot 已消失", () => {
    const sheet = css();
    expect(sheet).toContain(".ic-state {");
    expect(sheet).toContain("width: 6px;");
    expect(sheet).toContain(".ic-state__dot {");
    expect(sheet).toContain('.ic-state[data-state="on"] .ic-state__dot');
    expect(sheet).toContain('.ic-state[data-state="warn"] .ic-state__dot');
    expect(sheet).toContain('.ic-state[data-state="off"] .ic-state__dot');
    expect(sheet).not.toContain(".plugin-dot");
    for (const name of ["PluginCard", "BundlePluginCard"]) {
      const src = strip(read(`components/plugins/${name}.tsx`));
      expect(src).toContain('className="ic-state" data-state=');
      expect(src).toContain('className="ic-state__dot"');
      expect(src).not.toContain("plugin-dot");
    }
  });

  it("插件页的栏目名/版本/提示抬到 13px 地板，不再用 12px 的 ui-micro", () => {
    for (const name of ["InstallDialog", "PluginBundlePage", "PluginHomeCards"]) {
      expect(strip(read(`components/plugins/${name}.tsx`))).not.toContain("ui-micro");
    }
    expect(strip(read("components/PluginsPage.tsx"))).not.toContain("ui-micro");
    expect(strip(read("components/plugins/PluginBundlePage.tsx"))).toContain("text-ui-sm tabular-nums");
  });
});
pluginDescribe("Editorial Ink 2.5：状态 chip 三套形状收口（UPG-PLG-BADGE-003）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const strip = (src: string) =>
    src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

  it("MCP 服务卡、能力单元、诊断区都不再自己画 chip，统一走 .ui-chip 语义变体", () => {
    const cap = strip(read("components/mcp/SystemCapabilityStatus.tsx"));
    expect(cap).toContain("ui-chip ${STATE_CHIP[state]}");
    expect(cap).toContain('connecting: "ui-chip--warn ui-chip--live"');
    expect(cap).not.toContain("rounded-full px-2 py-0.5 text-ui-xs");

    const iface = strip(read("components/InterfacesPage.tsx"));
    expect(iface).toContain("SERVER_STATE_CHIP");
    expect(iface).toContain("ui-chip ${SERVER_STATE_CHIP[state]}");
    expect(iface).not.toContain("rounded-full px-2 py-0.5 text-ui-xs");

    const units = strip(read("components/plugins/UnitListView.tsx"));
    expect(units).toContain("const STATUS_CHIP: Record<string, string> = {");
    expect(units).toContain("const HEALTH_CHIP: Record<PluginHealthLevel, string> = {");
    expect(units).toContain("ui-chip ${HEALTH_CHIP[health.level]}");
    expect(units).toContain('ui-chip ${STATUS_CHIP[label] ?? "ui-chip--plain"}');
    expect(units).not.toContain("plugin-tone-");
    expect(units).not.toContain("rounded-sm border px-1.5 py-0.5 text-ui-xs");

    const diag = strip(read("components/plugins/UnitDiagnostics.tsx"));
    expect(diag).toContain('<span className="ui-chip ui-chip--plain">');
    expect(diag).not.toContain("rounded-sm border border-line px-1.5 py-0.5 text-ui-xs");
  });

  it("五个语义变体都有出处，状态点靠 .ui-chip--live 而不是裸圆点", () => {
    const all = [
      "components/mcp/SystemCapabilityStatus.tsx",
      "components/InterfacesPage.tsx",
      "components/plugins/UnitListView.tsx",
    ]
      .map((rel) => strip(read(rel)))
      .join("\n");
    for (const variant of ["ui-chip--plain", "ui-chip--ok", "ui-chip--warn", "ui-chip--danger"]) {
      expect(all).toContain(variant);
    }
    expect(all).toContain("ui-chip--live");
    const sheet = readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
    expect(sheet).toContain(".ui-chip--live::before");
    expect(sheet).toContain("animation: ui-chip-pulse 1.6s ease-in-out infinite;");
  });

  it("社区技能卡：版本/分类/下载/收藏/自备 Key 降级成 13px 元信息，卡头只剩状态 chip", () => {
    const src = strip(read("components/skills/SkillHubPanel.tsx"));
    expect(src).toContain('<span className="text-ui-sm tabular-nums text-muted">v{item.version || "—"}</span>');
    expect(src).toContain("item.categories.join(\" · \")");
    expect(src).toContain("<span>下载 {formatCount(item.downloads)}</span>");
    expect(src).toContain("<span>收藏 {formatCount(item.stars)}</span>");
    expect(src).toContain("{item.requiresApiKey ? <span>需自备 Key</span> : null}");
    expect(src).toContain('<span className="ui-chip ui-chip--accent">官方</span>');
    expect(src).toContain('<span className="ui-chip ui-chip--ok">已安装</span>');
    expect(src).toContain('<span className="ui-chip ui-chip--warn ui-chip--live">有新版本</span>');
    // 批量更新结果也走语义 chip，不再手画方框。
    expect(src).toContain("? \"ui-chip--ok\"");
    expect(src).not.toContain("rounded-sm border border-line px-1.5 py-0.5 text-ui-xs");
  });

  it("插件首页入口卡的角标也是 .ui-chip，不再是手画圆角小药丸", () => {
    const src = strip(read("components/plugins/PluginHomeCards.tsx"));
    expect(src).toContain("ui-chip ui-chip--plain ml-auto shrink-0 tabular-nums");
    expect(src).not.toContain("rounded-full bg-subtle px-1.5 py-0.5 text-ui-xs font-semibold");
  });
});
pluginDescribe("Editorial Ink 2.5：卡片抬起只给可点卡片（UPG-PLG-MOTION-001）", () => {
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it(".plugin-card 静止态不再抬起，抬起样式只挂在 .plugin-card--interactive 上", () => {
    const sheet = css();
    expect(sheet).toContain(".plugin-card--interactive:hover");
    expect(sheet).toContain("transform: translateY(-2px);");
    expect(sheet).toContain("transition-duration: var(--m-in);");
    expect(sheet).toContain("border-color: color-mix(in oklab, var(--ink) 16%, transparent);");
    expect(sheet).toContain("box-shadow: 0 14px 32px -18px rgb(0 0 0 / 0.16);");
    // 旧的整卡 -1px 抬起与悬浮阴影必须从 .plugin-card 区域消失（.ui-card-interactive 仍可用）。
    const regionStart = sheet.indexOf(".plugin-card {");
    const regionEnd = sheet.indexOf(".plugin-card[data-enabled");
    expect(regionStart).toBeGreaterThan(0);
    expect(regionEnd).toBeGreaterThan(regionStart);
    const cardRegion = sheet.slice(regionStart, regionEnd);
    expect(cardRegion).toContain(".plugin-card--interactive:hover");
    expect(cardRegion).not.toContain("translateY(-1px)");
    expect(cardRegion).not.toContain("--shadow-interactive");
  });

  it("抬起被精确指针门控，且减少动效下位移归零", () => {
    const sheet = css();
    const idx = sheet.indexOf(".plugin-card--interactive:hover");
    const before = sheet.slice(Math.max(0, idx - 260), idx);
    expect(before).toContain("@media (hover: hover) and (pointer: fine)");
    expect(sheet).toContain(`.plugin-card--interactive:hover {
      transform: none;
      transition: none;`);
  });

  it("只有整卡可点的首页入口卡挂 .plugin-card--interactive，其余卡保持静态", () => {
    expect(read("components/plugins/PluginHomeCards.tsx")).toContain(
      "ui-card plugin-card plugin-card--interactive flex flex-col",
    );
    for (const rel of [
      "components/plugins/PluginCard.tsx",
      "components/plugins/BundlePluginCard.tsx",
      "components/plugins/SystemPluginCard.tsx",
      "components/plugins/UnitListView.tsx",
    ]) {
      const src = read(rel);
      expect(src).toContain("plugin-card");
      expect(src).not.toContain("plugin-card--interactive");
    }
  });

  it("技能卡的操作行常显，不再靠悬停才从 70% 透明度变清晰", () => {
    const src = read("components/SkillsPage.tsx");
    expect(src).toContain(
      '<div className="mt-3 flex items-center gap-1.5 border-t border-line-soft pt-2">',
    );
    expect(src).not.toContain("opacity-70 transition-opacity duration-fast hover:opacity-100");
  });
});
pluginDescribe("Editorial Ink 2.5：抽屉与弹窗有入场、列表行不再逐行延迟（UPG-PLG-MOTION-002）", () => {
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("能力单元列表不再按行号错峰入场，筛选/切页签是即时的", () => {
    const src = read("components/plugins/UnitListView.tsx");
    expect(src).toContain("plugin-rise min-w-0 rounded-xl ui-locate");
    expect(src).not.toContain("animationDelay");
    expect(src).not.toContain("visible.map((status, index)");
  });

  it("技能详情抽屉从右侧推入 16px，蒙版只淡入不位移", () => {
    const src = read("components/SkillsPage.tsx");
    expect(src).toContain('className="ui-enter-pop ui-scrim-enter absolute inset-0 bg-scrim"');
    expect(src).toContain("ui-enter-pop ui-drawer-enter relative flex h-full w-[min(520px,94vw)]");
    const sheet = css();
    expect(sheet).toContain(`.ui-drawer-enter {
  --enter-from: translateX(16px);
}`);
    expect(sheet).toContain(`.ui-scrim-enter {
  --enter-from: none;
}`);
    // 入场动画本身是 200ms 面板时长 + 进场缓动。
    expect(sheet).toContain("animation: ui-enter-pop var(--m-panel) var(--m-ease-enter) both;");
  });

  it("社区 Key / 安装预览 / 批量更新三个弹窗都有 0.985 落位与蒙版淡入", () => {
    // 第八十一轮起三个弹窗都走 Dialog 基元：入场动画由基元承载，
    // 这里只验证「没有残留手搓壳」+ 基元确实带 0.985 落位与蒙版淡入。
    const src = read("components/skills/SkillHubPanel.tsx");
    expect(src).not.toContain("fixed inset-0 z-50");
    expect(src).not.toContain("ui-scrim-enter fixed inset-0");
    const dialog = read("components/ui/Dialog.tsx");
    expect(dialog.split("ui-enter-pop ui-dialog-enter").length - 1).toBe(1);
    expect(dialog.split("ui-enter-pop ui-scrim-enter").length - 1).toBe(1);
    const sheet = css();
    expect(sheet).toContain(`.ui-dialog-enter {
  --enter-from: scale(0.985);
}`);
    expect(sheet).toContain(".ui-enter-pop,");
  });
});
pluginDescribe("Editorial Ink 2.5：异步态有内联加载指示（UPG-PLG-MOTION-003）", () => {
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("纯文本加载态改成带 .ui-spin 的 ui-loading 行，并标 aria-busy", () => {
    const bundle = read("components/plugins/PluginBundlePage.tsx");
    expect(bundle.split('className="ui-loading ui-caption" aria-busy="true"').length - 1).toBe(2);
    expect(bundle).toContain("正在读取插件…");
    expect(bundle).toContain("正在加载插件页面…");
    expect(bundle).not.toContain('<p className="ui-caption">正在读取插件…</p>');
    expect(bundle).not.toContain('<p className="ui-caption">正在加载插件页面…</p>');

    const catalog = read("components/plugins/OnlineCatalogPanel.tsx");
    expect(catalog).toContain('className="ui-loading mt-2 ui-caption" aria-busy="true"');
    expect(catalog).toContain("正在获取云端插件目录…");
    expect(catalog.split('<span className="ui-spin" aria-hidden="true" />').length - 1).toBe(1);

    const hub = read("components/skills/SkillHubPanel.tsx");
    expect(hub).toContain('aria-busy="true"');
    expect(hub).toContain("正在读取安全信息…");
    expect(hub).toContain("ui-loading mt-1 ");

    const sheet = css();
    expect(sheet).toContain(".ui-loading {");
    expect(sheet).toContain("display: inline-flex;");
    expect(sheet).toContain("border-top-color: currentColor;");
    expect(sheet).toMatch(/prefers-reduced-motion: reduce[\s\S]{0,600}\.ui-spin/);
  });

  it("异步按钮改用 busy / .ui-spin，而不是把文案换长（宽度不跳）", () => {
    const cap = read("components/mcp/SystemCapabilityStatus.tsx");
    expect(cap).toContain('busy={state === "connecting"}');
    expect(cap).toContain('{state === "connecting" ? "连接中…" : "重新连接"}');

    const iface = read("components/InterfacesPage.tsx");
    expect(iface).toContain('busy={state === "connecting"}');
    expect(iface).toContain('{state === "connecting" ? "连接中…" : tools.length ? "刷新工具" : "连接"}');

    const catalog = read("components/plugins/OnlineCatalogPanel.tsx");
    expect(catalog).toContain("busy={busy}");
    expect(catalog).toContain('{busy ? "下载中…" : "载入清单"}');

    const hub = read("components/skills/SkillHubPanel.tsx");
    expect(hub).toContain("busy={running}");
    expect(hub).toContain("busy={list.loading}");
    expect(hub).toContain("busy={busyId === item.id}");
  });

  it("验签这种非按钮异步态也带转圈，且 aria-busy 只在验签期间出现", () => {
    const src = read("components/plugins/InstallDialog.tsx");
    expect(src).toContain('className={verifying ? "ui-loading" : undefined}');
    expect(src).toContain("aria-busy={verifying || undefined}");
    expect(src).toContain('<span className="ui-spin" aria-hidden="true" />');
    expect(src).toContain("校验中…");
    expect(src).not.toContain('{verifying ? "校验中…" : signatureStatusLabel(');
  });
});
pluginDescribe("Editorial Ink 2.5：页签滑块与折叠箭头统一（UPG-PLG-MOTION-004）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("技能视图切换是分段控件 + FLIP 滑块，不再靠 primary/ghost 换底色", () => {
    const src = read("components/SkillsPage.tsx");
    expect(src).toContain("const { listRef: skillTabListRef, style: skillIndicatorStyle } = useTabIndicator(tab);");
    expect(src).toContain('data-indicator="pill"');
    expect(src).toContain("<TabIndicator style={skillIndicatorStyle} variant=\"pill\" />");
    expect(src).toContain('className="ui-segment-group relative"');
    expect(src).toContain('<button\n            type="button"\n            role="tab"\n            id="skill-local-tab"');
    // 旧的「选中 primary / 未选中 ghost」写法清零。
    expect(src).not.toContain('variant={tab === "local" ? "primary" : "ghost"}');
    expect(src).not.toContain('variant={tab === "hub" ? "primary" : "ghost"}');
  });

  it("工具面板的折叠开关带方向箭头，不是只把动词从「展开」换成「收起」", () => {
    const src = read("components/plugins/PluginToolPanel.tsx");
    expect(src).toContain("import { ChevronIcon } from \"../icons.js\";");
    expect(src).toContain("<ChevronIcon");
    expect(src).toContain("transition-transform duration-fast motion-reduce:transition-none");
    expect(src).toContain('${isCollapsed ? "" : "rotate-90"}');
    expect(src).toContain('{isCollapsed ? "展开" : "收起"}');
  });

  it("社区详情里「查看安全报告」用 .ui-disclosure + 统一箭头，不再显示浏览器原生三角", () => {
    const src = read("components/skills/SkillHubPanel.tsx");
    expect(src).toContain('<details className="ui-disclosure mt-2">');
    expect(src).toContain('className="ui-disclosure-chevron"');
    expect(src).toContain("查看安全报告");
    expect(src).not.toContain('<details className="mt-2">');
    expect(src).not.toContain('<summary className="cursor-pointer ui-caption">查看安全报告</summary>');
  });
});
pluginDescribe("Editorial Ink 2.5：定位光晕与拖入就绪（UPG-PLG-MOTION-005）", () => {
  const css = () =>
    readUiCss().replace(/\/\*[\s\S]*?\*\//g, "");
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("命令面板的定位高亮是一条 accent 柔光环，150ms 进 / 300ms 淡出", () => {
    const sheet = css();
    expect(sheet).toContain(".ui-locate {");
    expect(sheet).toContain("box-shadow 300ms var(--m-ease),");
    expect(sheet).toContain(".ui-locate--on {");
    expect(sheet).toContain(
      "box-shadow: 0 0 0 2px color-mix(in oklab, var(--heming-accent) 30%, transparent);",
    );
    // 旧写法：靠 transition-shadow + outline 大粗框。
    const units = read("components/plugins/UnitListView.tsx");
    expect(units).toContain("plugin-rise min-w-0 rounded-xl ui-locate");
    expect(units).toContain('highlightUnitId === status.unit.id ? "ui-locate--on" : ""');
    expect(units).not.toContain("transition-shadow");
    expect(units).not.toContain("outline outline-2 outline-offset-2 outline-ink");
    const card = read("components/plugins/PluginCard.tsx");
    expect(card).toContain('ui-locate ${highlighted ? "ui-locate--on" : ""}');
    expect(card).not.toContain("ring-2 ring-ink/25");
  });

  it("拖入插件的落点给出「可以松手」的就绪反馈，150ms 内切换", () => {
    const sheet = css();
    expect(sheet).toContain(".ui-dropzone {");
    expect(sheet).toContain("border-color var(--m-in) var(--m-ease),");
    expect(sheet).toContain(".ui-dropzone--armed {");
    expect(sheet).toContain("border-color: var(--ink);");
    expect(sheet).toContain(
      "box-shadow: 0 0 0 2px color-mix(in oklab, var(--heming-accent) 28%, transparent);",
    );
    const dialog = read("components/plugins/InstallDialog.tsx");
    expect(dialog).toContain("ui-dropzone ${");
    expect(dialog).toContain('dragging ? "ui-dropzone--armed" : "border-line-strong bg-subtle"');
    expect(dialog).not.toContain("transition-colors ${");
  });

  it("焦点环瞬时出现，不被颜色过渡拖慢；减少动效下光晕不淡出", () => {
    const sheet = css();
    const idx = sheet.indexOf("transition-duration: 0s;");
    expect(idx).toBeGreaterThan(0);
    const before = sheet.slice(Math.max(0, idx - 320), idx);
    expect(before).toContain(":focus-visible");
    expect(before).toContain("outline-offset: var(--focus-ring-offset);");
    expect(sheet).toContain(`.ui-locate,
  .ui-dropzone {
    transition: none !important;
  }`);
  });
});
pluginDescribe("Editorial Ink 2.5：插件页按钮层级与几何一致（UPG-PLG-BUTTON-002/003/004）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const strip = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "");

  it("文件选择由真按钮触发，label 不再冒充按钮（BUTTON-003）", () => {
    const src = strip(read("components/plugins/InstallDialog.tsx"));
    expect(src).toContain("const fileInputRef = useRef<HTMLInputElement>(null);");
    expect(src).toContain("ref={fileInputRef}");
    expect(src).toContain("onClick={() => fileInputRef.current?.click()}");
    expect(src).not.toContain('<label htmlFor="plugin-file-input"');
    // 真按钮才有焦点环与 Tab 停靠点；label 两个都没有。
    expect(src).toMatch(/<Button\s+type="button"\s+onClick=\{\(\) => fileInputRef\.current\?\.click\(\)\}/s);
  });

  it("三处手搓关闭键改走 IconButton（36px 视觉 / 44px 命中，BUTTON-003）", () => {
    // 第八十一轮：三个弹窗迁到 Dialog 基元后，关闭键由基元统一渲染，
    // 这里改断「三个 closeLabel 都传进去了」+ 基元的关闭键仍是带命中区扩大的图标键。
    const src = strip(read("components/skills/SkillHubPanel.tsx"));
    const closeLabels = src.split("closeLabel=").length - 1;
    expect(closeLabels).toBeGreaterThanOrEqual(3);
    for (const label of ["关闭社区 Key", "关闭安装预览", "关闭批量更新"]) {
      expect(src).toContain('closeLabel="' + label + '"');
    }
    const dialog = strip(read("components/ui/Dialog.tsx"));
    expect(dialog).toContain("aria-label={closeLabel}");
    expect(dialog).toContain("ui-hit shrink-0 rounded-sm p-2");
    expect(dialog).toContain("disabled:cursor-not-allowed disabled:opacity-40");
    // 旧的 22px 手搓关闭键不再出现
    expect(src).not.toContain("rounded-sm p-1 text-muted hover:bg-subtle-3");
  });

  it("插件卡只留主次两颗按钮，同类动作用「更多」菜单承载（BUTTON-003）", () => {
    const src = strip(read("components/plugins/PluginCard.tsx"));
    expect(src).toContain('import { MenuPopover } from "../ui/MenuPopover.js";');
    expect(src).toContain('import { IconButton } from "../ui/IconButton.js";');
    expect(src).toContain('aria-haspopup="menu"');
    expect(src).toContain('testId="plugin-card-more-menu"');
    expect((src.match(/role="menuitem"/g) ?? []).length).toBeGreaterThanOrEqual(2);
    // 卡面上不再有「查看 MCP 服务 / 查看技能 / 卸载」这三颗并列 ghost 键
    expect(src).not.toMatch(/<Button[\s\S]{0,220}查看 MCP 服务/);
    expect(src).not.toMatch(/<Button[\s\S]{0,220}查看技能/);
    expect(src).not.toMatch(/<Button[\s\S]{0,220}卸载/);
  });

  it("可点的来源 chip 变次级按钮与链接按钮，状态 chip 只读（BUTTON-002）", () => {
    const home = strip(read("components/plugins/PluginHomeCards.tsx"));
    expect(home).toContain('import { Button } from "../ui/Button.js";');
    expect(home).toContain('className="rounded-full"');
    expect(home).not.toContain("ui-chip transition-colors hover:bg-subtle-2 hover:text-ink");

    for (const rel of ["components/SkillsPage.tsx", "components/InterfacesPage.tsx"]) {
      const src = strip(read(rel));
      expect(src).toContain('className="ui-link min-h-8 gap-1"');
      expect(src).toContain("PackageIcon width={12} height={12}");
      expect(src).not.toContain('className="ui-chip hover:text-ink"');
    }
  });

  it("同一行按钮尺寸一致：工具条统一 sm、弹窗页脚统一 md（BUTTON-004）", () => {
    const skills = strip(read("components/SkillsPage.tsx"));
    expect(skills).toMatch(/size="sm" variant="ghost"\s*>\s*导入 SKILL\.md/);
    expect(skills).toMatch(/size="sm" variant="ghost">\s*导出全部/);

    const detail = strip(read("components/plugins/PluginDetailDialog.tsx"));
    expect(detail).toMatch(/size="md" variant="ghost">\s*查看技能/);
    expect(detail).toMatch(/size="md" variant="ghost">\s*打开页面/);
    expect(detail).toMatch(/size="md" variant="ghost" className="text-danger">\s*卸载插件/);
  });
});

pluginDescribe("Editorial Ink 2.5：筛选轨与搜索选择器统一（UPG-PLG-SELECT-003/004/005）", () => {
  const readFile = (rel: string) =>
    readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const stripComments = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "");
  const sheet = () => {
    const raw = readUiCss();
    return raw.replace(/\/\*[\s\S]*?\*\//g, "");
  };

  it("搜索框收敛到同一基元：放大镜、原生 input、清除键三件套", () => {
    const base = readFile("components/ui/SearchInput.tsx");
    expect(base).toContain("ui-search");
    expect(base).toContain("ui-search-icon");
    expect(base).toContain("ui-search-clear");
    expect(base).toContain('type="search"');
    expect(base).toContain("aria-label={label}");
    expect(base).toContain("aria-label={clearLabel ?? `清空${label}`}");

    const consumers: Array<[string, string]> = [
      ["components/plugins/UnitListView.tsx", "../ui/SearchInput.js"],
      ["components/plugins/PluginToolPanel.tsx", "../ui/SearchInput.js"],
      ["components/plugins/PluginRepositoryDialog.tsx", "../ui/SearchInput.js"],
      ["components/SkillsPage.tsx", "./ui/SearchInput.js"],
      ["components/skills/SkillHubPanel.tsx", "../ui/SearchInput.js"],
    ];
    for (const [file, specifier] of consumers) {
      const src = stripComments(readFile(file));
      expect(src, file).toContain(`from "${specifier}"`);
      expect(src, file).toContain("<SearchInput");
    }
    expect(readFile("components/plugins/PluginToolPanel.tsx")).toContain(
      'clearLabel="清空工具搜索"',
    );
    // 五处都不再手写放大镜容器
    for (const [file] of consumers) {
      expect(stripComments(readFile(file)), file).not.toContain('relative min-w-');
    }
  });

  it("搜索框两档高度与聚焦光环走令牌，不写死像素", () => {
    const css = sheet();
    expect(css).toContain(".ui-search--compact > .ui-input {");
    expect(css).toContain("height: var(--btn-h-sm);");
    expect(css).toContain(".ui-search--primary > .ui-input {");
    expect(css).toContain("height: var(--btn-h);");
    expect(css).toContain("font-size: var(--text-ui-body);");
    expect(css).toContain(".ui-search:focus-within > .ui-input {");
    expect(css).toContain("border-color: var(--heming-accent);");
    expect(css).toContain(
      "box-shadow: 0 0 0 3px color-mix(in oklab, var(--heming-accent) 18%, transparent);",
    );
    // 窄屏把紧凑档抬到 44px
    const media = css.slice(css.indexOf(".ui-search--compact > .ui-input {"));
    expect(media).toContain("max-width: 639px");
  });

  it("原生 select 全部换成自绘选择器（传输方式、社区排序）", () => {
    const iface = stripComments(readFile("components/InterfacesPage.tsx"));
    expect(iface).toContain('import { Select } from "./ui/Select.js";');
    expect(iface).toMatch(/<Select\s+label="传输方式"\s+size="md"/);
    expect(iface).not.toContain("<select");

    const hub = stripComments(readFile("components/skills/SkillHubPanel.tsx"));
    expect(hub).toMatch(/<Select\s+label="社区排序"\s+size="sm"/);
    expect(hub).not.toContain("<select");
  });

  it("分类筛选走 .ui-filter-chip 筛选轨，模板选择走分段控件", () => {
    const css = sheet();
    expect(css).toContain(".ui-filter-rail {");
    expect(css).toContain("@apply flex flex-wrap items-center gap-1;");

    const hub = stripComments(readFile("components/skills/SkillHubPanel.tsx"));
    expect(hub).toContain('aria-label="社区分类" className="ui-filter-rail mb-2"');
    expect(hub).toMatch(/className="ui-filter-chip"/);
    expect(hub).not.toContain('variant={category === "" ? "primary" : "ghost"}');

    const skills = stripComments(readFile("components/SkillsPage.tsx"));
    expect(skills).toContain('aria-label="技能模板"');
    expect(skills).toContain("ui-segment-group mt-1.5 flex-wrap");
    expect(skills).toMatch(/className="ui-segment"/);
  });
});

pluginDescribe("Editorial Ink 2.5：提示条与加载态统一（UPG-PLG-DESIGN-005）", () => {
  const readFile = (rel: string) =>
    readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const stripComments = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "");
  const sheet = () => {
    const raw = readUiCss();
    return raw.replace(/\/\*[\s\S]*?\*\//g, "");
  };

  it("提示条统一 13px 地板与 2.5 内边距，不再用 12px", () => {
    const css = sheet();
    expect(css).toMatch(
      /\.ui-alert \{\s*@apply flex items-start gap-2 rounded-lg border px-3 py-2\.5 text-ui-sm leading-5;\s*\}/,
    );
    expect(css).not.toMatch(/\.ui-alert \{[^}]*text-ui-xs/);
  });

  it("五处手写提示条收口成 .ui-alert 语义变体", () => {
    const plugins = stripComments(readFile("components/PluginsPage.tsx"));
    expect(plugins).toContain("ui-alert plugin-rise mb-4");
    expect(plugins).toContain(
      'msg.kind === "error" ? "ui-alert-danger" : "ui-alert-success"',
    );
    expect(plugins).toContain(
      'className="ui-alert ui-alert-danger mb-3 flex-col items-stretch"',
    );
    expect(plugins).not.toContain("rounded-xl border px-3 py-2 ${");
    expect(plugins).not.toContain("border border-danger-line bg-danger-soft p-3");

    const skills = stripComments(readFile("components/SkillsPage.tsx"));
    expect(skills).toContain(
      'msg.kind === "error" ? "ui-alert-danger" : "ui-alert-success"',
    );

    const ifaces = stripComments(readFile("components/InterfacesPage.tsx"));
    expect(ifaces).toContain(
      'msg.kind === "error" ? "ui-alert-danger" : "ui-alert-success"',
    );
    // 旧的页面级消息条（三元拼边框色）已收口；工具执行结果的 <pre> 仍保留自己的语义色。
    expect(ifaces).not.toContain('? "border-danger-line bg-danger-soft text-danger"');

    const hub = stripComments(readFile("components/skills/SkillHubPanel.tsx"));
    expect(hub).toContain('className="ui-alert ui-alert-danger flex-col items-stretch"');
    expect(hub).not.toContain("rounded-lg border border-danger-line bg-danger-soft p-3");

    const sys = stripComments(readFile("components/mcp/SystemCapabilityStatus.tsx"));
    expect(sys).toContain("ui-alert ui-alert-muted mb-3");
    expect(sys).not.toContain("border-dashed border-line bg-surface px-3 py-2");
  });

  it("加载态用骨架/转圈，不再是裸文本段落", () => {
    const hub = stripComments(readFile("components/skills/SkillHubPanel.tsx"));
    expect(hub).toContain('aria-label="正在连接技能社区"');
    expect(hub).toContain('aria-label="正在读取社区技能"');
    expect(hub).toMatch(/ui-skeleton h-4 w-1\/2/);
    expect(hub).not.toContain('<p role="status" className={HINT}>正在连接技能社区…</p>');
    expect(hub).not.toContain('<p role="status" className={HINT}>正在读取社区技能…</p>');

    const repo = stripComments(
      readFile("components/plugins/PluginRepositoryDialog.tsx"),
    );
    expect(repo).toContain('aria-label="正在读取插件仓库"');
    expect(repo).toMatch(/ui-skeleton h-4 w-2\/5/);
    expect(repo).not.toContain(
      '<p role="status" className="ui-caption">正在读取插件仓库…</p>',
    );
  });
});

pluginDescribe("Editorial Ink 2.5：声明式表格与 MCP 工具表（UPG-PLG-DESIGN-004）", () => {
  const readFile = (rel: string) =>
    readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const stripComments = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "");
  const css = () =>
    readUiCss().replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
  it("声明式页面表格只留横向发丝线，不再画四边格线", () => {
    const page = stripComments(readFile("components/plugins/PluginDeclarativePage.tsx"));
    expect(page).toContain('className="ui-table"');
    expect(page).not.toContain("border border-line-soft px-2 py-1");
    expect(page).not.toContain("border-collapse text-ui-sm");
    // 指标卡的术语不再用 12px 的 ui-micro
    expect(page).toContain('className="text-ui-sm text-muted">{item.label}');
    expect(page).not.toContain("ui-micro text-muted");
  });

  it("MCP 工具表不再用 min-w 撑横向滚动，窄容器交给容器查询", () => {
    const ifaces = stripComments(readFile("components/InterfacesPage.tsx"));
    expect(ifaces).toContain('className="ui-tool-table mt-3"');
    expect(ifaces).not.toContain("min-w-[560px]");
    for (const col of ["name", "desc", "toggle", "action"]) {
      expect(ifaces).toContain(`data-col="${col}"`);
    }

    expect(css()).toContain(".ui-tool-table {");
    expect(css()).toContain("container-type: inline-size;");
    expect(css()).toContain("@container (max-width: 540px)");
    expect(css()).toContain('"name toggle action"');
    expect(css()).toContain('"desc desc desc"');
    expect(css()).toContain('.ui-tool-table .ui-table td[data-col="desc"]');
  });
});

pluginDescribe("Editorial Ink 2.5：单元卡单一头部（UPG-PLG-DESIGN-003）", () => {
  const readFile = (rel: string) =>
    readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const stripComments = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "");
  const css = () =>
    readUiCss().replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );

  it("工具栏不再用属性选择器外部补丁，改为组件内透明底 + 底部分隔线", () => {
    const sheet = css();
    expect(sheet).not.toContain('[aria-label="已安装能力单元"] > div:first-child');
    // 边界内联进组件：透明底 + 一条底部分隔线，不再自带外框。
    const units = stripComments(readFile("components/plugins/UnitListView.tsx"));
    expect(units).toContain(
      'className="mb-4 flex flex-wrap items-center gap-2 border-b border-line-soft pb-3"',
    );
    expect(units).not.toContain(
      "rounded-xl border border-line-soft bg-surface p-2.5",
    );
  });

  it("来源/状态/健康度并进卡片头部，不再在卡片上方另起一条浮条", () => {
    const units = stripComments(readFile("components/plugins/UnitListView.tsx"));
    expect(units).toContain("export function UnitMetaChips(");
    expect(units).toContain("function metaOmitFor(");
    expect(units).toContain("renderUnit?: (status: UnitStatus, meta: ReactNode) => ReactNode | null;");
    // 旧的「卡片上方补一行来源/状态」浮条已删。
    expect(units).not.toContain("mb-1.5 flex flex-wrap items-center gap-1.5 px-1");

    const cards = [
      "components/plugins/PluginCard.tsx",
      "components/plugins/SystemPluginCard.tsx",
      "components/plugins/BundlePluginCard.tsx",
    ];
    for (const file of cards) {
      const src = stripComments(readFile(file));
      expect(src, file).toContain("meta?: ReactNode");
      expect(src, file).toContain("{meta}");
    }
    const page = stripComments(readFile("components/PluginsPage.tsx"));
    expect(page).toContain("renderUnit={(status, meta) => {");
    expect(page).toContain("meta={meta}");
  });
});

pluginDescribe("Editorial Ink 2.5：插件与技能页嵌套盒扁平化（UPG-PLG-DESIGN-001）", () => {
  const readFile = (rel: string) =>
    readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const stripComments = (src: string) => src.replace(/^\s*\/\*[\s\S]*?\*\//gm, "");

  it("技能分组从卡里套卡改为开放分区，技能卡本身是唯一卡片层级", () => {
    const skills = stripComments(readFile("components/SkillsPage.tsx"));
    expect(skills).toContain('const cardInnerCls = "ui-card p-4";');
    expect(skills).toContain("mt-5 border-t border-line-soft pt-4 first:mt-3");
    // 分组区不再套一层 .ui-card。
    expect(skills).not.toContain(
      '<section key={group.key} className={`${cardCls} mt-3`}',
    );
    expect(skills).not.toContain('"rounded-lg border border-line p-3"');
  });

  it("安装预览的信任摘要与权限清单改成发丝分隔子区", () => {
    const dialog = stripComments(readFile("components/plugins/InstallDialog.tsx"));
    expect(dialog).not.toContain(
      'rounded-lg border border-line-soft bg-subtle-2 px-3 py-2',
    );
    expect(dialog).toContain('className="mt-3 border-t border-line-soft pt-3"');

    const perms = stripComments(readFile("components/plugins/PluginPermissionList.tsx"));
    expect(perms).toContain(
      '<div aria-label="插件权限" className="mt-3 border-t border-line-soft pt-3">',
    );
    expect(perms).not.toContain("rounded-lg border border-line-soft bg-surface p-2.5");
    expect(perms).not.toContain("ui-micro");
  });

  it("云端目录外层容器改开放分区，条目自身保留唯一卡片层级", () => {
    const catalog = stripComments(readFile("components/plugins/OnlineCatalogPanel.tsx"));
    expect(catalog).toContain('className="mt-3 border-t border-line-soft pt-3"');
    expect(catalog).not.toContain("rounded-lg border border-line bg-subtle p-3");
    expect(catalog).toContain('className="rounded-lg border border-line bg-surface p-2.5"');
  });
});


pluginDescribe("Editorial Ink 2.5：弹窗与抽屉统一到 Dialog 基元（UPG-PLG-DESIGN-002）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const here = (rel: string) => {
    const source = read(rel);
    return source.replace(/\r\n/g, "\n");
  };

  it("技能社区的三个弹窗都走 Dialog，不再手搓 fixed 覆盖层", () => {
    const hub = here("components/skills/SkillHubPanel.tsx");
    for (const legacy of [
      "fixed inset-0 z-50",
      "fixed inset-0 z-40",
      "bg-scrim",
      "w-[min(520px",
      "w-[min(560px",
      "w-[min(620px",
    ]) {
      expect(hub).not.toContain(legacy);
    }
    for (const label of ["社区 Key", "安装社区技能", "批量更新社区技能"]) {
      expect(hub).toContain('<Dialog');
      expect(hub).toContain('ariaLabel="' + label + '"');
    }
    expect(hub).toContain('size="sm"');
    expect(hub).toContain("closeDisabled={running}");
    expect(hub).toContain("closeOnEscape={!running}");
  });

  it("技能详情抽屉：14px 正文、62ch 量尺，宽度跟着正文走", () => {
    const page = here("components/SkillsPage.tsx");
    expect(page).toContain("w-[min(520px,94vw)]");
    expect(page).not.toContain("w-[380px]");
    expect(page).toContain("text-ui-md leading-relaxed");
    expect(page).toContain("max-w-[62ch]");
    expect(page).not.toMatch(/whitespace-pre-wrap[^\n]*text-ui-xs/);
  });

  it("发现 MCP 服务是流内二级视图，不再整屏顶掉框架", () => {
    const page = here("components/InterfacesPage.tsx");
    expect(page).not.toContain("fixed inset-0 z-40");
    expect(page).toContain("<RegistryPage");
    expect(page).toContain("embedded");
    const registry = here("components/RegistryPage.tsx");
    expect(registry).toContain("embedded?: boolean;");
    expect(registry).toContain('aria-label="发现 MCP 服务"');
    const dialog = here("components/ui/Dialog.tsx");
    expect(dialog).toContain("closeDisabled?: boolean;");
  });
});

describe("Editorial Ink 2.5：团队页徽标统一到 .ui-chip（UPG-TEAM-BADGE-001）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("任务与计划的四种状态不再手画药丸，改走状态下拉（第 88 轮）", () => {
    for (const file of ["components/team/TeamTaskPanel.tsx", "components/team/TeamPlanPanel.tsx"]) {
      const src = read(file);
      expect(src, file).not.toContain("STATUS_STYLE");
      expect(src, file).not.toContain("STATUS_CHIP");
      expect(src, file).not.toContain("rounded-full border px-1.5 py-0.5 text-ui-xs");
    }
    // 四种状态名仍留在标签表里，只是从「胶囊」搬到 select 选项上。
    const plan = read("components/team/TeamPlanPanel.tsx");
    expect(plan).toContain("PLAN_STATUS_LABEL[value]");
    const task = read("components/team/TeamTaskPanel.tsx");
    expect(task).toContain("STATUS_LABEL[value]");
  });

  it("整句提醒不再包成巨型药丸，改成 2px 左侧竖线的行内提示", () => {
    const src = read("components/team/TeamTaskPanel.tsx");
    expect(src).toContain('data-testid="task-nudged"');
    expect(src).toContain('data-testid="task-returned"');
    expect(src.split("w-full border-l-2 border-warn-line py-0.5 pl-2.5 text-ui-sm text-warn").length - 1).toBe(2);
    expect(src).not.toContain("w-full rounded-full bg-warn-soft px-1.5 text-warn");
    expect(src).not.toContain("rounded-full bg-warn-soft px-1.5 text-warn");
  });

  it("高优先级、事件类型与逾期摘要都用同一套 .ui-chip", () => {
    expect(read("components/team/TeamTaskPanel.tsx")).toContain('className="ui-chip ui-chip--danger shrink-0"');
    expect(read("components/team/TeamTaskBoard.tsx")).toContain('className="ui-chip ui-chip--danger shrink-0"');
    expect(read("components/team/TeamSchedulePanel.tsx")).toContain('<span className="ui-chip ui-chip--danger">高</span>');
    expect(read("components/team/TeamActivityPanel.tsx")).toContain('<span className="ui-chip ui-chip--plain">');
    expect(read("components/team/TeamActivityPanel.tsx")).not.toContain("rounded-sm bg-subtle-2 px-1 text-ui-xs");
  });
});

describe("Editorial Ink 2.5：团队页图标与计数徽标（UPG-TEAM-BADGE-002 / 003）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("共享提示图标留在 icons.tsx 的矢量基元里", () => {
    expect(read("components/icons.tsx")).toContain("export const ShareIcon = (p: SVGProps<SVGSVGElement>) => (");
    expect(read("components/icons.tsx")).toContain("strokeWidth");
  });

  it("六处栏目计数都走 22px 的 .ui-chip--plain，不再用 12px 裸数字", () => {
    const counts: Array<[string, string]> = [
      ["components/team/TeamTaskBoard.tsx", "ui-chip ui-chip--plain"],
      ["components/team/TeamPlanPanel.tsx", "ui-chip ui-chip--plain"],
      ["components/team/TeamTaskPanel.tsx", "ui-chip ui-chip--plain"],
    ];
    for (const [file, needle] of counts) {
      const src = read(file);
      expect(src, file).toContain(needle);
      expect(src, file).not.toContain("ui-micro font-normal");
    }
  });

  it("图标按钮基元自带 tone，颜色不再由调用方手写", () => {
    const src = read("components/ui/IconButton.tsx");
    expect(src).toContain('tone?: "default" | "danger";');
    expect(src).toContain("const TONE_CLASS: Record<NonNullable<IconButtonProps[");
    expect(src).toContain('danger: "hover:bg-danger-soft hover:text-danger",');
  });
});

describe("Editorial Ink 2.5：看板拖拽反馈（UPG-TEAM-MOTION-001）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () => readUiCss();

  it("拖动时有正在拖的卡片与指针所在列两份状态，并带可测的落点语义", () => {
    const src = read("components/team/TeamTaskBoard.tsx");
    expect(src).toContain('const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);');
    expect(src).toContain('const [dragOverColumn, setDragOverColumn] = useState<ColumnKey | null>(null);');
    expect(src).toContain('data-drop-armed={');
    expect(src).toContain('ui-drop-col--armed');
    expect(src).toContain('ui-drop-col--blocked');
    expect(src).toContain('需组长验收');
    expect(src).toContain('onDragEnd={() => {');
    expect(src).toContain('ui-drag-card');
    expect(src).toContain('data-dragging={' + 'movingId === task.id || draggingTaskId === task.id');
  });

  it("列高亮与卡片抬起都走令牌，减少动效时只保留颜色、去掉位移", () => {
    const sheet = css();
    expect(sheet).toContain('.ui-drop-col {');
    expect(sheet).toContain('border-color: var(--heming-accent);');
    expect(sheet).toContain('background-color: color-mix(in oklab, var(--heming-accent) 4%, var(--subtle));');
    expect(sheet).toContain('border-style: dashed;');
    expect(sheet).toContain('.ui-drag-card:hover {');
    expect(sheet).toContain('transform: translateY(-2px);');
    expect(sheet).toContain('box-shadow: var(--shadow-interactive);');
  });
});

describe("Editorial Ink 2.5：团队页入场与进度条（UPG-TEAM-MOTION-002）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const css = () => readUiCss();

  it("方案进度条只动 transform，逾期走危险色", () => {
    const src = read("components/team/TeamPlanPanel.tsx");
    expect(src).toContain('className="ui-plan-bar mt-0.5"');
    expect(src).toContain("ui-plan-bar__fill--overdue");
    expect(src).toContain('"--ratio": p.done / p.total');
    expect(src).not.toContain("style={{ width:");
    const sheet = css();
    expect(sheet).toContain('.ui-plan-bar {');
    expect(sheet).toContain('transform: scaleX(var(--ratio, 0));');
    expect(sheet).toContain('transition: transform 300ms var(--m-ease-enter);');
    expect(sheet).toContain('.ui-plan-bar__fill--overdue {');
  });

  it("内联表单、抽屉、折叠面板与提示条都挂 200ms 入场", () => {
    const mounts: Array<[string, string]> = [
      ["components/team/TeamTaskPanel.tsx", "ui-panel-enter"],
      ["components/team/TeamSchedulePanel.tsx", "ui-panel-enter"],
      ["components/team/TeamActivityPanel.tsx", "ui-panel-enter"],
      ["components/team/TeamTaskBoard.tsx", "ui-panel-enter"],
    ];
    for (const [file, needle] of mounts) {
      const src = read(file);
      expect(src, file).toContain(needle);
    }
    const task = read("components/team/TeamTaskPanel.tsx");
    expect(task.split("ui-panel-enter").length - 1).toBeGreaterThanOrEqual(6);
  });

  it("两个折叠面板的展开键带 120ms 旋转箭头", () => {
    for (const file of ["components/team/TeamSchedulePanel.tsx", "components/team/TeamActivityPanel.tsx"]) {
      const src = read(file);
      expect(src, file).toContain('import { ChevronIcon } from "../icons.js";');
      expect(src, file).toContain("ui-disclosure-chevron transition-transform duration-fast");
      expect(src, file).toContain('open ? " rotate-90" : ""');
    }
  });
});

describe("Editorial Ink 2.5：团队页异步反馈（UPG-TEAM-MOTION-003）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("保存 / 发布 / 清除不再靠换文案，改为按钮 busy 态（宽度不抖）", () => {
    const plan = read("components/team/TeamPlanPanel.tsx");
    expect(plan).toContain('busy={saving}');
    expect(plan).not.toContain('保存中…');
    const task = read("components/team/TeamTaskPanel.tsx");
    expect(task).toContain('busy={saving}');
    expect(task).not.toContain('发布中…');
  });

  it("首次同步仍用 12px 转圈；拉动态/加载团队/搜索团队改骨架（DESIGN-004 收口）", () => {
    // 第 94 轮起这几处不再是一行「正在…」文字 + 转圈，而是与内容同形的骨架。
    const activity = read("components/team/TeamActivityPanel.tsx");
    expect(activity).not.toContain('正在拉动态…');
    expect(activity).toContain('aria-label="正在加载动态"');
    expect(activity).toContain("<SkeletonLine");
    expect(activity).toContain('busy={loading}');
  });

  it("骨架加载态用 role=status + aria-label 播报一次，不再重复 announce", () => {
    for (const file of ["components/team/TeamActivityPanel.tsx"]) {
      const src = read(file);
      expect(src, file).toContain('role="status" aria-label="正在加载');
      expect(src, file).toContain("<SkeletonLine");
    }
  });
});

describe("Editorial Ink 2.5：团队选择控件统一到 Select（UPG-TEAM-SELECT-001）", () => {
  const here = () => process.cwd();
  const read = (rel: string) =>
    readFileSync(join(here(), SRC, rel), "utf8").replace(/\r\n/g, "\n");
  const css = () =>
    readFileSync(join(here(), "src", "index.css"), "utf8").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");

  it("四处团队界面里再没有原生 select（统一走自绘 Select）", () => {
    const files = ["components/team/TeamTaskBoard.tsx", "components/team/TeamTaskPanel.tsx"];
    for (const file of files) {
      expect(read(file), file).not.toContain("<select");
    }
  });

  it("九处选择点都落到 Select 上，行内两个是无边框药丸", () => {
    const board = read("components/team/TeamTaskBoard.tsx");
    expect(board).toContain('label="按负责人筛选看板"');
    expect(board).toContain('label="按方案筛选看板"');
    const panel = read("components/team/TeamTaskPanel.tsx");
    expect(panel).toContain('label="任务负责人"');
    expect(panel).toContain('label="归属方案"');
    expect(panel).toContain('label="前置任务"');
    expect(panel).toContain('label="任务优先级"');
    // 行内两个用标题拼读屏名，且是 inline 变体（32px 药丸、悬停才浮出底）。
    expect(panel).toContain("label={`任务优先级 ${task.title}`}");
    expect(panel).toContain("label={`任务负责人 ${task.title}`}");
    // 第 88 轮又多了「任务状态」一颗内联下拉（第 87 轮是优先级 / 负责人两颗）。
    expect(panel.split('variant="inline"').length - 1).toBe(3);
    expect(read("components/team/TeamPlanPanel.tsx").split('variant="inline"').length - 1).toBe(1);
  });

  it("Select 基元与 CSS 带 inline 变体", () => {
    const prim = read("components/ui/Select.tsx");
    expect(prim).toContain('variant?: "default" | "inline";');
    expect(prim).toContain("ui-select-trigger--inline w-auto");
    const sheet = css();
    expect(sheet).toContain(".ui-select-trigger--inline {");
    expect(sheet).toContain(".ui-select-trigger--inline:hover:not(:disabled) {");
    expect(sheet).toContain(".ui-select-trigger--inline.ui-select-trigger--open {");
  });
});

describe("Editorial Ink 2.5：团队勾选框与状态下拉（UPG-TEAM-SELECT-002/003）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const stripped = (rel: string) =>
    read(rel)
      .replace(/\r\n/g, "\n")
      .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("截止时间抬高到 40px 并带日历图标", () => {
    const task = read("components/team/TeamTaskPanel.tsx");
    expect(task).toContain('className="ui-input h-10 w-auto"');
    expect(task).toContain("<CalendarIcon width={16} height={16}");
    expect(task).not.toContain('className="ui-input w-auto"\n              />');
  });

  it("状态由盲循环改显式四选一下拉（含已完成约束）", () => {
    const plan = stripped("components/team/TeamPlanPanel.tsx");
    const task = stripped("components/team/TeamTaskPanel.tsx");
    expect(plan).toContain('export const TEAM_STATUS_ORDER: TeamItemStatus[] = ["todo", "doing", "blocked", "done"];');
    expect(plan).not.toContain("NEXT_STATUS");
    expect(task).not.toContain("NEXT_STATUS");
    expect(plan).toContain('label={`方案状态 ${plan.title}`}');
    expect(task).toContain('label={`任务状态 ${task.title}`}');
    expect(plan).toContain('variant="inline"');
    expect(task).toContain('variant="inline"');
    expect(task).toContain('disabled: task.status === "done" && value !== "done",');
    expect(plan).not.toContain("STATUS_CHIP");
    expect(task).not.toContain("STATUS_CHIP");
  });
});

describe("Editorial Ink 2.5：动态筛选轨与看板搜索（UPG-TEAM-SELECT-004）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const src = (rel: string) => read(rel).replace(/\r\n/g, "\n");

  it("团队动态的 5 个筛选从会折行的分段轨道改成单行筛选轨", () => {
    const panel = src("components/team/TeamActivityPanel.tsx");
    expect(panel).toContain('className="ui-filter-rail mb-2"');
    expect(panel).toContain('role="group"');
    expect(panel).toContain('aria-label="动态筛选"');
    expect(panel).toContain('className="ui-filter-chip"');
    expect(panel).not.toContain("ui-segment-group mb-2 flex-wrap");
    expect(panel).not.toContain('className="ui-segment"');
  });

  it("任务筛选仍留在分段轨道里：三档单行、不折行也不横向滚动", () => {
    const task = src("components/team/TeamTaskPanel.tsx");
    expect(task).toContain('className="ui-segment-group ml-auto"');
    expect(task).toContain('aria-label="任务筛选"');
    expect(task).not.toContain("ui-filter-rail");
  });
});
describe("Editorial Ink 2.5：团队任务行动作收口（UPG-TEAM-BUTTON-001）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const src = (rel: string) => read(rel).replace(/\r\n/g, "\n");

  it("任务行最多两颗触发键，「传说/历史」等动作收进更多操作浮层", () => {
    const panel = src("components/team/TeamTaskPanel.tsx");
    expect(panel).toContain('aria-label={`任务讨论 ${task.title}`}');
    expect(panel).toContain('aria-label={`更多操作 ${task.title}`}');
    expect(panel).toContain('aria-haspopup="menu"');
    expect(panel).toContain("<MenuPopover");
    expect(panel).toContain("<MenuItem");
    expect(panel).toContain('className="ui-hit inline-flex min-h-8 items-center rounded-md px-2 text-ui-sm font-medium');
    expect(panel).not.toContain('className="shrink-0 text-ui-xs text-muted hover:text-warn');
    expect(panel).not.toContain('className="shrink-0 text-ui-xs text-muted hover:text-ink"');
    expect(panel).not.toContain('className="shrink-0 text-ui-xs text-muted hover:text-danger');
  });

  it("验收通过/要求修改是真按钮而不是裸下划线链接", () => {
    const panel = src("components/team/TeamTaskPanel.tsx");
    expect(panel).toMatch(/<Button[\s\S]{0,240}aria-label={`验收通过 \$\{task\.title\}`}/);
    expect(panel).toContain('variant="primary"');
    expect(panel).toMatch(/<Button[\s\S]{0,320}className="text-warn hover:bg-warn-soft hover:text-warn"/);
    expect(panel).not.toContain('text-ui-xs text-success hover:underline');
    expect(panel).not.toContain('text-ui-xs text-warn hover:underline');
  });

  it("方案的删除是 32×32 图标键，错误条关闭键有 32px 命中区", () => {
    const plan = src("components/team/TeamPlanPanel.tsx");
    expect(plan).toContain("<IconButton");
    expect(plan).toContain("label={`删除方案 ${plan.title}`}");
    expect(plan).toContain("<TrashIcon width={16} height={16} />");
    expect(plan).not.toContain('className="shrink-0 text-ui-xs text-muted hover:text-danger');
    expect(plan).toContain('className="ui-hit shrink-0 rounded-md px-2 py-1 text-ui-sm');
    expect(plan).not.toContain('className="shrink-0 text-ui-xs underline"');
  });

  it("菜单基元支持读屏名与原因提示，且能向下展开", () => {
    const menu = src("components/ui/MenuPopover.tsx");
    expect(menu).toContain("label?: string;");
    expect(menu).toContain("title?: string;");
    expect(menu).toContain("placement?: \"up\" | \"down\";");
    expect(menu).toContain('placement === "down" ? "top-full mt-1" : "bottom-full mb-1"');
    expect(menu).toContain("aria-label={label}");
  });
});
describe("Editorial Ink 2.5：团队按钮几何与整卡可点（UPG-TEAM-BUTTON-002/003）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const src = (rel: string) => read(rel).replace(/\r\n/g, "\n");
  const css = () => readUiCss().replace(/\r\n/g, "\n");

  it("任务卡去掉字面量箭头、整张卡都能点开详情", () => {
    const task = src("components/team/TeamTaskBoard.tsx");
    expect(task).not.toContain("到团队列表处理 →");
    expect(task).toContain("<ArrowRightIcon width={14} height={14} aria-hidden=\"true\" className=\"m-arrow\" />");
    expect(task).toContain("ui-drag-card relative rounded-xl");
    expect(task).toContain("after:absolute after:inset-0 after:content-['']");
    expect(task).toMatch(/aria-label=\{`查看任务详情 \$\{task\.title\}`\}[\s\S]{0,200}min-h-8/);
    expect(task).not.toContain('text-ui-sm font-medium text-ink hover:underline');
  });

  it("删除团队降级为 ghost 危险色，箭头动效有指针门控与减少动效兜底", () => {
    const styles = css();
    expect(styles).toContain(".m-arrow {");
    expect(styles).toContain("transform: translateX(3px);");
    expect(styles).toContain(".ui-btn:hover:not(:disabled) .m-arrow");
    expect(styles).toMatch(/prefers-reduced-motion: reduce[\s\S]{0,220}\.m-arrow/);
  });
});
describe("Editorial Ink 2.5：团队任务平面版面（UPG-TEAM-DESIGN-001）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const src = (rel: string) => read(rel).replace(/\r\n/g, "\n");

  it("任务行与子块只留两级嵌套：发丝分隔行 + 左竖线缩进", () => {
    const task = src("components/team/TeamTaskPanel.tsx");
    expect(task).toContain("border-b border-line-soft py-3 first:pt-0 last:border-b-0 last:pb-0");
    expect(task).not.toContain('className="rounded-lg border border-line-soft px-2.5 py-2"');
    const subBlocks = task.split("border-l-2 border-line pl-3").length - 1;
    expect(subBlocks).toBeGreaterThanOrEqual(2);
    expect(task).toContain("ui-alert ui-alert-danger");
    expect(task).not.toContain('rounded-sm border border-line-soft bg-subtle px-2 py-1');
    expect(task).not.toContain('rounded-md border border-line-soft bg-subtle-2 px-2 py-1.5');
    expect(task).not.toContain("text-ui-xs");
  });

  it("任务描述与留言抬到 14px，方案行同样走发丝分隔行", () => {
    const task = src("components/team/TeamTaskPanel.tsx");
    expect(task).toContain("whitespace-pre-wrap text-ui-md leading-relaxed text-body");
    expect(task).toContain('text-ui-sm leading-6">');
    const plan = src("components/team/TeamPlanPanel.tsx");
    expect(plan).toContain("flex items-start gap-2 border-b border-line-soft py-3 first:pt-0 last:border-b-0 last:pb-0");
    expect(plan).not.toContain('rounded-lg border border-line-soft px-2.5 py-2 ');
    expect(plan).toContain("whitespace-pre-wrap text-ui-md leading-relaxed text-body");
    expect(plan).not.toContain("text-ui-xs");
    expect(plan).toContain("border-t border-line-soft pt-3");
  });
});
describe("Editorial Ink 2.5：团队地面三档与侧栏等宽（UPG-TEAM-DESIGN-002）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");
  const src = (rel: string) => read(rel).replace(/\r\n/g, "\n");
  const TEAM_SURFACES = [
    "components/team/TeamTaskBoard.tsx",
    "components/team/TeamPlanPanel.tsx",
    "components/team/TeamTaskPanel.tsx",
    "components/team/TeamActivityPanel.tsx",
  ];

  it("团队页不再用 /40 /50 /60 /70 之类的半透明洗色当地面", () => {
    for (const rel of TEAM_SURFACES) {
      const body = src(rel);
      const wash = body.match(/bg-subtle\/(?:[2-9]\d?|0)/g);
      expect(wash, `${rel} 仍有半透明地面：${wash?.join(", ")}`).toBeNull();
    }
  });

  it("看板列轨道落在 --subtle 实色上", () => {
    const board = src("components/team/TeamTaskBoard.tsx");
    expect(board).toContain("ui-drop-col flex min-w-0 flex-col rounded-xl border border-line-soft bg-subtle p-2");
    expect(board).not.toContain("bg-subtle/60");
  });
});
describe("Editorial Ink 2.5：看板响应式网格与卡片几何（UPG-TEAM-DESIGN-003）", () => {
  const read = (rel: string) => rel === "index.css" ? readUiCss() : readFileSync(join(process.cwd(), SRC, rel), "utf8");

  it("五列不再写死 232px，改成随可用宽度等分的响应式网格", () => {
    const board = read("components/team/TeamTaskBoard.tsx");
    expect(board).not.toContain("w-[232px]");
    expect(board).not.toContain("min-w-max");
    expect(board).not.toContain("overflow-auto");
    expect(board).toContain('<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">');
    expect(board).toContain("grid grid-cols-1 items-stretch gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5");
    expect(board).toContain('loadingClassName="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5"');
    expect(board).toContain("ui-drop-col flex min-w-0 flex-col rounded-xl border border-line-soft bg-subtle p-2");
  });

  it("看板卡几何升级：xl 圆角、14px 标题、13px 元信息", () => {
    const board = read("components/team/TeamTaskBoard.tsx");
    expect(board).toContain("ui-drag-card relative rounded-xl border border-line-soft bg-surface p-3");
    expect(board).toMatch(/min-h-8 min-w-0 flex-1 truncate text-left text-ui-md font-medium text-ink/);
    expect(board).not.toContain("ui-micro");
  });

});
describe("Editorial Ink 2.5：团队骨架与空态落点（UPG-TEAM-DESIGN-004）", () => {
  const read = (rel: string) =>
    readFileSync(join(process.cwd(), SRC, rel), "utf8").replace(/\r\n/g, "\n");

  it("动态时间线用骨架行撑高，空态走统一 .ui-empty", () => {
    const panel = read("components/team/TeamActivityPanel.tsx");
    expect(panel).toContain('aria-label="正在加载动态"');
    expect(panel).toContain('<SkeletonLine key={i} className="h-5 rounded-md" />');
    expect(panel).not.toContain("正在拉动态…");
    expect(panel).toContain("<EmptyState");
    expect(panel).toContain("派活、改状态、催办、验收、留言、改方案、加人/移人都会记一条。");
  });

  it("看板空列换成虚线投放区，计划/任务面板空态走统一 .ui-empty", () => {
    const board = read("components/team/TeamTaskBoard.tsx");
    expect(board).toContain("border-dashed border-line-soft");
    expect(board).toContain("暂无任务");
    expect(board).toContain("拖到这里");
    expect(board).not.toContain('text-ui-sm text-muted">空</p>');

    const plan = read("components/team/TeamPlanPanel.tsx");
    expect(plan).toContain("<EmptyState");
    expect(plan).toContain('title="还没有方案。"');

    const task = read("components/team/TeamTaskPanel.tsx");
    expect(task).toContain("<EmptyState");
    expect(task).toContain("把目标拆成能派出去的一件事，指定负责人即可。");
  });
});
