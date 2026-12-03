// 本文件由 `node scripts/build-changelog.mjs` 从 CHANGELOG.md + docs/RELEASE-NOTES.md 生成，请勿手改。
// 只含首屏摘要；完整历史在 generated/changelog.ts / generated/releaseNotes.ts（按需加载）。

export interface UserUpdateSummary {
  version: string;
  date: string;
  title: string;
}

/** CHANGELOG 的最新版本号（构建期快照，等于当前应用版本）。 */
export const CURRENT_CHANGELOG_VERSION: string = "d.422.4.219.15";

/** 最近 20 个版本的用户视角摘要（用户版说明标题优先，不含 bullets/paragraphs）。 */
export const LATEST_USER_UPDATES: UserUpdateSummary[] = [
  {
    "version": "d.422.4.219.15",
    "date": "2026-12-03",
    "title": "团队约时间、云端知识库与课表作息"
  },
  {
    "version": "d.420.4.219.15",
    "date": "2026-12-02",
    "title": "开屏、截屏与主界面整理"
  },
  {
    "version": "d.420.4.218.15",
    "date": "2026-12-02",
    "title": "开屏改为前 5 秒并启用原声"
  },
  {
    "version": "d.420.4.217.15",
    "date": "2026-12-02",
    "title": "开屏视频内外底色融合"
  },
  {
    "version": "d.420.4.216.15",
    "date": "2026-12-02",
    "title": "开屏画面缩至原生分辨率"
  },
  {
    "version": "d.420.4.215.15",
    "date": "2026-12-02",
    "title": "新 10 秒琵琶开屏动画"
  },
  {
    "version": "d.419.4.215.15",
    "date": "2026-12-02",
    "title": "灵动岛截屏稳定性修复"
  },
  {
    "version": "d.419.4.214.15",
    "date": "2026-11-29",
    "title": "更轻、更快的整理版"
  },
  {
    "version": "d.419.4.213.15",
    "date": "2026-11-29",
    "title": "更轻的 API 接入与更顺手的画桌"
  },
  {
    "version": "d.419.4.212.15",
    "date": "2026-11-29",
    "title": "文件更清晰，拖拽更顺手"
  },
  {
    "version": "d.419.4.211.15",
    "date": "2026-11-29",
    "title": "PPT 完整画面预览"
  },
  {
    "version": "d.419.4.210.15",
    "date": "2026-11-29",
    "title": "文件袋、PDF 与交互动效升级"
  },
  {
    "version": "d.419.4.209.15",
    "date": "2026-11-29",
    "title": "开屏动画更清晰"
  },
  {
    "version": "d.419.4.208.15",
    "date": "2026-11-29",
    "title": "三列任务抽屉、团队管理者与 Office 预览"
  },
  {
    "version": "d.419.4.207.15",
    "date": "2026-11-28",
    "title": "待办浮窗与文件拖入"
  },
  {
    "version": "d.419.4.206.15",
    "date": "2026-11-28",
    "title": "任务抽屉、资料预览与媒体卡"
  },
  {
    "version": "d.419.4.205.15",
    "date": "2026-11-28",
    "title": "待办色点、可缩放照片"
  },
  {
    "version": "d.418.4.202.15",
    "date": "2026-11-28",
    "title": "胶囊更顺手，便签真的能贴上去"
  },
  {
    "version": "d.418.4.201.15",
    "date": "2026-11-28",
    "title": "文档和入口更清楚了"
  },
  {
    "version": "d.418.4.200.15",
    "date": "2026-11-26",
    "title": "登录变成一次插线入桌"
  }
];
