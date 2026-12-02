import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Select } from "./Select.js";

const OPTIONS = [
  { value: "a", label: "苹果" },
  { value: "b", label: "香蕉" },
  { value: "c", label: "樱桃" },
];

const GROUPS = [
  {
    label: "个人知识库",
    options: [
      { value: "v1", label: "工作库" },
      { value: "v2", label: "笔记库" },
    ],
  },
  {
    label: "团队知识库",
    options: [{ value: "team:t1", label: "设计团队" }],
  },
];

describe("Select · 自绘下拉选择基元（UPG-KNOW-SELECT-001/002）", () => {
  it("未展开时是 combobox，显示当前值，且 listbox 不在 DOM 里", () => {
    render(<Select label="切换知识库" value="b" onChange={() => {}} options={OPTIONS} />);
    const trigger = screen.getByRole("combobox", { name: "切换知识库" });
    expect(trigger).toHaveTextContent("香蕉");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("aria-haspopup", "listbox");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("点击展开 listbox，选中项 aria-selected，其余为 false", () => {
    render(<Select label="切换知识库" value="b" onChange={() => {}} options={OPTIONS} />);
    fireEvent.click(screen.getByRole("combobox", { name: "切换知识库" }));
    expect(screen.getByRole("listbox", { name: "切换知识库" })).toBeInTheDocument();
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    expect(options[0]).toHaveAttribute("aria-selected", "false");
  });

  it("点选项回调 onChange 并收起弹层", () => {
    const onChange = vi.fn();
    render(<Select label="模板" value="" onChange={onChange} options={OPTIONS} placeholder="空白笔记" />);
    const trigger = screen.getByRole("combobox", { name: "模板" });
    expect(trigger).toHaveTextContent("空白笔记");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: "樱桃" }));
    expect(onChange).toHaveBeenCalledWith("c");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("分组渲染组标题（个人/团队知识库）", () => {
    render(<Select label="切换知识库" value="v1" onChange={() => {}} groups={GROUPS} />);
    fireEvent.click(screen.getByRole("combobox", { name: "切换知识库" }));
    expect(screen.getByText("个人知识库")).toBeInTheDocument();
    expect(screen.getByText("团队知识库")).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(3);
  });

  it("键盘：↓ 展开并高亮下一项，Enter 选定", () => {
    const onChange = vi.fn();
    render(<Select label="模板" value="a" onChange={onChange} options={OPTIONS} />);
    const trigger = screen.getByRole("combobox", { name: "模板" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    // 展开后高亮停在已选项 a，再按一次 ↓ 到 b
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(trigger.getAttribute("aria-activedescendant")).toBeTruthy();
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("b");
  });

  it("键盘：↑ 从末项起步，Home/End 跳首尾，Esc 关闭", () => {
    render(<Select label="模板" value="b" onChange={() => {}} options={OPTIONS} />);
    const trigger = screen.getByRole("combobox", { name: "模板" });
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    fireEvent.keyDown(trigger, { key: "End" });
    expect(screen.getByRole("option", { name: "樱桃" }).id).toBe(
      trigger.getAttribute("aria-activedescendant"),
    );
    fireEvent.keyDown(trigger, { key: "Home" });
    expect(screen.getByRole("option", { name: "苹果" }).id).toBe(
      trigger.getAttribute("aria-activedescendant"),
    );
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("首字母 typeahead：输入「樱」直接选中并收起", () => {
    const onChange = vi.fn();
    render(<Select label="模板" value="" onChange={onChange} options={OPTIONS} />);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "模板" }), { key: "樱" });
    expect(onChange).toHaveBeenCalledWith("c");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("disabled 选项不可选中，disabled 整控件不响应", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <Select
        label="模板"
        value=""
        onChange={onChange}
        options={[{ value: "a", label: "苹果", disabled: true }, { value: "b", label: "香蕉" }]}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "模板" });
    fireEvent.click(trigger);
    const first = screen.getAllByRole("option")[0];
    expect(first).toBeDisabled();
    fireEvent.click(first);
    expect(onChange).not.toHaveBeenCalled();

    rerender(<Select label="模板" value="" onChange={onChange} options={OPTIONS} disabled />);
    fireEvent.click(screen.getByRole("combobox", { name: "模板" }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("点击外部关闭弹层", () => {
    render(
      <div>
        <Select label="模板" value="" onChange={() => {}} options={OPTIONS} />
        <button type="button">外面</button>
      </div>,
    );
    fireEvent.click(screen.getByRole("combobox", { name: "模板" }));
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole("button", { name: "外面" }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("外观：触发器 1px --line-strong 描边、32/40px 两档，弹层走 ui-menu-pop 200ms 入场", () => {
    const { rerender } = render(
      <Select label="模板" value="" onChange={() => {}} options={OPTIONS} />,
    );
    const trigger = screen.getByRole("combobox", { name: "模板" });
    expect(trigger.className).toContain("ui-select-trigger");
    expect(trigger.className).toContain("h-8");

    rerender(<Select label="模板" value="" onChange={() => {}} options={OPTIONS} size="md" />);
    expect(screen.getByRole("combobox", { name: "模板" }).className).toContain("h-10");

    fireEvent.click(screen.getByRole("combobox", { name: "模板" }));
    const list = screen.getByRole("listbox");
    expect(list.className).toContain("ui-select-pop");
    expect(list.className).toContain("ui-menu-pop");
    expect(screen.getAllByRole("option")[0].className).toContain("ui-select-option");
  });
});
