import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TimetableImportModal } from "./TimetableImportModal.js";
import { useScheduleStore } from "../../store/schedule.js";
import { computeSemesterStartMonday } from "../../lib/timetable/weeks.js";

describe("TimetableImportModal 教务系统课表导入与教学周基准", () => {
  beforeEach(() => {
    useScheduleStore.getState().resetForTests();
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { __heming_timetable?: unknown }).__heming_timetable;
  });

  it("支持搜索高校打开教务浏览器、接收网页课表回调、设任意周反推首周并按单双周展开导入", async () => {
    let extractedListener: ((payload: unknown) => void) | null = null;
    const openBrowser = vi.fn().mockResolvedValue({ ok: true });
    const closeBrowser = vi.fn().mockResolvedValue({ ok: true });
    (window as unknown as { __heming_timetable?: unknown }).__heming_timetable = {
      openBrowser,
      capture: vi.fn(),
      closeBrowser,
      onExtracted: (cb: (payload: unknown) => void) => {
        extractedListener = cb;
        return () => {
          extractedListener = null;
        };
      },
    };

    const onClose = vi.fn();
    render(<TimetableImportModal open onClose={onClose} />);

    // 搜索学校并选中浙江大学
    fireEvent.change(screen.getByPlaceholderText(/搜索学校、城市或教务类型/), {
      target: { value: "浙江大学" },
    });
    fireEvent.click(screen.getByRole("option", { name: /浙江大学/ }));
    expect(screen.getByLabelText("教务系统网址")).toHaveValue("https://zdbk.zju.edu.cn");

    // 打开教务系统浏览器窗口
    fireEvent.click(screen.getByRole("button", { name: /打开教务系统浏览器/ }));
    expect(openBrowser).toHaveBeenCalledWith({
      url: "https://zdbk.zju.edu.cn",
      schoolName: "浙江大学",
    });

    // 模拟用户在教务窗口登录后点击「✦ 识别当前页面课表」回传 DOM 表格
    act(() => {
      extractedListener?.({
        url: "https://zdbk.zju.edu.cn/kbcx",
        title: "个人课表",
        frames: [
          {
            url: "https://zdbk.zju.edu.cn/kbcx",
            title: "个人课表",
            text: "",
            tables: [
              {
                rows: [
                  [{ text: "节次" }, { text: "星期一" }, { text: "星期二" }, { text: "星期三" }],
                  [
                    { text: "第1-2节" },
                    { text: "数据结构\n(1-2节)1-4周(单)\n紫金港东1-101\n王教授", isOrigin: true, rowSpan: 2 },
                    { text: "", isOrigin: true },
                    { text: "", isOrigin: true },
                  ],
                ],
              },
            ],
          },
        ],
      });
    });

    expect(screen.getByDisplayValue("数据结构")).toBeInTheDocument();
    expect(closeBrowser).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("任课教师")).toHaveValue("王教授");
    expect(screen.getByLabelText("所在校区")).toHaveValue("紫金港校区");
    expect(screen.getByLabelText("上课教室")).toHaveValue("东1-101");

    // 以 2026-12-02 所在周设为第 14 周 -> 第 1 周周一应自动反推为 2026-08-31
    fireEvent.click(screen.getByLabelText(/按某一周/));
    fireEvent.change(screen.getByLabelText("参考日期"), { target: { value: "2026-12-02" } });
    fireEvent.change(screen.getByLabelText("参考周次"), { target: { value: "14" } });
    expect(computeSemesterStartMonday("2026-12-02", 14)).toBe("2026-08-31");
    expect(screen.getByText("2026-08-31")).toBeInTheDocument();

    // 确认导入（仅第 1、3 周共 2 节展开）
    fireEvent.click(screen.getByRole("button", { name: /导入全学期课表/ }));
    expect(onClose).toHaveBeenCalled();

    const state = useScheduleStore.getState();
    expect(state.semesterConfig?.semesterStartMonday).toBe("2026-08-31");
    expect(state.savedCourses).toHaveLength(1);
    const courseEvents = state.events.filter((e) => e.source === "timetable");
    expect(courseEvents).toHaveLength(2);
    expect(courseEvents[0]?.title).toBe("数据结构");
  });

  it("支持快速选择哈尔滨工程大学并切换备用入口、套用 13:30 专属作息", () => {
    render(<TimetableImportModal open onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("tab", { name: "教务系统浏览器识别" }));
    fireEvent.click(screen.getByRole("option", { name: /哈尔滨工程大学/ }));
    expect(screen.getByLabelText("教务系统网址")).toHaveValue("http://jwgl.hrbeu.edu.cn/");
    expect(screen.getByText("已启用专属作息时间表")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "统一身份认证" }));
    expect(screen.getByLabelText("教务系统网址")).toHaveValue("https://cas.hrbeu.edu.cn/cas/login");
  });

  it("支持通过快捷胶囊自定义 08:10 首节、50 分钟课时与 5 分钟课间并实时重算课程钟点", () => {
    render(<TimetableImportModal open onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("button", { name: "+ 手动加课" }));
    expect(screen.getByDisplayValue("新课程")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /调整作息/ }));
    const editor = screen.getByTestId("tt-bell-editor");
    expect(editor).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "08:10" }));
    fireEvent.click(screen.getByRole("button", { name: "50分" }));
    fireEvent.click(screen.getByRole("button", { name: "5分" }));

    // 第 1-2 节：08:10-09:00 + 5分课间 + 09:05-09:55 -> 预览钟点立即更新为 08:10–09:55
    expect(screen.getByText("08:10–09:55")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /导入全学期课表/ }));
    const savedBell = useScheduleStore.getState().semesterConfig?.sectionTimes;
    expect(savedBell?.[1]).toEqual(["08:10", "09:00"]);
    expect(savedBell?.[2]).toEqual(["09:05", "09:55"]);
  });
});
