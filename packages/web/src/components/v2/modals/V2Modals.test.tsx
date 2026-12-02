/**
 * V2Modals 的入口行为：只看 `useBlueprintStore().modal` 决定挂哪个浮窗，
 * 关闭统一走 `closeModal()`。四个浮窗在这里用桩替换，避免把各浮窗的网络请求带进来。
 */
import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useBlueprintStore, type V2Modal } from "../../../store/blueprint.js";

vi.mock("./TeamAndFriendsModal.js", () => ({
  TeamAndFriendsModal: ({ onClose, teamId }: { onClose: () => void; teamId?: string }) => (
    <div>
      团队浮窗内容 · {teamId ?? "无团队"}
      <button type="button" onClick={onClose}>
        关闭团队浮窗
      </button>
    </div>
  ),
}));

vi.mock("./ApiSettingsModal.js", () => ({
  ApiSettingsModal: ({ onClose }: { onClose: () => void }) => (
    <div>
      API 浮窗内容
      <button type="button" onClick={onClose}>
        关闭 API 浮窗
      </button>
    </div>
  ),
}));

vi.mock("./SettingsModal.js", () => ({
  SettingsModal: ({ onClose }: { onClose: () => void }) => (
    <div>
      设置浮窗内容
      <button type="button" onClick={onClose}>
        关闭设置浮窗
      </button>
    </div>
  ),
}));

vi.mock("./OpenPlatformModal.js", () => ({
  OpenPlatformModal: ({ onClose, teamId }: { onClose: () => void; teamId?: string }) => (
    <div>
      开放平台浮窗内容 · {teamId ?? "无团队"}
      <button type="button" onClick={onClose}>
        关闭开放平台浮窗
      </button>
    </div>
  ),
}));

import { V2Modals, modalTitle } from "./V2Modals.js";

afterEach(() => {
  useBlueprintStore.setState({ modal: null });
});

describe("V2Modals", () => {
  it("modal 为 null 时不渲染任何浮窗", () => {
    const { container } = render(<V2Modals />);
    expect(container).toBeEmptyDOMElement();
  });

  it("store 切到团队时渲染团队浮窗，并把 teamId 透传下去", () => {
    render(<V2Modals teamId="team-42" />);
    act(() => {
      useBlueprintStore.getState().openModal("team");
    });
    expect(screen.getByText(/团队浮窗内容/)).toBeInTheDocument();
    expect(screen.getByText(/team-42/)).toBeInTheDocument();
  });

  it("store 切到模型时渲染 API 浮窗", () => {
    render(<V2Modals />);
    act(() => {
      useBlueprintStore.getState().openModal("model");
    });
    expect(screen.getByText("API 浮窗内容")).toBeInTheDocument();
  });

  it("store 切到设置时渲染设置浮窗", () => {
    render(<V2Modals />);
    act(() => {
      useBlueprintStore.getState().openModal("settings");
    });
    expect(screen.getByText("设置浮窗内容")).toBeInTheDocument();
  });

  it("store 切到开放平台时渲染开放平台浮窗", () => {
    render(<V2Modals />);
    act(() => {
      useBlueprintStore.getState().openModal("openPlatform");
    });
    expect(screen.getByText(/开放平台浮窗内容/)).toBeInTheDocument();
  });

  it("浮窗里点关闭会把 store 的 modal 清空", () => {
    render(<V2Modals />);
    act(() => {
      useBlueprintStore.getState().openModal("model");
    });
    act(() => {
      screen.getByRole("button", { name: "关闭 API 浮窗" }).click();
    });
    expect(useBlueprintStore.getState().modal).toBeNull();
    expect(screen.queryByText("API 浮窗内容")).not.toBeInTheDocument();
  });

  it("切换浮窗时只留下当前那一个", () => {
    render(<V2Modals />);
    act(() => {
      useBlueprintStore.getState().openModal("team");
    });
    act(() => {
      useBlueprintStore.getState().openModal("settings");
    });
    expect(screen.queryByText(/团队浮窗内容/)).not.toBeInTheDocument();
    expect(screen.getByText("设置浮窗内容")).toBeInTheDocument();
  });
});

describe("modalTitle", () => {
  it("四种浮窗各有一句中文标题", () => {
    const expected: Record<V2Modal, string> = {
      team: "团队与好友",
      model: "API 设置",
      settings: "设置",
      openPlatform: "开放平台",
    };
    for (const kind of Object.keys(expected) as V2Modal[]) {
      expect(modalTitle(kind)).toBe(expected[kind]);
    }
  });
});
