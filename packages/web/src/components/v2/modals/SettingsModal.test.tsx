/**
 * 设置浮窗：账号、主题、灵动岛、启动提示音。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../settings/ThemeModeCard.js", () => ({
  ThemeModeCard: () => <div>主题模式卡</div>,
}));
vi.mock("../../settings/IslandSettingsCard.js", () => ({
  IslandSettingsCard: () => <div>灵动岛卡</div>,
}));
vi.mock("../../BootWave.js", () => ({ BOOT_SOUND_KEY: "heming.boot-sound" }));

import { useAuthStore } from "../../../store/auth.js";
import { SettingsModal } from "./SettingsModal.js";

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({
    user: { id: "u1", username: "lin", displayName: "林工", role: "member", createdAt: "" },
  } as unknown as never);
  window.localStorage.clear();
});

describe("SettingsModal", () => {
  it("展示账号、主题、灵动岛与启动提示音，不展示数据存储与云端协作", () => {
    render(<SettingsModal onClose={() => {}} />);
    expect(screen.getByText("主题模式卡")).toBeInTheDocument();
    expect(screen.getByText("灵动岛卡")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "设置" })).toBeInTheDocument();
    expect(screen.queryByText("工作区与文件根")).toBeNull();
    expect(screen.queryByText("数据存储与云端协作")).toBeNull();
    expect(screen.queryByRole("button", { name: "上传到云端" })).toBeNull();
    expect(screen.queryByTestId("settings-ai-profile-card")).toBeNull();
    expect(screen.queryByText("我的身份与回答偏好")).toBeNull();
  });

  it("启动提示音开关与设置页共用同一把 localStorage 钥匙", () => {
    render(<SettingsModal onClose={() => {}} />);
    const toggle = screen.getByRole("switch", { name: "启动时播放提示音" });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle);
    expect(window.localStorage.getItem("heming.boot-sound")).toBe("off");
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);
    expect(window.localStorage.getItem("heming.boot-sound")).toBeNull();
    expect(toggle).toHaveAttribute("aria-checked", "true");
  });
});
