import { describe, expect, it, vi } from "vitest";
import {
  MAX_TOOL_IMAGES,
  MAX_TOOL_RESULT_CHARS,
  buildToolCatalog,
  executeToolCall,
  imagesFromContent,
  nearestToolNames,
  sanitizeSchema,
  toOpenAiTools,
  truncateToolResult,
} from "./bridge.js";
import type { HttpMcpClient } from "./httpClient.js";
import { readSpill, resetSpills } from "../spill/store.js";

/** 一台假客户端：只实现 callTool，其余方法给最小实现（测试不碰网络）。 */
function fakeClient(callTool: HttpMcpClient["callTool"]): HttpMcpClient {
  return {
    sessionId: "s",
    initialize: async () => ({}),
    listTools: async () => [],
    callTool,
  };
}

const catalog = buildToolCatalog([
  {
    serverId: "s1",
    serverName: "srv",
    tool: { name: "echo", description: "回声", inputSchema: { type: "object" } },
  },
]);

const echoName = catalog.entries[0]?.openAiName as string;

describe("truncateToolResult 等价性（A126）", () => {
  /** 旧实现：整段折成码点数组后按头/尾切片；用作逐字对照的参考版。 */
  function reference(text: string, maxChars: number): string {
    const raw = String(text ?? "");
    if (!Number.isFinite(maxChars) || maxChars <= 0) return raw;
    if (raw.length <= maxChars) return raw;
    const points = [...raw];
    if (points.length <= maxChars) return raw;
    const head = Math.floor(maxChars * (2 / 3));
    const tail = maxChars - head;
    const dropped = points.length - head - tail;
    return `${points.slice(0, head).join("")}\n\n…（工具结果过长：共 ${points.length} 字符，中间省略 ${dropped} 字符；完整内容已保存为 （未保存），用 tool_output_read 按 offset/limit 分段读回，比重新调用一次工具更省）…\n\n${points.slice(points.length - tail).join("")}`;
  }

  it("跨越代理对边界的随机语料与旧实现逐字一致", () => {
    const alphabet = ["a", "中", "😀", "\ud800", "\udc00", "\n", " "];
    let seed = 987654321;
    const next = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    const cases: string[] = [
      "x".repeat(99),
      `${"x".repeat(78)}😀${"y".repeat(40)}`,
      `${"😀".repeat(80)}tail`,
    ];
    for (let round = 0; round < 60; round++) {
      let text = "";
      for (let i = 0; i < 180; i++) text += alphabet[next() % alphabet.length] ?? "";
      cases.push(text);
    }
    for (const text of cases) {
      for (const max of [1, 3, 10, 60, 100, 120]) {
        expect(truncateToolResult(text, max, { spill: false }), `${max}/${text.slice(0, 12)}`).toBe(
          reference(text, max),
        );
      }
    }
  });
});

describe("工具名近邻提示", () => {
  it("同分近邻按码元而非 locale 定序，模型看到的报错文案跨机器一致（A116）", () => {
    // x_tool 与两个候选各差一个字符，分数相同；只剩 tie-break 决定顺序。
    expect(nearestToolNames("x_tool", ["a_tool", "Z_tool"])).toEqual(["Z_tool", "a_tool"]);
  });
});

describe("truncateToolResult", () => {
  it("未超上限时逐字返回（不做任何加工）", () => {
    const text = "短结果";
    expect(truncateToolResult(text)).toBe(text);
  });

  it("超上限时保留头 2/3 与尾 1/3，并写明省略了多少字符", () => {
    const head = "A".repeat(6000);
    const middle = "M".repeat(2000);
    const tail = "Z".repeat(2000);
    const out = truncateToolResult(head + middle + tail, 3000);

    expect(out.startsWith(head.slice(0, 2000))).toBe(true);
    expect(out.endsWith(tail.slice(-1000))).toBe(true);
    expect(out).toContain("省略");
    // 标记里的数字 = 原长 - 上限，模型据此判断要不要缩参数重查
    expect(out).toContain(String(10000 - 3000));
    // 中间那段必须真的被省略（否则等于没截断）
    expect(out).not.toContain("MMMM");
  });

  it("按码点保头保尾，不在 emoji 代理对中间劈出落单代理（d.412 回归）", () => {
    const out = truncateToolResult("ABCDE\u{1F600}XYZW", 10, { spill: false });
    const withoutPairs = out.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "");
    expect(/[\uD800-\uDFFF]/.test(withoutPairs)).toBe(false);
  });

  it("上限按码点计：emoji 的 UTF-16 长度超上限但码点数没超时不截断（A91）", () => {
    // 60 个emoji = 60 码点 / 120 UTF-16 码元；上限 100 应按码点视为未超限。
    const text = "\u{1F600}".repeat(60);
    const out = truncateToolResult(text, 100, { spill: false });
    expect(out).toBe(text);
    expect(out).not.toContain("省略");
  });

  it("超限时把完整内容留在溢出存储里，并给出可读回的 handle（d.181）", () => {
    const middle = "NEEDLE-42";
    const text = "A".repeat(5000) + middle + "Z".repeat(5000);
    const out = truncateToolResult(text, 3000);
    // 预览里不该出现中段内容（否则等于没截断），但必须留下 handle
    expect(out).not.toContain(middle);
    const match = /spill-(\d+)/.exec(out);
    expect(match).not.toBeNull();
    // 按 handle 读回，中段内容必须还在——这是「不再永久丢失」的直接证据
    const back = readSpill(`spill-${match![1]}`, 4000, 4000);
    expect(back.ok).toBe(true);
    if (back.ok) expect(back.text).toContain(middle);
  });
  it("默认不截断（d.350）：调用方明确给上限时才截", () => {
    // MAX_TOOL_RESULT_CHARS 仍在，但只是「显式传参时」的参考值：
    // 用户要求不要给工具结果设上限，否则长任务会被拦腰截断、看起来像会话中断。
    expect(MAX_TOOL_RESULT_CHARS).toBe(8000);
    expect(truncateToolResult("x".repeat(8001))).toHaveLength(8001);
    expect(truncateToolResult("x".repeat(90000))).toHaveLength(90000);
    expect(truncateToolResult("x".repeat(8001), MAX_TOOL_RESULT_CHARS)).toContain("省略");
  });
});

describe("executeToolCall", () => {
  it("把中断信号透传给客户端（用户点中断时在途请求要能收手）", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const callTool = vi.fn(async (_n: string, _a: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
      seen.push(opts?.signal);
      return { text: "ok", isError: false, content: [] };
    });
    const controller = new AbortController();
    const result = await executeToolCall(
      { name: echoName, arguments: "{}" },
      catalog,
      { clientFor: () => fakeClient(callTool as HttpMcpClient["callTool"]) },
      { signal: controller.signal },
    );

    expect(result.ok).toBe(true);
    expect(seen[0]).toBe(controller.signal);
  });

  it("调用前已被中断 → 不再发请求（副作用不该在中断后发生）", async () => {
    const callTool = vi.fn(async () => ({ text: "ok", isError: false, content: [] }));
    const controller = new AbortController();
    controller.abort();

    const result = await executeToolCall(
      { name: echoName, arguments: "{}" },
      catalog,
      { clientFor: () => fakeClient(callTool as HttpMcpClient["callTool"]) },
      { signal: controller.signal },
    );

    expect(callTool).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.text).toContain("已中断");
  });

  it("工具报错也完整回给模型（d.350 不再按长度截断）", async () => {
    const callTool = vi.fn(async () => ({
      text: "E".repeat(20000),
      isError: true,
      content: [],
    }));
    const result = await executeToolCall(
      { name: echoName, arguments: "{}" },
      catalog,
      { clientFor: () => fakeClient(callTool as HttpMcpClient["callTool"]) },
    );
    expect(result.ok).toBe(false);
    expect(result.text.startsWith("工具返回错误：")).toBe(true);
    expect(result.text).not.toContain("省略");
    expect(result.text.length).toBeGreaterThan(20000);
  });

  it("正常结果超长时也原样返回（d.350：不设内容上限）", async () => {
    const callTool = vi.fn(async () => ({
      text: "R".repeat(50000),
      isError: false,
      content: [],
    }));
    const result = await executeToolCall(
      { name: echoName, arguments: "{}" },
      catalog,
      { clientFor: () => fakeClient(callTool as HttpMcpClient["callTool"]) },
    );
    expect(result.ok).toBe(true);
    expect(result.text).toHaveLength(50000);
  });
});

describe("图片结构化（MCP 审计 D1）", () => {
  const png = "iVBORw0KGgoAAAANSUhEUg==";

  it("从 content 里取出 image 块，不再压成占位符", async () => {
    const client = fakeClient(async () => ({
      text: "已截图 1280x720",
      isError: false,
      content: [
        { type: "text", text: "已截图 1280x720" },
        { type: "image", data: png, mimeType: "image/png" },
      ],
    }));
    const result = await executeToolCall(
      { name: echoName, arguments: "{}" },
      catalog,
      { clientFor: () => client },
    );
    expect(result.ok).toBe(true);
    expect(result.images).toEqual([{ mimeType: "image/png", data: png }]);
    expect(result.text).toContain("已截图 1280x720");
    expect(result.text).toContain("已在下面单独附上");
  });

  it("没有图片时 images 字段不出现（不改变既有形状）", async () => {
    const client = fakeClient(async () => ({ text: "纯文本", isError: false, content: [{ type: "text", text: "纯文本" }] }));
    const result = await executeToolCall({ name: echoName, arguments: "{}" }, catalog, {
      clientFor: () => client,
    });
    expect(result.images).toBeUndefined();
  });

  it("图片数量有上限，超出的丢弃（防止一次吃穿预算）", () => {
    const content = Array.from({ length: MAX_TOOL_IMAGES + 3 }, () => ({
      type: "image",
      data: png,
      mimeType: "image/png",
    }));
    expect(imagesFromContent(content)).toHaveLength(MAX_TOOL_IMAGES);
  });

  it("超大图片（>4MB base64）直接丢弃", () => {
    expect(imagesFromContent([{ type: "image", data: "x".repeat(4_000_001), mimeType: "image/png" }])).toEqual([]);
  });
});

describe("inputSchema 清洗（MCP 审计 D5）", () => {
  it("缺 type/properties 的 schema 被补成合法 object", () => {
    expect(sanitizeSchema(undefined)).toEqual({ type: "object", properties: {} });
    expect(sanitizeSchema({})).toEqual({ type: "object", properties: {} });
    expect(sanitizeSchema({ type: "string" })).toEqual({ type: "object", properties: {} });
  });

  it("required 指向不存在的属性时会被剔除（否则供应商 400）", () => {
    const out = sanitizeSchema({
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path", "ghost"],
    });
    expect(out.required).toEqual(["path"]);
  });

  it("非法 properties 项被丢掉，additionalProperties 非布尔值时被丢弃", () => {
    const out = sanitizeSchema({
      properties: { ok: { type: "string" }, bad: "not-an-object", worse: [1] },
      additionalProperties: "no",
    });
    expect(Object.keys(out.properties as object)).toEqual(["ok"]);
    expect(out.additionalProperties).toBeUndefined();
  });

  it("toOpenAiTools 走同一套清洗（模型看到的就是校验后的声明）", () => {
    const c = buildToolCatalog([
      {
        serverId: "s1",
        serverName: "srv",
        tool: { name: "t", description: "d", inputSchema: { properties: {}, required: ["nope"] } },
      },
    ]);
    const tools = toOpenAiTools(c) as { function: { parameters: Record<string, unknown> } }[];
    expect(tools[0]?.function.parameters.type).toBe("object");
    expect(tools[0]?.function.parameters.required).toBeUndefined();
  });
});
