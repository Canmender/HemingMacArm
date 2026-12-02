import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getApiBase, setApiBase } from "../../lib/api.js";
import { ServerHealthBadge } from "./ServerHealthBadge.js";

describe("ServerHealthBadge", () => {
  beforeEach(() => {
    localStorage.clear();
    setApiBase(null);
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    setApiBase(null);
  });

  it("真实探测 /api/health 并显示延迟", async () => {
    const health = vi.fn();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }),
    );
    render(<ServerHealthBadge autoProbe onHealth={health} />);
    expect(await screen.findByText(/ONLINE/)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/health", expect.objectContaining({ cache: "no-store" }));
    await waitFor(() => expect(health).toHaveBeenCalledWith(expect.objectContaining({ level: "online" })));
  });

  it("断网时转 OFFLINE，点击可修改服务节点并持久化", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    render(<ServerHealthBadge autoProbe />);
    expect(await screen.findByText("OFFLINE")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /团队服务 OFFLINE/ }));
    fireEvent.change(screen.getByLabelText("服务节点地址"), { target: { value: "http://127.0.0.1:9999" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(fetchMock).toHaveBeenLastCalledWith("http://127.0.0.1:9999/api/health", expect.anything()));
    expect(getApiBase()).toBe("http://127.0.0.1:9999");
    expect(localStorage.getItem("heming.apiBase.override")).toBe("http://127.0.0.1:9999");
  });
});
