/** 登录页轻音效：单例 AudioContext，遵守静音键与减少动态偏好。 */
const SOUND_KEY = "heming.login.sound";
const PENTATONIC = [261.63, 293.66, 329.63, 392.0, 440.0, 523.25, 587.33];
let context: AudioContext | null = null;

function enabled(): boolean {
  try {
    if (window.localStorage.getItem(SOUND_KEY) === "off") return false;
  } catch {}
  return typeof window.matchMedia !== "function" || !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function audio(): AudioContext | null {
  if (!enabled()) return null;
  if (!context) {
    const Ctor = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    context = new Ctor();
  }
  if (context.state === "suspended") void context.resume().catch(() => {});
  return context;
}

export function tone(frequency: number, duration = 0.22, type: OscillatorType = "sine", volume = 0.055): void {
  const ctx = audio();
  if (!ctx) return;
  const start = ctx.currentTime;
  const oscillator = ctx.createOscillator();
  const gain = ctx.createGain();
  oscillator.type = type;
  oscillator.frequency.setValueAtTime(frequency, start);
  gain.gain.setValueAtTime(0.0008, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  oscillator.connect(gain);
  gain.connect(ctx.destination);
  oscillator.start(start);
  oscillator.stop(start + duration);
}

export function pluckSound(index: number): void {
  tone(PENTATONIC[Math.abs(index) % PENTATONIC.length], 0.4, "sine", 0.04);
}

export function snapSound(): void {
  tone(190, 0.07, "triangle", 0.09);
  [261.63, 329.63, 392.0, 523.25].forEach((frequency, index) => {
    window.setTimeout(() => tone(frequency, 0.55, "sine", 0.045), 50 + index * 42);
  });
}

export function repelSound(): void {
  tone(145, 0.14, "sawtooth", 0.045);
  window.setTimeout(() => tone(110, 0.16, "triangle", 0.05), 60);
}

export function inputSound(seed: number, password = false): void {
  tone((password ? 220 : 320) + (seed % 5) * (password ? 28 : 35), password ? 0.06 : 0.08, password ? "triangle" : "sine", 0.025);
}

export function setLoginSoundEnabled(value: boolean): void {
  try {
    if (value) window.localStorage.removeItem(SOUND_KEY);
    else window.localStorage.setItem(SOUND_KEY, "off");
  } catch {}
}

export function loginSoundEnabled(): boolean {
  try {
    return window.localStorage.getItem(SOUND_KEY) !== "off";
  } catch {
    return true;
  }
}
