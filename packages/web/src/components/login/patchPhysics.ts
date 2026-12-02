/** 登录页导线物理：纯函数，方便在 jsdom/单测里固定行为。 */
export interface Point {
  x: number;
  y: number;
}

export interface RopePoint extends Point {
  ox: number;
  oy: number;
}

export interface RopeStepOptions {
  gravity?: number;
  damping?: number;
  iterations?: number;
  fixedStart?: Point | null;
  fixedEnd?: Point | null;
}

export const ROPE_SEGMENTS = 11;
export const MAGNET_RADIUS = 66;
export const PLUCK_RADIUS = 20;

export function createRope(start: Point, end?: Point, count = ROPE_SEGMENTS): RopePoint[] {
  const rope: RopePoint[] = [];
  for (let index = 0; index < count; index += 1) {
    const t = count <= 1 ? 0 : index / (count - 1);
    const x = end ? start.x + (end.x - start.x) * t : start.x + index * 5;
    const y = end ? start.y + (end.y - start.y) * t : start.y + index * 6;
    rope.push({ x, y, ox: x, oy: y });
  }
  return rope;
}

/** Verlet + 距离约束。起点始终固定；连接成功后终点也固定。 */
export function stepRope(rope: RopePoint[], options: RopeStepOptions = {}): void {
  const gravity = options.gravity ?? 0.62;
  const damping = options.damping ?? 0.9;
  const iterations = options.iterations ?? 8;
  if (rope.length === 0) return;

  for (let index = 0; index < rope.length; index += 1) {
    const point = rope[index];
    if (index === 0) {
      if (options.fixedStart) {
        point.x = options.fixedStart.x;
        point.y = options.fixedStart.y;
        point.ox = point.x;
        point.oy = point.y;
      }
      continue;
    }
    const isFixedEnd = index === rope.length - 1 && options.fixedEnd;
    if (isFixedEnd && options.fixedEnd) {
      point.x = options.fixedEnd.x;
      point.y = options.fixedEnd.y;
      point.ox = point.x;
      point.oy = point.y;
      continue;
    }
    const vx = (point.x - point.ox) * damping;
    const vy = (point.y - point.oy) * damping;
    point.ox = point.x;
    point.oy = point.y;
    point.x += vx;
    point.y += vy + gravity;
  }

  let restLength = 9;
  if (options.fixedEnd && rope.length > 1) {
    restLength = Math.max(2, Math.hypot(options.fixedEnd.x - rope[0].x, options.fixedEnd.y - rope[0].y) / (rope.length - 1));
  }
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    for (let index = 0; index < rope.length - 1; index += 1) {
      const left = rope[index];
      const right = rope[index + 1];
      const dx = right.x - left.x;
      const dy = right.y - left.y;
      const distance = Math.hypot(dx, dy) || 0.0001;
      const correction = (distance - restLength) / distance;
      const leftFixed = index === 0;
      const rightFixed = index === rope.length - 2 && Boolean(options.fixedEnd);
      if (leftFixed && rightFixed) continue;
      if (leftFixed) {
        right.x -= dx * correction;
        right.y -= dy * correction;
      } else if (rightFixed) {
        left.x += dx * correction;
        left.y += dy * correction;
      } else {
        left.x += dx * correction * 0.5;
        left.y += dy * correction * 0.5;
        right.x -= dx * correction * 0.5;
        right.y -= dy * correction * 0.5;
      }
    }
  }
}

export function ropeTip(rope: RopePoint[]): Point {
  const last = rope[rope.length - 1];
  return last ? { x: last.x, y: last.y } : { x: 0, y: 0 };
}

export function nearestRopeDistance(rope: RopePoint[], point: Point): number {
  let nearest = Number.POSITIVE_INFINITY;
  for (const item of rope) nearest = Math.min(nearest, Math.hypot(item.x - point.x, item.y - point.y));
  return nearest;
}

export function canMagnet(point: Point, target: Point, radius = MAGNET_RADIUS): boolean {
  return Math.hypot(point.x - target.x, point.y - target.y) < radius;
}

/** 划过中段时给最近质点注入横向冲量，触发“拨弦”。返回是否命中。 */
export function pluckRope(rope: RopePoint[], point: Point, velocity: Point, radius = PLUCK_RADIUS): boolean {
  if (rope.length < 5) return false;
  let nearestIndex = 2;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (let index = 2; index < rope.length - 2; index += 1) {
    const distance = Math.hypot(rope[index].x - point.x, rope[index].y - point.y);
    if (distance < nearestDistance) {
      nearestIndex = index;
      nearestDistance = distance;
    }
  }
  if (nearestDistance >= radius) return false;
  const impulse = Math.max(-22, Math.min(22, velocity.y * 0.9));
  rope[nearestIndex].oy -= impulse;
  return true;
}

export function pointAlongRope(rope: RopePoint[], progress: number): Point {
  if (rope.length === 0) return { x: 0, y: 0 };
  const clamped = Math.max(0, Math.min(1, progress));
  const scaled = clamped * (rope.length - 1);
  const index = Math.min(rope.length - 2, Math.floor(scaled));
  const local = scaled - index;
  const a = rope[index];
  const b = rope[index + 1] ?? a;
  return { x: a.x + (b.x - a.x) * local, y: a.y + (b.y - a.y) * local };
}
