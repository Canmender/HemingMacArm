import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { useAuthStore } from "../store/auth.js";
import { Kbd } from "./ui/Kbd.js";
import { inputSound, loginSoundEnabled, setLoginSoundEnabled } from "./login/patchSound.js";
import { PatchCableLayer, type PatchCableHandle } from "./login/PatchCableLayer.js";
import { ServerHealthBadge, type ServerHealth } from "./login/ServerHealthBadge.js";
import "../styles/v2-login.css";

interface Point {
  x: number;
  y: number;
}

interface CardPositions {
  me: Point;
  team: Point;
}

type LoginPhase = "idle" | "armed" | "handshake" | "linked" | "error";

export interface LoginPageProps {
  entering?: boolean;
}

const CARD_WIDTH = 326;
const AUTH_HEIGHT = 338;
const TEAM_HEIGHT = 286;

function loginCardPositions(width: number, height: number): CardPositions {
  const safeWidth = Math.max(360, width);
  const safeHeight = Math.max(640, height);
  if (safeWidth < 820) {
    const x = Math.max(16, (safeWidth - CARD_WIDTH) / 2);
    const total = AUTH_HEIGHT + TEAM_HEIGHT + 42;
    const top = Math.max(72, (safeHeight - total) / 2);
    return { me: { x, y: top }, team: { x, y: top + AUTH_HEIGHT + 42 } };
  }
  const gap = Math.min(200, Math.max(90, safeWidth * 0.14));
  const startX = Math.max(24, (safeWidth - (CARD_WIDTH * 2 + gap)) / 2);
  return {
    me: { x: startX, y: Math.max(84, (safeHeight - AUTH_HEIGHT) / 2) },
    team: { x: startX + CARD_WIDTH + gap, y: Math.max(84, (safeHeight - TEAM_HEIGHT) / 2) },
  };
}

function classNames(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

function reduceMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function PinGlyph(): ReactElement {
  return (
    <svg viewBox="0 0 12 12" aria-hidden="true" focusable="false">
      <path d="M1.5 1.5 H7.2 L10.8 6 L7.2 10.5 H1.5 Z" />
    </svg>
  );
}

function EyeGlyph({ open }: { open: boolean }): ReactElement {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
      {!open ? <path d="m4 4 16 16" /> : null}
    </svg>
  );
}

function SoundGlyph({ on }: { on: boolean }): ReactElement {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M4 9v6h4l5 4V5L8 9H4Z" />
      {on ? <path d="M16 9c1.2 1.7 1.2 4.3 0 6M19 6c2.6 3.3 2.6 8.7 0 12" /> : <path d="m16 9 5 6M21 9l-5 6" />}
    </svg>
  );
}

function SignalScope({ phase }: { phase: LoginPhase }): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || /jsdom/i.test(navigator.userAgent)) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    let frame = 0;
    let tick = 0;
    const reduced = reduceMotion();

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        frame = requestAnimationFrame(draw);
        return;
      }
      const ratio = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
      if (canvas.width !== Math.round(rect.width * ratio) || canvas.height !== Math.round(rect.height * ratio)) {
        canvas.width = Math.round(rect.width * ratio);
        canvas.height = Math.round(rect.height * ratio);
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, rect.width, rect.height);
      const dark = document.documentElement.getAttribute("data-theme") === "dark";
      const connected = phase === "linked";
      const handshake = phase === "handshake";
      context.strokeStyle = connected
        ? dark ? "#62b88f" : "#27694c"
        : dark ? "#e06d53" : "#b23a2a";
      context.globalAlpha = connected ? 0.9 : handshake ? 0.9 : 0.55;
      context.lineWidth = 1.6;
      context.beginPath();
      const mid = rect.height * 0.56;
      for (let x = 0; x <= rect.width; x += 2) {
        const phaseValue = x * 0.045 - tick * (connected ? 0.12 : handshake ? 0.18 : 0.06);
        const amplitude = connected ? 14 : handshake ? 18 : 6;
        const y = mid + Math.sin(phaseValue) * Math.pow(Math.abs(Math.sin(phaseValue * 0.35)), 3) * amplitude;
        if (x === 0) context.moveTo(x, y);
        else context.lineTo(x, y);
      }
      context.stroke();
      tick += reduced ? 0 : 1;
      if (!reduced) frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [phase]);

  return (
    <div className="v2-login-scope" data-phase={phase}>
      <canvas ref={canvasRef} aria-hidden="true" />
      <div className="v2-login-scope-meta" aria-hidden="true">
        <span>SIGNAL PULSE</span>
        <span>{phase === "linked" ? "LOCKED · 60Hz" : phase === "handshake" ? "HANDSHAKE" : "STANDBY"}</span>
      </div>
    </div>
  );
}

export function LoginPage({ entering = false }: LoginPageProps) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [capsLock, setCapsLock] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [phase, setPhase] = useState<LoginPhase>("idle");
  const [formError, setFormError] = useState<string | null>(null);
  const [health, setHealth] = useState<ServerHealth>({ level: "checking", latencyMs: null, checkedAt: null });
  const [soundOn, setSoundOn] = useState(() => loginSoundEnabled());
  const [positions, setPositions] = useState<CardPositions>(() => loginCardPositions(window.innerWidth, window.innerHeight));
  const [draggingCard, setDraggingCard] = useState<"me" | "team" | null>(null);
  const [teamMorph, setTeamMorph] = useState<{ x: number; y: number } | null>(null);

  const status = useAuthStore((state) => state.status);
  const authError = useAuthStore((state) => state.error);
  const login = useAuthStore((state) => state.login);
  const clearError = useAuthStore((state) => state.clearError);

  const userRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const cardMeRef = useRef<HTMLFormElement>(null);
  const cardTeamRef = useRef<HTMLElement>(null);
  const pinOutRef = useRef<HTMLButtonElement>(null);
  const pinInRef = useRef<HTMLDivElement>(null);
  const cableRef = useRef<PatchCableHandle>(null);
  const cardDragRef = useRef<{
    which: "me" | "team";
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);
  const authInFlightRef = useRef(false);
  const enteringRef = useRef(entering);
  const phaseRef = useRef(phase);
  const errorText = formError ?? authError;
  const filled = username.trim().length > 0 && password.length > 0;
  const avatarText = username.trim() ? Array.from(username.trim())[0]?.toUpperCase() ?? "和" : "和";

  useEffect(() => {
    enteringRef.current = entering;
    phaseRef.current = phase;
  }, [entering, phase]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) userRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    const onResize = () => {
      if (!enteringRef.current) setPositions(loginCardPositions(window.innerWidth, window.innerHeight));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const onMove = (event: PointerEvent) => {
      const drag = cardDragRef.current;
      if (drag) {
        const nextX = Math.max(12, Math.min(window.innerWidth - CARD_WIDTH - 12, drag.originX + event.clientX - drag.startX));
        const nextY = Math.max(56, Math.min(window.innerHeight - 120, drag.originY + event.clientY - drag.startY));
        setPositions((current) => ({ ...current, [drag.which]: { x: nextX, y: nextY } }));
        return;
      }
      cableRef.current?.movePointer(event.clientX, event.clientY);
    };
    const onUp = (event: PointerEvent) => {
      if (cardDragRef.current) {
        cardDragRef.current = null;
        setDraggingCard(null);
        return;
      }
      cableRef.current?.endDrag(event.clientX, event.clientY);
    };
    const onDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target || target.closest("input, button, label, .v2-login-card-head")) return;
      cableRef.current?.startDragIfNear(event.clientX, event.clientY);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointerdown", onDown);
    };
  }, []);

  useEffect(() => {
    if (!entering) return;
    setPhase("linked");
    cableRef.current?.pulseSuccess();
    const frame = requestAnimationFrame(() => {
      const rect = cardTeamRef.current?.getBoundingClientRect();
      if (rect) {
        setTeamMorph({
          x: window.innerWidth / 2 - (rect.left + rect.width / 2),
          y: 30 - (rect.top + rect.height / 2),
        });
      }
    });
    const retractTimer = window.setTimeout(() => cableRef.current?.retract(), 120);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(retractTimer);
    };
  }, [entering]);

  useEffect(() => {
    if (!errorText) return;
    setPhase("error");
    cableRef.current?.fuseBlow();
    const timer = window.setTimeout(() => {
      passwordRef.current?.focus();
      passwordRef.current?.select();
    }, 80);
    return () => window.clearTimeout(timer);
  }, [errorText]);

  const onEdit = (setter: (value: string) => void, isPassword = false) => (event: React.ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    setter(value);
    setFormError(null);
    clearError();
    if (phase === "error") setPhase("idle");
    inputSound(value.length, isPassword);
  };

  const validate = useCallback((): boolean => {
    if (!username.trim()) {
      setFormError("先填入账号");
      userRef.current?.focus();
      cableRef.current?.fuseBlow();
      return false;
    }
    if (!password) {
      setFormError("先填入密码");
      passwordRef.current?.focus();
      cableRef.current?.fuseBlow();
      return false;
    }
    return true;
  }, [password, username]);

  const authenticate = useCallback(async () => {
    if (authInFlightRef.current || enteringRef.current) return;
    if (!validate()) return;
    authInFlightRef.current = true;
    setFormError(null);
    clearError();
    setPhase("handshake");
    const started = performance.now();
    try {
      const ok = await login(username, password);
      const elapsed = performance.now() - started;
      if (elapsed < 260) await wait(260 - elapsed);
      if (!ok) {
        setPhase("error");
        cableRef.current?.fuseBlow();
        return;
      }
      setPhase("linked");
      cableRef.current?.pulseSuccess();
    } finally {
      authInFlightRef.current = false;
    }
  }, [clearError, login, password, username, validate]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (status === "pending" || entering) return;
    if (!validate()) return;
    if (reduceMotion()) {
      void authenticate();
      return;
    }
    setPhase("handshake");
    const shot = cableRef.current?.autoShoot();
    if (!shot) void authenticate();
  };

  const startCardDrag = (which: "me" | "team") => (event: ReactPointerEvent<HTMLElement>) => {
    if (entering || event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button, input, label")) return;
    cardDragRef.current = {
      which,
      startX: event.clientX,
      startY: event.clientY,
      originX: positions[which].x,
      originY: positions[which].y,
    };
    setDraggingCard(which);
  };

  const wireMeta = phase === "linked" ? "CONNECTED" : phase === "handshake" ? "VERIFYING…" : phase === "error" ? "REJECTED" : "UNPLUGGED";
  const stateTag = entering || phase === "linked" ? "LINKED" : phase === "handshake" ? "SYNCING" : phase === "armed" || filled ? "ARMED" : "READY";
  const teamTransform = entering && teamMorph ? `translate(${teamMorph.x}px, ${teamMorph.y}px) scale(0.42, 0.16)` : undefined;

  const teamStyle = useMemo<CSSProperties>(() => ({
    left: positions.team.x,
    top: positions.team.y,
    ...(teamTransform ? { transform: teamTransform } : {}),
  }), [positions.team.x, positions.team.y, teamTransform]);

  return (
    <div
      className={classNames("v2-login", entering && "is-entering")}
      data-testid="v2-login"
      data-phase={phase}
      data-stage={entering ? "entering" : "login"}
    >
      <div className="v2-login-grid" aria-hidden="true" />
      <div className="v2-login-drag-strip" data-testid="login-drag-strip" aria-hidden="true" />

      <div className="v2-login-brand" aria-label="和鸣">
        <span className="v2-login-seal" aria-hidden="true">和</span>
        <span className="v2-login-brand-title">和鸣</span>
      </div>

      <form
        ref={cardMeRef}
        className={classNames(
          "v2-login-card",
          "v2-login-card--auth",
          filled && "is-armed",
          (phase === "linked" || entering) && "is-linked",
          phase === "error" && "is-rejected",
          draggingCard === "me" && "is-dragging-card",
          entering && "is-exit-left",
        )}
        style={{ left: positions.me.x, top: positions.me.y }}
        data-testid="login-auth-card"
        aria-label="成员身份"
        onSubmit={submit}
      >
        <div className="v2-login-card-stripe" aria-hidden="true" />
        <div className="v2-login-card-head" onPointerDown={startCardDrag("me")} title="拖动身份卡">
          <div className="v2-login-card-head-main">
            <span className="v2-login-avatar" aria-hidden="true">{avatarText}</span>
            <span className="v2-login-card-title">{username.trim() || "成员身份"}</span>
          </div>
          <span className="v2-login-state" data-state={stateTag.toLowerCase()}>{stateTag}</span>
        </div>

        <div className="v2-login-card-body">
          <div className="v2-login-field">
            <label className="v2-login-field-label" htmlFor="login-username">用户名 <span aria-hidden="true">USERNAME</span></label>
            <input
              ref={userRef}
              id="login-username"
              className="v2-login-input"
              autoComplete="username"
              aria-label="用户名"
              placeholder="输入团队账号"
              value={username}
              aria-invalid={errorText ? true : undefined}
              aria-describedby={errorText ? "login-error" : undefined}
              disabled={entering}
              onChange={onEdit(setUsername)}
              required
            />
          </div>

          <div className="v2-login-field">
            <div className="v2-login-field-top">
              <label className="v2-login-field-label" htmlFor="login-password">密码 <span aria-hidden="true">PASSWORD</span></label>
              <span className={classNames("v2-login-caps", capsLock && "is-visible")} aria-hidden={!capsLock}>CAPS</span>
            </div>
            <div className="v2-login-input-wrap">
              <input
                ref={passwordRef}
                id="login-password"
                className="v2-login-input v2-login-input--password"
                autoComplete="current-password"
                aria-label="密码"
                placeholder="输入密码"
                type={showPassword ? "text" : "password"}
                value={password}
                aria-invalid={errorText ? true : undefined}
                aria-describedby={errorText ? "login-error login-capslock" : "login-capslock"}
                disabled={entering}
                onChange={onEdit(setPassword, true)}
                onKeyDown={(event) => setCapsLock(event.getModifierState("CapsLock"))}
                onKeyUp={(event) => setCapsLock(event.getModifierState("CapsLock"))}
                onBlur={() => setCapsLock(false)}
                required
              />
              <button
                type="button"
                className="v2-login-eye"
                aria-label={showPassword ? "隐藏密码" : "显示密码"}
                onClick={() => setShowPassword((value) => !value)}
              >
                <EyeGlyph open={showPassword} />
              </button>
            </div>
          </div>

          <div id="login-capslock" role="status" className={capsLock ? "v2-login-caps-live" : "sr-only"}>
            {capsLock ? "大写锁定已开启" : ""}
          </div>
          <div id="login-error" role="alert" className="v2-login-error">
            {errorText ?? ""}
          </div>
        </div>

        <div className="v2-login-card-foot">
          <span className="v2-login-foot-hint">拖 ▷ 插孔入桌</span>
          <button type="submit" className="v2-login-enter" disabled={status === "pending" || entering} aria-label="登录">
            入桌 <Kbd>↵</Kbd>
          </button>
        </div>

        <button
          ref={pinOutRef}
          type="button"
          className="v2-login-pin v2-login-pin--out"
          aria-label="拖出导线接入团队共创桌"
          disabled={entering}
          onPointerDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
            cableRef.current?.startDrag(event.clientX, event.clientY);
          }}
        >
          <PinGlyph />
        </button>
      </form>

      <section
        ref={cardTeamRef}
        className={classNames(
          "v2-login-card",
          "v2-login-card--team",
          (phase === "linked" || entering) && "is-linked",
          draggingCard === "team" && "is-dragging-card",
          entering && "is-morphing",
        )}
        style={teamStyle}
        data-testid="login-team-card"
        aria-label="团队共创桌"
      >
        <div className="v2-login-card-stripe" aria-hidden="true" />
        <div className="v2-login-card-head" onPointerDown={startCardDrag("team")} title="拖动团队卡">
          <div className="v2-login-card-head-main">
            <span className="v2-login-card-title">团队共创桌</span>
          </div>
          <ServerHealthBadge onHealth={setHealth} onServerChanged={() => setFormError(null)} />
        </div>
        <div className="v2-login-card-body">
          <SignalScope phase={phase} />
          <div className="v2-login-seats">
            <div className="v2-login-seat-dots" aria-hidden="true">
              <span />
              <span />
              <span />
              <i className={classNames("v2-login-my-seat", (phase === "linked" || entering) && "is-joined")}>{avatarText}</i>
            </div>
            <span className="v2-login-seat-label">
              {phase === "linked" || entering ? `${username.trim() || "你"} 已入席` : "等待入席"}
            </span>
          </div>
        </div>
        <div className="v2-login-card-foot">
          <span className="v2-login-foot-hint">CLOUD · E2EE</span>
          <span className="v2-login-wire-meta">{wireMeta}</span>
        </div>
        <div
          ref={pinInRef}
          className={classNames("v2-login-pin", "v2-login-pin--in", (phase === "linked" || entering) && "is-plugged")}
          aria-hidden="true"
        >
          <PinGlyph />
        </div>
      </section>

      <PatchCableLayer
        ref={cableRef}
        sourcePinRef={pinOutRef}
        targetPinRef={pinInRef}
        filled={filled}
        onPlug={() => void authenticate()}
      />

      <footer className="v2-login-bottom">
        <span className="v2-login-network" data-level={health.level}>
          <i aria-hidden="true" />
          {health.level === "online"
            ? `云端团队服务已连接 · ${health.latencyMs ?? 0}ms`
            : health.level === "offline"
              ? "云端团队服务暂不可达"
              : "正在检测云端团队服务"}
        </span>
        <span className="v2-login-bottom-actions">
          <button
            type="button"
            className="v2-login-sound"
            aria-pressed={soundOn}
            aria-label={soundOn ? "关闭登录音效" : "开启登录音效"}
            onClick={() => {
              const next = !soundOn;
              setSoundOn(next);
              setLoginSoundEnabled(next);
            }}
          >
            <SoundGlyph on={soundOn} />
            {soundOn ? "音效" : "静音"}
          </button>
          <span className="v2-login-bottom-hint">填完后拖 ▷ 插线或按 Enter</span>
        </span>
      </footer>
    </div>
  );
}
