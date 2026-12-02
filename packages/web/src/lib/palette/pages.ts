import type { Page } from "../../store/ui.js";

/**
 * 命令面板 · 页面跳转目录（固定 8 个导航页）。
 *
 * 为什么单独放一份：命令面板、快捷键帮助、侧栏导航三处都要「名字 + 一句描述 +
 * Alt 快捷键」这类纯数据，插件页再从注册表追加；把它们收在本表，避免三处文案各写一遍。
 * 代价是可能与 store / App 的映射漂移，所以用测试把「页面集合、默认页、快捷键」钉住
 * （见 lib/palette/palette.test.ts）。
 *
 * 快捷键口径与 `App.tsx` 的 `SHORTCUT_PAGES` 保持一致（三处 UI 都读本表的 `digit`）：
 * 1 主页 / 2 团队 / 5 协作 / 6 设置 / 8 会话 / 0 插件。记忆页已删除（默认全开、无界面），
 * 数字键 5 交给「协作」页。幕僚 / 信息中枢 / 自动化已迁到沙箱插件（页面入口由插件页装出来），
 * 模型路由页已删除——它们都不在页面目录里。
 */
export interface PalettePage {
  page: Page;
  /** 命令面板 / 侧栏导航的显示名（也用于快捷键帮助的导航组）。 */
  label: string;
  /** 一句话说清这页能干什么，供检索与副标题用。 */
  description: string;
  /** Alt+数字 快捷键；没有则不显示。 */
  digit?: string;
}

/**
 * 单机（本地访客）模式下不渲染团队导航：没有队伍可看，点了只会打一串失败的 `/api/team`。
 * 面板、侧栏、快捷键帮助读同一函数，避免三处各写一遍过滤条件。
 */
export function visiblePalettePages(isGuest: boolean): PalettePage[] {
  return isGuest ? PALETTE_PAGES.filter((p) => p.page !== "team") : PALETTE_PAGES;
}

export const PALETTE_PAGES: PalettePage[] = [
  { page: "home", label: "主页", description: "统计、最近动向与今日概览", digit: "1" },
  { page: "team", label: "团队", description: "成员名册、动向流与团队看板", digit: "2" },
  { page: "chat", label: "会话", description: "与和鸣对话：会话列表、历史与新建会话", digit: "8" },
  {
    page: "plugins",
    label: "插件",
    description: "安装、删除或启停插件：技能、工具、MCP 服务与页面",
    digit: "0",
  },
  {
    page: "vault",
    label: "知识库",
    description: "本地 vault：文件树、双链、标签、搜索与图谱，数据不出设备",
  },
  {
    page: "model",
    label: "模型",
    description: "供应商、订阅账号、分组路由、用量、备份与同步（内核管理面）",
  },
  {
    page: "settings",
    label: "设置",
    description: "个人资料、模型、外观与关于",
    digit: "6",
  },
];

/**
 * 可额外路由的页面 id（不在导航轨与页面目录里）。
 *
 * 插件命令可能指向旧模块页 id（例如信息中枢插件的「搜索归档」历史上写 `infohub`），
 * 所以保留这一组做兼容：`store/ui.ts` 的 `resolvePage` 会把它们折叠到对应的插件页
 * （`infohub` → `plugin:heming.infohub` 等），不会白屏。新插件请直接写 `plugin:<id>`。
 */
export const ROUTABLE_PLUGIN_PAGES = ["staff", "infohub", "automations"] as const;

/** 命令 target 可指向的页面 id：导航页 + 内置插件页（唯一真源）。 */
export const ROUTABLE_PAGE_IDS: ReadonlySet<string> = new Set<string>([
  ...PALETTE_PAGES.map((p) => p.page),
  ...ROUTABLE_PLUGIN_PAGES,
]);

/** 按 page 查目录项；找不到返回 undefined（旧链接/坏数据时安全跳过）。 */
export function findPalettePage(page: string): PalettePage | undefined {
  return PALETTE_PAGES.find((p) => p.page === page);
}

/** 快捷键展示文案（供面板右侧与 aria 描述复用）。 */
export function shortcutLabel(digit?: string): string | null {
  return digit ? `Alt+${digit}` : null;
}
