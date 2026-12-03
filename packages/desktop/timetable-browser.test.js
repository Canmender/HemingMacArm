"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  COLLECT_FRAME_SCRIPT,
  TIMETABLE_BAR_CHANNELS,
  TIMETABLE_MAIN_CHANNELS,
  collectTimetableFrames,
  normalizeTimetableUrl,
} = require("./timetable-browser");

test("normalizeTimetableUrl 仅允许 http/https 并自动补全 https", () => {
  assert.equal(normalizeTimetableUrl("https://jwxt.zju.edu.cn"), "https://jwxt.zju.edu.cn/");
  assert.equal(normalizeTimetableUrl("http://jwgl.example.edu.cn/login"), "http://jwgl.example.edu.cn/login");
  assert.equal(normalizeTimetableUrl("jw.ustc.edu.cn"), "https://jw.ustc.edu.cn/");
  assert.throws(() => normalizeTimetableUrl(""), /请输入教务系统网址/);
  assert.throws(() => normalizeTimetableUrl("javascript:alert(1)"), /不支持的协议/);
  assert.throws(() => normalizeTimetableUrl("file:///etc/passwd"), /不支持的协议/);
});

test("collectTimetableFrames 遍历主 frame 与子 iframe 采集课表数据", async () => {
  new Function(COLLECT_FRAME_SCRIPT);
  assert.ok(COLLECT_FRAME_SCRIPT.includes('queryAllDeep("table")'));
  assert.ok(COLLECT_FRAME_SCRIPT.includes("geoCards"));
  assert.ok(COLLECT_FRAME_SCRIPT.includes("scriptHints"));
  assert.ok(TIMETABLE_MAIN_CHANNELS.includes("timetable:open-browser"));
  assert.ok(TIMETABLE_BAR_CHANNELS.includes("timetable-bar:capture"));

  const fakeWebContents = {
    isDestroyed: () => false,
    getURL: () => "https://jw.example.edu.cn/home",
    getTitle: () => "教务管理系统",
    mainFrame: {
      framesInSubtree: [
        {
          executeJavaScript: async () => ({
            url: "https://jw.example.edu.cn/home",
            title: "教务首页",
            tables: [],
            text: "导航栏",
          }),
        },
        {
          executeJavaScript: async () => ({
            url: "https://jw.example.edu.cn/kb",
            title: "个人课表",
            tables: [{ id: "kbgrid_table_0", className: "timetable", rows: [[{ text: "星期一" }, { text: "高等数学" }]] }],
            text: "高等数学 1-16周 教三302",
          }),
        },
        {
          executeJavaScript: async () => {
            throw new Error("cross-origin detached");
          },
        },
      ],
    },
  };

  const result = await collectTimetableFrames(fakeWebContents);
  assert.equal(result.url, "https://jw.example.edu.cn/home");
  assert.equal(result.frames.length, 2);
  assert.equal(result.frames[1].tables[0].id, "kbgrid_table_0");
  assert.equal(COLLECT_FRAME_SCRIPT.includes(".closest("), false);
});

test("COLLECT_FRAME_SCRIPT 在 table.rows 被覆盖且无 .closest() 时不崩溃并完整采回正方 V9 接口与格子", async () => {
  const vm = require("node:vm");
  const fakeCard = {
    nodeType: 1,
    tagName: "DIV",
    className: "timetable_con",
    innerHTML: '<span class="title">高级语言程序设计</span><br><span class="glyphicon glyphicon-user"></span> 张三<br><span class="glyphicon glyphicon-map-marker"></span> 常青校区 实训楼302<br><span class="glyphicon glyphicon-time"></span> (1-2节)1-16周',
  };
  const fakeTd = {
    nodeType: 1,
    tagName: "TD",
    id: "1-1",
    rowSpan: 2,
    colSpan: 1,
    children: [fakeCard],
    innerHTML: fakeCard.innerHTML,
    querySelectorAll: (sel) => (sel.includes(".timetable_con") ? [fakeCard] : []),
  };
  const fakeTr = {
    nodeType: 1,
    tagName: "TR",
    children: [{ nodeType: 1, tagName: "TH", rowSpan: 1, colSpan: 1, children: [], innerHTML: "上午 1" }, fakeTd],
    parentNode: null,
  };
  const fakeTable = {
    nodeType: 1,
    tagName: "TABLE",
    id: "kbgrid_table_0",
    className: "table table-bordered",
    // 故意模拟 jqGrid / 异常页面把 table.rows 覆盖为非 DOM 数组且节点无 .closest()
    rows: [{ bad: true }],
    textContent: "星期一 (1-2节)1-16周",
    querySelectorAll: (sel) => (sel === "tr" ? [fakeTr] : []),
  };
  fakeTr.parentNode = fakeTable;

  const sandbox = {
    URLSearchParams,
    Date,
    Set,
    Array,
    String,
    Number,
    Math,
    Boolean,
    location: {
      href: "https://jwglxt.whpu.edu.cn/kbcx/xskbcx_cxXskbcxIndex.html?gnmkdm=N253508&layout=default",
      origin: "https://jwglxt.whpu.edu.cn",
      pathname: "/kbcx/xskbcx_cxXskbcxIndex.html",
      search: "?gnmkdm=N253508&layout=default",
    },
    window: {
      __hemingNetPayloads: [],
      fetch: async () => ({
        ok: true,
        text: async () => JSON.stringify({
          kbList: [{ kcmc: "高级语言程序设计", xm: "张三", xqmc: "常青校区", cdmc: "实训楼302", xqj: "1", jcs: "1-2", zcd: "1-16周" }],
        }),
      }),
    },
    document: {
      title: "学生个人课表",
      body: { innerText: "高级语言程序设计", textContent: "高级语言程序设计" },
      createElement: () => ({
        set innerHTML(v) { this._v = v; },
        get value() { return this._v || ""; },
      }),
      querySelector: (sel) => (sel.includes("#kbgrid_table_0") ? fakeTable : null),
      querySelectorAll: (sel) => {
        if (sel === "*") return [];
        if (sel.includes("#xnm")) return [{ value: "2026" }];
        if (sel.includes("#xqm")) return [{ value: "3" }];
        if (sel.includes("td[id]")) return [fakeTd];
        if (sel === "table") return [fakeTable];
        return [];
      },
    },
  };

  const out = await vm.runInNewContext(COLLECT_FRAME_SCRIPT, sandbox);
  assert.equal(out.error, undefined);
  assert.equal(out.apiPayloads.length, 1);
  assert.equal(out.zhengfangCells.length, 1);
  assert.equal(out.zhengfangCells[0].tdId, "1-1");
  assert.equal(out.tables.length, 1);
  assert.equal(out.tables[0].id, "kbgrid_table_0");
});
