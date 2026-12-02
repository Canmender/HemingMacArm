import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { LoginPage } from "./LoginPage.js";
import { useAuthStore } from "../store/auth.js";
import { setToken } from "../lib/api.js";

describe("LoginPage", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    setToken(null);
    useAuthStore.setState({ token: null, user: null, status: "idle", error: null });
  });

  it("渲染登录表单（标题与用户名/密码可见标签）", () => {
    render(<LoginPage />);
    expect(screen.getByText("和鸣")).toBeInTheDocument();
    expect(screen.getByLabelText("用户名")).toBeInTheDocument();
    expect(screen.getByLabelText("密码")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "登录" })).toBeInTheDocument();
    expect(screen.getByTestId("login-auth-card")).toBeInTheDocument();
    expect(screen.getByTestId("login-team-card")).toBeInTheDocument();
  });

  it("仅登录：不渲染注册切换按钮与昵称输入（服务端注册默认 403）", () => {
    render(<LoginPage />);
    expect(screen.queryByRole("button", { name: "没有账号？注册" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "注册" })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("昵称")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "已有账号？登录" })).not.toBeInTheDocument();
  });

  it("提交调用 login：fetch 收到正确 body，成功后 store authed 并持久化 token", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({ token: "t1", user: { id: "u1", username: "alice", displayName: "爱丽丝" } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    render(<LoginPage />);
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "secret123" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    await waitFor(() => expect(useAuthStore.getState().status).toBe("authed"));
    const s = useAuthStore.getState();
    expect(s.token).toBe("t1");
    expect(s.user?.username).toBe("alice");
    expect(localStorage.getItem("heming.token")).toBe("t1");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/auth/login");
    expect(init.body).toBe(JSON.stringify({ username: "alice", password: "secret123" }));
  });

  it("登录失败显示错误文案、store 置 error 且不写 token", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "invalid credentials" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
    render(<LoginPage />);
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "wrongpass" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByText("用户名或密码不正确")).toBeInTheDocument();
    const s = useAuthStore.getState();
    expect(s.status).toBe("error");
    expect(localStorage.getItem("heming.token")).toBeNull();
  });

  it("改输入即清掉上一次的失败提示（错误不追着用户走、aria-invalid 复位）", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "invalid credentials" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
    render(<LoginPage />);
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));
    expect(await screen.findByText("用户名或密码不正确")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "wrong2" } });
    expect(screen.queryByText("用户名或密码不正确")).not.toBeInTheDocument();
    expect(screen.getByLabelText("密码")).not.toHaveAttribute("aria-invalid");
    expect(useAuthStore.getState().status).toBe("idle");
  });

  it("登录页不再塞入冗余的账号来源说明", () => {
    render(<LoginPage />);
    expect(screen.queryByText(/账号由团队管理员开通/)).toBeNull();
  });

  // ── 蓝图插线布局 ──

  it("使用全屏蓝图底布与两张可交互卡片", () => {
    render(<LoginPage />);
    const root = screen.getByTestId("v2-login");
    expect(root.className).toContain("v2-login");
    expect(root.querySelector(".v2-login-grid")).not.toBeNull();
    expect(screen.getByTestId("login-drag-strip")).toBeInTheDocument();
    expect(screen.getByTestId("login-auth-card")).toHaveAttribute("aria-label", "成员身份");
    expect(screen.getByTestId("login-team-card")).toHaveAttribute("aria-label", "团队共创桌");
    expect(screen.getByRole("button", { name: "拖出导线接入团队共创桌" })).toBeInTheDocument();
  });

  it("左侧身份卡显示真实输入首字，右侧只显示抽象席位，不写假成员", () => {
    render(<LoginPage />);
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } });
    expect(screen.getByText("alice")).toBeInTheDocument();
    expect(screen.getAllByText("A")).toHaveLength(2);
    expect(screen.queryByText(/林晚|周叙|沈迟/)).not.toBeInTheDocument();
  });

  it("不再提供离线/本机工作台入口", () => {
    render(<LoginPage />);
    expect(screen.queryByText(/离线|本地工作台|本机草图/)).toBeNull();
  });

  it("密码可显隐切换", () => {
    render(<LoginPage />);
    const password = screen.getByLabelText("密码");
    expect(password).toHaveAttribute("type", "password");
    fireEvent.click(screen.getByRole("button", { name: "显示密码" }));
    expect(password).toHaveAttribute("type", "text");
    fireEvent.click(screen.getByRole("button", { name: "隐藏密码" }));
    expect(password).toHaveAttribute("type", "password");
  });
});

describe("LoginPage 无障碍（③-2）", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    setToken(null);
    useAuthStore.setState({ token: null, user: null, status: "idle", error: null });
  });

  it("字段有可访问名（不依赖 placeholder 当标签）", () => {
    render(<LoginPage />);
    expect(screen.getByLabelText("用户名")).toHaveAttribute("autocomplete", "username");
    expect(screen.getByLabelText("密码")).toHaveAttribute("autocomplete", "current-password");
  });

  it("登录失败：错误行 role=alert，输入框 aria-invalid + aria-describedby 指向它", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "invalid credentials" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );
    render(<LoginPage />);
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "wrong" } });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAttribute("id", "login-error");
    expect(alert).toHaveTextContent("用户名或密码不正确");
    for (const field of [screen.getByLabelText("用户名"), screen.getByLabelText("密码")]) {
      expect(field).toHaveAttribute("aria-invalid", "true");
    }
    // 用户名只关联错误行；密码还要关联常驻的大写锁定 live region
    expect(screen.getByLabelText("用户名")).toHaveAttribute("aria-describedby", "login-error");
    expect(screen.getByLabelText("密码")).toHaveAttribute(
      "aria-describedby",
      "login-error login-capslock",
    );
  });

  it("输入框与提交按钮带可见焦点环（键盘 Tab 能看到）", () => {
    render(<LoginPage />);
    expect(screen.getByLabelText("用户名").className).toContain("v2-login-input");
    expect(screen.getByLabelText("密码").className).toContain("v2-login-input");
    expect(screen.getByRole("button", { name: "登录" }).className).toContain("v2-login-enter");
  });
});

describe("LoginPage · 输入辅助", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    setToken(null);
    useAuthStore.setState({ token: null, user: null, status: "idle", error: null });
  });

  it("大写锁定开启时提示出现，并通过 aria-describedby 挂在密码框上", () => {
    render(<LoginPage />);
    const pwd = screen.getByLabelText("密码");
    expect(pwd).toHaveAttribute("aria-describedby", "login-capslock");
    // jsdom 的 KeyboardEvent 不会真的带修饰键状态：直接覆写 getModifierState 模拟 CapsLock
    const capsEvent = (on: boolean) => {
      const ev = new KeyboardEvent("keydown", { key: "a", bubbles: true });
      Object.defineProperty(ev, "getModifierState", { value: () => on });
      return ev;
    };
    fireEvent(pwd, capsEvent(true));
    expect(screen.getByText("大写锁定已开启")).toBeInTheDocument();
    fireEvent(pwd, capsEvent(false));
    // 关灯后换成 sr-only 常驻容器，文字清空（live region 不重建）
    expect(screen.queryByText("大写锁定已开启")).not.toBeInTheDocument();
    expect(document.getElementById("login-capslock")).toHaveClass("sr-only");
  });

  it("打开页面时焦点落在用户名（焦点无处可去时）", async () => {
    render(<LoginPage />);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("用户名")));
  });

  it("已经有别处焦点时不抢焦点", async () => {
    render(<LoginPage />);
    const submit = screen.getByRole("button", { name: "登录" });
    submit.focus();
    // 等一帧，确认 rAF 里的 guard 不会把焦点夺回用户名
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(document.activeElement).toBe(submit);
  });
});
