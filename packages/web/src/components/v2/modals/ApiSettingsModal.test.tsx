import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ApiSettingsModal } from "./ApiSettingsModal.js";
import { useLlmStore } from "../../../store/llm.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useLlmStore.setState({
    gateway: { baseUrl: "", key: "", source: "manual" },
    models: [],
    profiles: [],
  });
});

describe("ApiSettingsModal", () => {
  it("只展示 API 地址、Key 与模型，不出现网关/订阅概念", () => {
    render(<ApiSettingsModal onClose={() => {}} />);
    expect(screen.getByRole("heading", { name: "API 设置" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "OpenAI 兼容 API" })).toBeInTheDocument();
    expect(screen.getByLabelText("API 地址")).toBeInTheDocument();
    expect(screen.getByLabelText("API Key")).toBeInTheDocument();
    expect(screen.getByLabelText(/模型 ID/)).toBeInTheDocument();
    expect(screen.queryByText(/订阅账号/)).not.toBeInTheDocument();
    expect(screen.queryByText(/magpie/i)).not.toBeInTheDocument();
  });

  it("保存 API 地址、Key 和手动模型列表", () => {
    render(<ApiSettingsModal onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText("API 地址"), { target: { value: "https://api.example.com/v1/" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-test" } });
    fireEvent.change(screen.getByLabelText(/模型 ID/), { target: { value: "model-a\nmodel-b,model-c" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 API 配置" }));

    expect(useLlmStore.getState().gateway).toMatchObject({ baseUrl: "https://api.example.com/v1", key: "sk-test" });
    expect(useLlmStore.getState().models.map((model) => model.id)).toEqual(["model-a", "model-b", "model-c"]);
    expect(screen.getByRole("status")).toHaveTextContent("已保存");
  });

  it("可以从 OpenAI 兼容 API 读取模型目录", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      data: [{ id: "gpt-4.1", display_name: "GPT-4.1" }, { id: "gpt-4.1-mini" }],
    }), { status: 200, headers: { "content-type": "application/json" } })));
    render(<ApiSettingsModal onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText("API 地址"), { target: { value: "https://api.example.com/v1" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-test" } });
    fireEvent.click(screen.getByRole("button", { name: "从 API 读取模型" }));

    expect(await screen.findByText(/已读取 2 个模型/)).toBeInTheDocument();
    expect(screen.getByLabelText(/模型 ID/)).toHaveValue("gpt-4.1\ngpt-4.1-mini");
  });

  it("点击预设厂商或 Token Plan 自动填充接口地址与默认模型，只需填密钥", () => {
    render(<ApiSettingsModal onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: /DeepSeek/i }));
    expect(screen.getByLabelText("API 地址")).toHaveValue("https://api.deepseek.com/v1");
    expect(screen.getByLabelText(/模型 ID/)).toHaveValue("deepseek-v4-pro\ndeepseek-flash");

    fireEvent.click(screen.getByRole("button", { name: /百炼 Coding Plan/i }));
    expect(screen.getByLabelText("API 地址")).toHaveValue("https://coding.dashscope.aliyuncs.com/v1");
  });

  it("缺少地址或模型时给出明确错误，并拦截含中文的 API Key", () => {
    render(<ApiSettingsModal onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "保存 API 配置" }));
    expect(screen.getByRole("alert")).toHaveTextContent("请填写 API 地址");
    fireEvent.change(screen.getByLabelText("API 地址"), { target: { value: "https://api.example.com/v1" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 API 配置" }));
    expect(screen.getByRole("alert")).toHaveTextContent("至少填写一个模型 ID");
    fireEvent.change(screen.getByLabelText(/模型 ID/), { target: { value: "gpt-4.1" } });
    fireEvent.change(screen.getByLabelText("API Key"), { target: { value: "sk-中文测试" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 API 配置" }));
    expect(screen.getByRole("alert")).toHaveTextContent("API Key 包含中文");
  });
});
