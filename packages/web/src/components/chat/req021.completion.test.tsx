import { describe, expect, it, vi } from "vitest";
import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { FileRefSuggestions } from "../FileRefPicker.js";
import { findAtQuery, insertFileRefToken, matchFileRefCandidates } from "../../lib/fileEdit/fileRefs.js";

const candidates = [
  { value: "src/a.ts", kind: "file" as const, label: "a.ts", hint: "src/a.ts" },
  { value: "vault:notes/计划.md", kind: "note" as const, label: "计划.md", hint: "笔记" },
];

describe("REQ-021 @ 补全浮层与键盘选择", () => {
  it("浮层渲染文件/笔记候选、高亮项与快捷键提示", () => {
    const onPick = vi.fn();
    const onClose = vi.fn();
    render(
      <FileRefSuggestions
        query="a"
        candidates={candidates}
        activeIndex={1}
        onPick={onPick}
        onClose={onClose}
      />,
    );
    const popup = screen.getByTestId("file-ref-suggest");
    expect(popup.getAttribute("role")).toBe("listbox");
    // UPG-CHAT-SELECT-012：键位提示从「看起来可点的一行」收进底部键帽脚标。
    expect(screen.getByText("选择")).toBeTruthy();
    expect(screen.getByText("插入")).toBeTruthy();
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(options[1]!.getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByText("笔记").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText("a.ts"));
    expect(onPick).toHaveBeenCalledWith("src/a.ts");
    fireEvent.click(screen.getByLabelText("关闭补全"));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("键盘：↑↓ 移动高亮、Enter 插入 @[path]、Escape 关闭（与 ChatPage 同构）", () => {
    function Harness() {
      const [text, setText] = useState("看看 @");
      const [active, setActive] = useState(0);
      const at = findAtQuery(text, text.length);
      const matches = at ? matchFileRefCandidates(candidates, at.query) : [];
      const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
        if (!at || matches.length === 0) return;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const delta = e.key === "ArrowDown" ? 1 : -1;
          setActive((prev) => (prev + delta + matches.length) % matches.length);
        } else if (e.key === "Enter") {
          e.preventDefault();
          const inserted = insertFileRefToken(text, at, matches[active]!.value);
          setText(inserted.text);
        } else if (e.key === "Escape") {
          e.preventDefault();
          setText(text.slice(0, at.start));
        }
      };
      return (
        <>
          <textarea aria-label="draft" value={text} onChange={() => {}} onKeyDown={onKeyDown} />
          <span data-testid="active">{active}</span>
          {at ? (
            <FileRefSuggestions
              query={at.query}
              candidates={matches}
              activeIndex={active}
              onPick={() => {}}
              onClose={() => {}}
            />
          ) : null}
        </>
      );
    }
    render(<Harness />);
    const input = screen.getByLabelText("draft");
    // @ 触发，默认高亮第一个
    expect(screen.getByTestId("file-ref-suggest")).toBeTruthy();
    expect(screen.getByTestId("active").textContent).toBe("0");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByTestId("active").textContent).toBe("1");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByTestId("active").textContent).toBe("0");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(screen.getByTestId("active").textContent).toBe("1");
    fireEvent.keyDown(input, { key: "Enter" });
    expect((input as HTMLTextAreaElement).value).toBe("看看 @[vault:notes/计划.md] ");
    // badge 里不再弹补全
    expect(screen.queryByTestId("file-ref-suggest")).toBeNull();

    // Escape 关掉后不插入
    render(<Harness />);
    const second = screen.getAllByLabelText("draft")[1]!;
    fireEvent.keyDown(second, { key: "Escape" });
    expect((second as HTMLTextAreaElement).value).toBe("看看 ");
  });
});
