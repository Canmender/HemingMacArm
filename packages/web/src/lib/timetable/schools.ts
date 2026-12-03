/**
 * 高校教务系统导航目录与自定义学校配置。
 */

export type EduSystemEngine = "zhengfang" | "qiangzhi" | "shuwei" | "urp" | "qingguo" | "custom";

export interface SchoolPreset {
  id: string;
  name: string;
  shortName: string;
  city: string;
  engine: EduSystemEngine;
  url: string;
  tip?: string;
  featured?: boolean;
  altUrls?: Array<{ label: string; url: string }>;
  sectionTimes?: Record<number, [string, string]>;
  bigSectionMap?: Record<number, [number, number]>;
}

/** 武汉轻工大学官方 11 节作息表（上午 1-4 节 / 下午 14:00 第 5-8 节 / 晚上 18:15 第 9-11 节）。 */
export const WHPU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["10:10", "10:55"],
  4: ["11:05", "11:50"],
  5: ["14:00", "14:45"],
  6: ["14:55", "15:40"],
  7: ["16:00", "16:45"],
  8: ["16:55", "17:40"],
  9: ["18:15", "19:00"],
  10: ["19:10", "19:55"],
  11: ["20:05", "20:50"],
};

/** 哈尔滨工程大学官方 13 节作息表（上午 1-5 节 / 下午 13:30 第 6-10 节 / 晚上 18:30 第 11-13 节）。 */
export const HEU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:50", "09:35"],
  3: ["09:55", "10:40"],
  4: ["10:45", "11:30"],
  5: ["11:35", "12:20"],
  6: ["13:30", "14:15"],
  7: ["14:20", "15:05"],
  8: ["15:25", "16:10"],
  9: ["16:15", "17:00"],
  10: ["17:05", "17:50"],
  11: ["18:30", "19:15"],
  12: ["19:20", "20:05"],
  13: ["20:10", "20:55"],
};

export const HEU_BIG_SECTION_MAP: Record<number, [number, number]> = {
  1: [1, 2],
  2: [3, 4],
  3: [6, 7],
  4: [8, 9],
  5: [11, 12],
};

/** 浙江大学官方 13 节作息表（45 分钟/节，5 分钟小课间，下午 13:25，晚上 18:50）。 */
export const ZJU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:50", "09:35"],
  3: ["10:00", "10:45"],
  4: ["10:50", "11:35"],
  5: ["11:40", "12:25"],
  6: ["13:25", "14:10"],
  7: ["14:15", "15:00"],
  8: ["15:05", "15:50"],
  9: ["16:15", "17:00"],
  10: ["17:05", "17:50"],
  11: ["18:50", "19:35"],
  12: ["19:40", "20:25"],
  13: ["20:30", "21:15"],
};

/** 复旦大学官方 14 节作息表（45 分钟/节，10 分钟小课间，下午 13:30，晚上 18:30）。 */
export const FUDAN_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["09:55", "10:40"],
  4: ["10:50", "11:35"],
  5: ["11:45", "12:30"],
  6: ["13:30", "14:15"],
  7: ["14:25", "15:10"],
  8: ["15:25", "16:10"],
  9: ["16:20", "17:05"],
  10: ["17:15", "18:00"],
  11: ["18:30", "19:15"],
  12: ["19:25", "20:10"],
  13: ["20:20", "21:05"],
  14: ["21:15", "22:00"],
};

/** 上海交通大学官方 12 节作息表（45 分钟/节，10 分钟小课间，含第 5-6 节午间课 12:00 起）。 */
export const SJTU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["10:00", "10:45"],
  4: ["10:55", "11:40"],
  5: ["12:00", "12:45"],
  6: ["12:55", "13:40"],
  7: ["14:00", "14:45"],
  8: ["14:55", "15:40"],
  9: ["16:00", "16:45"],
  10: ["16:55", "17:40"],
  11: ["18:00", "18:45"],
  12: ["18:55", "19:40"],
};

/** 南京大学官方 11 节作息表（50 分钟/节，10 分钟小课间，晚上 18:30）。 */
export const NJU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:50"],
  2: ["09:00", "09:50"],
  3: ["10:10", "11:00"],
  4: ["11:10", "12:00"],
  5: ["14:00", "14:50"],
  6: ["15:00", "15:50"],
  7: ["16:10", "17:00"],
  8: ["17:10", "18:00"],
  9: ["18:30", "19:20"],
  10: ["19:30", "20:20"],
  11: ["20:30", "21:20"],
};

/** 东南大学官方 13 节作息表（45 分钟/节，5 分钟小课间，上午 5 节，晚上 19:00）。 */
export const SEU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:50", "09:35"],
  3: ["09:50", "10:35"],
  4: ["10:40", "11:25"],
  5: ["11:30", "12:15"],
  6: ["14:00", "14:45"],
  7: ["14:50", "15:35"],
  8: ["15:50", "16:35"],
  9: ["16:40", "17:25"],
  10: ["17:30", "18:15"],
  11: ["19:00", "19:45"],
  12: ["19:50", "20:35"],
  13: ["20:40", "21:25"],
};

/** 中国科学技术大学官方 13 节作息表（07:50 早起，45 分钟/节，5 分钟小课间，20 分钟大课间）。 */
export const USTC_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["07:50", "08:35"],
  2: ["08:40", "09:25"],
  3: ["09:45", "10:30"],
  4: ["10:35", "11:20"],
  5: ["11:25", "12:10"],
  6: ["14:00", "14:45"],
  7: ["14:50", "15:35"],
  8: ["15:55", "16:40"],
  9: ["16:45", "17:30"],
  10: ["17:35", "18:20"],
  11: ["19:30", "20:15"],
  12: ["20:20", "21:05"],
  13: ["21:10", "21:55"],
};

/** 哈尔滨工业大学（本部）官方 12 节作息表（50 分钟/节，5 分钟小课间，下午 13:45）。 */
export const HIT_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:50"],
  2: ["08:55", "09:45"],
  3: ["10:00", "10:50"],
  4: ["10:55", "11:45"],
  5: ["13:45", "14:35"],
  6: ["14:40", "15:30"],
  7: ["15:45", "16:35"],
  8: ["16:40", "17:30"],
  9: ["18:30", "19:20"],
  10: ["19:25", "20:15"],
  11: ["20:30", "21:20"],
  12: ["21:25", "22:15"],
};

/** 华东师范大学官方 14 节作息表（45 分钟/节，5 分钟小课间，下午 13:00，晚上 18:00）。 */
export const ECNU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:50", "09:35"],
  3: ["09:50", "10:35"],
  4: ["10:40", "11:25"],
  5: ["11:30", "12:15"],
  6: ["13:00", "13:45"],
  7: ["13:50", "14:35"],
  8: ["14:50", "15:35"],
  9: ["15:40", "16:25"],
  10: ["16:30", "17:15"],
  11: ["18:00", "18:45"],
  12: ["18:50", "19:35"],
  13: ["19:40", "20:25"],
  14: ["20:30", "21:15"],
};

/** 北京理工大学官方 12 节作息表（45 分钟/节，5 分钟小课间，下午 13:30，晚上 18:00）。 */
export const BIT_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:50", "09:35"],
  3: ["09:55", "10:40"],
  4: ["10:45", "11:30"],
  5: ["13:30", "14:15"],
  6: ["14:20", "15:05"],
  7: ["15:25", "16:10"],
  8: ["16:15", "17:00"],
  9: ["18:00", "18:45"],
  10: ["18:50", "19:35"],
  11: ["19:55", "20:40"],
  12: ["20:45", "21:30"],
};

/** 北京师范大学官方 12 节作息表（45 分钟/节，10 分钟小课间，下午 13:30，晚上 18:00）。 */
export const BNU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["10:00", "10:45"],
  4: ["10:55", "11:40"],
  5: ["13:30", "14:15"],
  6: ["14:25", "15:10"],
  7: ["15:30", "16:15"],
  8: ["16:25", "17:10"],
  9: ["18:00", "18:45"],
  10: ["18:55", "19:40"],
  11: ["19:50", "20:35"],
  12: ["20:45", "21:30"],
};

/** 武汉大学官方 13 节作息表（45 分钟/节，5 分钟小课间，下午 14:05 起）。 */
export const WHU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:50", "09:35"],
  3: ["09:50", "10:35"],
  4: ["10:40", "11:25"],
  5: ["11:30", "12:15"],
  6: ["14:05", "14:50"],
  7: ["14:55", "15:40"],
  8: ["15:45", "16:30"],
  9: ["16:40", "17:25"],
  10: ["17:30", "18:15"],
  11: ["18:30", "19:15"],
  12: ["19:20", "20:05"],
  13: ["20:10", "20:55"],
};

/** 华中科技大学官方 12 节作息表（上午 10 分钟课间+30 分钟大课间，下午/晚上 5 分钟小课间）。 */
export const HUST_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["10:10", "10:55"],
  4: ["11:05", "11:50"],
  5: ["14:00", "14:45"],
  6: ["14:50", "15:35"],
  7: ["15:55", "16:40"],
  8: ["16:45", "17:30"],
  9: ["18:30", "19:15"],
  10: ["19:20", "20:05"],
  11: ["20:15", "21:00"],
  12: ["21:05", "21:50"],
};

/** 中山大学官方 15 节作息表（45 分钟/节，统一 10 分钟课间，含第 5-6 节午间段）。 */
export const SYSU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["09:50", "10:35"],
  4: ["10:45", "11:30"],
  5: ["11:40", "12:25"],
  6: ["12:35", "13:20"],
  7: ["13:30", "14:15"],
  8: ["14:25", "15:10"],
  9: ["15:20", "16:05"],
  10: ["16:15", "17:00"],
  11: ["17:10", "17:55"],
  12: ["18:05", "18:50"],
  13: ["19:00", "19:45"],
  14: ["19:55", "20:40"],
  15: ["20:50", "21:35"],
};

/** 四川大学（望江/华西）官方 12 节作息表（45 分钟/节，10 分钟小课间）。 */
export const SCU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["10:00", "10:45"],
  4: ["10:55", "11:40"],
  5: ["14:00", "14:45"],
  6: ["14:55", "15:40"],
  7: ["15:50", "16:35"],
  8: ["16:55", "17:40"],
  9: ["17:50", "18:35"],
  10: ["19:30", "20:15"],
  11: ["20:25", "21:10"],
  12: ["21:20", "22:05"],
};

/** 电子科技大学官方 11 节作息表（08:30 上午首节，45 分钟/节，5 分钟小课间，下午 14:30，晚上 19:30）。 */
export const UESTC_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:30", "09:15"],
  2: ["09:20", "10:05"],
  3: ["10:20", "11:05"],
  4: ["11:10", "11:55"],
  5: ["14:30", "15:15"],
  6: ["15:20", "16:05"],
  7: ["16:20", "17:05"],
  8: ["17:10", "17:55"],
  9: ["19:30", "20:15"],
  10: ["20:20", "21:05"],
  11: ["21:10", "21:55"],
};

/** 南开大学官方 14 节作息表（45 分钟/节，10 分钟小课间，含第 5-6 节午间段）。 */
export const NANKAI_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["10:00", "10:45"],
  4: ["10:55", "11:40"],
  5: ["12:00", "12:45"],
  6: ["12:55", "13:40"],
  7: ["14:00", "14:45"],
  8: ["14:55", "15:40"],
  9: ["16:00", "16:45"],
  10: ["16:55", "17:40"],
  11: ["18:30", "19:15"],
  12: ["19:25", "20:10"],
  13: ["20:20", "21:05"],
  14: ["21:15", "22:00"],
};

/** 厦门大学官方 11 节作息表（45 分钟/节，10 分钟小课间，30 分钟大课间，下午 14:30，晚上 19:10）。 */
export const XMU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["10:10", "10:55"],
  4: ["11:05", "11:50"],
  5: ["14:30", "15:15"],
  6: ["15:25", "16:10"],
  7: ["16:40", "17:25"],
  8: ["17:35", "18:20"],
  9: ["19:10", "19:55"],
  10: ["20:05", "20:50"],
  11: ["21:00", "21:45"],
};

/** 吉林大学官方 11 节作息表（45 分钟/节，10 分钟小课间，下午 13:30，晚上 18:30）。 */
export const JLU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["10:00", "10:45"],
  4: ["10:55", "11:40"],
  5: ["13:30", "14:15"],
  6: ["14:25", "15:10"],
  7: ["15:30", "16:15"],
  8: ["16:25", "17:10"],
  9: ["18:30", "19:15"],
  10: ["19:25", "20:10"],
  11: ["20:20", "21:05"],
};

/** 中南大学官方 10 节作息表（45 分钟/节，10 分钟小课间，晚上 19:00）。 */
export const CSU_SECTION_TIMES: Record<number, [string, string]> = {
  1: ["08:00", "08:45"],
  2: ["08:55", "09:40"],
  3: ["10:00", "10:45"],
  4: ["10:55", "11:40"],
  5: ["14:00", "14:45"],
  6: ["14:55", "15:40"],
  7: ["16:00", "16:45"],
  8: ["16:55", "17:40"],
  9: ["19:00", "19:45"],
  10: ["19:55", "20:40"],
};

export const ENGINE_LABELS: Record<EduSystemEngine, string> = {
  zhengfang: "正方教务",
  qiangzhi: "强智教务",
  shuwei: "树维 / 金智",
  urp: "URP 教务",
  qingguo: "青果教务",
  custom: "通用 / 自研",
};

export const BUILTIN_SCHOOL_PRESETS: SchoolPreset[] = [
  {
    id: "whpu",
    name: "武汉轻工大学",
    shortName: "武轻工",
    city: "武汉",
    engine: "zhengfang",
    url: "https://jwglxt.whpu.edu.cn/xtgl/login_slogin.html",
    featured: true,
    sectionTimes: WHPU_SECTION_TIMES,
    altUrls: [
      { label: "正方教务(HTTPS)", url: "https://jwglxt.whpu.edu.cn/xtgl/login_slogin.html" },
      { label: "正方入口(HTTP)", url: "http://jwglxt.whpu.edu.cn/" },
      { label: "教务处官网", url: "http://jwc.whpu.edu.cn" },
    ],
    tip: "新版正方教务：登录后进入个人课表查询页点击顶部「✦ 识别当前页面课表」；已内置武轻工 11 节作息（08:00-11:50 / 14:00-17:40 / 18:15-20:50）。",
  },
  {
    id: "hrbeu",
    name: "哈尔滨工程大学",
    shortName: "哈工程",
    city: "哈尔滨",
    engine: "custom",
    url: "http://jwgl.hrbeu.edu.cn/",
    featured: true,
    sectionTimes: HEU_SECTION_TIMES,
    bigSectionMap: HEU_BIG_SECTION_MAP,
    altUrls: [
      { label: "本科教务(直连)", url: "http://jwgl.hrbeu.edu.cn/" },
      { label: "本科生院入口", url: "https://ugs.hrbeu.edu.cn/" },
      { label: "统一身份认证", url: "https://cas.hrbeu.edu.cn/cas/login" },
      { label: "研究生系统", url: "https://yjs.hrbeu.edu.cn/" },
    ],
    tip: "校外访问需先连学校 VPN；支持大节/小节混排，已内置哈工程 13 节官方作息（午间第 5 节、下午 13:30 第 6-7 节、晚上 18:30 第 11-12 节）。",
  },
  { id: "tsinghua", name: "清华大学", shortName: "清华", city: "北京", engine: "custom", url: "https://zhjw.cic.tsinghua.edu.cn", tip: "登录后进入「我的课表 / 学期课表」" },
  { id: "pku", name: "北京大学", shortName: "北大", city: "北京", engine: "custom", url: "https://elective.pku.edu.cn", tip: "也可输入 portal.pku.edu.cn 门户进入课表" },
  { id: "ruc", name: "中国人民大学", shortName: "人大", city: "北京", engine: "custom", url: "https://jw.ruc.edu.cn" },
  { id: "buaa", name: "北京航空航天大学", shortName: "北航", city: "北京", engine: "zhengfang", url: "https://byxk.buaa.edu.cn" },
  { id: "bit", name: "北京理工大学", shortName: "北理工", city: "北京", engine: "qiangzhi", url: "https://jwms.bit.edu.cn", sectionTimes: BIT_SECTION_TIMES, tip: "已内置北理工 12 节作息（45 分钟/节，5 分钟课间，下午 13:30）" },
  { id: "bnu", name: "北京师范大学", shortName: "北师大", city: "北京", engine: "qingguo", url: "https://zyfw.bnu.edu.cn", sectionTimes: BNU_SECTION_TIMES, tip: "已内置北师大 12 节作息（45 分钟/节，10 分钟课间，下午 13:30）" },
  { id: "zju", name: "浙江大学", shortName: "浙大", city: "杭州", engine: "zhengfang", url: "https://zdbk.zju.edu.cn", sectionTimes: ZJU_SECTION_TIMES, tip: "统一身份认证后点「课表查询」；已内置浙大 13 节作息（5 分钟课间，下午 13:25）" },
  { id: "fudan", name: "复旦大学", shortName: "复旦", city: "上海", engine: "shuwei", url: "https://jwfw.fudan.edu.cn", sectionTimes: FUDAN_SECTION_TIMES, tip: "已内置复旦 14 节作息（45 分钟/节，10 分钟课间，下午 13:30）" },
  { id: "sjtu", name: "上海交通大学", shortName: "上交", city: "上海", engine: "custom", url: "https://i.sjtu.edu.cn", sectionTimes: SJTU_SECTION_TIMES, tip: "登录后进教学信息服务网 → 我的课表；已内置上交作息（含午间第 5-6 节）" },
  { id: "tongji", name: "同济大学", shortName: "同济", city: "上海", engine: "custom", url: "https://1.tongji.edu.cn" },
  { id: "ecnu", name: "华东师范大学", shortName: "华师大", city: "上海", engine: "shuwei", url: "https://jw.ecnu.edu.cn", sectionTimes: ECNU_SECTION_TIMES, tip: "已内置华师大 14 节作息（5 分钟课间，下午 13:00，晚上 18:00）" },
  { id: "nju", name: "南京大学", shortName: "南大", city: "南京", engine: "shuwei", url: "https://jw.nju.edu.cn", sectionTimes: NJU_SECTION_TIMES, tip: "已内置南大 11 节作息（50 分钟/节，10 分钟课间，晚上 18:30）" },
  { id: "seu", name: "东南大学", shortName: "东南", city: "南京", engine: "shuwei", url: "https://ehall.seu.edu.cn", sectionTimes: SEU_SECTION_TIMES, tip: "已内置东南 13 节作息（45 分钟/节，5 分钟课间，上午 5 节）" },
  { id: "njust", name: "南京理工大学", shortName: "南理工", city: "南京", engine: "qiangzhi", url: "https://bkjw.njust.edu.cn" },
  { id: "ustc", name: "中国科学技术大学", shortName: "中科大", city: "合肥", engine: "shuwei", url: "https://jw.ustc.edu.cn", sectionTimes: USTC_SECTION_TIMES, tip: "已内置中科大 13 节作息（07:50 早起，45 分钟/节，5 分钟课间）" },
  { id: "whu", name: "武汉大学", shortName: "武大", city: "武汉", engine: "zhengfang", url: "https://jwgl.whu.edu.cn", sectionTimes: WHU_SECTION_TIMES, tip: "已内置武大 13 节作息（5 分钟课间，下午 14:05，晚上 18:30）" },
  { id: "hust", name: "华中科技大学", shortName: "华科", city: "武汉", engine: "custom", url: "https://hub.hust.edu.cn", sectionTimes: HUST_SECTION_TIMES, tip: "登录 HUB 系统后打开课表查询页；已内置华科 12 节作息（上午 10 分课间/下午 5 分）" },
  { id: "sysu", name: "中山大学", shortName: "中大", city: "广州", engine: "custom", url: "https://jwxt.sysu.edu.cn", sectionTimes: SYSU_SECTION_TIMES, tip: "已内置中大 15 节作息（45 分钟/节，10 分钟课间）" },
  { id: "scut", name: "华南理工大学", shortName: "华工", city: "广州", engine: "zhengfang", url: "https://xsjw2018.jw.scut.edu.cn" },
  { id: "scu", name: "四川大学", shortName: "川大", city: "成都", engine: "urp", url: "https://zhjw.scu.edu.cn", sectionTimes: SCU_SECTION_TIMES, tip: "已内置川大望江/华西 12 节作息（45 分钟/节，10 分钟课间）" },
  { id: "uestc", name: "电子科技大学", shortName: "成电", city: "成都", engine: "shuwei", url: "https://eams.uestc.edu.cn", sectionTimes: UESTC_SECTION_TIMES, tip: "已内置成电 11 节作息（08:30 上午首节，5 分钟课间，下午 14:30）" },
  { id: "cqu", name: "重庆大学", shortName: "重大", city: "重庆", engine: "shuwei", url: "https://my.cqu.edu.cn" },
  { id: "xjtu", name: "西安交通大学", shortName: "西交", city: "西安", engine: "custom", url: "https://ehall.xjtu.edu.cn" },
  { id: "nwpu", name: "西北工业大学", shortName: "西工大", city: "西安", engine: "shuwei", url: "https://jwxt.nwpu.edu.cn" },
  { id: "hit", name: "哈尔滨工业大学", shortName: "哈工大", city: "哈尔滨", engine: "custom", url: "https://jwts.hit.edu.cn", sectionTimes: HIT_SECTION_TIMES, tip: "已内置哈工大本部 12 节作息（50 分钟/节，5 分钟课间，下午 13:45）" },
  { id: "tju", name: "天津大学", shortName: "天大", city: "天津", engine: "shuwei", url: "https://classes.tju.edu.cn" },
  { id: "nankai", name: "南开大学", shortName: "南开", city: "天津", engine: "shuwei", url: "https://eamis.nankai.edu.cn", sectionTimes: NANKAI_SECTION_TIMES, tip: "已内置南开 14 节作息（45 分钟/节，10 分钟课间，含午间 5-6 节）" },
  { id: "sdu", name: "山东大学", shortName: "山大", city: "济南", engine: "qiangzhi", url: "https://bkjws.sdu.edu.cn" },
  { id: "xmu", name: "厦门大学", shortName: "厦大", city: "厦门", engine: "shuwei", url: "https://jw.xmu.edu.cn", sectionTimes: XMU_SECTION_TIMES, tip: "已内置厦大 11 节作息（10 分钟课间，下午 14:30，晚上 19:10）" },
  { id: "jlu", name: "吉林大学", shortName: "吉大", city: "长春", engine: "custom", url: "https://iedu.jlu.edu.cn", sectionTimes: JLU_SECTION_TIMES, tip: "已内置吉大 11 节作息（10 分钟课间，下午 13:30，晚上 18:30）" },
  { id: "csu", name: "中南大学", shortName: "中南", city: "长沙", engine: "qiangzhi", url: "https://csujwc.its.csu.edu.cn", sectionTimes: CSU_SECTION_TIMES, tip: "已内置中南 10 节作息（45 分钟/节，10 分钟课间，晚上 19:00）" },
  { id: "dlut", name: "大连理工大学", shortName: "大工", city: "大连", engine: "shuwei", url: "https://jxgl.dlut.edu.cn" },
];

const CUSTOM_SCHOOLS_KEY = "heming.timetable.custom_schools.v1";
const SCHOOL_BELLS_KEY = "heming.timetable.school_bells.v1";

function sanitizeSectionTimesMap(raw: unknown): Record<number, [string, string]> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<number, [string, string]> = {};
  for (const [k, v] of Object.entries(raw)) {
    const sec = Number(k);
    if (!Number.isInteger(sec) || sec < 1 || sec > 20) continue;
    if (!Array.isArray(v) || v.length < 2) continue;
    const st = String(v[0] || "").trim();
    const ed = String(v[1] || "").trim();
    if (/^\d{2}:\d{2}$/.test(st) && /^\d{2}:\d{2}$/.test(ed)) {
      out[sec] = [st, ed];
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function loadSavedSchoolBells(): Record<string, Record<number, [string, string]>> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(SCHOOL_BELLS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, Record<number, [string, string]>> = {};
    for (const [id, val] of Object.entries(parsed)) {
      const cleaned = sanitizeSectionTimesMap(val);
      if (cleaned) out[id] = cleaned;
    }
    return out;
  } catch {
    return {};
  }
}

export function loadSavedSchoolBell(schoolId: string | undefined): Record<number, [string, string]> | null {
  if (!schoolId) return null;
  return loadSavedSchoolBells()[schoolId] ?? null;
}

export function saveSchoolBell(schoolId: string, sectionTimes: Record<number, [string, string]>): void {
  if (typeof window === "undefined" || !schoolId) return;
  const cleaned = sanitizeSectionTimesMap(sectionTimes);
  if (!cleaned) return;
  const all = loadSavedSchoolBells();
  all[schoolId] = cleaned;
  try {
    window.localStorage.setItem(SCHOOL_BELLS_KEY, JSON.stringify(all));
  } catch {
    /* 忽略存储异常 */
  }
}

export function clearSchoolBell(schoolId: string): void {
  if (typeof window === "undefined" || !schoolId) return;
  const all = loadSavedSchoolBells();
  if (!(schoolId in all)) return;
  delete all[schoolId];
  try {
    window.localStorage.setItem(SCHOOL_BELLS_KEY, JSON.stringify(all));
  } catch {
    /* 忽略存储异常 */
  }
}

export function loadCustomSchools(): SchoolPreset[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(CUSTOM_SCHOOLS_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw) as unknown[];
    return Array.isArray(list)
      ? list.filter(
          (item): item is SchoolPreset =>
            Boolean(item && typeof item === "object" && typeof (item as SchoolPreset).id === "string" && typeof (item as SchoolPreset).url === "string"),
        )
      : [];
  } catch {
    return [];
  }
}

export function saveCustomSchool(input: {
  name: string;
  url: string;
  engine?: EduSystemEngine;
  sectionTimes?: Record<number, [string, string]>;
}): SchoolPreset {
  const normalizedUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input.url.trim())
    ? input.url.trim()
    : `https://${input.url.trim()}`;
  const cleanedTimes = sanitizeSectionTimesMap(input.sectionTimes) ?? undefined;
  const entry: SchoolPreset = {
    id: `custom_${Date.now().toString(36)}`,
    name: input.name.trim() || new URL(normalizedUrl).hostname,
    shortName: (input.name.trim() || "自定义").slice(0, 6),
    city: "自定义",
    engine: input.engine ?? "custom",
    url: normalizedUrl,
    ...(cleanedTimes ? { sectionTimes: cleanedTimes } : {}),
    tip: cleanedTimes ? "自定义学校（已附带专属作息表）" : "自定义保存的学校教务网址",
  };
  if (typeof window !== "undefined") {
    const existing = loadCustomSchools().filter((s) => s.url !== entry.url);
    try {
      window.localStorage.setItem(CUSTOM_SCHOOLS_KEY, JSON.stringify([entry, ...existing].slice(0, 12)));
    } catch {
      /* 忽略存储异常 */
    }
  }
  return entry;
}

export function filterSchools(query: string, customSchools: readonly SchoolPreset[] = []): SchoolPreset[] {
  const all = [...customSchools, ...BUILTIN_SCHOOL_PRESETS];
  const q = query.trim().toLowerCase();
  if (!q) return all;
  return all.filter(
    (s) =>
      s.name.toLowerCase().includes(q) ||
      s.shortName.toLowerCase().includes(q) ||
      s.city.toLowerCase().includes(q) ||
      s.url.toLowerCase().includes(q) ||
      ENGINE_LABELS[s.engine].toLowerCase().includes(q),
  );
}

/** 按网页 URL 域名自动匹配内置学校预设（用于自动识别并套用专属作息表）。 */
export function findSchoolPresetByUrl(rawUrl: string): SchoolPreset | null {
  let host = "";
  try {
    host = new URL(String(rawUrl || "").trim()).hostname.toLowerCase();
  } catch {
    host = String(rawUrl || "").toLowerCase();
  }
  if (!host) return null;
  for (const school of BUILTIN_SCHOOL_PRESETS) {
    const urls = [school.url, ...(school.altUrls?.map((a) => a.url) ?? [])];
    for (const u of urls) {
      try {
        const presetHost = new URL(u).hostname.toLowerCase();
        const parts = presetHost.split(".");
        const rootDomain = parts.length >= 3 && presetHost.endsWith(".edu.cn")
          ? parts.slice(-3).join(".")
          : parts.slice(-2).join(".");
        if (host === presetHost || host.endsWith(`.${rootDomain}`) || host === rootDomain) {
          return school;
        }
      } catch {
        /* 忽略非法 URL */
      }
    }
  }
  return null;
}
