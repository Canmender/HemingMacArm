import { describe, expect, it, vi } from "vitest";
import { apiModelsFromIds, fetchApiCatalog, normalizeApiBaseUrl, parseApiModels } from "./apiModelClient.js";

describe("OpenAI 兼容 API 客户端", () => {
  it("规范化地址并解析标准模型目录", () => {
    expect(normalizeApiBaseUrl(" https://api.example.com/v1/ ")).toBe("https://api.example.com/v1");
    expect(parseApiModels({ data: [{ id: "gpt-4.1", display_name: "GPT-4.1", owned_by: "openai" }] })[0]).toMatchObject({
      id: "gpt-4.1",
      name: "GPT-4.1",
      ownedBy: "openai",
    });
  });

  it("只请求 /models，不探测任何本机网关", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: string) => {
      calls.push(input);
      return new Response(JSON.stringify({ data: [{ id: "model-a" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const catalog = await fetchApiCatalog({ baseUrl: "https://api.example.com/v1/", key: "sk-test" }, { fetchImpl });
    expect(calls).toEqual(["https://api.example.com/v1/models"]);
    expect(catalog.models.map((model) => model.id)).toEqual(["model-a"]);
  });

  it("手动模型 ID 去重且保持顺序", () => {
    expect(apiModelsFromIds(["a", "b", "a", "  "]).map((model) => model.id)).toEqual(["a", "b"]);
  });
});
