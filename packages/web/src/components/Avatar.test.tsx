import { describe, it, expect } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { Avatar } from "./Avatar.js";
import { isKnownBrand, monogramOf, ProviderBrandMark } from "./ProviderBrandMark.js";

describe("Avatar 头像", () => {
  it("有 avatar 渲染圆形 <img>（object-cover，尺寸受控）", () => {
    const { container } = render(
      <Avatar user={{ displayName: "爱丽丝", avatar: "data:image/png;base64,AAA" }} size={28} />,
    );
    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(img!.getAttribute("src")).toBe("data:image/png;base64,AAA");
    expect(img!.className).toContain("rounded-full");
    expect(img!.className).toContain("object-cover");
    expect(img!.style.width).toBe("28px");
    expect(img!.style.height).toBe("28px");
  });

  it("无 avatar 渲染昵称首字圆底（浅灰，不渲染 img）", () => {
    const { container } = render(<Avatar user={{ displayName: "爱丽丝" }} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("爱");
    const span = container.querySelector("span")!;
    expect(span.className).toContain("rounded-full");
    expect(span.className).toContain("bg-subtle-4");
  });

  it("img onError（加载失败）回退首字", () => {
    const { container } = render(
      <Avatar user={{ displayName: "鲍勃", avatar: "data:image/png;base64,BAD" }} />,
    );
    const img = container.querySelector("img")!;
    fireEvent.error(img);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("鲍");
  });

  it("color 变体：不再画高饱和彩球，改为墨色品牌瓷片（UPG-MODEL-BADGE-001）", () => {
    const { container } = render(<Avatar name="Claude" variant="color" size={24} />);
    const tile = container.firstElementChild as HTMLElement;
    expect(tile.className).toContain("ic-tile");
    expect(tile.className).not.toContain("rounded-full");
    expect(tile.className).not.toContain("text-avatar-on");
    // 底色由 CSS 的 .ic-tile 决定，不再写内联 --avatar-* 哈希色
    expect(tile.style.backgroundColor).toBe("");
    expect(tile.textContent).toBe("Cl");
  });
});

describe("ProviderBrandMark 品牌瓷片", () => {
  it("已知厂商给品牌缩写：Claude → Cl、ChatGPT → GPT、DeepSeek → DS", () => {
    expect(monogramOf("Claude")).toBe("Cl");
    expect(monogramOf("ChatGPT")).toBe("GPT");
    expect(monogramOf("DeepSeek")).toBe("DS");
    expect(monogramOf("deepseek-chat")).toBe("DS");
    expect(monogramOf("通义千问")).toBe("QW");
    expect(isKnownBrand("Claude")).toBe(true);
    expect(isKnownBrand("deepseek v3")).toBe(true);
  });

  it("未知来源给 PlugIcon 而不是字母，尺寸与圆角按档位推导", () => {
    const { container } = render(<ProviderBrandMark brand="我的自建中转" size={40} />);
    const tile = container.firstElementChild as HTMLElement;
    expect(tile.className).toContain("ic-tile");
    expect(tile.style.width).toBe("40px");
    expect(tile.style.height).toBe("40px");
    expect(tile.style.borderRadius).toBe("11px");
    expect(tile.querySelector("svg")).not.toBeNull();
    expect(tile.querySelector(".ic-tile__mono")).toBeNull();
    expect(isKnownBrand("我的自建中转")).toBe(false);
  });

  it("已知品牌渲染缩写文本、无 svg；28px 档圆角 8px", () => {
    const { container } = render(<ProviderBrandMark brand="Gemini" size={28} />);
    const tile = container.firstElementChild as HTMLElement;
    expect(tile.style.borderRadius).toBe("8px");
    expect(tile.querySelector(".ic-tile__mono")?.textContent).toBe("Gm");
    expect(tile.querySelector("svg")).toBeNull();
  });
});
