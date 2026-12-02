/**
 * 设计令牌的 TS 出口（Editorial Ink 2.5 / 暖纸朱砂编辑部美学）。
 *
 * 这些值与 `src/index.css` 的 `:root` / `[data-theme="dark"]` 同源：CSS 变量是运行时
 * 真源（主题切换靠它），这里给需要在 JS 里读色值的场景（画布、图表计算、测试断言）
 * 一份可树的镜像。改动任一侧时请两边同步，勿让它们漂移。
 *
 * 升级背景（docs/v2-minimal-refactor/RULES.md § UPG-CORE-DESIGN-001）：
 * 旧版这里只有 5 个写死的浅色 hex + 一个模糊卡片阴影，既不支持暗色也不是 3-ground
 * 体系。现在收口为「三层底色 + 11% 墨 hairline + 无模糊描边 + 非对称零回弹动效」，
 * 与 docs/visual-upgrade-prototype/styles.css 的基准逐值对齐。
 */

/** 三层平底色（Three Flat Grounds）——不使用渐变、玻璃拟态或模糊。 */
export const GROUNDS = {
  /** 主地面：暖纸（浅）/ 砚台底（暗），承载 ≥55% 页面。 */
  main: "#f7f6f2",
  /** 次地面：同色相降一档，承载卡片/面板/瓦片。 */
  alt: "#efede7",
  /** 反相地面：松烟墨（浅）/ 最深墨（暗），至多一个暗色区块。 */
  dark: "#141517",
  /** 反相地面（暗色主题取值）。 */
  darkInverted: "#0b0c0e",
} as const;

/** 单一强调色预算（朱砂印）：全屏占比 <3%，只用于主按钮/焦点/选中/小标记。 */
export const ACCENT = {
  light: "#a63d2e",
  dark: "#e0785f",
  onLight: "#ffffff",
  onDark: "#111214",
} as const;

/**
 * 描边（hairline）：相对墨色的透明混色而非写死灰阶，明暗主题自动适配。
 * 与 CSS 中 `color-mix(in oklab, var(--ink) N%, transparent)` 等价。
 */
export const HAIRLINE = {
  line: 11,
  lineStrong: 22,
  border: 9,
} as const;

/** 非对称零回弹动效（Asymmetric Zero-Bounce Motion）。 */
export const MOTION = {
  in: "150ms",
  out: "120ms",
  press: "90ms",
  panel: "200ms",
  close: "120ms",
  slide: "240ms",
  ease: "cubic-bezier(0.2, 0.8, 0.2, 1)",
  easeEnter: "cubic-bezier(0.22, 1, 0.36, 1)",
  easeIo: "cubic-bezier(0.65, 0, 0.35, 1)",
} as const;

/** 圆角与触控几何：按钮 44px（小号 36px），圆角走柔和档。 */
export const GEOMETRY = {
  radiusSm: 8,
  radiusMd: 12,
  radiusLg: 20,
  radiusBtn: 8,
  buttonHeight: 44,
  buttonHeightSm: 36,
} as const;

/**
 * 兼容旧调用的合并出口。保留原 key 名以免外部调用方编译失败；值改为 ground/hairline
 * 体系里的对应项——`line` 保持 11% 墨在浅底上的等价灰（#e6e6e6），`shadowCard`
 * 从「模糊投影」改为「1px 发丝描边」的等价表达（静止态无模糊，仅 hover 才上浮）。
 */
export const DESIGN_TOKENS = {
  line: "#e6e6e6",
  lineSoft: "#ececec",
  ink: "#1a1a1a",
  // 静止态只有 1px 描边；模糊阴影只在 hover 出现（见 index.css .ui-card:hover）。
  shadowCard: "0 0 0 1px color-mix(in oklab, var(--ink) 9%, transparent)",
  shadowFloat: "0 0 0 1px color-mix(in oklab, var(--ink) 9%, transparent)",
  /** 新增：三层底色 + 朱砂，便于调用方一次性取用。 */
  groundMain: GROUNDS.main,
  groundAlt: GROUNDS.alt,
  groundDark: GROUNDS.dark,
  accent: ACCENT.light,
  accentDark: ACCENT.dark,
} as const;

/**
 * Editorial Ink 3.0 表面阶梯（与 index.css `:root` / `[data-theme="dark"]` 同源）。
 *
 * 2.5 的三级灰是冷灰 hex，落在暖纸底上会读出一层灰绿；3.0 改到 OKLCH 同色相轴
 * （浅 85 / 暗 255），明度递减而色相不跳。这里保留 hex 版 `subtle` 作为「与
 * GROUNDS.main 同名同值」的锚点，新增 `topHighlight` 供英雄浮层的内高光取用。
 */
export const SUBTLE_TONES_3 = {
  light: {
    subtle: "#f7f6f2",
    subtle2: "oklch(0.958 0.006 85)",
    subtle3: "oklch(0.941 0.007 85)",
    subtle4: "oklch(0.922 0.008 85)",
    topHighlight: "oklch(1 0 0 / 0.72)",
  },
  dark: {
    subtle: "#111214",
    subtle2: "oklch(0.222 0.007 255)",
    subtle3: "oklch(0.258 0.008 255)",
    subtle4: "oklch(0.294 0.009 255)",
    topHighlight: "oklch(1 0 0 / 0.07)",
  },
} as const;

/**
 * Motion 3.0：三条 linear() 弹簧 + 3.0 时长（与 index.css 同源，改一侧必须改另一侧）。
 *
 * 为什么是 linear() 而不是 cubic-bezier：临界阻尼的弹簧响应没有解析解，
 * cubic-bezier 只能近似出一段「看起来还行」的曲线；linear() 把逐帧采样点直接写进
 * 曲线，Electron 45 的 Chromium 原生插值，JS 不需要参与（也就不会掉帧）。
 */
export const MOTION_3 = {
  duration: {
    pageEnterMs: 110,
    streamFadeMs: 140,
    popoverInMs: 180,
    popoverOutMs: 130,
    collapseMs: 220,
    islandMorphMs: 280,
  },
  easing: {
    /** ζ=1.0，零回弹：高频按钮/开关/页签滑块。 */
    springSnappy:
      "linear(0, 0.012 3.2%, 0.048 6.5%, 0.19 13.5%, 0.415 21.5%, 0.642 30.5%, 0.818 40.5%, 0.926 52%, 0.978 66%, 0.996 82%, 1)",
    /** ζ=0.96，极微收尾（<0.3%）：弹窗/菜单进场与全页轻切。 */
    springSmooth:
      "linear(0, 0.009 2.8%, 0.036 5.8%, 0.148 12%, 0.342 19.5%, 0.568 28%, 0.764 37.5%, 0.902 48.5%, 0.974 61%, 0.998 76%, 1.003 88%, 1)",
    /** ζ=0.92，舒缓：灵动岛形变与折叠容器展开。 */
    springGentle:
      "linear(0, 0.008 2.6%, 0.031 5.4%, 0.128 11.2%, 0.304 18.2%, 0.518 26.4%, 0.724 35.8%, 0.878 46.8%, 0.968 59.5%, 1.005 74%, 1.008 86%, 1)",
  },
} as const;
