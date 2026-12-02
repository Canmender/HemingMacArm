import type { SVGProps } from "react";

/*
 * P2-C7：描边宽度跟随尺寸。1.5 在 18px 上合适，落到 12/14px 只剩 0.75–0.875px，
 * 中文字体旁会发虚；小尺寸收到 1.75 才保住线条的「实」。调用方显式传 strokeWidth
 * 仍然优先（...props 在后）。
 */
const strokeFor = (width: SVGProps<SVGSVGElement>["width"]) => {
  const px = typeof width === "number" ? width : Number(width ?? 18);
  return Number.isFinite(px) && px <= 14 ? 1.75 : 1.5;
};

const base = (props: SVGProps<SVGSVGElement>) => ({
  width: 18,
  height: 18,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: strokeFor(props.width),
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  ...props,
});

export const HomeIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M3 10.5 12 3l9 7.5" />
    <path d="M5 9.5V21h14V9.5" />
    <path d="M9.5 21v-6h5v6" />
  </svg>
);
export const ChatIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-5.1A8 8 0 1 1 21 12z" />
  </svg>
);
/** 共享：三个节点 + 两条连线——「与同队成员共享」的提示图标（UPG-TEAM-BADGE-002）。 */
export const ShareIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="18" cy="5" r="2.4" />
    <circle cx="6" cy="12" r="2.4" />
    <circle cx="18" cy="19" r="2.4" />
    <path d="m8.1 10.9 7.8-4.5M8.1 13.1l7.8 4.5" />
  </svg>
);
/** 团队：两个人并排——名册与动向。 */
export const TeamIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="9" cy="8" r="3.2" />
    <path d="M2.5 20c0-3.2 2.9-5.5 6.5-5.5s6.5 2.3 6.5 5.5" />
    <circle cx="17.5" cy="8.5" r="2.4" />
    <path d="M15.5 14.6c3 .2 5 2.3 5 5" />
  </svg>
);

/** 智能体：对话气泡 + 星点——本机智能体对话，不是人类 IM。 */
export const AssistantIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M20 11.5a7.5 7.5 0 0 1-10.9 6.7L4.5 19.5l1.3-4.6A7.5 7.5 0 1 1 20 11.5z" />
    <path d="M16.8 4.2l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6z" />
  </svg>
);

export const PlugIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M9 7V3M15 7V3M9 21v-4M15 21v-4" />
    <rect x="6" y="7" width="12" height="10" rx="2" />
  </svg>
);
export const MemoryIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M12 4a4 4 0 0 0-4 4 3.5 3.5 0 0 0-1 6.8V17a3 3 0 0 0 5 2.2A3 3 0 0 0 17 17v-2.2A3.5 3.5 0 0 0 16 8a4 4 0 0 0-4-4z" />
  </svg>
);
/** 归档：一个带盖子的收纳盒——比「文件夹」更能表达「收起来但还在」。 */
export const ArchiveIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="3" y="4" width="18" height="4" rx="1" />
    <path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8" />
    <path d="M10 12h4" />
  </svg>
);
/** 自动化：时钟外圈 + 指针与顶部发条，表达「按时间自动发生」。 */
export const AutomationIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12.5" r="7.5" />
    <path d="M12 8.5v4.2l2.8 1.6" />
    <path d="M12 5V3M9.5 3h5" />
  </svg>
);
/** 工作流：三个节点用线接起来——把要做的事一步步串起来。 */
export const WorkflowIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="3" y="3" width="7" height="5.5" rx="1.2" />
    <rect x="3" y="15.5" width="7" height="5.5" rx="1.2" />
    <rect x="14" y="9.2" width="7" height="5.5" rx="1.2" />
    <path d="M10 6h2.6a1.4 1.4 0 0 1 1.4 1.4V12" />
    <path d="M10 18.2h2.6a1.4 1.4 0 0 0 1.4-1.4V14" />
  </svg>
);
/** 幕僚：肩上的参谋——人形 + 一只小钟，表达「替你盯着」。 */
export const StaffIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="9.5" cy="7.5" r="3" />
    <path d="M4 20v-1.3a5 5 0 0 1 5-5h1" />
    <circle cx="17.5" cy="17" r="3.2" />
    <path d="M17.5 15.4V17l1 .7" />
  </svg>
);
/** 信息中枢：本地归档库（三层圆盘）+ 一个小节点，区别于「归档」的收纳盒。 */
export const InfoHubIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <ellipse cx="10" cy="6" rx="6" ry="2.5" />
    <path d="M4 6v5c0 1.4 2.7 2.5 6 2.5s6-1.1 6-2.5V6" />
    <path d="M4 11v5c0 1.4 2.7 2.5 6 2.5" />
    <circle cx="18" cy="17" r="2.5" />
    <path d="M16 15.5 12.5 13" />
  </svg>
);
/** 模型路由：三个入口汇到一个节点再分出去——候选链与选路（magpie 语义）。 */
export const ModelIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="4" y="4" width="16" height="16" rx="3" />
    <path d="M9 9h6v6H9z" />
    <path d="M9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2" />
  </svg>
);

export const RouteIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M4 6h4.5a3 3 0 0 1 3 3v6a3 3 0 0 0 3 3H20" />
    <path d="M4 18h4.5a3 3 0 0 0 3-3" />
    <path d="M4 12h7" />
    <path d="m17 15 3 3-3 3" />
    <circle cx="4" cy="6" r="1.4" />
    <circle cx="4" cy="12" r="1.4" />
    <circle cx="4" cy="18" r="1.4" />
  </svg>
);
export const GearIcon = (p: SVGProps<SVGSVGElement>) => (  <svg {...base(p)}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 0 0-2-1.2L14.2 3h-4l-.4 2.7a7 7 0 0 0-2 1.2l-2.3-1-2 3.4 2 1.5A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-1a7 7 0 0 0 2 1.2l.4 2.7h4l.4-2.7a7 7 0 0 0 2-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z" />
  </svg>
);
export const FileIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M6 3h8l4 4v14H6z" />
    <path d="M14 3v4h4" />
  </svg>
);
export const FolderIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  </svg>
);

/** 新建工作区：单个 folder-plus 图标（替代 Folder+Plus 硬叠加的补丁观感，UPG-CHAT-BADGE-010）。 */
export const FolderPlusIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v2" />
    <path d="M3 7v11a2 2 0 0 0 2 2h8" />
    <path d="M17 14v6M14 17h6" />
  </svg>
);
/** 打开所在文件夹：folder 翻盖 + 一条指向外面的箭头（工具行「定位」用，UPG-CHAT-BUTTON-011）。 */
export const FolderOpenIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M3 8a2 2 0 0 1 2-2h3.4l2 2H18a2 2 0 0 1 2 2" />
    <path d="M3 8v9a2 2 0 0 0 2 2h11.2a2 2 0 0 0 1.9-1.4L21 11H7.6a2 2 0 0 0-1.9 1.4L4 18" />
  </svg>
);
export const SearchIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="10.5" cy="10.5" r="6" />
    <path d="M15 15l4 4" />
  </svg>
);

export const ChevronIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M9 6l6 6-6 6" />
  </svg>
);

/** 关闭：两条细线交叉。替代文本字形「× / ✕」（字号与线条随 currentColor 一致）。 */
/** 更多操作：三个实心点。用图形而不是「⋯」字符——字符在不同字体里基线高低不一。 */
/** 侧栏开合：面板左侧一条竖线 + 右侧内容区（Lucide panel-left 观感）。 */
export const PanelLeftIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <path d="M9 4v16" />
  </svg>
);

export const MoreIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
    <circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
  </svg>
);
export const XIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M6 6l12 12M18 6L6 18" />
  </svg>
);
export const UserIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="12" cy="8" r="4" />
    <path d="M4 20c0-3.3 3.6-6 8-6s8 2.7 8 6" />
  </svg>
);
export const MenuIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M4 7h16M4 12h16M4 17h16" />
  </svg>
);
export const SmileIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="9" />
    <path d="M8.5 14.5c1 1.2 2.2 1.8 3.5 1.8s2.5-.6 3.5-1.8" />
    <path d="M9 9.5h.01M15 9.5h.01" />
  </svg>
);
export const ImageIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
    <circle cx="9" cy="10" r="1.5" />
    <path d="M4 17l4.5-4.5 3 3L15 12l5 5" />
  </svg>
);
export const MicIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="9.5" y="3" width="5" height="11" rx="2.5" />
    <path d="M6 11.5a6 6 0 0 0 12 0M12 17.5V21" />
  </svg>
);
export const EyeIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);
export const PlusIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M12 5v14M5 12h14" />
  </svg>
);
export const TrashIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M4 7h16" />
    <path d="M6.5 7l1 13h9l1-13" />
    <path d="M9.5 7V4.5h5V7" />
    <path d="M10.5 10.5v6M13.5 10.5v6" />
  </svg>
);
export const CopyIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="9" y="9" width="11" height="11" rx="2.5" />
    <path d="M15 6.5V5.5A2.5 2.5 0 0 0 12.5 3H5.5A2.5 2.5 0 0 0 3 5.5v7A2.5 2.5 0 0 0 5.5 15h1" />
  </svg>
);
export const DownloadIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M12 4v10.5" />
    <path d="M8 11l4 3.5 4-3.5" />
    <path d="M5 19.5h14" />
  </svg>
);
export const PhoneIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
  </svg>
);
export const PhoneOffIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72" />
    <path d="M16.72 10.58a16 16 0 0 0-1.8-2.28M12.02 8.14A12.84 12.84 0 0 1 13.5 6.5a2 2 0 0 1 2 1.72" />
    <path d="M2 2l20 20" />
  </svg>
);
export const MicOffIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V5a3 3 0 0 0-5.94-.6" />
    <path d="M5 10a7 7 0 0 0 11.9 4.9M19 10a7 7 0 0 1-.11 1.23" />
    <path d="M12 19v3" />
    <path d="M2 2l20 20" />
  </svg>
);
export const VolumeIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M11 5 6 9H2v6h4l5 4z" />
    <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
    <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
  </svg>
);

/** 技能：层叠方块 + 星点，区别于记忆（层）与接口（插头）。 */
export const SkillsIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M4 8.5 10.5 5 17 8.5v7L10.5 19 4 15.5z" />
    <path d="M10.5 12v7" />
    <path d="M4 8.5 10.5 12 17 8.5" />
  </svg>
);

/** 插件区：打开的包裹箱——一个可整包装入/取出的能力包。 */
export const PackageIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M21 8.5 12 4 3 8.5v7L12 20l9-4.5z" />
    <path d="M3 8.5 12 13l9-4.5" />
    <path d="M12 13v7" />
    <path d="M7.5 6.2l4.5 2.3 4.5-2.3" />
  </svg>
);

/** 任务区：带勾选的清单——表达「一串待执行/已执行的事」，区别于聊天气泡。 */
export const TaskIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="5" y="4" width="14" height="17" rx="2" />
    <path d="M9 4.5V3h6v1.5" />
    <path d="m8.5 10 1.5 1.5 2.5-2.5" />
    <path d="M14.5 11h3M8.5 16h9" />
  </svg>
);

/** 用量：三根递增的柱子——表达「用了多少 / 在团队里排第几」。 */
export const ChartIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M4 20h16" />
    <path d="M7 20v-6" />
    <path d="M12 20V8" />
    <path d="M17 20v-9" />
  </svg>
);

/** 视频通话：摄像机轮廓 + 取景框。 */
export const VideoIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="3" y="7" width="12" height="10" rx="2.5" />
    <path d="M15 11l5-3v8l-5-3z" />
  </svg>
);

/** 多选：方框内一个勾——区别于「任务清单」，这里只表达「挑出若干条」。 */
export const SelectIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="4" y="4" width="16" height="16" rx="3" />
    <path d="m8.5 12 2.5 2.5 5-5" />
  </svg>
);

/** 计划清单：三行带勾的清单（PlanReadyBar 用，替代裸 Unicode ◉，UPG-CHAT-BADGE-014）。 */
export const ListChecksIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="m3.5 7 1.5 1.5L7.5 6M3.5 13l1.5 1.5L7.5 12M3.5 19l1.5 1.5L7.5 18" />
    <path d="M10.5 7h10M10.5 13h10M10.5 19h10" />
  </svg>
);

/** 铃铛：免打扰开关。 */
export const BellIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M18 8a6 6 0 1 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
    <path d="M10.3 21a2 2 0 0 0 3.4 0" />
  </svg>
);

/** 免打扰（铃铛加斜线）。 */
export const BellOffIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M18 8a6 6 0 0 0-9.3-5" />
    <path d="M6.3 6.3A6 6 0 0 0 6 8c0 7-3 7-3 9h12" />
    <path d="M10.3 21a2 2 0 0 0 3.4 0" />
    <path d="M3 3l18 18" />
  </svg>
);

/** 置顶。 */
export const PinIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M9 4h6l-1 6 3 3H7l3-3-1-6z" />
    <path d="M12 13v7" />
  </svg>
);

/** 会话中心：列表。 */
export const SessionsIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M4 6h16" />
    <path d="M4 12h16" />
    <path d="M4 18h10" />
  </svg>
);

/** 知识库：摊开的书（vault 导航入口用）。 */
export const BookIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M12 6.5C10.5 5 8.5 4.5 4 5v14c4.5-.5 6.5 0 8 1.5" />
    <path d="M12 6.5C13.5 5 15.5 4.5 20 5v14c-4.5-.5-6.5 0-8 1.5" />
  </svg>
);

/** 通过 / 正常：对勾。 */
export const CheckIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </svg>
);

/** 提醒 / 异常：三角感叹号。 */
export const AlertIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M12 4.5 21 20H3L12 4.5z" />
    <path d="M12 10v4.5M12 17.5h.01" />
  </svg>
);

/** 走向 / 备用链：右箭头（替代裸文本 "→"，1.5px 描边配 13px 行高）。 */
export const ArrowRightIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M4 12h15M13 6l6 6-6 6" />
  </svg>
);

/** 发送：竖直向上的箭头（替代输入区里那段内联 `<svg>` 一次性图形）。 */
export const ArrowUpIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M12 19V5M6 11l6-6 6 6" />
  </svg>
);
/** 停止：圆角实心方块（替代 CSS 拼出来的方点，避免和图标基线错位）。 */
export const StopSquareIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="7" y="7" width="10" height="10" rx="2.5" fill="currentColor" stroke="none" />
  </svg>
);

/** 被谁使用：折行箭头（替代裸文本 "←"）。 */
export const CornerDownRightIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M5 5v7a3 3 0 0 0 3 3h10M14 11l4 4-4 4" />
  </svg>
);

/** 签名 / 权限：盾牌。 */
export const ShieldIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M12 3.5 19 6v6c0 4.4-3 7.5-7 8.5-4-1-7-4.1-7-8.5V6l7-2.5z" />
    <path d="M9 12l2 2 4-4" />
  </svg>
);

/** 能力中枢：四角星。 */
export const SparkIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M12 3.5l1.8 5.2L19 10.5l-5.2 1.8L12 17.5l-1.8-5.2L5 10.5l5.2-1.8L12 3.5z" />
    <path d="M18.5 16.5l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7.7-2z" />
  </svg>
);

/** 缩小：减号。 */
export const MinusIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M5 12h14" />
  </svg>
);

/** 刷新 / 重试：顺时针回转箭头。 */
export const RefreshIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M20 11a8 8 0 1 0-2.3 6.3" />
    <path d="M20 5v6h-6" />
  </svg>
);

/** 日历（团队日程/看板空态用）：线框 + 两根挂钉。 */
export const CalendarIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="3.5" y="5" width="17" height="15.5" rx="2.5" />
    <path d="M3.5 9.5h17M8 3.5v3M16 3.5v3" />
  </svg>
);

/** 暂停（实时链路循环控制）：两根竖条。 */
export const PauseIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M9 5v14M15 5v14" />
  </svg>
);

/** 继续（实时链路循环控制）：向右三角。 */
export const PlayIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <path d="M8 5.5v13l10-6.5z" />
  </svg>
);

export const KeyboardIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <rect x="2.5" y="6" width="19" height="12" rx="2" />
    <path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M6.5 13h.01M17 13h.01M9 13.5h6" />
  </svg>
);

export const HelpIcon = (p: SVGProps<SVGSVGElement>) => (
  <svg {...base(p)}>
    <circle cx="12" cy="12" r="9" />
    <path d="M9.6 9.2a2.5 2.5 0 1 1 3.3 2.4c-.6.2-.9.8-.9 1.4v.5" />
    <path d="M12 16.6h.01" />
  </svg>
);
