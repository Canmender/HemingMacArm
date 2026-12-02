import { describe, expect, it } from "vitest";
import { discoverTools, searchTools } from "./discovery.js";

/**
 * 工具检索：只做「名字/描述匹配 + 排序」，不认 MCP、不碰网络。
 * 重点验证三件事：结构不符的条目被跳过、名字命中优先于描述、空查询不返回全部。
 */

const spec = (name: string, description = "") => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties: {} } },
});

describe("discoverTools", () => {
  it("抽出名字/描述/schema，结构不符的条目跳过而不是抛错", () => {
    const tools = discoverTools([
      spec("srv__weather", "查天气"),
      { type: "function" }, // 没有 function
      { type: "function", function: {} }, // 没有 name
      null,
      "x",
      spec("srv__search"),
    ]);
    expect(tools.map((t) => t.name)).toEqual(["srv__weather", "srv__search"]);
    expect(tools[0]?.description).toBe("查天气");
    expect(tools[0]?.spec).toMatchObject({ function: { name: "srv__weather" } });
  });

  it("非数组输入返回空数组（调用方不必判空）", () => {
    expect(discoverTools(undefined as unknown as unknown[])).toEqual([]);
  });
});

describe("searchTools", () => {
  const tools = discoverTools([
    spec("srv__weather", "查询城市天气"),
    spec("srv__search", "网页搜索，也可搜天气"),
    spec("srv__write_file", "写入文件"),
  ]);

  it("名字命中排在描述命中之前（描述长不该靠字数取胜）", () => {
    const hits = searchTools(tools, "weather");
    expect(hits[0]?.name).toBe("srv__weather");
  });

  it("中文关键词也能命中（CJK 单字切分）", () => {
    const hits = searchTools(tools, "文件");
    expect(hits.map((t) => t.name)).toEqual(["srv__write_file"]);
  });

  it("完全等于查询的名字额外加权", () => {
    const hits = searchTools(tools, "srv__search");
    expect(hits[0]?.name).toBe("srv__search");
  });

  it("同分工具按码元定序，不随 ICU/locale 换序（A107）", () => {
    // 同分并列时 localeCompare 在不同机器上会把 a_tool 排在 Z_tool 前，
    // 导致模型看到的工具清单顺序漂移（与 A103 的前缀缓存口径一致）。
    const entries = discoverTools([spec("a_tool", "查询文件"), spec("Z_tool", "查询文件")]);
    const names = searchTools(entries, "查询", { limit: 2 }).map((t) => t.name);
    expect(names).toEqual(["Z_tool", "a_tool"]);
  });

  it("空查询返回空数组：没有查询词就没有「相关」", () => {
    expect(searchTools(tools, "")).toEqual([]);
    expect(searchTools(tools, "   ")).toEqual([]);
  });

  it("排除已可见的工具，并按 limit 截断", () => {
    const many = discoverTools(Array.from({ length: 20 }, (_, i) => spec(`srv__t${i}`, "批量")));
    const hits = searchTools(many, "批量", { limit: 5 });
    expect(hits).toHaveLength(5);
    const excluded = new Set([hits[0]?.name as string]);
    const again = searchTools(many, "批量", { exclude: excluded, limit: 5 });
    expect(again.map((t) => t.name)).not.toContain(hits[0]?.name);
  });

  it("无命中返回空数组（不是全量兜底）", () => {
    expect(searchTools(tools, "不存在的关键词")).toEqual([]);
  });
});

describe("searchTools 跨语言（英文目录 + 中文查询）", () => {
  // 真实场景：MCP 服务是英文名、英文描述，用户和模型用中文搜。
  const english = discoverTools([
    spec("windows-desktop__screenshot", "Capture the screen and return a PNG image"),
    spec("windows-desktop__click", "Click at the given screen coordinates"),
    spec("windows-desktop__scroll", "Scroll the active window"),
    spec("scrapling__browser_fetch", "Fetch a web page with a headless browser"),
  ]);

  it("「截图」命中 screenshot/snapshot", () => {
    expect(searchTools(english, "截图")[0]?.name).toBe("windows-desktop__screenshot");
  });

  it("「截个图」这种口语也命中", () => {
    expect(searchTools(english, "帮我截个图")[0]?.name).toBe("windows-desktop__screenshot");
  });

  it("「点击一下」命中 click", () => {
    expect(searchTools(english, "点击一下")[0]?.name).toBe("windows-desktop__click");
  });

  it("「打开网页」命中 browser_fetch", () => {
    expect(searchTools(english, "打开网页")[0]?.name).toBe("scrapling__browser_fetch");
  });

  it("纯英文查询仍然按原逻辑工作", () => {
    expect(searchTools(english, "scroll")[0]?.name).toBe("windows-desktop__scroll");
  });

  it("中英混排查询（click截图）里的 ASCII 词不被丢弃（d.412 回归）", () => {
    const names = searchTools(english, "click截图").map((t) => t.name);
    expect(names).toContain("windows-desktop__click");
    expect(names).toContain("windows-desktop__screenshot");
  });
});
