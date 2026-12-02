/**
 * 「开放平台」浮窗：签发与吊销接入码，附一份可复制的调用示例。
 *
 * 接入码只在签发成功的那一屏出现一次（明文由服务端只返回一次），所以签发结果
 * 要一直留在浮窗里，直到用户主动关掉——关掉后就再也看不到这串明文了。
 */
import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError } from "../../../lib/api.js";
import { buildExternalDocs } from "../../../lib/v2ExternalDocs.js";
import {
  externalTokenApi,
  isBackendUnavailable,
  LOCAL_TEAM_ID,
} from "../../../lib/v2Api.js";
import type { ExternalTokenDTO, ExternalTokenScope } from "../../../lib/v2Contract.js";
import { useBlueprintStore } from "../../../store/blueprint.js";
import { ModalFrame } from "./ModalFrame.js";
import { shortError } from "./errors.js";

export interface OpenPlatformModalProps {
  onClose: () => void;
  teamId?: string;
}

const SCOPE_OPTIONS: ReadonlyArray<{ value: ExternalTokenScope; label: string; hint: string }> = [
  { value: "work_items:read", label: "工作项 · 读取", hint: "查看任务、认领与交接记录" },
  { value: "work_items:write", label: "工作项 · 提交", hint: "领取任务、提交结果、交接" },
  { value: "conventions:read", label: "团队约定 · 读取", hint: "读当前生效的约定" },
  { value: "conventions:write", label: "团队约定 · 提议", hint: "提交新的约定提议" },
  { value: "radar:write", label: "雷达 · 心跳", hint: "上报在线心跳，让队友看见你" },
];

const EXPIRY_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 7, label: "7 天" },
  { value: 30, label: "30 天" },
  { value: 90, label: "90 天" },
];

/** 示例统一由 v2ExternalDocs 生成，端口、环境变量与 CLI 实际读取口径一致。 */
const EXAMPLE_DOCS = buildExternalDocs("<团队 id>", "<任务 id>");
const SUBMIT_EXAMPLE = EXAMPLE_DOCS.submit;
const MCP_EXAMPLE = EXAMPLE_DOCS.mcp;

export function OpenPlatformModal({ onClose, teamId: teamIdProp }: OpenPlatformModalProps) {
  const storeTeamId = useBlueprintStore((state) => state.teamId);
  const teamId = teamIdProp ?? storeTeamId;
  const localSketch = !teamId || teamId === LOCAL_TEAM_ID;

  const [tokens, setTokens] = useState<ExternalTokenDTO[]>([]);
  const [loading, setLoading] = useState(false);
  const [label, setLabel] = useState("");
  const [scopes, setScopes] = useState<ExternalTokenScope[]>(["work_items:write"]);
  const [expiresInDays, setExpiresInDays] = useState(30);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ rawToken: string; label: string } | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [copied, setCopied] = useState<"token" | "submit" | "mcp" | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const mountedRef = useRef(true);
  const copiedTimer = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  const refresh = useCallback(async () => {
    if (localSketch) {
      setTokens([]);
      return;
    }
    setLoading(true);
    try {
      const result = await externalTokenApi.list(teamId);
      if (!mountedRef.current) return;
      setTokens(result.tokens);
    } catch (error) {
      if (!mountedRef.current) return;
      if (localSketch || isBackendUnavailable(error)) {
        setTokens([]);
        return;
      }
      setNotice({ tone: "error", text: shortError(error, "接入码列表没读出来，稍后再试。") });
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [localSketch, teamId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const flashCopied = (which: "token" | "submit" | "mcp") => {
    setCopied(which);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => {
      if (mountedRef.current) setCopied(null);
    }, 2000);
  };

  const copyText = async (text: string, which: "token" | "submit" | "mcp") => {
    try {
      await navigator.clipboard.writeText(text);
      flashCopied(which);
    } catch {
      setNotice({ tone: "error", text: "剪贴板被浏览器挡住了，手动选中再复制。" });
    }
  };

  const toggleScope = (scope: ExternalTokenScope) => {
    setScopes((current) =>
      current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope],
    );
  };

  const handleCreate = async () => {
    const trimmed = label.trim();
    if (!trimmed) {
      setNotice({ tone: "error", text: "先给接入码起个名字，方便以后认。" });
      return;
    }
    if (scopes.length === 0) {
      setNotice({ tone: "error", text: "至少勾选一项权限。" });
      return;
    }
    setCreating(true);
    try {
      const createdToken = await externalTokenApi.create(teamId, {
        label: trimmed,
        scopes,
        expiresInDays,
      });
      if (!mountedRef.current) return;
      setCreated({ rawToken: createdToken.rawToken, label: trimmed });
      setRevealed(true);
      setLabel("");
      setNotice({ tone: "ok", text: "接入码已签发。明文只显示这一次，用不上就吊销。" });
      await refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof ApiError && error.status === 401) {
        setNotice({ tone: "error", text: shortError(error, "登录状态失效了，重新登录后再试。") });
      } else if (localSketch) {
        setNotice({ tone: "error", text: "本机模式无法签发接入码。" });
      } else {
        setNotice({ tone: "error", text: shortError(error, "接入码没签发成功，稍后再试。") });
      }
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  };

  const handleRevoke = async (tokenId: string) => {
    try {
      await externalTokenApi.revoke(teamId, tokenId);
      if (!mountedRef.current) return;
      setConfirmRevokeId(null);
      setNotice({ tone: "ok", text: "接入码已吊销，之后用它的请求会被拒绝。" });
      await refresh();
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice({ tone: "error", text: shortError(error, "吊销没成功，稍后再试。") });
    }
  };

  return (
    <ModalFrame
      eyebrow="开放平台"
      title="开放平台"
      size="wide"
      onClose={onClose}
    >
      {notice ? (
        <p className={`vm-notice vm-notice--${notice.tone}`} role="status">
          {notice.text}
        </p>
      ) : null}

      <section className="vm-section" aria-labelledby="vm-token-heading">
        <div className="vm-section__head">
          <h3 id="vm-token-heading" className="vm-section__title">
            和鸣接入码
          </h3>
        </div>

        {localSketch ? (
          <p className="vm-empty">需要团队身份</p>
        ) : (
          <>
            <form
              className="vm-card"
              aria-label="签发接入码"
              onSubmit={(event) => {
                event.preventDefault();
                void handleCreate();
              }}
            >
              <div className="vm-form-grid">
                <label className="vm-field">
                  <span>名称</span>
                  <input
                    className="vm-input"
                    value={label}
                    onChange={(event) => setLabel(event.target.value)}
                    placeholder="例如：本机检查脚本"
                    aria-label="接入码名称"
                    maxLength={80}
                  />
                </label>
                <label className="vm-field">
                  <span>有效期</span>
                  <select
                    className="vm-select"
                    value={expiresInDays}
                    onChange={(event) => setExpiresInDays(Number(event.target.value))}
                    aria-label="接入码有效期"
                  >
                    {EXPIRY_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <fieldset className="vm-scopes">
                <legend className="vm-meta">权限范围</legend>
                {SCOPE_OPTIONS.map((option) => (
                  <label key={option.value} className="vm-check">
                    <input
                      type="checkbox"
                      checked={scopes.includes(option.value)}
                      onChange={() => toggleScope(option.value)}
                      aria-label={option.label}
                    />
                    <span>
                      {option.label}
                      <span className="vm-meta"> · {option.hint}</span>
                    </span>
                  </label>
                ))}
              </fieldset>

              <div className="vm-inline">
                <button type="submit" className="vm-btn vm-btn--primary" disabled={creating}>
                  {creating ? "签发中…" : "签发接入码"}
                </button>
              </div>
            </form>

            {created ? (
              <div className="vm-card vm-card--flat" aria-label="新签发的接入码">
                <div className="vm-section__head">
                  <h4 className="vm-section__title">「{created.label}」的接入码</h4>
                  <span className="vm-section__hint">仅显示一次</span>
                </div>
                <div className="vm-token-box">
                  <code>{revealed ? created.rawToken : maskToken(created.rawToken)}</code>
                  <button
                    type="button"
                    className="vm-btn vm-btn--small"
                    aria-label={revealed ? "隐藏接入码" : "显示接入码"}
                    onClick={() => setRevealed((value) => !value)}
                  >
                    {revealed ? "隐藏" : "显示"}
                  </button>
                </div>
                <div className="vm-inline">
                  <button
                    type="button"
                    className="vm-btn vm-btn--small vm-btn--primary"
                    onClick={() => void copyText(created.rawToken, "token")}
                  >
                    复制接入码
                  </button>
                  {copied === "token" ? (
                    <span className="vm-notice vm-notice--ok" role="status">
                      已复制
                    </span>
                  ) : (
                    <span className="vm-meta">粘贴到脚本或本机工具的环境变量里。</span>
                  )}
                </div>
              </div>
            ) : null}

            <div className="vm-section__head vm-section__head--spaced">
              <h4 className="vm-section__title">已签发的接入码</h4>
              <span className="vm-section__hint">{loading ? "读取中…" : `共 ${tokens.length} 个`}</span>
            </div>
            {tokens.length === 0 && !loading ? (
              <p className="vm-empty">还没有签发过接入码。</p>
            ) : (
              <ul className="vm-list" aria-label="接入码列表">
                {tokens.map((token) => (
                  <li key={token.id} className="vm-row">
                    <span className="vm-row__main">
                      <span className="vm-name">
                        {token.label}
                        {token.revokedAt ? " · 已吊销" : ""}
                      </span>
                      <span className="vm-meta">
                        <code className="vm-code-inline">{token.prefix}…</code> · 权限 {token.scopes.length} 项 ·
                        建于 {formatStamp(token.createdAt)}
                        {token.lastUsedAt ? ` · 最近使用 ${formatStamp(token.lastUsedAt)}` : " · 还未使用过"}
                      </span>
                    </span>
                    {token.revokedAt ? (
                      <span className="vm-badge vm-badge--quiet">已吊销</span>
                    ) : confirmRevokeId === token.id ? (
                      <span className="vm-inline">
                        <button
                          type="button"
                          className="vm-btn vm-btn--small vm-btn--danger"
                          onClick={() => void handleRevoke(token.id)}
                          aria-label={`确认吊销 ${token.label}`}
                        >
                          确认吊销
                        </button>
                        <button
                          type="button"
                          className="vm-btn vm-btn--small vm-btn--ghost"
                          onClick={() => setConfirmRevokeId(null)}
                          aria-label="取消吊销"
                        >
                          取消
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="vm-btn vm-btn--small"
                        onClick={() => setConfirmRevokeId(token.id)}
                        aria-label={`吊销 ${token.label}`}
                      >
                        吊销
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      <section className="vm-section" aria-labelledby="vm-example-heading">
        <div className="vm-section__head">
          <h3 id="vm-example-heading" className="vm-section__title">
            调用示例
          </h3>
        </div>

        <div className="vm-card vm-card--flat">
          <div className="vm-inline vm-inline--between">
            <h4 className="vm-section__title">统一提交</h4>
            <button
              type="button"
              className="vm-btn vm-btn--small"
              onClick={() => void copyText(SUBMIT_EXAMPLE, "submit")}
            >
              {copied === "submit" ? "已复制" : "复制统一提交示例"}
            </button>
          </div>
          <pre className="vm-code">
            <code>{SUBMIT_EXAMPLE}</code>
          </pre>
        </div>

        <div className="vm-card vm-card--flat">
          <div className="vm-inline vm-inline--between">
            <h4 className="vm-section__title">本机工具配置</h4>
            <button type="button" className="vm-btn vm-btn--small" onClick={() => void copyText(MCP_EXAMPLE, "mcp")}>
              {copied === "mcp" ? "已复制" : "复制配置片段"}
            </button>
          </div>
          <pre className="vm-code">
            <code>{MCP_EXAMPLE}</code>
          </pre>
        </div>
      </section>

      <div className="vm-foot">
        <button type="button" className="vm-btn" onClick={onClose}>
          关闭
        </button>
      </div>
    </ModalFrame>
  );
}

function maskToken(token: string): string {
  if (token.length <= 12) return "hmk_live_••••••";
  return `${token.slice(0, 12)}••••••${token.slice(-4)}`;
}

function formatStamp(iso: string | undefined): string {
  if (!iso) return "未知";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "未知";
  return new Date(time).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
