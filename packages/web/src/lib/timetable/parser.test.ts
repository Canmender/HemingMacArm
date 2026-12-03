import { describe, expect, it } from "vitest";
import {
  computeSemesterStartMonday,
  computeTeachingWeek,
  expandCoursesInWeb,
  parseWeekExpression,
} from "./weeks.js";
import { parseExtractedTimetableFrames, parseRawTimetableText } from "./parser.js";
import {
  BUILTIN_SCHOOL_PRESETS,
  HEU_BIG_SECTION_MAP,
  HEU_SECTION_TIMES,
  WHPU_SECTION_TIMES,
  findSchoolPresetByUrl,
} from "./schools.js";

describe("学期教学周锚点与单双周展开", () => {
  it("已知某天为第 N 周时反推第 1 周周一，并准确计算当前教学周与单双周", () => {
    // 2026-12-02 是周三；若该周是第 14 周，则本周一为 2026-11-30，第 1 周周一应为 2026-08-31
    const startMonday = computeSemesterStartMonday("2026-12-02", 14);
    expect(startMonday).toBe("2026-08-31");

    const info14 = computeTeachingWeek("2026-12-02", startMonday, 20);
    expect(info14.weekNum).toBe(14);
    expect(info14.inTerm).toBe(true);
    expect(info14.parity).toBe("even");
    expect(info14.parityLabel).toBe("双周");

    const info1 = computeTeachingWeek("2026-09-01", startMonday, 20);
    expect(info1.weekNum).toBe(1);
    expect(info1.parity).toBe("odd");
    expect(info1.parityLabel).toBe("单周");

    const beforeTerm = computeTeachingWeek("2026-08-20", startMonday, 20);
    expect(beforeTerm.inTerm).toBe(false);
    expect(beforeTerm.weekNum).toBe(-1);
  });

  it("解析固定周与单双周混合写法，并在全学期展开时严格过滤单双周与固定周", () => {
    const parsedOdd = parseWeekExpression("1-8周(单), 11-12周");
    expect(parsedOdd.weeks).toEqual([1, 3, 5, 7, 11, 12]);

    const parsedEven = parseWeekExpression("{第2-10周(双)}");
    expect(parsedEven.weeks).toEqual([2, 4, 6, 8, 10]);
    expect(parsedEven.oddEven).toBe("even");

    const slots = expandCoursesInWeb(
      [
        {
          id: "c1",
          courseName: "编译原理",
          dayOfWeek: 1,
          startSection: 1,
          endSection: 2,
          weeks: [1, 2, 3, 4, 5, 6],
          oddEven: "odd",
          weekText: "1-6周(单)",
          campus: "",
          classroom: "东九A101",
          teacher: "王老师",
        },
        {
          id: "c2",
          courseName: "实验课",
          dayOfWeek: 3,
          startSection: 5,
          endSection: 6,
          weeks: [4, 8],
          oddEven: "all",
          weekText: "4,8周",
          campus: "",
          classroom: "机房302",
          teacher: "李老师",
        },
      ],
      "2026-09-07",
      20,
    );

    // c1 仅展开 1, 3, 5 周（3 次）；c2 仅展开 4, 8 周（2 次）
    expect(slots).toHaveLength(5);
    expect(slots.filter((s) => s.courseName === "编译原理").map((s) => s.weekNum)).toEqual([1, 3, 5]);
    expect(slots.filter((s) => s.courseName === "实验课").map((s) => s.weekNum)).toEqual([4, 8]);
  });
});

describe("教务系统网页表格 DOM 课表识别", () => {
  it("从正方格子课表提取多门课程（含同一格子双课程、单双周、rowSpan 节次与教室教师）", () => {
    const res = parseExtractedTimetableFrames({
      url: "https://jwxt.example.edu.cn/kbcx",
      title: "学生课表查询",
      frames: [
        {
          url: "https://jwxt.example.edu.cn/xsgrkbcx",
          title: "个人课表",
          text: "",
          tables: [
            {
              id: "kbgrid_table_0",
              rows: [
                [
                  { text: "节次" },
                  { text: "星期一" },
                  { text: "星期二" },
                  { text: "星期三" },
                  { text: "星期四" },
                  { text: "星期五" },
                ],
                [
                  { text: "第1-2节" },
                  {
                    text: "高等数学(上)\n(1-2节)1-16周(单)\n教三-302\n张伟\n---COURSE_SPLIT---\n大学物理\n(1-2节)2-16周(双)\n东一-105\n刘芳",
                    isOrigin: true,
                    rowSpan: 2,
                  },
                  { text: "", isOrigin: true },
                  { text: "操作系统\n第1-12周\n南楼204", isOrigin: true },
                  { text: "", isOrigin: true },
                  { text: "", isOrigin: true },
                ],
              ],
            },
          ],
        },
      ],
    });

    expect(res.matchedBy).toBe("grid");
    expect(res.courses).toHaveLength(3);

    const math = res.courses.find((c) => c.courseName === "高等数学(上)")!;
    expect(math.dayOfWeek).toBe(1);
    expect(math.startSection).toBe(1);
    expect(math.endSection).toBe(2);
    expect(math.oddEven).toBe("odd");
    expect(math.classroom).toBe("教三-302");
    expect(math.teacher).toBe("张伟");

    const phy = res.courses.find((c) => c.courseName === "大学物理")!;
    expect(phy.oddEven).toBe("even");
    expect(phy.classroom).toBe("东一-105");

    const os = res.courses.find((c) => c.courseName === "操作系统")!;
    expect(os.dayOfWeek).toBe(3);
    expect(os.weeks).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it("从列表式教务课表提取课程，并兼容 WakeUp JSON", () => {
    const res = parseExtractedTimetableFrames({
      url: "https://jw.example.edu.cn/list",
      title: "选课课表",
      frames: [
        {
          url: "https://jw.example.edu.cn/list",
          title: "选课课表",
          text: "",
          tables: [
            {
              rows: [
                [{ text: "课程名称" }, { text: "任课教师" }, { text: "上课时间" }, { text: "周次" }, { text: "上课地点" }],
                [{ text: "人工智能导论" }, { text: "陈教授" }, { text: "周四 3-4节" }, { text: "3,5,7-10周" }, { text: "科研楼401" }],
              ],
            },
          ],
        },
      ],
    });

    expect(res.matchedBy).toBe("list");
    expect(res.courses[0]).toMatchObject({
      courseName: "人工智能导论",
      teacher: "陈教授",
      dayOfWeek: 4,
      startSection: 3,
      endSection: 4,
      weeks: [3, 5, 7, 8, 9, 10],
      classroom: "科研楼401",
    });

    const raw = parseRawTimetableText(
      JSON.stringify([
        { courseName: "计算机网络", day: 2, startNode: 5, step: 2, startWeek: 1, endWeek: 16, type: 2, room: "信息楼201" },
      ]),
    );
    expect(raw[0]).toMatchObject({
      courseName: "计算机网络",
      dayOfWeek: 2,
      startSection: 5,
      endSection: 6,
      oddEven: "even",
      classroom: "信息楼201",
    });
  });

  it("优先适配武汉轻工大学（正方新版多课程同格与金银湖/常青校区）", () => {
    const whpu = BUILTIN_SCHOOL_PRESETS.find((s) => s.id === "whpu")!;
    expect(whpu.featured).toBe(true);
    expect(whpu.url).toBe("https://jwglxt.whpu.edu.cn/xtgl/login_slogin.html");

    const res = parseExtractedTimetableFrames({
      url: "https://jwglxt.whpu.edu.cn/kbcx/xskbcx_cxXskbcxIndex.html",
      title: "学生课表查询",
      frames: [
        {
          url: "https://jwglxt.whpu.edu.cn/kbcx/xskbcx_cxXskbcxIndex.html",
          title: "个人课表",
          text: "",
          tables: [
            {
              id: "kbgrid_table_0",
              rows: [
                [{ text: "节次" }, { text: "星期一" }, { text: "星期二" }, { text: "星期五" }],
                [
                  { text: "3-4节" },
                  { text: "", isOrigin: true },
                  {
                    text: "食品化学\n(3-4节)1-16周(单)\n金银湖 教二-301\n李教授\n---COURSE_SPLIT---\n食品营养学\n(3-4节)2-16周(双)\n常青 科教楼205\n陈老师",
                    isOrigin: true,
                  },
                  { text: "", isOrigin: true },
                ],
              ],
            },
          ],
        },
      ],
    });

    expect(res.courses).toHaveLength(2);
    expect(res.courses[0]).toMatchObject({
      courseName: "食品化学",
      dayOfWeek: 2,
      startSection: 3,
      endSection: 4,
      oddEven: "odd",
      campus: "金银湖校区",
      classroom: "教二-301",
      teacher: "李教授",
    });
    expect(res.courses[1]).toMatchObject({
      courseName: "食品营养学",
      oddEven: "even",
      campus: "常青校区",
      classroom: "科教楼205",
      teacher: "陈老师",
    });

    // 验证武汉轻工大学 11 节专属作息时间表：3-4 节应为 10:10-11:50，9-11 节应为 18:15-20:50
    expect(whpu.sectionTimes).toEqual(WHPU_SECTION_TIMES);
    expect(WHPU_SECTION_TIMES[1]).toEqual(["08:00", "08:45"]);
    expect(WHPU_SECTION_TIMES[2]).toEqual(["08:55", "09:40"]);
    expect(WHPU_SECTION_TIMES[3]).toEqual(["10:10", "10:55"]);
    expect(WHPU_SECTION_TIMES[4]).toEqual(["11:05", "11:50"]);
    expect(WHPU_SECTION_TIMES[5]).toEqual(["14:00", "14:45"]);
    expect(WHPU_SECTION_TIMES[6]).toEqual(["14:55", "15:40"]);
    expect(WHPU_SECTION_TIMES[7]).toEqual(["16:00", "16:45"]);
    expect(WHPU_SECTION_TIMES[8]).toEqual(["16:55", "17:40"]);
    expect(WHPU_SECTION_TIMES[9]).toEqual(["18:15", "19:00"]);
    expect(WHPU_SECTION_TIMES[10]).toEqual(["19:10", "19:55"]);
    expect(WHPU_SECTION_TIMES[11]).toEqual(["20:05", "20:50"]);

    const whpuSlots = expandCoursesInWeb(
      [
        res.courses[0]!,
        {
          id: "whpu_eve",
          courseName: "微观经济学",
          dayOfWeek: 3,
          startSection: 9,
          endSection: 11,
          weeks: [1],
          oddEven: "all",
          weekText: "1周",
          campus: "常青校区",
          classroom: "明德楼201",
          teacher: "王老师",
        },
      ],
      "2026-09-07",
      20,
      whpu.sectionTimes,
    );
    const fmt = (ms: number) => {
      const d = new Date(ms);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const w1Day2 = whpuSlots.find((s) => s.courseName === "食品化学" && s.weekNum === 1)!;
    expect(fmt(w1Day2.startAtMs)).toBe("10:10");
    expect(fmt(w1Day2.endAtMs)).toBe("11:50");
    const w1Eve = whpuSlots.find((s) => s.courseName === "微观经济学" && s.weekNum === 1)!;
    expect(fmt(w1Eve.startAtMs)).toBe("18:15");
    expect(fmt(w1Eve.endAtMs)).toBe("20:50");
  });

  it("优先适配哈尔滨工程大学（大节制映射、13节专属作息 13:30 下午首节与 18:30 晚课）", () => {
    const hrbeu = BUILTIN_SCHOOL_PRESETS.find((s) => s.id === "hrbeu")!;
    expect(hrbeu.featured).toBe(true);
    expect(hrbeu.url).toBe("http://jwgl.hrbeu.edu.cn/");
    expect(hrbeu.altUrls?.some((a) => a.url.includes("cas.hrbeu.edu.cn"))).toBe(true);

    const res = parseExtractedTimetableFrames(
      {
        url: "http://jwgl.hrbeu.edu.cn/jsxsd/xskb/xskb_list.do",
        title: "学期理论课表",
        frames: [
          {
            url: "http://jwgl.hrbeu.edu.cn/jsxsd/xskb/xskb_list.do",
            title: "学期理论课表",
            text: "",
            tables: [
              {
                rows: [
                  [{ text: "节次" }, { text: "星期一" }, { text: "星期二" }, { text: "星期三" }],
                  [
                    { text: "第三大节 (13:30-15:05)" },
                    { text: "船舶静力学\n1-12周(双)\n21B-301\n赵老师", isOrigin: true },
                    { text: "", isOrigin: true },
                    { text: "", isOrigin: true },
                  ],
                  [
                    { text: "第五大节 (18:30-20:05)" },
                    { text: "", isOrigin: true },
                    { text: "", isOrigin: true },
                    { text: "水声学基础\n1-8周\n11#402\n孙老师", isOrigin: true },
                  ],
                ],
              },
            ],
          },
        ],
      },
      { bigSectionMap: HEU_BIG_SECTION_MAP },
    );

    expect(res.courses).toHaveLength(2);
    const ship = res.courses.find((c) => c.courseName === "船舶静力学")!;
    expect(ship.startSection).toBe(6);
    expect(ship.endSection).toBe(7);
    expect(ship.oddEven).toBe("even");
    expect(ship.classroom).toBe("21B-301");

    const hydro = res.courses.find((c) => c.courseName === "水声学基础")!;
    expect(hydro.startSection).toBe(11);
    expect(hydro.endSection).toBe(12);
    expect(hydro.classroom).toBe("11#402");

    // 校验 13 节作息展开精确钟点（第 2 周第 1 天 -> 2026-09-14 13:30-15:05；第 1 周第 3 天 -> 2026-09-09 18:30-20:05）
    const slots = expandCoursesInWeb(res.courses, "2026-09-07", 20, HEU_SECTION_TIMES);
    const shipW2 = slots.find((s) => s.courseName === "船舶静力学" && s.weekNum === 2)!;
    const shipStart = new Date(shipW2.startAtMs);
    const shipEnd = new Date(shipW2.endAtMs);
    expect(`${shipStart.getHours()}:${String(shipStart.getMinutes()).padStart(2, "0")}`).toBe("13:30");
    expect(`${shipEnd.getHours()}:${String(shipEnd.getMinutes()).padStart(2, "0")}`).toBe("15:05");

    const hydroW1 = slots.find((s) => s.courseName === "水声学基础" && s.weekNum === 1)!;
    const hydroStart = new Date(hydroW1.startAtMs);
    const hydroEnd = new Date(hydroW1.endAtMs);
    expect(`${hydroStart.getHours()}:${String(hydroStart.getMinutes()).padStart(2, "0")}`).toBe("18:30");
    expect(`${hydroEnd.getHours()}:${String(hydroEnd.getMinutes()).padStart(2, "0")}`).toBe("20:05");
  });

  it("全量无 AI 兼容非标准页面：分体表头、深行标题、div 几何坐标网格、树维 TaskActivity 与纯文本", () => {
    // 1) ElementUI/AntD 分体表头合并（表 1 只有 1 行星期头，表 2 只有课程正文行）
    const splitRes = parseExtractedTimetableFrames({
      url: "https://jw.example.edu.cn/split",
      title: "分体课表",
      frames: [
        {
          url: "https://jw.example.edu.cn/split",
          title: "分体课表",
          text: "",
          tables: [
            {
              rows: [[{ text: "时间" }, { text: "周一" }, { text: "周二" }, { text: "周三" }]],
            },
            {
              rows: [
                [
                  { text: "1-2节" },
                  { text: "线性代数\n教师：周老师\n校区：南湖校区\n地点：博学楼102\n1-16周", isOrigin: true },
                  { text: "", isOrigin: true },
                  { text: "", isOrigin: true },
                ],
              ],
            },
          ],
        },
      ],
    });
    expect(splitRes.matchedBy).toBe("grid");
    expect(splitRes.courses[0]).toMatchObject({
      courseName: "线性代数",
      teacher: "周老师",
      campus: "南湖校区",
      classroom: "博学楼102",
      dayOfWeek: 1,
      startSection: 1,
      endSection: 2,
    });

    // 2) 非 <table> 的 CSS Grid / div 几何坐标课表
    const geoRes = parseExtractedTimetableFrames({
      url: "https://jw.example.edu.cn/divgrid",
      title: "现代卡片课表",
      frames: [
        {
          url: "https://jw.example.edu.cn/divgrid",
          title: "现代卡片课表",
          text: "",
          tables: [],
          geoHeaders: [
            { text: "周一", left: 100, right: 200, top: 0, bottom: 40 },
            { text: "周二", left: 200, right: 300, top: 0, bottom: 40 },
            { text: "周三", left: 300, right: 400, top: 0, bottom: 40 },
          ],
          geoRows: [
            { text: "1-2节", left: 0, right: 100, top: 40, bottom: 140 },
            { text: "3-4节", left: 0, right: 100, top: 140, bottom: 240 },
          ],
          geoCards: [
            {
              text: "概率论与数理统计\n1-14周(双)\n教师：吴教授\n主校区 东楼305",
              left: 205,
              right: 295,
              top: 145,
              bottom: 235,
            },
          ],
        },
      ],
    });
    expect(geoRes.matchedBy).toBe("divgrid");
    expect(geoRes.courses[0]).toMatchObject({
      courseName: "概率论与数理统计",
      dayOfWeek: 2,
      startSection: 3,
      endSection: 4,
      oddEven: "even",
      teacher: "吴教授",
      campus: "主校区",
      classroom: "东楼305",
    });

    // 3) 树维/金智 EAMS JS TaskActivity 解析（无表格 DOM，纯靠脚本数据）
    const scriptRes = parseExtractedTimetableFrames({
      url: "https://eams.example.edu.cn/courseTable",
      title: "树维课表",
      frames: [
        {
          url: "https://eams.example.edu.cn/courseTable",
          title: "树维课表",
          text: "",
          tables: [],
          scriptHints: [
            `activity = new TaskActivity("t1","郑教授","c101","信号与系统(A)","r1","主校区 一号楼208","010101010000000000");
             index = 3 * unitCount + 4;
             index = 3 * unitCount + 5;`,
          ],
        },
      ],
    });
    expect(scriptRes.matchedBy).toBe("script");
    expect(scriptRes.courses[0]).toMatchObject({
      courseName: "信号与系统(A)",
      teacher: "郑教授",
      campus: "主校区",
      classroom: "一号楼208",
      dayOfWeek: 4,
      startSection: 5,
      endSection: 6,
      weeks: [1, 3, 5, 7],
      oddEven: "odd",
    });

    // 4) 新版正方 V9 实盘接口响应 (xskbcx_cxXsgrkb.html?gnmkdm=N253508)
    const apiRes = parseExtractedTimetableFrames({
      url: "https://jwglxt.whpu.edu.cn/kbcx/xskbcx_cxXskbcxIndex.html?gnmkdm=N253508&layout=default",
      title: "学生个人课表查询",
      frames: [
        {
          url: "https://jwglxt.whpu.edu.cn/kbcx/xskbcx_cxXskbcxIndex.html?gnmkdm=N253508&layout=default",
          title: "学生个人课表查询",
          tables: [],
          text: "",
          apiPayloads: [
            {
              url: "https://jwglxt.whpu.edu.cn/kbcx/xskbcx_cxXsgrkb.html?gnmkdm=N253508",
              text: JSON.stringify({
                kbList: [
                  {
                    kcmc: "食品工程原理",
                    xm: "赵建国",
                    xqmc: "金银湖校区",
                    cdmc: "教二-402",
                    xqj: "2",
                    jcs: "3-4",
                    zcd: "1-16周(双)",
                  },
                ],
              }),
            },
          ],
        },
      ],
    });
    expect(apiRes.matchedBy).toBe("api");
    expect(apiRes.courses[0]).toMatchObject({
      courseName: "食品工程原理",
      teacher: "赵建国",
      campus: "金银湖校区",
      classroom: "教二-402",
      dayOfWeek: 2,
      startSection: 3,
      endSection: 4,
      oddEven: "even",
    });

    // 5) 新版正方 td[id="1-1"] + .timetable_con 格子坐标兜底（即使外部表无文字表头也能识别）
    const zfCellRes = parseExtractedTimetableFrames({
      url: "https://jwglxt.whpu.edu.cn/kbcx/xskbcx_cxXskbcxIndex.html?gnmkdm=N253508&layout=default",
      title: "学生个人课表查询",
      frames: [
        {
          url: "https://jwglxt.whpu.edu.cn/kbcx/xskbcx_cxXskbcxIndex.html?gnmkdm=N253508&layout=default",
          title: "学生个人课表查询",
          tables: [],
          text: "",
          zhengfangCells: [
            {
              tdId: "4-6",
              rowSpan: 2,
              colSpan: 1,
              lines: ["食品安全学", "节/周：(6-7节)1-12周(单)", "地点：常青校区 科教楼108", "教师：林教授"],
            },
          ],
        },
      ],
    });
    expect(zfCellRes.matchedBy).toBe("zfcell");
    expect(zfCellRes.courses[0]).toMatchObject({
      courseName: "食品安全学",
      dayOfWeek: 4,
      startSection: 6,
      endSection: 7,
      oddEven: "odd",
      campus: "常青校区",
      classroom: "科教楼108",
      teacher: "林教授",
    });
  });

  it("按域名自动匹配已公布官方作息表的高校（含 07:50/08:30 早课、50 分钟课时与 5/10 分钟课间）", () => {
    const ustc = findSchoolPresetByUrl("https://jw.ustc.edu.cn/for-std/course-table");
    expect(ustc?.id).toBe("ustc");
    expect(ustc?.sectionTimes?.[1]).toEqual(["07:50", "08:35"]);
    expect(ustc?.sectionTimes?.[2]).toEqual(["08:40", "09:25"]);

    const uestc = findSchoolPresetByUrl("https://eams.uestc.edu.cn/eams/courseTableForStd.action");
    expect(uestc?.id).toBe("uestc");
    expect(uestc?.sectionTimes?.[1]).toEqual(["08:30", "09:15"]);

    const nju = findSchoolPresetByUrl("https://jw.nju.edu.cn/home");
    expect(nju?.id).toBe("nju");
    expect(nju?.sectionTimes?.[1]).toEqual(["08:00", "08:50"]);
    expect(nju?.sectionTimes?.[2]).toEqual(["09:00", "09:50"]);

    const fudan = findSchoolPresetByUrl("https://jwfw.fudan.edu.cn/eams/home.action");
    expect(fudan?.id).toBe("fudan");
    expect(fudan?.sectionTimes?.[14]).toEqual(["21:15", "22:00"]);

    const hust = findSchoolPresetByUrl("https://hub.hust.edu.cn/index.jsp");
    expect(hust?.id).toBe("hust");
    expect(hust?.sectionTimes?.[2]).toEqual(["08:55", "09:40"]);
    expect(hust?.sectionTimes?.[6]).toEqual(["14:50", "15:35"]);

    const presetCount = BUILTIN_SCHOOL_PRESETS.filter((s) => Boolean(s.sectionTimes)).length;
    expect(presetCount).toBeGreaterThanOrEqual(21);
  });

  it("当教务表格左侧行头自带单节起止钟点时自动嗅探作息表", () => {
    const res = parseExtractedTimetableFrames({
      url: "https://jw.unknown-college.edu.cn/kb",
      title: "个人课表",
      frames: [
        {
          url: "https://jw.unknown-college.edu.cn/kb",
          title: "个人课表",
          text: "",
          tables: [
            {
              rows: [
                [{ text: "节次" }, { text: "星期一" }],
                [{ text: "第1节 (08:10-08:55)" }, { text: "高等数学\n1-16周\n一教101", isOrigin: true }],
                [{ text: "第2节 (09:00-09:45)" }, { text: "", isOrigin: true }],
                [{ text: "第3节 (10:05-10:50)" }, { text: "", isOrigin: true }],
                [{ text: "第4节 (10:55-11:40)" }, { text: "", isOrigin: true }],
              ],
            },
          ],
        },
      ],
    });
    expect(res.sniffedSectionTimes).toEqual({
      1: ["08:10", "08:55"],
      2: ["09:00", "09:45"],
      3: ["10:05", "10:50"],
      4: ["10:55", "11:40"],
    });
  });
});
