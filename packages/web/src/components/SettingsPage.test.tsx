import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { SettingsPage, SETTINGS_HIGHLIGHT_MS, appVersionLabel } from "./SettingsPage.js";
import { BOOT_SOUND_KEY } from "./BootWave.js";
import { useAuthStore } from "../store/auth.js";
import { useThemeStore } from "../store/theme.js";
import { useUiStore } from "../store/ui.js";
import { setToken } from "../lib/api.js";
import { stripInline } from "../lib/changelogUi.js";
import { CHANGELOG } from "../generated/changelog.js";
import { RELEASE_NOTES } from "../generated/releaseNotes.js";
import { getThemeMode, setThemeMode } from "../lib/theme.js";
import { resetSecureStorageState, secureGetItem, secureSetItem } from "../lib/secureStorage.js";

declare const __APP_VERSION__: string;

const alice = { id: "u1", username: "alice", displayName: "爱丽丝" };

/**
 * 切到设置区的某个分组标签。
 * 设置区已改为上侧横向标签页、一次只渲染一个分组，
 * 所以测「个人资料/外观/关于/高级」里的东西前必须先切过去。
 */
function goTab(name: "个人资料" | "高级" | "外观" | "关于"): void {
  fireEvent.click(screen.getByRole("tab", { name }));
}

/** REQ-009：更新日志改为按需加载，测试需先点入口再等异步列表出现。 */
async function openChangelogArchive(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "查看更新日志" }));
  await waitFor(() => {
    expect(screen.getAllByRole("button", { name: /^更新日志 d\./ }).length).toBeGreaterThan(0);
  });
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SettingsPage 个人资料", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    setToken("t1");
    useAuthStore.setState({
      token: "t1",
      user: { ...alice },
      status: "authed",
      error: null,
    });
  });

  it("渲染个人资料卡片：默认头像图标、昵称回填且 maxLength 64、上传与保存控件", () => {
    render(<SettingsPage />);
    // 标签名与卡片标题同名；标题现在是真正的 h2（大纲/门禁需要），用 heading role 精确取，
    // 避免匹配到同一文案的分区页签按钮。
    expect(screen.getByRole("heading", { name: "个人资料" })).toBeInTheDocument();
    const nameInput = screen.getByLabelText("昵称");
    expect(nameInput).toHaveValue("爱丽丝");
    expect(nameInput).toHaveAttribute("maxlength", "64");
    const fileInput = screen.getByLabelText("上传头像");
    expect(fileInput).toHaveAttribute("accept", "image/*");
    expect(screen.getByRole("button", { name: "保存" })).toBeInTheDocument();
    // 无头像 → 默认人形图标（不渲染 img）
    expect(screen.queryByAltText("当前头像")).not.toBeInTheDocument();
  });

  it("保存昵称调用 PUT /api/me，成功后 store user 更新并显示「已保存」", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(jsonRes({ ...alice, displayName: "新昵称" }));

    render(<SettingsPage />);
    fireEvent.change(screen.getByLabelText("昵称"), { target: { value: "新昵称" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(screen.getByText("已保存")).toBeInTheDocument());
    expect(useAuthStore.getState().user?.displayName).toBe("新昵称");

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/me");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({ displayName: "新昵称" });
  });

  it("保存失败显示错误文案，不显示「已保存」且 store user 不变", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonRes({ error: "boom" }, 500));

    render(<SettingsPage />);
    fireEvent.change(screen.getByLabelText("昵称"), { target: { value: "新昵称" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    // 读屏要能立刻播报：错误必须是 alert，而不是一段静态红字
    expect(await screen.findByRole("alert")).toHaveTextContent("boom");
    expect(screen.queryByText("已保存")).not.toBeInTheDocument();
    expect(useAuthStore.getState().user?.displayName).toBe("爱丽丝");
  });

  it("选择小图上传：预览 <img> data URL，保存 body 携带头像", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { displayName: string; avatar?: string };
        return Promise.resolve(jsonRes({ ...alice, ...body }));
      }
      return Promise.resolve(jsonRes({ error: "not found" }, 404));
    });

    render(<SettingsPage />);
    const png = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("上传头像"), { target: { files: [png] } });

    const img = await screen.findByAltText("当前头像");
    expect(img.getAttribute("src")).toMatch(/^data:image\/png;base64,/);

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.getByText("已保存")).toBeInTheDocument());

    const put = fetchMock.mock.calls.find(
      (c) => String(c[0]) === "/api/me" && (c[1] as RequestInit)?.method === "PUT",
    );
    expect(put).toBeTruthy();
    const body = JSON.parse(String((put![1] as RequestInit).body)) as { avatar?: string };
    expect(body.avatar).toMatch(/^data:image\/png;base64,/);
    expect(useAuthStore.getState().user?.avatar).toMatch(/^data:image\/png;base64,/);
  });

  it("超 449KB（449_001 字节）头像拒绝并提示，未生成预览", async () => {
    vi.spyOn(globalThis, "fetch");
    render(<SettingsPage />);
    const big = new File([new Uint8Array(449_001)], "big.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("上传头像"), { target: { files: [big] } });

    expect(await screen.findByText(/不能超过约 449KB/)).toBeInTheDocument();
    expect(screen.queryByAltText("当前头像")).not.toBeInTheDocument();
    expect(vi.mocked(globalThis.fetch)).not.toHaveBeenCalled();
  });

  it("449_000 字节头像放行（上限边界内，不再报错）", async () => {
    render(<SettingsPage />);
    const ok = new File([new Uint8Array(449_000)], "ok.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("上传头像"), { target: { files: [ok] } });

    await waitFor(() => expect(screen.getByAltText("当前头像")).toBeInTheDocument());
    expect(screen.queryByText(/不能超过约 449KB/)).not.toBeInTheDocument();
  });

  it("保存成功后再选头像文件：复位「已保存」状态（与昵称 onChange 一致）", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { displayName: string };
        return Promise.resolve(jsonRes({ ...alice, ...body }));
      }
      return Promise.resolve(jsonRes({ error: "not found" }, 404));
    });

    render(<SettingsPage />);
    fireEvent.change(screen.getByLabelText("昵称"), { target: { value: "新昵称" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.getByText("已保存")).toBeInTheDocument());

    // 选文件后 saved 复位（昵称 onChange 已是此行为，头像选择保持一致）
    const png = new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" });
    fireEvent.change(screen.getByLabelText("上传头像"), { target: { files: [png] } });
    await waitFor(() => expect(screen.queryByText("已保存")).not.toBeInTheDocument());
  });

  it("非图片文件拒绝并提示", async () => {
    render(<SettingsPage />);
    const txt = new File(["x"], "a.txt", { type: "text/plain" });
    fireEvent.change(screen.getByLabelText("上传头像"), { target: { files: [txt] } });

    expect(await screen.findByText(/请选择图片文件/)).toBeInTheDocument();
    expect(screen.queryByAltText("当前头像")).not.toBeInTheDocument();
  });

  it("「高级」分组只保留本机设置卡；模型接入已移到「模型」页", () => {
    render(<SettingsPage />);
    // 设置区已标签化：默认停在「个人资料」，切到「高级」才渲染这些卡
    expect(screen.queryByText("上下文预算")).not.toBeInTheDocument();
    goTab("高级");
    // 模型连接卡已搬到导航「模型」页：设置区不再出现网关地址/Key 这类字段
    expect(screen.queryByLabelText("magpie 网关地址")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("magpie 网关 Key")).not.toBeInTheDocument();
    expect(screen.getByText("上下文预算")).toBeInTheDocument();
    // 切回「个人资料」后本组卡卸载（一次只渲染当前分组）
    goTab("个人资料");
    expect(screen.queryByText("上下文预算")).not.toBeInTheDocument();
  });

  it("上下文预算卡：不再有手填预算，只有两个开关，改动即时落盘", () => {
    render(<SettingsPage />);
    goTab("高级");
    expect(screen.getByText("上下文预算")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "启用上下文预算" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.queryByLabelText("预算")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "用模型生成早期摘要" }));
    expect(JSON.parse(localStorage.getItem("heming.context.v1") as string).llmSummary).toBe(false);
  });
});

describe("设置区 密钥存储状态", () => {
  function stubSecrets(opts: { available?: boolean; failEncrypt?: boolean } = {}) {
    (window as unknown as { __heming_secrets?: unknown }).__heming_secrets = {
      available: opts.available !== false,
      encrypt: (plain: string) =>
        opts.failEncrypt ? null : `enc:${Buffer.from(plain, "utf8").toString("base64")}`,
      decrypt: (data: string) =>
        data.startsWith("enc:") ? Buffer.from(data.slice(4), "base64").toString("utf8") : null,
    };
  }

  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    delete (window as unknown as { __heming_secrets?: unknown }).__heming_secrets;
    resetSecureStorageState();
    setToken("t1");
    useAuthStore.setState({ token: "t1", user: { ...alice }, status: "authed", error: null });
  });

  afterEach(() => {
    delete window.__heming_secrets;
    resetSecureStorageState();
  });

  it("浏览器环境：如实说明不加密", () => {
    render(<SettingsPage />);
    goTab("高级");
    expect(screen.getByText(/浏览器端不落安全存储/)).toBeInTheDocument();
  });

  it("桌面桥可用：显示已加密与平台名", () => {
    stubSecrets();
    render(<SettingsPage />);
    goTab("高级");
    expect(screen.getByText(/密钥与本地数据已用系统安全存储加密/)).toBeInTheDocument();
    // jsdom 没有 window.heming.platform → 默认分支「系统密钥环」
    expect(screen.getByText(/系统密钥环/)).toBeInTheDocument();
  });

  it("桌面桥在但加密失败：点名明文保存的键", () => {
    stubSecrets({ failEncrypt: true });
    secureSetItem("heming.llmConfigs", "{}");
    render(<SettingsPage />);
    goTab("高级");
    expect(screen.getByText(/以下内容未能加密/)).toBeInTheDocument();
    expect(screen.getByText(/旧模型连接/)).toBeInTheDocument();
  });

  it("系统安全存储不可用：说明新写入将明文，并点名已落明文的键", () => {
    stubSecrets({ available: false });
    secureSetItem("heming.mcp.servers.v1", "{}"); // 不可用 → 记入明文清单
    render(<SettingsPage />);
    goTab("高级");
    expect(screen.getByText(/本机安全存储不可用/)).toBeInTheDocument();
    expect(screen.getByText(/新写入的密钥与本地数据将以明文保存/)).toBeInTheDocument();
    expect(screen.getByText(/MCP 服务请求头/)).toBeInTheDocument();
  });

  it("既有密文解不开时，与「新写入明文」的提示并存而不矛盾", () => {
    stubSecrets({ available: false });
    localStorage.setItem("heming.llmConfigs", JSON.stringify({ __hemingEnc: "v1", data: "x" }));
    secureSetItem("heming.mcp.servers.v1", "{}");
    // 模拟启动读取：真实应用启动时 store 初始化会读到这枚旧信封；
    // 本文件里 store 在 import 期已初始化（早于本用例写入），故在此显式触发同一条读取路径。
    secureGetItem("heming.llmConfigs");
    render(<SettingsPage />);
    goTab("高级");
    expect(screen.getByText(/新写入的密钥与本地数据将以明文保存/)).toBeInTheDocument();
    expect(screen.getByText(/无法在本机解密/)).toBeInTheDocument();
    expect(screen.getByText(/旧模型连接/)).toBeInTheDocument();
  });

  it("旧密文被备份后，卡片明确告知用户可以找回", () => {
    stubSecrets();
    (window as unknown as { __heming_secrets: { decrypt: () => null } }).__heming_secrets.decrypt = () => null;
    localStorage.setItem("heming.llmConfigs", JSON.stringify({ __hemingEnc: "v1", data: "x" }));
    secureGetItem("heming.llmConfigs"); // 标记解不开
    secureSetItem("heming.llmConfigs", "{}"); // 覆盖前备份
    render(<SettingsPage />);
    goTab("高级");
    expect(screen.getByText(/已在本机原样备份/)).toBeInTheDocument();
    expect(screen.getByText(/旧模型连接/)).toBeInTheDocument();
  });
});

describe("设置区版本展示", () => {
  afterEach(() => {
    delete window.__heming_version;
  });

  it("桌面端展示 preload 注入的 5 段版本", () => {
    window.__heming_version = "d.0.1.0.0";
    expect(appVersionLabel()).toBe("d.0.1.0.0");
  });

  it("拿不到注入版本时回落到构建版本（浏览器/网页端也显示真实版本号，而不是「桌面版」）", () => {
    // 云端网页与桌面端共用同一份前端产物；浏览器里显示构建版本便于报障对照。
    // 断言与 __APP_VERSION__ 相等而不是写死版本串——每轮 bump 后这个用例仍然成立。
    expect(appVersionLabel()).toBe(__APP_VERSION__);
    window.__heming_version = "   ";
    expect(appVersionLabel()).toBe(__APP_VERSION__);
  });
});

describe("设置区 · 页面颜色", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("style");
    useThemeStore.setState({ accent: "#1a1a1a" });
  });

  it("点预设色板即写入 CSS 变量并落盘", () => {
    render(<SettingsPage />);
    goTab("外观");
    fireEvent.click(screen.getByRole("button", { name: "主题色 靛蓝" }));
    expect(useThemeStore.getState().accent).toBe("#2f5bd7");
    expect(document.documentElement.style.getPropertyValue("--heming-accent")).toBe("#2f5bd7");
    expect(document.documentElement.style.getPropertyValue("--heming-on-accent")).toBe("#ffffff");
    expect(JSON.parse(localStorage.getItem("heming.theme.v1") as string).accent).toBe("#2f5bd7");
  });

  it("自定义十六进制：合法即生效，非法给出可见提示且不改色", () => {
    render(<SettingsPage />);
    goTab("外观");
    const input = screen.getByLabelText("自定义主题色");
    fireEvent.change(input, { target: { value: "#abc" } });
    fireEvent.blur(input);
    expect(useThemeStore.getState().accent).toBe("#aabbcc");

    fireEvent.change(input, { target: { value: "红色" } });
    fireEvent.blur(input);
    expect(useThemeStore.getState().accent).toBe("#aabbcc");
    expect(screen.getByText(/请输入十六进制色/)).toBeInTheDocument();
  });

  it("自定义颜色保存后输入框显示归一化后的新值，不回退旧值", () => {
    render(<SettingsPage />);
    goTab("外观");
    const input = screen.getByLabelText("自定义主题色") as HTMLInputElement;
    expect(input.value).toBe("#1a1a1a");

    fireEvent.change(input, { target: { value: "#abc" } });
    fireEvent.blur(input);

    // 受控输入：值跟随 store 归一化结果，而不是闭包里未更新的旧 accent
    expect(input.value).toBe("#aabbcc");
    expect(screen.getByText("已生效")).toBeInTheDocument();
  });

  it("恢复默认 → 回墨色、清掉 DOM 变量，并刷新输入框", () => {
    useThemeStore.getState().setAccent("#2f5bd7");
    render(<SettingsPage />);
    goTab("外观");
    const input = screen.getByLabelText("自定义主题色") as HTMLInputElement;
    expect(input.value).toBe("#2f5bd7");

    fireEvent.click(screen.getByRole("button", { name: "恢复默认颜色" }));
    expect(useThemeStore.getState().accent).toBe("#1a1a1a");
    expect(document.documentElement.style.getPropertyValue("--heming-accent")).toBe("");
    expect(input.value).toBe("#1a1a1a");
  });
});

describe("设置区 · 头像恢复默认", () => {
  it("有头像时显示恢复按钮，点击后清空待保存的头像", () => {
    useAuthStore.setState({
      user: { ...alice, avatar: "data:image/png;base64,AAA" },
    });
    render(<SettingsPage />);
    goTab("个人资料");
    fireEvent.click(screen.getByRole("button", { name: "恢复默认头像" }));
    expect(screen.queryByRole("button", { name: "恢复默认头像" })).not.toBeInTheDocument();
    useAuthStore.setState({ user: alice });
  });
});

describe("设置区 · 更新日志卡", () => {
  afterEach(() => {
    delete window.__heming_version;
  });

  it("首屏只给轻量摘要，点「查看更新日志」才加载完整列表", async () => {
    render(<SettingsPage />);
    goTab("关于");
    const card = screen.getByRole("region", { name: "更新日志" });
    expect(card).toHaveTextContent("最近版本");
    expect(screen.queryByRole("button", { name: /^更新日志 d\./ })).not.toBeInTheDocument();
    await openChangelogArchive();
    expect(screen.getAllByRole("button", { name: /^更新日志 d\./ })).toHaveLength(20);
  });

  it("默认只列最近 20 条并可展开更早；版本对不上时不认「当前」，全部收起", async () => {
    window.__heming_version = "d.0.0.9.9";
    render(<SettingsPage />);
    goTab("关于");
    expect(screen.getByRole("region", { name: "更新日志" })).toBeInTheDocument();
    await openChangelogArchive();
    // 111 条平铺是一面墙（审计 P1-4）：默认只渲染最近 20 条
    expect(screen.getAllByRole("button", { name: /^更新日志 d\./ })).toHaveLength(20);
    for (const b of screen.getAllByRole("button", { name: /^更新日志 d\./ })) {
      expect(b).toHaveAttribute("aria-expanded", "false");
    }
    // 更早的版本在「显示更早的 N 个版本」之后才出现（数据本身在 lib/changelog.test.ts 校验）
    fireEvent.click(
      screen.getByRole("button", { name: new RegExp(`^显示更早的 ${CHANGELOG.length - 20} 个版本$`) }),
    );
    expect(screen.getByRole("button", { name: "更新日志 d.3.0.3.0" })).toBeInTheDocument();
  });

  it("点条目展开/收起：展开显示用户版发布说明，不展示工程细节", async () => {
    // 最新一条必须有用户版说明（docs/RELEASE-NOTES.md 与 CHANGELOG 同版本维护）
    const latestNotes = RELEASE_NOTES.find((n) => n.version === CHANGELOG[0].version);
    expect(latestNotes).toBeTruthy();
    window.__heming_version = CHANGELOG[0].version;
    render(<SettingsPage />);
    goTab("关于");
    await openChangelogArchive();
    const btn = screen.getByRole("button", { name: `更新日志 ${CHANGELOG[0].version}` });
    // 当前版本默认展开
    expect(btn).toHaveAttribute("aria-expanded", "true");
    // 用户版说明的要点可见；工程细节（如测试统计/文件名）不出现。
    // 断言按**渲染口径**比对（`stripInline` 会把 `code`/加粗去掉）：用户版说明里
    // 可以出现 `docs/PLUGIN-STANDARD.md` 这类行内代码，直接拿原始 bullet 比会误报。
    const card = screen.getByRole("region", { name: "更新日志" });
    expect(card).toHaveTextContent(stripInline(latestNotes!.bullets[0]));
    expect(card).not.toHaveTextContent(/web \d+ 文件/);

    fireEvent.click(btn);
    expect(btn).toHaveAttribute("aria-expanded", "false");
  });

  it("没有用户版说明的版本：展开只给「工程记录见 CHANGELOG.md」，不端出根因", async () => {
    // 找一个未收录进 RELEASE-NOTES 的版本（历史版本）
    const missing = CHANGELOG.find((e) => !RELEASE_NOTES.some((n) => n.version === e.version));
    expect(missing).toBeTruthy();
    // 当前版本用最新一条（默认展开的是它），missing 版本保持收起，点开看展开内容
    window.__heming_version = CHANGELOG[0].version;
    render(<SettingsPage />);
    goTab("关于");
    await openChangelogArchive();
    // 默认只列最近 20 条，先把完整的日志展开
    fireEvent.click(
      screen.getByRole("button", { name: new RegExp(`^显示更早的 ${CHANGELOG.length - 20} 个版本$`) }),
    );
    const btn = screen.getByRole("button", { name: `更新日志 ${missing!.version}` });
    // 历史版本默认收起，点开看展开内容
    fireEvent.click(btn);
    const card = screen.getByRole("region", { name: "更新日志" });
    expect(card).toHaveTextContent("这一版还没有用户版说明");
  });

  it("给当前版本打「当前」徽标", async () => {
    window.__heming_version = CHANGELOG[0].version;
    render(<SettingsPage />);
    goTab("关于");
    await openChangelogArchive();
    const card = screen.getByRole("region", { name: "更新日志" });
    const current = card.querySelector(`button[aria-label='更新日志 ${CHANGELOG[0].version}']`);
    expect(current?.textContent).toContain("当前");
  });
});

/** 挂 scrollIntoView stubs 并清掉（jsdom 原生没有该方法）。 */
function stubScrollIntoView(): ReturnType<typeof vi.fn> {
  const spy = vi.fn();
  (Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = spy;
  return spy;
}

describe("设置区 · 卡片搜索与定位（UX-E）", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    useThemeStore.setState({ accent: "#1a1a1a" });
    document.documentElement.removeAttribute("style");
    setToken("t1");
    useAuthStore.setState({ token: "t1", user: { ...alice }, status: "authed", error: null });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("空查询回到普通分区视图（搜索框常驻，不显示结果面板）", () => {
    render(<SettingsPage />);
    expect(screen.getByLabelText("搜索设置项")).toHaveValue("");
    expect(screen.queryByRole("region", { name: "设置搜索结果" })).toBeNull();
    // 普通视图仍在：个人资料卡
    expect(screen.getByLabelText("昵称")).toBeInTheDocument();
  });

  it("关键词跨分区命中：结果面板列出「卡片标题 · 分区」", () => {
    render(<SettingsPage />);
    fireEvent.change(screen.getByLabelText("搜索设置项"), { target: { value: "主题色" } });

    const panel = screen.getByRole("region", { name: "设置搜索结果" });
    expect(panel).toHaveTextContent("主题色");
    expect(panel).toHaveTextContent("· 外观");
    // 普通分区视图让位给结果面板
    expect(screen.queryByLabelText("昵称")).toBeNull();
  });

  it("输入后直接回车打开第一项（不用把鼠标挪到结果上）", () => {
    render(<SettingsPage />);
    const input = screen.getByLabelText("搜索设置项");
    fireEvent.change(input, { target: { value: "主题模式" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(screen.getByRole("tab", { name: "外观" })).toHaveAttribute("aria-selected", "true");
    expect(input).toHaveValue("");
    expect(document.querySelector('[data-settings-id="theme-mode"]')).not.toBeNull();
  });

  it("点结果：切到对应分区、滚动到卡片、高亮 2 秒后消失", async () => {
    const scrollSpy = stubScrollIntoView();
    render(<SettingsPage />);

    // 用假 setTimeout 只为验证 2 秒淡出；rAF 保持真实（高亮在下一帧挂上）
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.change(screen.getByLabelText("搜索设置项"), { target: { value: "主题色" } });
    fireEvent.click(screen.getByRole("button", { name: /主题色/ }));

    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    // 切到「外观」分区且锚点存在、带 ink 描边高亮
    expect(screen.getByRole("tab", { name: "外观" })).toHaveAttribute("aria-selected", "true");
    const anchor = document.querySelector<HTMLElement>('[data-settings-id="accent-color"]')!;
    expect(anchor).not.toBeNull();
    expect(anchor.className).toContain("outline-ink");
    expect(scrollSpy).toHaveBeenCalled();
    // 查询已清空（回到普通视图）
    expect(screen.getByLabelText("搜索设置项")).toHaveValue("");

    // 2 秒后自动消失
    act(() => {
      vi.advanceTimersByTime(SETTINGS_HIGHLIGHT_MS + 50);
    });
    expect(
      document.querySelector<HTMLElement>('[data-settings-id="accent-color"]')!.className,
    ).not.toContain("outline-ink");
  });

  it("命令面板 target=settings：投意图后直达卡片、高亮并消费意图（d.108）", async () => {
    const scrollSpy = stubScrollIntoView();
    render(<SettingsPage />);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    act(() => {
      useUiStore.getState().setPaletteIntent("focus-settings", { card: "accent-color" });
    });
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    expect(screen.getByRole("tab", { name: "外观" })).toHaveAttribute("aria-selected", "true");
    const anchor = document.querySelector<HTMLElement>('[data-settings-id="accent-color"]')!;
    expect(anchor.className).toContain("outline-ink");
    expect(scrollSpy).toHaveBeenCalled();
    // 一次性意图：消费后清空，不把设置页钉在这张卡上
    expect(useUiStore.getState().paletteIntent).toBeNull();
  });

  it("Esc：关闭结果面板并清空输入，回到普通分区视图", () => {
    render(<SettingsPage />);
    const input = screen.getByLabelText("搜索设置项");
    fireEvent.change(input, { target: { value: "更新" } });
    expect(screen.getByRole("region", { name: "设置搜索结果" })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(input).toHaveValue("");
    expect(screen.queryByRole("region", { name: "设置搜索结果" })).toBeNull();
    expect(screen.getByLabelText("昵称")).toBeInTheDocument();
  });

  it("没有匹配时给可行动的提示（不静默空白）", () => {
    render(<SettingsPage />);
    fireEvent.change(screen.getByLabelText("搜索设置项"), { target: { value: "zzz不存在" } });
    expect(screen.getByRole("region", { name: "设置搜索结果" })).toHaveTextContent(
      "没有匹配的设置项",
    );
  });

  it("点结果后再次输入会重新打开面板（状态不残留）", () => {
    stubScrollIntoView();
    render(<SettingsPage />);
    const input = screen.getByLabelText("搜索设置项");
    fireEvent.change(input, { target: { value: "主题色" } });
    fireEvent.click(screen.getByRole("button", { name: /主题色/ }));
    expect(screen.queryByRole("region", { name: "设置搜索结果" })).toBeNull();

    fireEvent.change(input, { target: { value: "主题色" } });
    expect(screen.getByRole("region", { name: "设置搜索结果" })).toHaveTextContent("主题色");
  });
});

/**
 * 外观页（精简外壳后删掉「导航栏」卡）：
 * - 顺序 主题模式 → 主题色（d.136 起「桌面小组件」卡挪到插件详情，外观区不再有它）；
 * - 「恢复默认外观」二次确认后一起复位主题模式/主题色。
 */
describe("设置区 · 外观与恢复默认外观", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.removeAttribute("style");
    document.documentElement.removeAttribute("data-theme");
    useThemeStore.setState({ accent: "#1a1a1a" });
    setThemeMode("system");
  });

  it("外观页顺序：主题模式 → 主题色，且不再出现桌面小组件/导航栏卡", () => {
    const { container } = render(<SettingsPage />);
    goTab("外观");
    const ids = Array.from(container.querySelectorAll<HTMLElement>("[data-settings-id]")).map(
      (el) => el.dataset.settingsId,
    );
    expect(ids).toEqual(["theme-mode", "accent-color", "boot-sound", "island"]);
    // d.136：桌面小组件的窗口设置挪到了插件区「插件详情」，外观区不该再有这张卡
    expect(container.querySelector('[data-settings-id="widgets"]')).toBeNull();
    expect(container.querySelector('[data-settings-id="nav-mode"]')).toBeNull();
    expect(container.textContent).not.toContain("桌面小组件");
  });

  it("外观卡片之间有统一间距（用户反馈卡片贴死）", () => {
    const { container } = render(<SettingsPage />);
    goTab("外观");
    // 外观区所有锚点共用一个 flex-col gap-3 容器：间距由容器统一给，不再依赖卡片自带 margin
    const wrap = container.querySelector<HTMLElement>('[data-settings-id="theme-mode"]')
      ?.parentElement;
    expect(wrap).not.toBeNull();
    expect(wrap!.className).toContain("flex-col");
    expect(wrap!.className).toContain("gap-3");
    expect(wrap!.querySelectorAll(":scope > [data-settings-id]").length).toBe(4);
  });

  // REQ-026：启动音的 localStorage 钥匙此前只被 BootWave 读，设置页没有可见入口。
  it("启动动画与提示音开关可见，且与 BOOT_SOUND_KEY 双向同步", () => {
    const first = render(<SettingsPage />);
    goTab("外观");
    const sw = screen.getByRole("switch", { name: "启动动画与提示音" });
    // 缺省开启（BootWave 的 legacyless 口径：非 "off" 即开）
    expect(sw).toHaveAttribute("aria-checked", "true");
    fireEvent.click(sw);
    expect(sw).toHaveAttribute("aria-checked", "false");
    expect(localStorage.getItem(BOOT_SOUND_KEY)).toBe("off");

    // 重新挂载后从 localStorage 恢复：不是只改了本地 UI 状态
    first.unmount();
    render(<SettingsPage />);
    goTab("外观");
    const again = screen.getByRole("switch", { name: "启动动画与提示音" });
    expect(again).toHaveAttribute("aria-checked", "false");
    fireEvent.click(again);
    expect(localStorage.getItem(BOOT_SOUND_KEY)).toBe("on");
    expect(again).toHaveAttribute("aria-checked", "true");
  });

  it("「恢复默认外观」二次确认：取消不动，确认后主题模式/主题色一起复位", () => {
    useThemeStore.getState().setAccent("#2f5bd7");
    setThemeMode("dark");

    render(<SettingsPage />);
    goTab("外观");

    // 取消：什么都不改
    fireEvent.click(screen.getByRole("button", { name: "恢复默认外观" }));
    const dialog = screen.getByRole("dialog", { name: "恢复默认外观" });
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(useThemeStore.getState().accent).toBe("#2f5bd7");
    expect(getThemeMode()).toBe("dark");

    // 确认：主题模式/主题色一起复位
    fireEvent.click(screen.getByRole("button", { name: "恢复默认外观" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "恢复默认外观" })).getByRole("button", {
        name: "恢复默认",
      }),
    );
    expect(useThemeStore.getState().accent).toBe("#1a1a1a");
    expect(getThemeMode()).toBe("system");
    // 主题模式卡跟着重置（key 重挂载后选中项回到「跟随系统」）
    expect(screen.getByRole("radio", { name: "主题模式 跟随系统" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });
});

/** REQ-023：全局随手问快捷键设置项（高级分组），桌面桥缺失时只读、存在时可读写。 */
describe("SettingsPage · 全局随手问快捷键（REQ-023）", () => {
  type Bridge = {
    getShortcut?: () => Promise<string>;
    setShortcut?: (shortcut: string) => Promise<{ ok: boolean; shortcut: string }>;
  };
  const win = () => window as Window & { __heming_quickAsk?: Bridge };

  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    setToken("t1");
    useAuthStore.setState({ token: "t1", user: { ...alice }, status: "authed", error: null });
    delete win().__heming_quickAsk;
  });
  afterEach(() => {
    delete win().__heming_quickAsk;
  });

  it("无桌面桥时显示默认值且只读，不谎称已生效", () => {
    render(<SettingsPage />);
    goTab("高级");
    const input = screen.getByLabelText("随手问快捷键");
    expect(input).toHaveValue("Alt+Space");
    expect(input).toBeDisabled();
    expect(screen.getByRole("button", { name: "保存快捷键" })).toBeDisabled();
    expect(screen.getByText("仅在桌面版可修改")).toBeInTheDocument();
  });

  it("有桌面桥时回填已保存快捷键并保存新值", async () => {
    const setShortcut = vi.fn().mockResolvedValue({ ok: true, shortcut: "Ctrl+K" });
    win().__heming_quickAsk = {
      getShortcut: vi.fn().mockResolvedValue("Ctrl+J"),
      setShortcut,
    };
    render(<SettingsPage />);
    goTab("高级");

    const input = screen.getByLabelText("随手问快捷键") as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe("Ctrl+J"));
    fireEvent.change(input, { target: { value: "Ctrl+K" } });
    fireEvent.click(screen.getByRole("button", { name: "保存快捷键" }));
    await waitFor(() => expect(setShortcut).toHaveBeenCalledWith("Ctrl+K"));
    await waitFor(() => expect(screen.getByText("已保存")).toBeInTheDocument());
  });
});

/** d.62-B 布局迁移守卫：页头走 PageShell、内容列收口到 760（d.138 起左对齐）。 */
describe("设置区布局（d.62-B）", () => {
  it("页头由 PageShell 提供（唯一 h1 + 副标题），内容列 760 左对齐", () => {
    render(<SettingsPage />);
    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveClass("ui-page-title");
    expect(headings[0]).toHaveTextContent("设置");
    expect(document.querySelector(".ui-page-sub")?.textContent).toContain("不用重启");
    // d.138 改回左对齐：760 的宽度上限保留（表单行不宜过长），但不再 mx-auto——
    // 居中会让设置页左边缘与首页/插件页对不上，同站出现两种对齐网格。
    const column = document.querySelector('[class*="max-w-[760px]"]');
    expect(column).not.toBeNull();
    expect(column?.className).not.toContain("mx-auto");
  });
});
