import type { BehaviorData, VarValue } from '@pocket-studio/format';
import { DEG } from './math.js';
import type { Instance, TickContext, World } from './world.js';

/**
 * Behaviors give objects abilities ("moves with arrow keys", "bounces around").
 * Each type reads its settings from `props` (with defaults) and runs once per
 * logic tick. Milestone 2 adds the platformer/top-down movement set; custom
 * behaviors built from events plug into the same registry.
 */
export interface BehaviorInstance {
  readonly type: string;
  tick(ctx: TickContext): void;
}

export interface BehaviorType {
  /** Settings with their default values; also what the editor will show. */
  defaults: Record<string, VarValue>;
  create(props: Record<string, VarValue>, inst: Instance, world: World): BehaviorInstance;
}

const num = (v: VarValue | undefined, fallback: number) => (typeof v === 'number' ? v : fallback);
const str = (v: VarValue | undefined, fallback: string) => (typeof v === 'string' ? v : fallback);

const registry = new Map<string, BehaviorType>();

export function registerBehavior(name: string, type: BehaviorType) {
  registry.set(name, type);
}

export function behaviorTypes(): ReadonlyMap<string, BehaviorType> {
  return registry;
}

/** Unknown behavior types are skipped with a warning instead of crashing the game. */
export function createBehavior(data: BehaviorData, inst: Instance, world: World): BehaviorInstance | undefined {
  const type = registry.get(data.type);
  if (!type) {
    console.warn(`[pocket-studio] Unknown behavior "${data.type}" on ${inst.type.name}; skipped.`);
    return undefined;
  }
  return type.create({ ...type.defaults, ...data.props }, inst, world);
}

// ---------------------------------------------------------------------------
// Built-in behaviors
// ---------------------------------------------------------------------------

/** Moves in a straight line and bounces off the scene edges. Starts in a random direction. */
registerBehavior('bounce', {
  defaults: { speed: 60, angle: -1 },
  create(props, inst, world) {
    const speed = num(props.speed, 60);
    const fixed = num(props.angle, -1);
    const a = (fixed >= 0 ? fixed : world.rng.range(0, 360)) * DEG;
    let vx = Math.cos(a) * speed;
    let vy = Math.sin(a) * speed;
    return {
      type: 'bounce',
      tick({ dt, world }) {
        inst.x += vx * dt;
        inst.y += vy * dt;
        if (inst.left < 0 && vx < 0) {
          inst.x -= inst.left * 2;
          vx = -vx;
        } else if (inst.right > world.width && vx > 0) {
          inst.x -= (inst.right - world.width) * 2;
          vx = -vx;
        }
        if (inst.top < 0 && vy < 0) {
          inst.y -= inst.top * 2;
          vy = -vy;
        } else if (inst.bottom > world.height && vy > 0) {
          inst.y -= (inst.bottom - world.height) * 2;
          vy = -vy;
        }
        if (vx !== 0) inst.mirrored = vx < 0;
      },
    };
  },
});

/** Spins at a constant rate. */
registerBehavior('rotate', {
  defaults: { degreesPerSecond: 90 },
  create(props, inst) {
    const rate = num(props.degreesPerSecond, 90);
    return {
      type: 'rotate',
      tick({ dt }) {
        inst.angle = (inst.angle + rate * dt) % 360;
        // Keep interpolation from spinning backwards across the wrap.
        if (inst.angle < inst.prevAngle && rate > 0) inst.prevAngle -= 360;
        if (inst.angle > inst.prevAngle && rate < 0) inst.prevAngle += 360;
      },
    };
  },
});

/** Moves in 8 directions with the left/right/up/down actions, switching walk/idle animations. */
registerBehavior('eightDirection', {
  defaults: { speed: 100, walkAnimation: '', idleAnimation: '' },
  create(props, inst) {
    const speed = num(props.speed, 100);
    const walk = str(props.walkAnimation, '');
    const idle = str(props.idleAnimation, '');
    return {
      type: 'eightDirection',
      tick({ dt, input }) {
        let dx = input.axis('left', 'right');
        let dy = input.axis('up', 'down');
        if (dx !== 0 && dy !== 0) {
          dx *= Math.SQRT1_2;
          dy *= Math.SQRT1_2;
        }
        inst.x += dx * speed * dt;
        inst.y += dy * speed * dt;
        if (dx !== 0) inst.mirrored = dx < 0;
        const moving = dx !== 0 || dy !== 0;
        if (moving && walk) inst.play(walk);
        else if (!moving && idle) inst.play(idle);
      },
    };
  },
});

/** Keeps the object's bounds inside the scene. */
registerBehavior('stayInScene', {
  defaults: {},
  create(_props, inst) {
    return {
      type: 'stayInScene',
      tick({ world }) {
        if (inst.left < 0) inst.x -= inst.left;
        if (inst.right > world.width) inst.x -= inst.right - world.width;
        if (inst.top < 0) inst.y -= inst.top;
        if (inst.bottom > world.height) inst.y -= inst.bottom - world.height;
      },
    };
  },
});
