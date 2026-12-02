/**
 * d.39 App 生命周期（2.0 单屏壳）。
 *
 * 2.0 没有页面路由：登录后只有一张共创桌，唯一的应用级连接是在场连接（useAppPresence）。
 * 这里锁三件事：未登录不建连、已登录只建一条在场连接、通知点击把目标会话交给浮层。
 */
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { App } from "../App.js";
import { useAuthStore } from "../store/auth.js";
import { useChatStore } from "../store/chat.js";
import { useUiStore } from "../store/ui.js";
import { setNotificationStorage } from "../store/notifications.js";
import { setToken } from "./api.js";
import { resetChatSocketPresenceForTest } from "./chatSocketPresence.js";
import { connectWs } from "./ws.js";

// 启动动画自动完成，避免遮罩挡住壳。
vi.mock("../components/BootWave.js", () => ({
  BootWave: ({ onDone }: { onDone: () => void }) => {
    useEffect(() => {
      onDone();
    }, [onDone]);
    return null;
  },
}));

// 桩掉真实 WebSocket：每次 connectWs 返回独立句柄，供配平统计。
vi.mock("./ws.js", () => ({
  connectWs: vi.fn(() => ({ send: vi.fn(), close: vi.fn() })),
}));

const alice = { id: "u1", username: "alice", displayName: "爱丽丝" };
const c1 = {
  id: "c1",
  type: "agent" as const,
  agent: {
    id: "system-assistant",
    owner_id: null,
    name: "和小鸣",
    avatar: null,
    description: "官方",
  },
  unreadCount: 0,
  lastMessageAt: null,
};

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url === "/api/me") return Promise.resolve(jsonRes(alice));
    if (url === "/api/files") return Promise.resolve(jsonRes([]));
    if (url === "/api/files/usage")
      return Promise.resolve(jsonRes({ used: 0, quota: 200 * 1024 * 1024 }));
    if (url === "/api/health") return Promise.resolve(jsonRes({ ok: true }));
    if (url === "/api/conversations" || url.startsWith("/api/conversations?"))
      return Promise.resolve(jsonRes([c1]));
    if (url === "/api/agents") return Promise.resolve(jsonRes([]));
    if (url.startsWith("/api/e2e/keys")) return Promise.resolve(jsonRes({ ok: true }));
    if (/^\/api\/conversations\/[^/]+\/messages$/.test(url)) return Promise.resolve(jsonRes([]));
    return Promise.resolve(jsonRes({ error: "not found" }, 404));
  });
}

const mockConnect = vi.mocked(connectWs);

beforeEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  mockConnect.mockClear();
  setToken(null);
  resetChatSocketPresenceForTest();
  setNotificationStorage(null);
  useAuthStore.setState({ token: null, user: null, status: "idle", error: null });
  useChatStore.setState({
    conversations: [],
    messages: {},
    agentsRoster: [],
    messagesLoading: {},
    messagesError: {},
    streaming: {},
    streamOwner: {},
    plainById: {},
    pendingE2e: {},
  });
  useUiStore.setState({ page: "home", activeConversationId: null });
  delete (window as unknown as { __heming_notify?: unknown }).__heming_notify;
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { __heming_notify?: unknown }).__heming_notify;
});

function installBridge(): Array<(id: string | null) => void> {
  const cbs: Array<(id: string | null) => void> = [];
  window.__heming_notify = {
    message: vi.fn(),
    onOpen: (cb) => {
      cbs.push(cb);
      return () => {};
    },
  };
  return cbs;
}

async function renderAuthed(): Promise<void> {
  setToken("t1");
  useAuthStore.setState({ token: "t1", user: alice as never, status: "authed" });
  mockFetch();
  render(<App />);
  await waitFor(() => expect(screen.getByTestId("v2-shell")).toBeTruthy(), { timeout: 5000 });
}

describe("B3/B4. 登录态与通知点击", () => {
  it("B3: 未登录不建 WS 连接；通知点击被忽略", async () => {
    const onOpenCbs = installBridge();
    mockFetch();
    useUiStore.setState({ page: "home", activeConversationId: "keep-me" });
    render(<App />);
    await screen.findByTestId("v2-login");
    expect(mockConnect).not.toHaveBeenCalled();

    act(() => {
      for (const cb of onOpenCbs) cb("c-ghost");
    });
    expect(useUiStore.getState().activeConversationId).toBe("keep-me");
  });

  it("B4: 已登录时通知点击 → 目标会话被交给会话浮层", async () => {
    const onOpenCbs = installBridge();
    await renderAuthed();
    expect(onOpenCbs.length).toBeGreaterThan(0);

    act(() => {
      for (const cb of onOpenCbs) cb(c1.id);
    });
    expect(useUiStore.getState().activeConversationId).toBe(c1.id);
  });
});

describe("E4. 在场连接配平", () => {
  it("已登录只建一条应用级在场连接，不随桌面操作增减", async () => {
    await renderAuthed();
    expect(mockConnect).toHaveBeenCalledTimes(1);

    // 摆弄桌上的东西（开指挥舱、开浮窗、切浮层）不该再建连。
    act(() => {
      useUiStore.getState().openConversation("c1");
      useUiStore.getState().setPage("vault");
      useUiStore.getState().openConversation("c1");
    });
    await waitFor(() => expect(mockConnect).toHaveBeenCalledTimes(1));

    const handles = mockConnect.mock.results.map((r) => r.value as { close: ReturnType<typeof vi.fn> });
    expect(handles).toHaveLength(1);
    expect(handles[0].close).not.toHaveBeenCalled();
  });
});
