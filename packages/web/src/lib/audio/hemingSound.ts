/**
 * 和鸣统一五声丝弦微音效。
 *
 * 约束：
 * - 桌面交互默认静音开关由 `heming.sound.muted.v1=1` 控制；
 * - 单一 AudioContext 复用，页面隐藏时释放；
 * - 没有 AudioContext（jsdom / 受限环境）时静默 no-op；
 * - 只合成短音，不加载外部资源，音量严格压在 0.022–0.032。
 */
export type HemingSoundCue = "connect" | "seal" | "done" | "login";

export const HEMING_SOUND_MUTED_KEY = "heming.sound.muted.v1";

let context: AudioContext | null = null;
let mutedCache: boolean | null = null;

type AudioContextCtor = typeof AudioContext;

function audioCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as Window & { webkitAudioContext?: AudioContextCtor };
  return window.AudioContext ?? win.webkitAudioContext ?? null;
}

export function isHemingSoundMuted(): boolean {
  if (mutedCache !== null) return mutedCache;
  try {
    mutedCache = localStorage.getItem(HEMING_SOUND_MUTED_KEY) === "1";
  } catch {
    mutedCache = false;
  }
  return mutedCache;
}

export function setHemingSoundMuted(muted: boolean): void {
  mutedCache = muted;
  try {
    localStorage.setItem(HEMING_SOUND_MUTED_KEY, muted ? "1" : "0");
  } catch {
    /* 隐私模式下只生效于本次会话 */
  }
}

function ensureContext(): AudioContext | null {
  if (isHemingSoundMuted()) return null;
  if (context) return context;
  const Ctor = audioCtor();
  if (!Ctor) return null;
  try {
    context = new Ctor();
  } catch {
    context = null;
  }
  return context;
}

function pluck(freq: number, startOffset: number, duration: number, peak: number, type: OscillatorType = "sine"): void {
  const ctx = ensureContext();
  if (!ctx) return;
  const start = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(Math.max(680, freq * 4), start);
  filter.frequency.exponentialRampToValueAtTime(Math.max(240, freq * 1.8), start + duration);
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  osc.frequency.exponentialRampToValueAtTime(freq * 0.985, start + duration);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(filter);
  filter.connect(gain);
  gain.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

function thud(startOffset = 0): void {
  const ctx = ensureContext();
  if (!ctx) return;
  const start = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "triangle";
  osc.frequency.setValueAtTime(86, start);
  osc.frequency.exponentialRampToValueAtTime(54, start + 0.09);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(0.028, start + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.12);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(start);
  osc.stop(start + 0.14);
}

export function playHemingSound(cue: HemingSoundCue): void {
  if (isHemingSoundMuted()) return;
  const ctx = ensureContext();
  if (!ctx) return;
  if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
  switch (cue) {
    case "connect":
      pluck(293.66, 0, 0.15, 0.025, "triangle");
      break;
    case "seal":
      thud();
      pluck(587.33, 0.055, 0.28, 0.032);
      break;
    case "done":
      pluck(440, 0, 0.13, 0.022);
      pluck(587.33, 0.075, 0.2, 0.022);
      break;
    case "login":
      pluck(392, 0, 0.11, 0.025, "triangle");
      pluck(493.88, 0.055, 0.18, 0.022);
      break;
  }
}

export function closeHemingAudioContext(): void {
  const current = context;
  context = null;
  if (current) void current.close().catch(() => undefined);
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", closeHemingAudioContext, { once: true });
}
