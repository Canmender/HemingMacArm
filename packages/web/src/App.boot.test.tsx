import { useEffect, useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import { App } from "./App.js";
import { useAuthStore } from "./store/auth.js";
import { useUiStore } from "./store/ui.js";
import { setToken, fetchMe, ApiError } from "./lib/api.js";

// 启动动画集成用例独立成文件：BootWave 换成可控桩（不自动完成），
// 专注验证「主界面从 T=0 就挂载（动画只是遮罩）」与「登录态恢复在动画期间后台完成」。
// 组件自身的揭示行为见 components/BootWave.test.tsx。
vi.mock("./lib/appPresence.js", () => ({ useAppPresence: () => undefined }));
vi.mock("./components/LoginPage.js", () => ({ LoginPage: () => <div>LoginPage</div> }));
// 2.0 的已登录界面是 V2Shell（共创桌 + 灵动岛 + 悬浮件）：这里只桩掉整块壳，
// 启动动画的时序才是本文件要验的东西。
vi.mock("./components/v2/V2Shell.js", () => ({
  V2Shell: () => <div>V2Shell</div>,
}));

// 只桩掉网络函数：getToken/setToken/restore 走真实实现（getToken 读模块内 token）。
vi.mock("./lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./lib/api.js")>();
  return {
    ...actual,
    fetchMe: vi.fn(),
  };
});

/** 可控 BootWave 桩：渲染时记录最新 onDone 与 props，由测试手动触发；未完成时遮罩仍在。 */
let bootDoneFns: Array<() => void> = [];
let bootProps: Array<{ ripplePlacement?: string }> = [];
vi.mock("./components/BootWave.js", () => ({
  BootWave: (props: { onDone: () => void; ripplePlacement?: string }) => {
    const [done, setDone] = useState(false);
    useEffect(() => {
      bootProps.push({ ripplePlacement: props.ripplePlacement });
      bootDoneFns.push(() => { setDone(true); props.onDone(); });
    }, [props.onDone, props.ripplePlacement]);
    return done ? null : <div>BootWave</div>;
  },
}));

const alice = { id: "u1", username: "alice", displayName: "爱丽丝" };

describe("App 启动动画集成", () => {
  beforeEach(() => {
    bootDoneFns = [];
    bootProps = [];
    localStorage.clear();
    setToken(null);
    vi.mocked(fetchMe).mockReset();
    vi.mocked(fetchMe).mockResolvedValue(alice);
    useAuthStore.setState({ token: null, user: null, status: "idle", error: null });
    useUiStore.setState({
      page: "home", activeConversationId: null,
      pendingAttachment: null,
    });
    // jsdom 的 innerWidth 默认 1024；统一按宽窗 1280 跑，避免启动用例被窄窗布局干扰。
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1280 });
  });

  afterEach(() => { bootDoneFns = []; bootProps = []; });

  it("未登录时：登录页在 T=0 就已挂载（遮罩只是盖在上面），动画结束后遮罩消失", async () => {
    render(<App />);

    // 主界面不等动画：遮罩与登录页同时存在，遮罩负责先遮住它
    expect(screen.getByText("BootWave")).toBeTruthy();
    expect(screen.getByText("LoginPage")).toBeTruthy();

    await act(async () => { bootDoneFns[0]?.(); });
    await waitFor(() => { expect(screen.queryByText("BootWave")).toBeNull(); });
    expect(screen.getByText("LoginPage")).toBeTruthy();
  });


  it("真实登录成功：先叠挂主画桌，680ms 后卸载登录覆盖层", async () => {
    render(<App />);
    expect(screen.getByText("LoginPage")).toBeTruthy();
    expect(screen.queryByText("V2Shell")).toBeNull();

    act(() => {
      useAuthStore.setState({ token: "t1", user: alice, status: "authed", error: null });
      setToken("t1");
    });

    expect(screen.getByText("LoginPage")).toBeTruthy();
    expect(screen.getByText("V2Shell")).toBeTruthy();

    await new Promise((resolve) => setTimeout(resolve, 720));
    await waitFor(() => expect(screen.queryByText("LoginPage")).toBeNull());
    expect(screen.getByText("V2Shell")).toBeTruthy();
  });

  // 核心回归：restore() 必须在动画播放期间后台完成，而不是动画结束后才开始。
  // 否则已登录用户会在启动动画刚结束时撞见一帧「加载中…」。
  it("已登录时：动画还在播时登录态已恢复，动画结束后直接是主界面（无「加载中…」）", async () => {
    setToken("t1");
    useAuthStore.setState({ token: "t1", user: null, status: "pending", error: null });

    render(<App />);
    // 动画未完成：遮罩仍在
    expect(screen.getByText("BootWave")).toBeTruthy();

    // 恢复在遮罩之下完成
    await waitFor(() => { expect(fetchMe).toHaveBeenCalledTimes(1); });
    await waitFor(() => { expect(useAuthStore.getState().status).toBe("authed"); });
    expect(useAuthStore.getState().user?.username).toBe("alice");
    // 恢复完成时动画仍未结束 —— 证明 restore 与动画并行，而非串行
    expect(screen.getByText("BootWave")).toBeTruthy();

    await act(async () => { bootDoneFns[0]?.(); });
    // 遮罩一撤就是主界面（V2Shell），中间没有任何「加载中…」
    expect(screen.getByText("V2Shell")).toBeTruthy();
    expect(screen.queryByText("加载中…")).toBeNull();
    expect(screen.queryByText("BootWave")).toBeNull();
  });

  it("无 token 时：动画期间不发恢复请求", async () => {
    render(<App />);
    expect(screen.getByText("BootWave")).toBeTruthy();
    expect(screen.getByText("LoginPage")).toBeTruthy();
    await act(async () => { await Promise.resolve(); });
    expect(fetchMe).not.toHaveBeenCalled();
  });

  // 规格 §7：动画不可跳过（不响应点击/键盘）。主界面从 T=0 就活着，
  // 必须用 inert 把整个子树从交互/焦点中摘出去，否则启动期间点击会命中看不见的按钮。
  it("动画期间主界面容器 inert，动画结束后解除", async () => {
    const { container } = render(<App />);
    const shell = container.firstElementChild as HTMLElement;

    // 已挂载（遮罩之下）但不可交互
    expect(screen.getByText("LoginPage")).toBeTruthy();
    expect(shell.hasAttribute("inert")).toBe(true);

    await act(async () => { bootDoneFns[0]?.(); });
    await waitFor(() => { expect(screen.queryByText("BootWave")).toBeNull(); });
    expect((container.firstElementChild as HTMLElement).hasAttribute("inert")).toBe(false);
  });

  it("恢复失败（token 失效）时：动画期间就已回落到登录页，结束后不会闪现加载态", async () => {
    setToken("stale");
    useAuthStore.setState({ token: "stale", user: null, status: "pending", error: null });
    vi.mocked(fetchMe).mockRejectedValue(new ApiError(401, "unauthorized"));

    render(<App />);
    expect(screen.getByText("BootWave")).toBeTruthy();
    await waitFor(() => { expect(useAuthStore.getState().status).toBe("idle"); });

    await act(async () => { bootDoneFns[0]?.(); });
    await waitFor(() => { expect(screen.queryByText("BootWave")).toBeNull(); });
    expect(screen.getByText("LoginPage")).toBeTruthy();
    expect(screen.queryByText("加载中…")).toBeNull();
  });

  // ── 体验优化轮 C 轨：启动圆环落位 ──

  it("登录页启动动画：圆环只在右半区扩散（不再横穿登录卡）", () => {
    render(<App />);
    expect(screen.getByText("BootWave")).toBeTruthy();
    expect(bootProps.at(-1)?.ripplePlacement).toBe("right");
  });

  it("已登录启动：圆环保持中心扩散（其它页不变）", async () => {
    setToken("t1");
    useAuthStore.setState({ token: "t1", user: null, status: "pending", error: null });
    render(<App />);
    expect(bootProps.at(-1)?.ripplePlacement).toBe("center");
    await waitFor(() => { expect(useAuthStore.getState().status).toBe("authed"); });
  });

});
