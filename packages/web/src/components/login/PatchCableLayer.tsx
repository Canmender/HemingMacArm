import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  type RefObject,
} from "react";
import {
  canMagnet,
  createRope,
  nearestRopeDistance,
  pointAlongRope,
  pluckRope,
  ropeTip,
  stepRope,
  type Point,
  type RopePoint,
} from "./patchPhysics.js";
import { pluckSound, repelSound, snapSound, tone } from "./patchSound.js";

export interface PatchCableHandle {
  startDrag: (x: number, y: number) => void;
  startDragIfNear: (x: number, y: number) => boolean;
  movePointer: (x: number, y: number) => void;
  endDrag: (x: number, y: number) => void;
  autoShoot: () => void;
  retract: () => void;
  fuseBlow: () => void;
  pulseSuccess: () => void;
}

type WireMode = "idle" | "dragging" | "autoshoot" | "plugged" | "retract";

interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  color: string;
}

interface Ripple {
  x: number;
  y: number;
  radius: number;
  maxRadius: number;
  life: number;
  color: string;
}

interface PatchCableLayerProps {
  sourcePinRef: RefObject<HTMLElement | null>;
  targetPinRef: RefObject<HTMLElement | null>;
  filled: boolean;
  onPlug: () => void;
}

function centerOf(element: HTMLElement | null): Point | null {
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

function supportsReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export const PatchCableLayer = forwardRef<PatchCableHandle, PatchCableLayerProps>(function PatchCableLayer(
  { sourcePinRef, targetPinRef, filled, onPlug },
  ref,
) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ropeRef = useRef<RopePoint[]>([]);
  const modeRef = useRef<WireMode>("idle");
  const pointerRef = useRef<Point>({ x: 0, y: 0 });
  const velocityRef = useRef<Point>({ x: 0, y: 0 });
  const lastPointerRef = useRef<Point | null>(null);
  const sparksRef = useRef<Spark[]>([]);
  const ripplesRef = useRef<Ripple[]>([]);
  const packetRef = useRef(-1);
  const retractStartedRef = useRef(0);
  const autoRef = useRef<{ from: Point; startedAt: number } | null>(null);
  const onPlugRef = useRef(onPlug);
  const filledRef = useRef(filled);
  const reducedRef = useRef(false);
  const lastPluckAtRef = useRef(0);

  useEffect(() => {
    onPlugRef.current = onPlug;
  }, [onPlug]);

  useEffect(() => {
    filledRef.current = filled;
  }, [filled]);

  const targetPoint = () => centerOf(targetPinRef.current);
  const sourcePoint = () => centerOf(sourcePinRef.current);

  const setMagnet = (active: boolean) => {
    targetPinRef.current?.classList.toggle("is-magnet", active);
  };

  const spawnSparks = (point: Point, color: string, count = 14) => {
    for (let index = 0; index < count; index += 1) {
      const angle = (Math.PI * 2 * index) / count + (Math.random() - 0.5) * 0.5;
      const speed = 2.2 + Math.random() * 4.2;
      sparksRef.current.push({
        x: point.x,
        y: point.y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 1.2,
        life: 1,
        color,
      });
    }
  };

  const spawnRipple = (point: Point, color: string, maxRadius = 220) => {
    ripplesRef.current.push({ x: point.x, y: point.y, radius: 16, maxRadius, life: 1, color });
  };

  const plug = () => {
    const target = targetPoint();
    const source = sourcePoint();
    if (!target) return;
    modeRef.current = "plugged";
    setMagnet(false);
    sourcePinRef.current?.classList.add("is-plugged");
    targetPinRef.current?.classList.add("is-plugged");
    packetRef.current = 0;
    spawnSparks(target, "#62b88f", 18);
    spawnRipple(target, "#62b88f", 340);
    spawnRipple(target, "#e06d53", 240);
    snapSound();
    onPlugRef.current();
    void source;
  };

  const resetToIdle = () => {
    modeRef.current = "idle";
    sourcePinRef.current?.classList.remove("is-plugged");
    targetPinRef.current?.classList.remove("is-plugged");
    setMagnet(false);
    autoRef.current = null;
  };

  useImperativeHandle(ref, () => ({
    startDrag(x, y) {
      if (modeRef.current === "plugged" || modeRef.current === "retract") return;
      const source = sourcePoint();
      if (!source) return;
      if (ropeRef.current.length === 0) ropeRef.current = createRope(source);
      modeRef.current = "dragging";
      pointerRef.current = { x, y };
      tone(210, 0.07, "triangle", 0.06);
    },
    startDragIfNear(x, y) {
      if (modeRef.current !== "idle") return false;
      const tip = ropeTip(ropeRef.current);
      if (Math.hypot(x - tip.x, y - tip.y) >= 30) return false;
      const source = sourcePoint();
      if (!source) return false;
      if (ropeRef.current.length === 0) ropeRef.current = createRope(source);
      modeRef.current = "dragging";
      pointerRef.current = { x, y };
      tone(210, 0.07, "triangle", 0.06);
      return true;
    },
    movePointer(x, y) {
      if (modeRef.current !== "dragging") return;
      const previous = pointerRef.current;
      velocityRef.current = { x: x - previous.x, y: y - previous.y };
      pointerRef.current = { x, y };
      const target = targetPoint();
      setMagnet(modeRef.current === "dragging" && Boolean(target && canMagnet({ x, y }, target)));
    },
    endDrag(x, y) {
      if (modeRef.current !== "dragging") return;
      const target = targetPoint();
      if (target && canMagnet({ x, y }, target)) plug();
      else resetToIdle();
    },
    autoShoot() {
      if (modeRef.current === "plugged") return;
      const target = targetPoint();
      const source = sourcePoint();
      if (!target || !source) return;
      if (reducedRef.current) {
        plug();
        return;
      }
      if (ropeRef.current.length === 0) ropeRef.current = createRope(source);
      modeRef.current = "autoshoot";
      autoRef.current = { from: ropeTip(ropeRef.current), startedAt: performance.now() };
      tone(240, 0.09, "triangle", 0.06);
    },
    retract() {
      modeRef.current = "retract";
      retractStartedRef.current = performance.now();
      sourcePinRef.current?.classList.remove("is-plugged");
      targetPinRef.current?.classList.remove("is-plugged");
      setMagnet(false);
    },
    fuseBlow() {
      const target = targetPoint();
      if (target) {
        spawnSparks(target, "#e06d53", 20);
        spawnRipple(target, "#e06d53", 140);
      }
      repelSound();
      resetToIdle();
    },
    pulseSuccess() {
      const source = sourcePoint();
      const target = targetPoint();
      if (source) spawnRipple(source, "#62b88f", 220);
      if (target) spawnSparks(target, "#62b88f", 10);
    },
  }));

  useEffect(() => {
    reducedRef.current = supportsReducedMotion();
    const canvas = canvasRef.current;
    if (!canvas || /jsdom/i.test(navigator.userAgent)) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    let frame = 0;

    const resize = () => {
      const ratio = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
      canvas.width = Math.round(window.innerWidth * ratio);
      canvas.height = Math.round(window.innerHeight * ratio);
      canvas.style.width = `${window.innerWidth}px`;
      canvas.style.height = `${window.innerHeight}px`;
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const onMove = (event: PointerEvent) => {
      const current = { x: event.clientX, y: event.clientY };
      const previous = lastPointerRef.current;
      lastPointerRef.current = current;
      if (!previous) return;
      const velocity = { x: current.x - previous.x, y: current.y - previous.y };
      if (modeRef.current !== "plugged" && !(modeRef.current === "idle" && filledRef.current)) return;
      if (reducedRef.current) return;
      if (Math.hypot(velocity.x, velocity.y) <= 6) return;
      if (!pluckRope(ropeRef.current, current, velocity)) return;
      const now = performance.now();
      if (now - lastPluckAtRef.current < 110) return;
      lastPluckAtRef.current = now;
      pluckSound(Math.floor(now / 110));
    };
    window.addEventListener("pointermove", onMove);

    const draw = (now: number) => {
      const source = sourcePoint();
      const target = targetPoint();
      if (!source) {
        frame = requestAnimationFrame(draw);
        return;
      }
      if (ropeRef.current.length === 0) ropeRef.current = createRope(source);
      const rope = ropeRef.current;
      const mode = modeRef.current;

      if (mode === "autoshoot" && autoRef.current && target) {
        const progress = Math.min(1, (now - autoRef.current.startedAt) / 220);
        const eased = 1 - Math.pow(1 - progress, 3);
        const tip = rope[rope.length - 1];
        tip.x = autoRef.current.from.x + (target.x - autoRef.current.from.x) * eased;
        tip.y = autoRef.current.from.y + (target.y - autoRef.current.from.y) * eased - Math.sin(progress * Math.PI) * 46;
        tip.ox = tip.x;
        tip.oy = tip.y;
        if (progress >= 1) plug();
      }

      if (mode === "dragging") {
        const tip = rope[rope.length - 1];
        tip.x = pointerRef.current.x;
        tip.y = pointerRef.current.y;
        tip.ox = tip.x;
        tip.oy = tip.y;
      }

      stepRope(rope, {
        fixedStart: source,
        fixedEnd: mode === "plugged" && target ? target : null,
      });

      context.clearRect(0, 0, window.innerWidth, window.innerHeight);
      const dark = document.documentElement.getAttribute("data-theme") === "dark";
      const lineColor = dark ? "rgb(239 233 222 / 24%)" : "rgb(30 28 25 / 22%)";
      const cinnabar = dark ? "#e06d53" : "#b23a2a";
      const sage = dark ? "#62b88f" : "#27694c";
      const wireColor = mode === "plugged" || mode === "retract" ? sage : filledRef.current || mode !== "idle" ? cinnabar : lineColor;
      const alpha = mode === "retract" ? Math.max(0, 1 - (now - retractStartedRef.current) / 180) : 1;

      if (target && mode !== "plugged" && mode !== "retract") {
        const span = Math.max(60, Math.abs(target.x - source.x) * 0.45);
        context.save();
        context.strokeStyle = lineColor;
        context.globalAlpha = filledRef.current ? 0.55 : 0.28;
        context.lineWidth = 1.4;
        context.setLineDash([5, 6]);
        context.beginPath();
        context.moveTo(source.x, source.y);
        context.bezierCurveTo(source.x + span, source.y, target.x - span, target.y, target.x, target.y);
        context.stroke();
        context.restore();
      }

      if (alpha > 0.01) {
        context.save();
        context.globalAlpha = alpha;
        context.strokeStyle = wireColor;
        context.lineWidth = mode === "plugged" ? 3 : 2.6;
        context.lineCap = "round";
        context.beginPath();
        context.moveTo(rope[0].x, rope[0].y);
        for (let index = 1; index < rope.length - 1; index += 1) {
          const midX = (rope[index].x + rope[index + 1].x) / 2;
          const midY = (rope[index].y + rope[index + 1].y) / 2;
          context.quadraticCurveTo(rope[index].x, rope[index].y, midX, midY);
        }
        const tip = rope[rope.length - 1];
        context.lineTo(tip.x, tip.y);
        context.stroke();

        if (mode !== "plugged" && mode !== "retract") {
          const previous = rope[rope.length - 2];
          const angle = Math.atan2(tip.y - previous.y, tip.x - previous.x);
          context.translate(tip.x, tip.y);
          context.rotate(angle);
          context.fillStyle = wireColor;
          context.beginPath();
          context.roundRect(-8, -5, 13, 10, 3);
          context.fill();
          context.fillStyle = dark ? "#191714" : "#faf6ee";
          context.fillRect(5, -2, 6, 4);
        }
        context.restore();
      }

      if (packetRef.current >= 0 && packetRef.current <= 1 && rope.length > 1) {
        const packet = pointAlongRope(rope, packetRef.current);
        context.save();
        context.fillStyle = dark ? "#faf6ee" : "#fffaf2";
        context.shadowColor = cinnabar;
        context.shadowBlur = 16;
        context.beginPath();
        context.arc(packet.x, packet.y, 5, 0, Math.PI * 2);
        context.fill();
        context.restore();
        packetRef.current += 0.065;
        if (packetRef.current > 1) packetRef.current = -1;
      }

      ripplesRef.current = ripplesRef.current.filter((ripple) => {
        ripple.radius += (ripple.maxRadius - ripple.radius) * 0.085;
        ripple.life -= 0.028;
        if (ripple.life <= 0) return false;
        context.save();
        context.strokeStyle = ripple.color;
        context.globalAlpha = ripple.life * 0.65;
        context.lineWidth = 1.6;
        context.beginPath();
        context.arc(ripple.x, ripple.y, ripple.radius, 0, Math.PI * 2);
        context.stroke();
        context.restore();
        return true;
      });

      sparksRef.current = sparksRef.current.filter((spark) => {
        spark.x += spark.vx;
        spark.y += spark.vy;
        spark.vy += 0.16;
        spark.life -= 0.04;
        if (spark.life <= 0) return false;
        context.save();
        context.fillStyle = spark.color;
        context.globalAlpha = spark.life;
        context.beginPath();
        context.arc(spark.x, spark.y, 2.2, 0, Math.PI * 2);
        context.fill();
        context.restore();
        return true;
      });

      frame = requestAnimationFrame(draw);
    };

    frame = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", resize);
      window.removeEventListener("pointermove", onMove);
      sourcePinRef.current?.classList.remove("is-plugged");
      targetPinRef.current?.classList.remove("is-plugged", "is-magnet");
    };
  }, [sourcePinRef, targetPinRef]);

  return <canvas ref={canvasRef} className="v2-login-fx" aria-hidden="true" data-testid="login-cable-layer" />;
});
