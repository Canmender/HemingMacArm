import { create } from "zustand";

/**
 * 导航页（固定 8 项：主页 / 团队 / 会话 / 插件 / 记忆 / 知识库 / 模型 / 设置）。
 *
 * 旧的幕僚 / 信息中枢 / 自动化 / 工作流页面字符串仍**保留在类型里**：
 * 旧链接、命令面板与通知中心的跳转、桌宠气泡的 route、插件命令清单里都还可能出现这些
 * 字符串。它们不再有对应页面——`resolvePage` 会折叠到现在的插件页（信息中枢 /
 * 自动化由沙箱 bundle 插件提供，幕僚与工作流入口已下线），保证旧入口不白屏。
 *
 * 会话页沿用内部名 `chat`（会话链路的既有锚点），显示名见 `lib/palette/pages.ts` 的页面目录。
 */
export type Page =
  | "home"
  | "team"
  | "chat"
  | "staff"
  | "infohub"
  | "automations"
  | "model"
  | "modelroute"
  | "workflows"
  | "vault"
  | "plugins"
  /**
   * 记忆页已删除（d.146.5）：记忆默认全开、全部在后台自动运行，不再有界面。
   * 字符串仍留在 `Page` 里，只为解析旧链接/旧会话视图，路由会落到设置页。
   */
  | "memory"
  /**
   * 旧的「协作」页（d.146.5）在 d.409 删除：那是 magpie 检测本机 Claude
   * Code/Codex 的接入式辩论页，不是 DSH/Codex 式的子智能体派发。
   * 字符串只留在联合类型里供旧链接解析（resolvePage 折回对话主画布），
   * 不再进入 SESSION_PAGE_IDS——刷新不会恢复这个已下线页面；派发现在都在会话页内完成。
   */
  | "collab"
  | "settings";

/**
 * 已合并页面的旧 id（只保留在类型与解析里，不再出现在导航中）：
 * - `workspace`（团队看板）→ 团队页的「看板」视图
 * - `tasks`（通用智能体）→ 智能体页的「任务」视图
 * - `skills`（技能区）      → 插件区（能力中心）的「技能」视图
 * - `interfaces`（接口区）  → 插件区（能力中心）的「MCP」视图
 */
export type LegacyPage = "workspace" | "tasks" | "skills" | "interfaces";
export type PageId = Page | LegacyPage;

/**
 * 宿主页内部视图（一次性导航意图）。
 *
 * 为什么用「一次性意图」而不是把 Tab 状态放进 store：
 * 跳转方（命令面板、通知中心、桌宠气泡、旧链接）只知道要「去技能」，不知道宿主页
 * 的 Tab 是局部 state；把 Tab 长期放 store 又会让「切走再回来」被钉在上次的位置，
 * 那超出了跳转方的意图。消费一次即清，与 `automationIntent` / `paletteIntent` 同口径。
 */
export type PageView = "board" | "tasks" | "skills" | "interfaces" | "plugins" | "chat";

/** 旧页面 id → 宿主页 + 视图的折叠表。新增合并页时只改这里与 `Page`。 */
const LEGACY_ROUTES: Record<LegacyPage, { page: Page; view: PageView }> = {
  workspace: { page: "team", view: "board" },
  // d.138：tasks 原来折叠到 { chat, view: "tasks" }，而对话页早就不认这个视图了——
  // 于是「派任务」「新建任务」「引导第 3 步」都会静默落到对话 Tab，像点了没反应。
  // 任务本身现在活在团队页的看板里（TeamTaskPanel），旧链接一律指到那里。
  tasks: { page: "team", view: "board" },
  skills: { page: "plugins", view: "skills" },
  interfaces: { page: "plugins", view: "interfaces" },
};

/** 是否是已合并的旧页面名。 */
export function isLegacyPage(value: unknown): value is LegacyPage {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(LEGACY_ROUTES, value);
}

/**
 * 已下线的内置模块页 → 现在的落点。
 *
 * 信息中枢与自动化已迁成沙箱 bundle 插件（`plugin:<id>` 路由）；幕僚与工作流随模块
 * 运行时一起下线，统一落到插件区（可在那里安装/启用对应插件）。
 * 保留映射而不是删掉字符串：旧链接、通知中心与插件命令清单里仍有这些 page 值。
 */
const LEGACY_MODULE_ROUTES: Partial<Record<Page, Page>> = {
  // d.02 §4.1：主页从默认入口退役，旧链接/Alt+1/命令面板的 "home" 一律折回
  // 一问一答主画布。直接写 state 的旧会话视图仍由 App 兼容渲染，但新跳转不再产生它。
  home: "chat",
  infohub: "chat",
  automations: "chat",
  workflows: "chat",
  staff: "plugins",
  // d.409 的「协作」页已下线：旧链接/通知里的 collab 折回一问一答主画布，
  // 不再落到空白页或设置页（刷新恢复已在 SESSION_PAGE_IDS 收口）。
  collab: "chat",
};

/**
 * 把任意旧页面名/宿主页归一成「宿主页 + 视图」。
 *
 * 显式传入的 `view` 优先于旧页面的默认视图：`setPage("plugins", "interfaces")` 是
 * 「去插件区的 MCP 视图」，而 `setPage("interfaces")` 只是旧链接的等价写法。
 */
export function resolvePage(page: PageId, view?: PageView | null): { page: Page; view: PageView | null } {
  if (isLegacyPage(page)) {
    const route = LEGACY_ROUTES[page];
    return { page: route.page, view: view ?? route.view };
  }
  return { page: LEGACY_MODULE_ROUTES[page] ?? page, view: view ?? null };
}

/**
 * 任务区「新建任务」的一次性投递槽：任务记录已建档，等 ChatPage 挂载后自动执行。
 *
 * 为什么要经 UI store 转一手：任务区复用 ChatPage（消息/流式/E2E 全在那边），
 * 而创建任务发生在侧栏弹窗——把「发什么、@谁、算哪个任务」显式投递过去，
 * 比在页面间复制一套发送逻辑更不容易漏掉 E2E 与附件路径。
 */
export interface TaskDraft {
  taskId: string;
  conversationId: string;
  text: string;
  mentions: { agentId: string; name: string }[];
}

/** 右栏目录投递的单文件槽：文件已在共享库，直接经 WS 发 payload.file，不再走上传。 */
export interface PendingAttachment {
  conversationId: string;
  file: { id: string; name: string; mime: string; size: number };
}

/**
 * 进入信息中枢时的一次性意图（d.46）：首页卡/命令面板在别的页面发起，
 * 页面挂载或已就绪后消费——避免把检索词和 tab 状态复制到全局。
 */
export interface InfohubIntent {
  tab: "search" | "agenda";
  query?: string;
}

/**
 * 进入插件页时的一次性页面意图（d.139 通用首页卡快捷入口）。
 *
 * 首页卡片上的 action 只声明「意图 token」，含义由插件页自己解释（例如信息中枢把
 * `agenda` 映射到日程页签）；web 只负责把它交给 `PluginBundlePage` 的 `pageMount`。
 * 不引入自增 token：意图只是字符串提示，不像 vaultIntent 那样需要「连点两次各触发
 * 一次」；但**用后必须清空**，否则从侧边栏再进同一插件页会被旧意图劫持。
 */
export interface PluginPageIntent {
  pluginId: string;
  intent: string;
}

/**
 * 进入自动化页时的一次性意图（d.47）：信息中枢页把「当前同步选项」或
 * 「重扫日程」交给新建表单，不把任务状态复制到全局。
 */
/**
 * 自动化跨页意图（d.131 M3：自动化模块已迁出本体）。
 * 宿主只负责透传「动作 id + 同步参数」，不再 import 模块类型；具体校验在模块页内完成。
 */
export interface AutomationIntent {
  kind: string;
  sync?: { sources?: string[]; full?: boolean; archive?: boolean; [key: string]: unknown };
}

/**
 * 命令面板 → 知识库页的一次性意图（d.113 第二轮）。
 *
 * 照 `InfohubIntent` 的既有模式，但多带一个自增 `token`：日记/新建这类动作
 * 「连着点两次」都要各触发一次，只靠 kind 相同会被 React effect 合并掉。
 * 只放跳转/动作标识与目标 rel，**不放正文**；消费即清空，不落 localStorage。
 */
export type VaultIntentKind = "open" | "new" | "daily" | "canvas" | "settings";

export interface VaultIntent {
  kind: VaultIntentKind;
  /** open 时为目标文件 rel。 */
  rel?: string;
  /** 自增序号：同类意图连点两次也能分别消费。 */
  token: number;
}

/**
 * 命令面板向「常驻/懒加载页面」投递的一次性意图（d.60 起，d.61 扩三种）。
 *
 * 为什么需要它：弹窗/高亮这类开关是组件内局部 state，外部没有触发点。
 * 这里只加一个**内存**意图槽给命令面板投递：
 * - 不落 localStorage —— 面板关掉就该忘掉，重启后残留一个「打开通知中心」很怪；
 * - `token` 自增，保证「同一种意图连点两次」也能各自消费一次（不会因为 kind 相同被合并）；
 * - 消费即清空，消费端以 `token` 为 effect 依赖，天然幂等、不会重复打开；
 * - `data` 只放跳转所需的定位信息（任务/插件 id），**不放任何内容正文**。
 */
export type PaletteIntentKind =
  /** 会话页只有一个内置智能体：命令面板「新建会话」→ 直接开一段新对话。 */
  | "new-session"
  | "notifications"
  /** d.64：命令面板插件命令（target=skill）→ 技能区定位并打开详情。 */
  | "focus-skill"
  /** d.61：命令面板本机搜索 → 插件卡片定位。 */
  | "open-plugin"
  /** d.108：命令面板插件命令（target=settings）→ 设置页定位到某张卡。 */
  | "focus-settings"
  /**
   * d.142：命令面板「二级视图」入口 → 宿主页切到指定 Tab。
   * 团队页与模型页的 Tab 是组件内 state（`useSessionTab` / `useState`），外部没有
   * 触发点；`PageView` 只覆盖插件区的四个视图，所以这里补一个通用意图。
   */
  | "focus-tab";

/** 意图携带的定位信息（只含 id/层级，不含正文）。 */
export interface PaletteIntentData {
  /** open-plugin：插件 id（target=unit 时是单元 id）。 */
  id?: string;
  /** focus-settings：设置卡 id（`SETTINGS_CARDS` 的 id）；设置页据此滚动+高亮。 */
  card?: string;
  /** focus-tab：目标宿主页（目前只有 team / model 消费）。 */
  page?: string;
  /** focus-tab：页内 Tab key（团队 workspace/feed/board/agenda/usage；模型 sources/run）。 */
  tab?: string;
}

export interface PaletteIntent {
  kind: PaletteIntentKind;
  token: number;
  data?: PaletteIntentData;
}

/**
 * 「跳到某条消息」的一次性投递槽（d.198）。
 *
 * 左栏搜索命中后要的是「打开那个会话并落到那句话上」，而侧栏拿不到 ChatPage 的
 * 滚动容器与窗口化状态——用一个进程内投递槽把意图交过去，ChatPage 消费时按
 * `conversationId` 认领，token 自增保证「同一个命中连点两次」也各触发一次。
 */
export interface MessageJumpRequest {
  conversationId: string;
  messageId: string;
  token: number;
}

interface UiState {
  page: Page;
  /**
   * REQ-019：常驻左栏是否收起（268px ↔ 52px）。
   *
   * 这是用户偏好而非会话瞬态，所以落 localStorage（与 page/activeConversationId 的
   * sessionStorage 刷新恢复口径不同）：关窗再开仍保持上次选的宽度。
   */
  sidebarCollapsed: boolean;
  /** 切换左栏收起/展开（TopBar 按钮、Ctrl/⌘+B 与收起态的展开按钮共用）。 */
  toggleSidebarCollapsed: () => void;
  /**
   * 宿主页要激活的视图（一次性意图，消费即清）。
   * 只由 `setPage(page, view)` / 旧页面名折叠写入；页面用 `consumePageView` 取走。
   */
  pageView: PageView | null;
  /** 当前打开的助手会话（null=助手页显示选择列表）。 */
  activeConversationId: string | null;
  /** 右栏「发送到会话」待投递单槽（null=无）。切页时清空；ChatPage 命中目标会话即消费。 */
  pendingAttachment: PendingAttachment | null;
  /** 任务区待执行的任务（null=无）。切页/开普通会话时清空；ChatPage 命中会话即消费并自动发送。 */
  taskDraft: TaskDraft | null;
  /**
   * 通知中心跳转任务区时要选中的任务（null=无）。
   * 只到「进入任务区」为止：TaskAreaPage 命中该 id 即选中并消费，避免残留导致来回跳。
   */
  taskFocusId: string | null;
  /**
   * 命令面板「搜索成员 → 选中」的一次性投递槽。
   * TeamPage 命中该 id 即选中并消费，避免切走再回来还被同一目标钉住。
   */
  teamFocusUserId: string | null;
  /**
   * 「跳到团队页并定位到某条动向」的一次性投递槽（d.90）。
   *
   * 与 `teamFocusUserId` 的区别：那边只到「选中谁」，这边还要在动向流里高亮那一条
   * （首页点「谁完成了什么」应该落到那件事，而不是只落到那个人）。
   */
  teamFocusActivityId: string | null;
  /** 团队信号通知点开后的落点：团队 id + 可选任务 id（看板详情）。 */
  teamSignalFocus: { teamId: string; taskId?: string } | null;
  /**
   * 通知中心跳转自动化页时要选中的自动化任务（null=无）。
   * 与 taskFocusId 同思路：只到「进入自动化页」为止，页面命中该 id 即选中并消费。
   */
  automationFocusId: string | null;
  /** 进入工作流页并定位到某条工作流（通知/命令面板用；消费即清）。 */
  workflowFocusId: string | null;
  /** 自动化插件页内的一次性 Tab 意图（旧 staff/workflows 入口重定向到这里）。 */
  automationTab: "tasks" | "workflows" | "briefing" | null;
  /** 进入信息中枢的一次性意图（检索词/日程页）；命中即消费。 */
  infohubIntent: InfohubIntent | null;
  /** 进入自动化页并预填新建表单的一次性意图；命中即消费。 */
  automationIntent: AutomationIntent | null;
  /** 进入知识库页并执行动作（打开笔记 / 新建 / 日记 / 画布 / 设置）的一次性意图。 */
  vaultIntent: VaultIntent | null;
  /**
   * 进入插件页时给插件页的页面意图（首页卡 action）；目标插件页挂载时消费即清。
   * 只在「点 action → 进对应插件页」这条链上有意义，离开页面一律清掉。
   */
  pluginPageIntent: PluginPageIntent | null;
  /**
   * 切页。接受合并前的旧页面 id（`workspace` / `tasks` / `skills` / `interfaces`），
   * 会折叠成宿主页并投递对应视图意图；`view` 省略即「不指定视图」。
   */
  setPage: (page: PageId, view?: PageView | null) => void;
  /** 取走宿主的视图意图并清空（页面 effect 消费一次）。 */
  consumePageView: () => PageView | null;
  /** 跳到信息中枢并投递意图；不传意图即普通进入。 */
  /** 跳到插件页（插件 Tab）：旧模块页/通知的入口统一落到这里，而不是静默不动。 */
  openModuleManager: () => void;
  /** 打开幕僚页；幕僚已随模块运行时下线，统一落到插件区（提示装对应插件）。 */
  openStaff: () => void;
  consumeAutomationTab: () => void;
  openInfohub: (intent?: InfohubIntent) => void;
  consumeInfohubIntent: () => void;
  /** 跳到自动化插件页；带意图时打开预填的新建表单。 */
  openAutomations: (intent?: AutomationIntent) => void;
  consumeAutomationIntent: () => void;
  /** 进入知识库页并投递动作意图（笔记 / 新建 / 日记 / 画布 / 设置）。 */
  openVault: (intent?: Omit<VaultIntent, "token">) => void;
  consumeVaultIntent: () => void;
  /**
   * 投递插件页意图。**必须在导航之后调用**：`setPage` 按「切页清跨页瞬态」的
   * 口径会清掉它，先投后导航等于自己刚投就被抹掉。
   */
  setPluginPageIntent: (pluginId: string, intent: string) => void;
  /** 取走插件页意图并清空（目标插件页挂载时消费一次，返回原值供核对）。 */
  consumePluginPageIntent: () => PluginPageIntent | null;
  /**
   * 设置页要打开的分组（null=保持默认「个人资料」）。
   * 桌宠未配置模型时的「去设置」用它直达「模型」分组，避免用户进来还要自己找。
   * 一次性投递槽：SettingsPage 消费后立即清空，不从外面长期把设置页钉在某个分组。
   */
  settingsTab: string | null;
  /** 打开设置页并可选直达某分组（复用 setPage 的清理语义）。 */
  openSettings: (tab?: string) => void;
  consumeSettingsTab: () => void;
  /**
   * 「新建会话」工作区选择请求（自增计数器）。
   *
   * 会话页空态的「新建会话」按钮不在左栏，但选择菜单归左栏（`ConversationRail`）。
   * 这里只发一个信号、不直接建会话，保证「新对话先选工作区」在所有入口口径一致；
   * 侧栏读到变化后把菜单打开，用户再选。0 表示还没点过。
   */
  newSessionPickerRequest: number;
  /** 请求左栏打开「新对话 → 选择工作区」菜单（自增，同值连点也各触发一次）。 */
  requestNewSessionPicker: () => void;
  /** 命令面板投递的一次性意图（内存，消费即清）。 */
  paletteIntent: PaletteIntent | null;
  /** 投递意图（token 自增；data 只携带定位 id，不含内容正文）。 */
  setPaletteIntent: (kind: PaletteIntentKind, data?: PaletteIntentData) => void;
  /** 消费意图（消费端调用后立即清空）。 */
  consumePaletteIntent: () => void;
  /**
   * d.198：左栏搜索命中 → 跳到某条消息的投递槽（null=无）。
   * 只到「落到那条消息并高亮」为止；ChatPage 认领即清，避免残留导致下次打开会话乱跳。
   */
  messageJump: MessageJumpRequest | null;
  /** 请求跳到某条消息（token 自增；只带定位 id，不含正文）。 */
  requestMessageJump: (conversationId: string, messageId: string) => void;
  /** 消费跳转请求（ChatPage 落位后调用）。 */
  consumeMessageJump: () => void;
  /** 打开某个助手会话并进入助手页。 */
  openConversation: (id: string) => void;
  /**
   * 聚焦某会话但**不切到助手页**（任务区嵌 ChatPage 用）：
   * only 改 activeConversationId，page 保持当前值。
   */
  focusConversation: (id: string) => void;
  setTaskDraft: (draft: TaskDraft) => void;
  consumeTaskDraft: () => void;
  /** 从通知中心跳到任务区的某条任务（连带聚焦它的会话）。 */
  focusTask: (taskId: string, conversationId?: string) => void;
  consumeTaskFocus: () => void;
  /** 命令面板跳到团队页并选中某位成员。 */
  focusTeamMember: (userId: string) => void;
  consumeTeamFocus: () => void;
  /** 首页动向条目 → 团队页：选中成员并高亮那一条动向。 */
  focusTeamActivity: (activityId: string, actorId: string) => void;
  consumeTeamActivityFocus: () => void;
  /** 从通知中心跳到自动化页的某条自动化任务（看它的运行记录）。 */
  focusAutomation: (taskId: string) => void;
  consumeAutomationFocus: () => void;
  /** 打开工作流页并定位到某条工作流（模块未安装则去插件页）。 */
  focusWorkflow: (workflowId: string) => void;
  consumeWorkflowFocus: () => void;
  /**
   * 团队信号深链（文档02 §5.2）：进团队页、切到指定团队与看板，并可打开那条任务详情。
   * 与 teamFocusUserId/ActivityId 一样是一次性投递槽，命中即消费。
   */
  focusTeamSignal: (teamId: string, taskId?: string) => void;
  consumeTeamSignalFocus: () => void;
  /** 回到助手选择列表（保持助手页，不选会话）。 */
  leaveConversation: () => void;
  /** 置入待投递槽（单槽：后写覆盖先写）。 */
  sendFileToConversation: (conversationId: string, file: PendingAttachment["file"]) => void;
  /** 消费待投递槽（发出即清空）。 */
  consumePendingAttachment: () => void;
}

/**
 * 命令面板意图的自增序号（模块级即可：意图是进程内瞬态，不需要跨实例同步）。
 * 每次投递 +1，消费端用 token 判断「这是一次新的点击」。
 */
let paletteIntentToken = 0;
/**
 * d.198：「跳到某条消息」的自增序号（模块级，理由同 `paletteIntentToken`：
 * 进程内瞬态，不需要跨实例同步）。
 */
let messageJumpToken = 0;

/** 知识库动作意图的自增序号：日记/新建连点两次也要各消费一次。 */
let vaultIntentToken = 0;

/* ══════════════════════════════════════════════════════════════════════
 * 刷新恢复（d.79）：当前页与已选会话落 sessionStorage
 * ══════════════════════════════════════════════════════════════════════
 *
 * 为什么用 sessionStorage 而不是 localStorage：
 * - **刷新要留住**：用户在智能体页聊到一半按 F5，不该被弹回主页（审计 P1-1）；
 * - **重启要回主页**：关窗再开是新会话，上一个会话的页面是过期意图；
 * - 页面与会话属于「这一次使用」，不是需要长期记住的偏好（偏好才落 localStorage）。
 *
 * 只恢复宿主页 `Page` 与 `activeConversationId`：宿主页内部 Tab（团队看板/智能体任务）
 * 是页面局部 state，恢复它需要每个页面自己声明持久化策略，超出「刷新别丢上下文」的诉求。
 * 会话 id 恢复后若已不在工作区，`AssistantPage` 的 `activeConv` 找不到 → 回到空态，不崩。
 */
export const SESSION_VIEW_KEY = "heming.session.view.v1";

export interface SessionView {
  page: Page;
  activeConversationId: string | null;
}

function viewStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null; // 隐私模式/禁用存储：只在本次内存里导航，刷新回默认页
  }
}

/**
 * 刷新恢复允许的固定宿主页集合。
 *
 * 为什么在这里放一份窄集合而不是 import `lib/palette/pages.ts`：那份目录反向 import 了
 * 本文件的 `Page` 类型，值 import 会把「页面清单」和「导航状态」绑成环；存盘校验只需要
 * 「这是不是一个已知宿主页」，值必须与 `PALETTE_PAGES` 的 page 集合一致（由测试钉住）。
 * 插件页（`plugin:<id>`）由注册表投影，不在这份固定集合里，单独按前缀放行。
 */
const SESSION_PAGE_IDS: ReadonlySet<string> = new Set<string>([
  "home",
  "team",
  "chat",
  "plugins",
  "vault",
  "model",
  "settings",
]);

/** 存盘页是否可恢复：固定宿主页，或 `plugin:` 前缀的插件页。 */
function isSessionPageId(value: string): boolean {
  return SESSION_PAGE_IDS.has(value) || value.startsWith("plugin:");
}

/** 读刷新前的页面与会话；缺失/脏值/未知页一律回落 null（不猜）。 */
export function readSessionView(
  storage: Pick<Storage, "getItem"> | null = viewStorage(),
): SessionView | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SESSION_VIEW_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as { page?: unknown; activeConversationId?: unknown };
    if (typeof record.page !== "string") return null;
    if (!isSessionPageId(record.page)) return null;
    return {
      page: record.page as Page,
      activeConversationId:
        typeof record.activeConversationId === "string" && record.activeConversationId
          ? record.activeConversationId
          : null,
    };
  } catch {
    return null;
  }
}

export function writeSessionView(
  view: SessionView,
  storage: Pick<Storage, "setItem"> | null = viewStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(SESSION_VIEW_KEY, JSON.stringify(view));
  } catch {
    /* 配额满/隐私模式：内存态已生效，刷新回默认页不是错误 */
  }
}

const INITIAL_SESSION_VIEW = readSessionView();

/* ══════════════════════════════════════════════════════════════════════
 * REQ-019：左栏宽度的长期偏好（localStorage）
 * ══════════════════════════════════════════════════════════════════════
 * 用独立的键而不是塞进 session view：页面/会话是「这一次使用」，宽度是偏好。
 * 存储不可用时静默退回默认展开（与 viewStorage 同样的容错口径）。
 */
export const SIDEBAR_COLLAPSED_KEY = "heming.sidebar.collapsed.v1";

function sidebarStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readSidebarCollapsed(
  storage: Pick<Storage, "getItem"> | null = sidebarStorage(),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeSidebarCollapsed(
  collapsed: boolean,
  storage: Pick<Storage, "setItem"> | null = sidebarStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    /* 隐私模式/配额满：内存态已生效，刷新回默认值不是错误 */
  }
}

const INITIAL_SIDEBAR_COLLAPSED = readSidebarCollapsed();

export const useUiStore = create<UiState>((set, get) => ({
  // 默认落在会话页：外壳重构成「会话 + 内容」布局后，打开应用就该能直接开始聊。
  page: INITIAL_SESSION_VIEW?.page ?? "chat",
  sidebarCollapsed: INITIAL_SIDEBAR_COLLAPSED,
  toggleSidebarCollapsed: () =>
    set((state) => {
      const next = !state.sidebarCollapsed;
      writeSidebarCollapsed(next);
      return { sidebarCollapsed: next };
    }),
  pageView: null,
  automationTab: null,
  workflowFocusId: null,
  activeConversationId: INITIAL_SESSION_VIEW?.activeConversationId ?? null,
  pendingAttachment: null,
  taskDraft: null,
  taskFocusId: null,
  teamFocusUserId: null,
  teamFocusActivityId: null,
  teamSignalFocus: null,
  automationFocusId: null,
  infohubIntent: null,
  pluginPageIntent: null,
  automationIntent: null,
  vaultIntent: null,
  settingsTab: null,
  newSessionPickerRequest: 0,
  requestNewSessionPicker: () =>
    set((state) => ({ newSessionPickerRequest: state.newSessionPickerRequest + 1 })),
  paletteIntent: null,
  setPaletteIntent: (kind, data) => {
    paletteIntentToken += 1;
    set({ paletteIntent: { kind, token: paletteIntentToken, ...(data ? { data } : {}) } });
  },
  consumePaletteIntent: () => set({ paletteIntent: null }),
  messageJump: null,
  requestMessageJump: (conversationId, messageId) => {
    messageJumpToken += 1;
    set({ messageJump: { conversationId, messageId, token: messageJumpToken } });
  },
  consumeMessageJump: () => set({ messageJump: null }),
  setPage: (page, view) => {
    const route = resolvePage(page, view);
    set({
      page: route.page,
      pageView: route.view,
      // 助手页保留当前会话（从别页回来接着聊）；离开助手页则清掉选中，
      // 避免别的页面残留一个看不见的会话态。
      activeConversationId: route.page === "chat" ? get().activeConversationId : null,
      // 待投递槽/详情卡是页内瞬态，离开聊天页就没意义了。
      pendingAttachment: null,
      // 未消费的任务投递跟着离开：切页后再自动发送会让用户莫名其妙多一条消息。
      taskDraft: null,
      taskFocusId: null,
      // 团队的一次性定位意图也只在「这一次进入团队页」有效：首页点了动向却没命中的
      // 情况如果不在这里清，之后每次进团队页都会被强制切到「动向」Tab（d.109 修复）。
      teamFocusUserId: null,
      teamFocusActivityId: null,
      teamSignalFocus: null,
      automationFocusId: null,
    workflowFocusId: null,
      infohubIntent: null,
      pluginPageIntent: null,
      automationIntent: null,
      // 知识库动作意图同样一次性：切走就作废，回来不能莫名其妙弹一个新建框
      vaultIntent: null,
    });
  },
  consumePageView: () => {
    const view = get().pageView;
    if (view) set({ pageView: null });
    return view;
  },
  openModuleManager: () =>
    set({
      // 模块已并入插件页：统一落到「插件」Tab（pageView 让插件页把 Tab 钉到插件，
      // 而不是用户上次看的仓库/技能）。旧入口点进来能一键安装。
      page: "plugins",
      pageView: "plugins",
      activeConversationId: null,
      pendingAttachment: null,
      taskDraft: null,
      taskFocusId: null,
      infohubIntent: null,
      pluginPageIntent: null,
      automationIntent: null,
      automationFocusId: null,
    workflowFocusId: null,
    }),
  openStaff: () => {
    // 幕僚页已并入自动化插件的「简报」Tab：旧入口（通知中心、首页待办等）直接落到那里，
    // 而不是被路由重定向回主页；页面本身由插件 bundle 渲染。
    set({
      page: "chat",
      pageView: null,
      automationTab: "briefing",
      activeConversationId: null,
      pendingAttachment: null,
      taskDraft: null,
      taskFocusId: null,
      automationFocusId: null,
      workflowFocusId: null,
      infohubIntent: null,
      pluginPageIntent: null,
      automationIntent: null,
    });
  },
  openInfohub: (intent) => {
    set({
      page: "chat",
      pageView: null,
      activeConversationId: null,
      pendingAttachment: null,
      taskDraft: null,
      taskFocusId: null,
      automationFocusId: null,
    workflowFocusId: null,
      infohubIntent: intent ?? null,
      // 这是信息中枢自己的意图槽；首页卡 action 的通用意图不能带进来。
      pluginPageIntent: null,
      automationIntent: null,
    });
  },
  consumeInfohubIntent: () => set({ infohubIntent: null }),
  openAutomations: (intent) => {
    set({
      page: "chat",
      pageView: null,
      automationTab: "tasks",
      activeConversationId: null,
      pendingAttachment: null,
      taskDraft: null,
      taskFocusId: null,
      // 从这里进来是「去新建/看列表」，不该再落在一个旧的选中任务上。
      automationFocusId: null,
    workflowFocusId: null,
      infohubIntent: null,
      pluginPageIntent: null,
      automationIntent: intent ?? null,
    });
  },
  consumeAutomationIntent: () => set({ automationIntent: null }),
  focusWorkflow: (workflowId) => {
    set({
      page: "chat",
      pageView: null,
      automationTab: "workflows",
      activeConversationId: null,
      workflowFocusId: workflowId,
      automationFocusId: null,
      automationIntent: null,
      infohubIntent: null,
      pluginPageIntent: null,
      vaultIntent: null,
      taskDraft: null,
      pendingAttachment: null,
    });
  },
  consumeAutomationTab: () => set({ automationTab: null }),
  consumeWorkflowFocus: () => set({ workflowFocusId: null }),
  focusTeamSignal: (teamId, taskId) => {
    // 先走 setPage 的统一清理（含 sessionStorage 落盘），再投递一次性意图；
    // 反过来会被 setPage 当作过期意图清掉。
    get().setPage("team");
    set({ teamSignalFocus: { teamId, ...(taskId ? { taskId } : {}) } });
  },
  consumeTeamSignalFocus: () => set({ teamSignalFocus: null }),
  openVault: (intent) => {
    vaultIntentToken += 1;
    set({
      page: "vault",
      pageView: null,
      activeConversationId: null,
      pendingAttachment: null,
      taskDraft: null,
      taskFocusId: null,
      automationFocusId: null,
    workflowFocusId: null,
      infohubIntent: null,
      pluginPageIntent: null,
      automationIntent: null,
      // 无 intent = 普通进入知识库页（清掉残留动作，不重复执行上次的「新建」）
      vaultIntent: intent ? { ...intent, token: vaultIntentToken } : null,
    });
  },
  consumeVaultIntent: () => set({ vaultIntent: null }),
  setPluginPageIntent: (pluginId, intent) => set({ pluginPageIntent: { pluginId, intent } }),
  consumePluginPageIntent: () => {
    const pending = get().pluginPageIntent;
    if (pending) set({ pluginPageIntent: null });
    return pending;
  },
  openSettings: (tab) => {
    get().setPage("settings");
    set({ settingsTab: tab ?? null });
  },
  consumeSettingsTab: () => set({ settingsTab: null }),
  openConversation: (id) =>
    set({
      page: "chat",
      /**
       * 通知/系统通知/HITL 点进来要的是**对话本身**：
       * 若用户当时正停在智能体页的「任务」Tab，只改 activeConversationId 会让会话
       * 在看不见的 Tab 下打开。所以这里显式投递「对话视图」意图，宿主页切回对话。
       */
      pageView: "chat",
      activeConversationId: id,
      taskDraft: null,
      automationFocusId: null,
      // d.198：手动打开会话时丢掉上一次没落位的跳转意图，免得下次进来莫名其妙滚一段。
      messageJump: null,
    workflowFocusId: null,
      infohubIntent: null,
      pluginPageIntent: null,
      automationIntent: null,
    }),
  focusConversation: (id) => set({ activeConversationId: id }),
  setTaskDraft: (draft) => set({ taskDraft: draft }),
  consumeTaskDraft: () => set({ taskDraft: null }),
  focusTask: (taskId, conversationId) =>
    set({
      // 任务区已并入智能体页：进宿主页 + 任务视图，再靠 taskFocusId 定位到具体任务。
      page: "chat",
      pageView: "tasks",
      taskFocusId: taskId,
      automationFocusId: null,
    workflowFocusId: null,
      taskDraft: null,
      pendingAttachment: null,
      infohubIntent: null,
      pluginPageIntent: null,
      automationIntent: null,
      ...(conversationId ? { activeConversationId: conversationId } : {}),
    }),
  consumeTaskFocus: () => set({ taskFocusId: null }),
  focusTeamMember: (userId) =>
    set({
      page: "team",
      pageView: null,
      teamFocusUserId: userId,
      // 与 setPage 同口径：成员焦点与动向焦点互斥，残留的动向 id 会把
      // 这次「定位成员」的意图串台（动向 feed 加载失败时它的消费会跳过）。
      teamFocusActivityId: null,
      activeConversationId: null,
      pendingAttachment: null,
      taskDraft: null,
      taskFocusId: null,
      infohubIntent: null,
      pluginPageIntent: null,
      automationIntent: null,
    }),
  consumeTeamFocus: () => set({ teamFocusUserId: null }),
  focusTeamActivity: (activityId, actorId) =>
    set({
      page: "team",
      pageView: null,
      teamFocusUserId: actorId,
      teamFocusActivityId: activityId,
      activeConversationId: null,
      pendingAttachment: null,
      taskDraft: null,
      taskFocusId: null,
      // 切到团队页：插件页的一过性意图跟着作废，回来不能再被旧 token 劫持。
      pluginPageIntent: null,
    }),
  consumeTeamActivityFocus: () => set({ teamFocusActivityId: null }),
  focusAutomation: (taskId) => {
    set({
      page: "chat",
      pageView: null,
      automationFocusId: taskId,
      // 与 setPage 同口径清掉跨页瞬态：自动化页不该继承任务区的投递/选中，
      // 也不该被残留的「新建表单预填」意图一进来就弹窗。
      taskFocusId: null,
      automationIntent: null,
      taskDraft: null,
      pendingAttachment: null,
      infohubIntent: null,
      pluginPageIntent: null,
      activeConversationId: null,
    });
  },
  consumeAutomationFocus: () => set({ automationFocusId: null }),
  leaveConversation: () =>
    set({ page: "chat", pageView: "chat", activeConversationId: null, pluginPageIntent: null }),
  sendFileToConversation: (conversationId, file) =>
    set({ pendingAttachment: { conversationId, file } }),
  consumePendingAttachment: () => set({ pendingAttachment: null }),
}));

/**
 * 页面/会话一变就写一次 sessionStorage（供刷新恢复）。
 *
 * 放在 store 外部订阅而不是每个 setter 里：`setPage` / `openConversation` / `leaveConversation` /
 * 各页的「回主页」有十来个入口，散着写必然漏一个；订阅只认「改完之后的状态」，天然收口。
 * 只比较这两个字段，避免页内瞬态（浮层、草稿等）把写盘次数放大。
 */
let persistedSessionView: string | null = null;
useUiStore.subscribe((state) => {
  const next = JSON.stringify({
    page: state.page,
    activeConversationId: state.activeConversationId,
  } satisfies SessionView);
  if (next === persistedSessionView) return;
  const parsed = JSON.parse(next) as SessionView;
  persistedSessionView = next;
  writeSessionView(parsed);
});
