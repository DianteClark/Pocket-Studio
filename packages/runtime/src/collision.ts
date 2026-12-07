import type { Instance, World } from './world.js';

/**
 * Axis-aligned collision against solid objects.
 *
 * Bounds are compared with a small tolerance so an object resting exactly on
 * the ground (bottom == ground top, give or take float error) isn't treated
 * as overlapping it, which would block walking along the floor.
 */
export const EPS = 1e-6;

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function overlaps(a: Bounds, b: Bounds): boolean {
  return a.left < b.right - EPS && a.right > b.left + EPS && a.top < b.bottom - EPS && a.bottom > b.top + EPS;
}

/**
 * First solid object or solid tile overlapping `inst` at its current position.
 * One-way platforms only count when `fallingFrom` is given (the object's
 * bottom edge before this move) and that edge was at or above the platform's
 * top: you can jump up through them and land on them, but not get stuck inside.
 */
export function solidOverlapping(world: World, inst: Instance, fallingFrom?: number): Bounds | undefined {
  for (const s of world.solids) {
    if (s === inst || s.destroyed) continue;
    if (s.solid === 'oneWay') {
      if (fallingFrom === undefined || fallingFrom > s.top + EPS) continue;
    }
    if (overlaps(inst, s)) return s;
  }
  // Solid tiles. Only layers that move with the camera (parallax 1) collide.
  for (const layer of world.layers) {
    const map = layer.tiles;
    if (!map?.hasSolid || layer.data.parallaxX !== 1 || layer.data.parallaxY !== 1) continue;
    const hit = map.solidOverlapping(inst, fallingFrom, EPS);
    if (hit) return hit;
  }
  return undefined;
}

/** Largest single step, in pixels, so fast objects can't tunnel through thin solids. */
const MAX_STEP = 4;

/** Move horizontally, stopping flush against walls. Returns true if blocked. */
export function moveX(world: World, inst: Instance, dx: number): boolean {
  const steps = Math.max(1, Math.ceil(Math.abs(dx) / MAX_STEP));
  const step = dx / steps;
  for (let i = 0; i < steps; i++) {
    inst.x += step;
    const hit = solidOverlapping(world, inst);
    if (hit) {
      if (step > 0) inst.x -= inst.right - hit.left;
      else inst.x += hit.right - inst.left;
      return true;
    }
  }
  return false;
}

/**
 * Move vertically. Returns 'floor' when landing on something, 'ceiling' when
 * bumping a head, or null if the move was free.
 */
export function moveY(world: World, inst: Instance, dy: number): 'floor' | 'ceiling' | null {
  const steps = Math.max(1, Math.ceil(Math.abs(dy) / MAX_STEP));
  const step = dy / steps;
  for (let i = 0; i < steps; i++) {
    const bottomBefore = inst.bottom;
    inst.y += step;
    const hit = solidOverlapping(world, inst, step > 0 ? bottomBefore : undefined);
    if (hit) {
      if (step > 0) {
        inst.y -= inst.bottom - hit.top;
        return 'floor';
      }
      inst.y += hit.bottom - inst.top;
      return 'ceiling';
    }
  }
  return null;
}

/** Is there solid ground directly under the object (within 1 px)? */
export function isOnGround(world: World, inst: Instance): boolean {
  const bottom = inst.bottom;
  inst.y += 1;
  const hit = solidOverlapping(world, inst, bottom);
  inst.y -= 1;
  return hit !== undefined;
}
