/**
 * API 设置：和鸣只配置一条 OpenAI 兼容 API。
 *
 * 不读取订阅账号、不管理模型路由、不启动任何本机网关；用户只需要填写
 * API 地址、API Key 和可用模型 ID。
 */
import { useEffect, useMemo, useState } from "react";
import { fetchApiCatalog, apiModelsFromIds, assertAsciiApiKey, type ApiModel } from "../../../lib/apiModelClient.js";
import { API_PROVIDER_PRESETS, type ApiProviderPreset } from "../../../lib/apiProviderPresets.js";
import { useLlmStore } from "../../../store/llm.js";
import { ModalFrame } from "./ModalFrame.js";

export interface ApiSettingsModalProps {
  onClose: () => void;
}

function splitModelIds(raw: string): string[] {
  return [...new Set(raw.split(/[\n,，]/).map((id) => id.trim()).filter(Boolean))];
}

export function ApiSettingsModal({ onClose }: ApiSettingsModalProps) {
  const gateway = useLlmStore((state) => state.gateway);
  const models = useLlmStore((state) => state.models);
  const setGateway = useLlmStore((state) => state.setGateway);
  const setModels = useLlmStore((state) => state.setModels);
  const [baseUrl, setBaseUrl] = useState(gateway.baseUrl);
  const [apiKey, setApiKey] = useState(gateway.key);
  const [modelsText, setModelsText] = useState(models.map((model) => model.id).join("\n"));
  const [fetchedModels, setFetchedModels] = useState<ApiModel[]>(models);

  useEffect(() => {
    if (!baseUrl && gateway.baseUrl) setBaseUrl(gateway.baseUrl);
    if (!apiKey && gateway.key) setApiKey(gateway.key);
  }, [apiKey, baseUrl, gateway.baseUrl, gateway.key]);

  useEffect(() => {
    if (!modelsText.trim() && models.length > 0) {
      setModelsText(models.map((model) => model.id).join("\n"));
      setFetchedModels(models);
    }
  }, [models, modelsText]);
  const [busy, setBusy] = useState<"load" | "save" | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const modelIds = useMemo(() => splitModelIds(modelsText), [modelsText]);
  const officialPresets = useMemo(() => API_PROVIDER_PRESETS.filter((p) => p.kind === "official"), []);
  const tokenPlanPresets = useMemo(() => API_PROVIDER_PRESETS.filter((p) => p.kind === "token_plan"), []);

  const applyPreset = (preset: ApiProviderPreset) => {
    setBaseUrl(preset.baseUrl);
    setModelsText(preset.defaultModels.join("\n"));
    setFetchedModels(apiModelsFromIds(preset.defaultModels));
    setError("");
    setMessage(`已填入「${preset.name}」默认接口与模型，请填写 API Key 后保存。`);
  };

  const loadModels = async () => {
    setBusy("load");
    setMessage("");
    setError("");
    try {
      const catalog = await fetchApiCatalog({ baseUrl, key: apiKey });
      setFetchedModels(catalog.models);
      setModelsText(catalog.models.map((model) => model.id).join("\n"));
      setMessage(catalog.models.length > 0 ? `已读取 ${catalog.models.length} 个模型，保存后生效。` : "API 没有返回可用模型，请手动填写模型 ID。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取模型失败");
    } finally {
      setBusy(null);
    }
  };

  const save = () => {
    setMessage("");
    setError("");
    if (!baseUrl.trim()) {
      setError("请填写 API 地址");
      return;
    }
    if (modelIds.length === 0) {
      setError("至少填写一个模型 ID");
      return;
    }
    setBusy("save");
    try {
      const cleanKey = assertAsciiApiKey(apiKey);
      setApiKey(cleanKey);
      setGateway({ baseUrl, key: cleanKey });
      const nextModels = modelIds.map((id) => fetchedModels.find((model) => model.id === id) ?? apiModelsFromIds([id])[0]!);
      setModels(nextModels);
      setMessage(`已保存，当前可用 ${nextModels.length} 个模型。`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "API Key 格式不合法");
    } finally {
      setBusy(null);
    }
  };

  return (
    <ModalFrame eyebrow="模型" title="API 设置" size="wide" onClose={onClose}>
      <section className="vm-section" aria-labelledby="api-config-heading">
        <div className="vm-section__head">
          <h3 id="api-config-heading" className="vm-section__title">OpenAI 兼容 API</h3>
          <span className="vm-meta">选择默认接口后只需填入 API Key</span>
        </div>

        <div style={{ display: "grid", gap: 8, marginBottom: 12 }}>
          <div>
            <div className="vm-meta" style={{ marginBottom: 4 }}>厂商 API 接口</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {officialPresets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="vm-btn vm-btn--small"
                  title={`${preset.hint} (${preset.baseUrl})`}
                  onClick={() => applyPreset(preset)}
                >
                  {preset.name}
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="vm-meta" style={{ marginBottom: 4 }}>Token Plan / 聚合套餐接口</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {tokenPlanPresets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="vm-btn vm-btn--small"
                  title={`${preset.hint} (${preset.baseUrl})`}
                  onClick={() => applyPreset(preset)}
                >
                  {preset.name}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="vm-form">
          <label className="vm-field">
            <span>API 地址</span>
            <input
              className="vm-input"
              value={baseUrl}
              autoComplete="url"
              placeholder="https://api.openai.com/v1"
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          </label>
          <label className="vm-field">
            <span>API Key</span>
            <input
              className="vm-input"
              type="password"
              value={apiKey}
              autoComplete="new-password"
              placeholder="sk-..."
              onChange={(event) => setApiKey(event.target.value)}
            />
          </label>
          <label className="vm-field">
            <span>模型 ID</span>
            <textarea
              className="vm-textarea"
              rows={5}
              value={modelsText}
              placeholder={"gpt-4.1\ngpt-4.1-mini"}
              onChange={(event) => setModelsText(event.target.value)}
            />
          </label>
          <p className="vm-hint">每行一个，也可以用逗号分隔；可从 API 自动读取。</p>
        </div>
        <div className="vm-api-actions">
          <button type="button" className="vm-btn" onClick={() => void loadModels()} disabled={busy !== null}>
            {busy === "load" ? "正在读取…" : "从 API 读取模型"}
          </button>
          <button type="button" className="vm-btn vm-btn--primary" onClick={save} disabled={busy !== null}>
            {busy === "save" ? "正在保存…" : "保存 API 配置"}
          </button>
        </div>
        {message ? <p className="vm-meta" role="status">{message}</p> : null}
        {error ? <p className="vm-error" role="alert">{error}</p> : null}
      </section>

      <div className="vm-foot">
        <button type="button" className="vm-btn" onClick={onClose}>关闭</button>
      </div>
    </ModalFrame>
  );
}
