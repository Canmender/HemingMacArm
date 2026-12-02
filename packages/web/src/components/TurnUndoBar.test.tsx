import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { TurnUndoBar } from "./TurnUndoBar.js";

/**
 * 「本轮改动可撤回」（d.176）。
 *
 * 这块的价值全在「点一下就回到改动前的样子」，所以用例只盯三件事：
 * 说清改了哪几个、两个按钮各调什么、撤回中不能连点两次。
 */
describe("TurnUndoBar（d.176）", () => {
  it("说清这一轮改了哪些文件（文件名而不是整条路径）", () => {
    render(
      <TurnUndoBar
        paths={["D:/work/src/a.ts", "D:/work/docs/说明.md"]}
        onUndo={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    const bar = screen.getByRole("status");
    expect(bar.textContent).toContain("本轮改了 a.ts、说明.md");
    expect(bar.textContent).toContain("改错了可以撤回");
    // 整条路径放在 title 里，需要时能看到全貌。
    expect(bar.querySelector("[title]")?.getAttribute("title")).toContain("D:/work/src/a.ts");
  });

  it("超过三个只报数量，不把整串路径铺开", () => {
    render(
      <TurnUndoBar
        paths={["D:/a.ts", "D:/b.ts", "D:/c.ts", "D:/d.ts"]}
        onUndo={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("a.ts、b.ts、c.ts");
    expect(screen.getByRole("status").textContent).toContain("等 4 个");
  });

  it("两个按钮分别走撤回与保留", () => {
    const onUndo = vi.fn();
    const onDismiss = vi.fn();
    render(<TurnUndoBar paths={["D:/a.ts"]} onUndo={onUndo} onDismiss={onDismiss} />);

    fireEvent.click(screen.getByRole("button", { name: "撤回本轮改动" }));
    expect(onUndo).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "保留" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("撤回中两个按钮都不能再点（避免连点造成两次撤销）", () => {
    const onUndo = vi.fn();
    render(<TurnUndoBar paths={["D:/a.ts"]} busy onUndo={onUndo} onDismiss={vi.fn()} />);

    const undo = screen.getByRole("button", { name: "撤回本轮改动" });
    expect(undo).toBeDisabled();
    expect(undo).toHaveAttribute("aria-busy", "true");
    expect(undo.querySelector(".ui-spin")).not.toBeNull();
    expect(screen.getByRole("button", { name: "保留" })).toBeDisabled();
    fireEvent.click(undo);
    expect(onUndo).not.toHaveBeenCalled();
  });

  it("空数组什么都不渲染（没改文件的回合不该露头）", () => {
    const { container } = render(<TurnUndoBar paths={[]} onUndo={vi.fn()} onDismiss={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("展开清单后每个文件一行，点「撤回」只回传那一个路径（d.185）", () => {
    const onUndoOne = vi.fn();
    render(
      <TurnUndoBar
        paths={["D:/work/src/a.ts", "D:/work/docs/说明.md"]}
        onUndo={vi.fn()}
        onUndoOne={onUndoOne}
        onDismiss={vi.fn()}
      />,
    );

    expect(screen.queryByRole("list", { name: "本轮改动的文件" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "看清单" }));

    const list = screen.getByRole("list", { name: "本轮改动的文件" });
    expect(list.querySelectorAll("li")).toHaveLength(2);
    // 文件名给一眼看得出的那部分，目录放在旁边（完整路径在 title 里）。
    expect(list.textContent).toContain("a.ts");
    expect(list.textContent).toContain("D:/work/docs");

    fireEvent.click(screen.getByRole("button", { name: "撤回 说明.md" }));
    expect(onUndoOne).toHaveBeenCalledWith("D:/work/docs/说明.md");
  });

  it("展开/收起是同一个按钮，aria-expanded 跟着变（d.185）", () => {
    render(<TurnUndoBar paths={["D:/a.ts"]} onUndo={vi.fn()} onUndoOne={vi.fn()} onDismiss={vi.fn()} />);
    const toggle = screen.getByRole("button", { name: "看清单" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "收起清单" })).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: "收起清单" }));
    expect(screen.queryByRole("list", { name: "本轮改动的文件" })).toBeNull();
  });

  it("正在撤某一个时只禁那一行，该行进 busy 态（d.185 / UPG-CHAT-MOTION-015）", () => {
    const onUndoOne = vi.fn();
    render(
      <TurnUndoBar
        paths={["D:/a.ts", "D:/b.ts"]}
        busyPath="D:/a.ts"
        onUndo={vi.fn()}
        onUndoOne={onUndoOne}
        onDismiss={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "看清单" }));

    const rowUndo = screen.getByRole("button", { name: "撤回 a.ts" });
    expect(rowUndo).toBeDisabled();
    fireEvent.click(rowUndo);
    expect(onUndoOne).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "撤回 b.ts" })).not.toBeDisabled();
  });

  it("没给 onUndoOne 时不显示「看清单」（老调用方行为不变）", () => {
    render(<TurnUndoBar paths={["D:/a.ts"]} onUndo={vi.fn()} onDismiss={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "看清单" })).toBeNull();
  });

  it("给了 onPreview 才有「改动」按钮，点它回传那一个路径（d.207.4.110）", () => {
    const onPreview = vi.fn();
    render(
      <TurnUndoBar
        paths={["D:/work/src/a.ts", "D:/work/docs/说明.md"]}
        onUndo={vi.fn()}
        onUndoOne={vi.fn()}
        onPreview={onPreview}
        onDismiss={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "看清单" }));

    // 每一行都有「改动」，且与「撤回」是两个按钮（撤回是动作，改动是看清楚再决定）
    expect(screen.getAllByRole("button", { name: /^看 .* 改成了什么$/ })).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "看 说明.md 改成了什么" }));
    expect(onPreview).toHaveBeenCalledWith("D:/work/docs/说明.md");
  });

  it("没给 onPreview 就不出现「改动」（老安装包没有预览通道）", () => {
    render(
      <TurnUndoBar
        paths={["D:/a.ts"]}
        onUndo={vi.fn()}
        onUndoOne={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "看清单" }));
    expect(screen.queryByRole("button", { name: /改成了什么/ })).toBeNull();
    // 撤回仍在，只是靠右（ml-auto 退回给撤回）
    expect(screen.getByRole("button", { name: "撤回 a.ts" })).toHaveClass("ml-auto");
  });
});


describe("TurnUndoBar · 在文件夹里显示（d.234）", () => {
  it("接了 onReveal 才出现「定位」，点它回传整条路径", () => {
    const onReveal = vi.fn();
    const onUndoOne = vi.fn();
    render(
      <TurnUndoBar
        paths={["D:/work/src/a.ts"]}
        onUndo={vi.fn()}
        onUndoOne={onUndoOne}
        onReveal={onReveal}
        onDismiss={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "看清单" }));
    fireEvent.click(screen.getByRole("button", { name: "在文件夹里显示 a.ts" }));
    expect(onReveal).toHaveBeenCalledWith("D:/work/src/a.ts");
    expect(onUndoOne).not.toHaveBeenCalled();
  });

  it("没接 onReveal 时不出现「定位」（老安装包不留死按钮）", () => {
    render(
      <TurnUndoBar paths={["D:/a.ts"]} onUndo={vi.fn()} onUndoOne={vi.fn()} onDismiss={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "看清单" }));
    expect(screen.queryByRole("button", { name: /在文件夹里显示/ })).toBeNull();
  });
});
