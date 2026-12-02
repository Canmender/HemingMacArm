import { useCallback, useEffect, useRef, useState } from "react";
import { getApiBase, hasApiBaseOverride, resolveUrl, setApiBase } from "../../lib/api.js";

export type ServerHealthLevel = "checking" | "online" | "offline";
export interface ServerHealth {
  level: ServerHealthLevel;
  latencyMs: number | null;
  checkedAt: number | null;
}

interface ServerHealthBadgeProps {
  autoProbe?: boolean;
  onHealth?: (health: ServerHealth) => void;
  onServerChanged?: () => void;
}

const CHECK_INTERVAL_MS = 15_000;
const PROBE_TIMEOUT_MS = 8_000;

export function ServerHealthBadge({
  autoProbe = import.meta.env.MODE !== "test",
  onHealth,
  onServerChanged,
}: ServerHealthBadgeProps) {
  const [health, setHealth] = useState<ServerHealth>({ level: "checking", latencyMs: null, checkedAt: null });
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(() => getApiBase());
  const [error, setError] = useState("");
  const aliveRef = useRef(true);
  const onHealthRef = useRef(onHealth);
  const onChangedRef = useRef(onServerChanged);

  useEffect(() => {
    onHealthRef.current = onHealth;
    onChangedRef.current = onServerChanged;
  }, [onHealth, onServerChanged]);

  useEffect(() => () => { aliveRef.current = false; }, []);

  const probe = useCallback(async () => {
    setHealth((current) => ({ ...current, level: "checking" }));
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    const started = performance.now();
    try {
      const response = await fetch(resolveUrl("/api/health"), {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const elapsed = Math.round(performance.now() - started);
      if (!aliveRef.current) return;
      const next: ServerHealth = { level: "online", latencyMs: elapsed, checkedAt: Date.now() };
      setHealth(next);
      onHealthRef.current?.(next);
    } catch {
      if (!aliveRef.current) return;
      const next: ServerHealth = { level: "offline", latencyMs: null, checkedAt: Date.now() };
      setHealth(next);
      onHealthRef.current?.(next);
    } finally {
      window.clearTimeout(timeout);
    }
  }, []);

  useEffect(() => {
    if (!autoProbe) return;
    void probe();
    const timer = window.setInterval(() => void probe(), CHECK_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [autoProbe, probe]);

  const saveServer = async () => {
    const value = draft.trim().replace(/\/+$/, "");
    try {
      setApiBase(value || null);
      setDraft(getApiBase());
      setError("");
      onChangedRef.current?.();
      await probe();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "服务地址无效");
    }
  };

  const label =
    health.level === "online"
      ? `ONLINE · ${health.latencyMs ?? 0}ms`
      : health.level === "offline"
        ? "OFFLINE"
        : "CHECKING";

  return (
    <div className="v2-login-health">
      <button
        type="button"
        className="v2-login-health-badge"
        data-level={health.level}
        aria-label={`团队服务 ${label}，点击切换服务节点`}
        aria-expanded={open}
        onClick={() => {
          setDraft(getApiBase());
          setError("");
          setOpen((value) => !value);
        }}
      >
        <span className="v2-login-health-dot" aria-hidden="true" />
        {label}
      </button>
      {open ? (
        <div className="v2-login-server-pop" role="dialog" aria-label="服务节点">
          <label className="v2-login-field">
            <span className="v2-login-field-label">SERVICE NODE</span>
            <input
              className="v2-login-input"
              value={draft}
              placeholder="https://team.example.com"
              aria-label="服务节点地址"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                void saveServer();
              }}
            />
          </label>
          {error ? <p className="v2-login-error" role="alert">{error}</p> : null}
          <div className="v2-login-server-actions">
            <button type="button" className="v2-login-text-button" onClick={() => void probe()}>
              重试 {health.level === "online" ? `${health.latencyMs ?? 0}ms` : ""}
            </button>
            {hasApiBaseOverride() ? (
              <button
                type="button"
                className="v2-login-text-button"
                onClick={() => {
                  setApiBase(null);
                  setDraft(getApiBase());
                  onChangedRef.current?.();
                  void probe();
                }}
              >
                恢复默认
              </button>
            ) : null}
            <button type="button" className="v2-login-server-save" onClick={() => void saveServer()}>
              保存
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
