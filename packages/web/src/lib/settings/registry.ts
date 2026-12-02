/**
 * 设置页「卡片级」元数据（UX-E · V2）。
 *
 * 为什么需要它：设置区有 4 个分组、十来张卡，靠翻找不到。搜索要能跨分组命中
 * **卡片**（不是分组）：这里登记每张卡的 id / 标题 / 关键词 / 所属分区，
 * 设置页渲染时给卡片根节点挂 `data-settings-id`，搜索命中后据此切分组 + 滚动 + 高亮。
 *
 * 新增一张卡 = 在 `SETTINGS_CARDS` 加一行 + 卡片外层加 `data-settings-id`；
 * `registry.test.ts` 有源码守卫：两边 id 集合必须完全一致（不多不少，防死项）。
 */

export type SettingsSectionId = "profile" | "model" | "appearance" | "about";

/** 分区显示名：与 SettingsPage 的标签文字保持一致（搜索也匹配分区名）。 */
export const SETTINGS_SECTION_LABELS: Record<SettingsSectionId, string> = {
  profile: "个人资料",
  model: "高级",
  appearance: "外观",
  about: "关于",
};

export interface SettingsCardMeta {
  /** 与 `data-settings-id` 一一对应；只做稳定标识，不改文案。 */
  id: string;
  /** 卡片标题（结果面板显示「标题 · 分区」）。 */
  title: string;
  /** 同义词/旧叫法/英文词：用户可能记得的另一种说法都放这里。 */
  keywords: string[];
  /** 所属分组。 */
  section: SettingsSectionId;
}

/**
 * 全量卡片（顺序 = 设置页里的渲染顺序，结果也按这个顺序展示）。
 * 只加元数据，不搬任何设置项逻辑。
 */
export const SETTINGS_CARDS: readonly SettingsCardMeta[] = [
  {
    id: "profile",
    title: "个人资料",
    keywords: ["头像", "昵称", "名字", "账号", "上传头像", "恢复默认头像", "保存"],
    section: "profile",
  },

  {
    // P2-3：原「智能体人设」与记忆面板合并为一张常用卡，关键词保留全部旧叫法。
    id: "preferences",
    title: "和鸣记住的偏好",
    keywords: [
      "偏好",
      "记忆",
      "记住",
      "人设",
      "提示词",
      "prompt",
      "system prompt",
      "人格",
      "性格",
      "怎么做事",
      "行为",
      "默认人设",
      "恢复默认",
      "遗忘",
      "置顶",
    ],
    section: "model",
  },
  {
    id: "context-budget",
    title: "上下文预算",
    keywords: ["上下文", "token", "预算", "压缩", "历史", "切分", "溢出", "精简"],
    section: "model",
  },
  {
    id: "background-model",
    title: "后台任务模型",
    keywords: ["后台", "任务", "模型", "归档", "摘要", "议程", "便宜", "插件", "background"],
    section: "model",
  },
  {
    id: "hitl-policy",
    title: "工具调用确认",
    keywords: ["hitl", "确认", "免问", "审批", "拒绝", "规则", "危险", "工具", "放行", "档位"],
    section: "model",
  },
  {
    id: "net-policy",
    title: "网络访问",
    keywords: ["网络", "域名", "白名单", "允许列表", "allowlist", "联网", "上网", "web_read", "外网"],
    section: "model",
  },
  {
    // P2-3：原「密钥存储」+「存储水位」合并；明文降级告警与一键清理都在这张卡里。
    id: "local-safety",
    title: "本机空间与安全",
    keywords: [
      "本机空间与安全",
      "密钥",
      "key",
      "安全存储",
      "加密",
      "safestorage",
      "明文",
      "降级",
      "存储",
      "配额",
      "空间",
      "localstorage",
      "清理",
      "占用",
      "字节",
      "本机",
    ],
    section: "model",
  },
  {
    id: "theme-mode",
    title: "主题模式",
    keywords: ["主题", "暗色", "深色", "浅色", "跟随系统", "夜间", "护眼", "dark", "light", "theme", "模式"],
    section: "appearance",
  },
  {
    id: "accent-color",
    title: "主题色",
    keywords: ["主题", "主题色", "页面颜色", "颜色", "配色", "accent", "色板", "自定义颜色", "恢复默认"],
    section: "appearance",
  },
  {
    id: "boot-sound",
    title: "启动动画与提示音",
    keywords: ["启动", "开屏", "动画", "提示音", "声音", "音效", "boot", "sound", "启动动画与提示音"],
    section: "appearance",
  },
  {
    id: "island",
    title: "灵动岛",
    keywords: [
      "灵动岛",
      "胶囊",
      "顶栏",
      "悬浮",
      "桌面岛",
      "island",
      "勿扰",
      "动效",
      "审批提醒",
      "进度",
      "接管",
    ],
    section: "appearance",
  },
  // d.136：原先这里注册的「桌面小组件」卡已撤掉——设置 → 外观区不再有那张卡，
  // 窗口设置（显示/缩放/穿透/重置位置/插件 settings.fields）挪进了插件区「插件详情」。
  // 这里不能只删锚点却留着元数据：卡片搜索会命中一个不存在的卡，点了没有任何反应。
  //
  // d.147（极简外壳）：导航轨与顶栏页面菜单都已删除，页面入口只剩侧栏「主导航」与命令面板，
  // 「导航顺序」「导航栏」「知识库与记忆」三张卡随之撤掉（分区「导航」也一并消失）。
  // 同一原则：卡没了元数据必须删，否则搜「导航」会命中一个点不过去的死项。
  {
    id: "update",
    title: "软件更新",
    keywords: ["更新", "升级", "版本", "下载", "安装包", "检查更新"],
    section: "about",
  },
  {
    id: "changelog",
    title: "更新日志",
    keywords: ["更新日志", "changelog", "版本记录", "历史", "改动"],
    section: "about",
  },
];

export function sectionLabelOf(section: SettingsSectionId): string {
  return SETTINGS_SECTION_LABELS[section];
}

export function settingsCardById(id: string): SettingsCardMeta | undefined {
  return SETTINGS_CARDS.find((card) => card.id === id);
}

/**
 * 跨分区匹配（纯函数，便于单测）。
 *
 * 口径：空格分词、全部命中（AND）、大小写不敏感；匹配范围 = 标题 + 关键词 + 分区名。
 * 空查询返回空数组（界面据此回到普通分区视图，不显示结果面板）。
 */
export function matchSettingsCards(query: string): SettingsCardMeta[] {
  const tokens = String(query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [];
  return SETTINGS_CARDS.filter((card) => {
    const haystack = [card.title, ...card.keywords, sectionLabelOf(card.section)]
      .join(" ")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

/** 结果面板里的一行文案（标题 · 分区），界面与测试共用。 */
export function settingsCardLabel(card: SettingsCardMeta): string {
  return `${card.title} · ${sectionLabelOf(card.section)}`;
}
