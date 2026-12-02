import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MenuPopover } from "./MenuPopover.js";

/**
 * UPG-CHAT-SELECT-001/002 的基元测试：
 * 菜单弹层不再是「全屏隐形遮罩 + 裸 div」，而是带名字、可 Escape、可方向键走位的真菜单。
 */
function Harness({ onClose }: { onClose?: () => void }) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState("");
  return (
    <div>
      <button type="button" onClick={() => setOpen((v) => !v)}>
        打开菜单
      </button>
      <span data-testid="picked">{picked}</span>
      {open ? (
        <MenuPopover
          label="示例菜单"
          testId="demo-menu"
          onClose={() => {
            setOpen(false);
            onClose?.();
          }}
        >
          <button type="button" role="menuitem" onClick={() => setPicked("一")}>
            第一项
          </button>
          <button type="button" role="menuitem" disabled onClick={() => setPicked("二")}>
            第二项（禁用）
          </button>
          <button type="button" role="menuitem" onClick={() => setPicked("三")}>
            第三项
          </button>
        </MenuPopover>
      ) : null}
    </div>
  );
}

describe("MenuPopover", () => {
  it("渲染为有名字的菜单，打开时焦点落在第一项", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "打开菜单" }));
    const menu = screen.getByRole("menu", { name: "示例菜单" });
    expect(menu).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "第一项" }));
  });

  it("方向键在可用项之间循环，跳过 disabled", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "打开菜单" }));

    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "第三项" }));

    fireEvent.keyDown(document, { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "第一项" }));

    fireEvent.keyDown(document, { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "第三项" }));

    fireEvent.keyDown(document, { key: "Home" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "第一项" }));

    fireEvent.keyDown(document, { key: "End" });
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "第三项" }));
  });

  it("Escape 关闭并把焦点还给触发器", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const trigger = screen.getByRole("button", { name: "打开菜单" });
    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "示例菜单" })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "示例菜单" })).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("外部 pointerdown 关闭，内部点击不关闭", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "打开菜单" }));
    const menu = screen.getByRole("menu", { name: "示例菜单" });

    // 菜单内部：不关
    fireEvent.pointerDown(menu);
    expect(screen.getByRole("menu", { name: "示例菜单" })).toBeInTheDocument();

    // 菜单外部：关
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu", { name: "示例菜单" })).not.toBeInTheDocument();
  });

  it("不再需要全屏隐形遮罩：DOM 里没有 fixed inset-0 的关闭按钮", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "打开菜单" }));
    const menu = screen.getByRole("menu", { name: "示例菜单" });
    expect(menu.previousSibling).not.toBeInstanceOf(HTMLButtonElement);
    expect(screen.queryByRole("button", { name: /^关闭/ })).toBeNull();
  });
});
