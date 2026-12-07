import type { BehaviorData, VarValue } from '@pocket-studio/format';
import { isOnGround, moveX, moveY } from './collision.js';
import { DEG } from './math.js';
import { clampCamera, type Instance, type TickContext, type World } from './world.js';

/**
 * Behaviors give objects abilities ("moves with arrow keys", "bounces around").
 * Each type reads its settings from `props` (with defaults) and runs once per
 * logic tick. Milestone 2 adds the platformer/top-down movement set; custom
 * behaviors built from events plug into the same registry.
 */
export interface BehaviorInstance {
  readonly type: string;
  tick(ctx: TickContext): void;
  /** Running state worth keeping when the behavior is rebuilt by a live edit (e.g. velocity). */
  getState?(): unknown;
  setState?(state: unknown): void;
}

export interface BehaviorType {
  /** Shown in the editor. */
  name: string;
  description: string;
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
  name: 'Bounce around',
  description: 'Moves in a straight line and bounces off the edges of the scene.',
  defaults: { speed: 60, angle: -1 },
  create(props, inst, world) {
    const speed = num(props.speed, 60);
    const fixed = num(props.angle, -1);
    const a = (fixed >= 0 ? fixed : world.rng.range(0, 360)) * DEG;
    let vx = Math.cos(a) * speed;
    let vy = Math.sin(a) * speed;
    return {
      type: 'bounce',
      // Keep the direction of travel across live edits; adopt a new speed.
      getState: () => ({ vx, vy }),
      setState(st) {
        const s = st as { vx: number; vy: number };
        const len = Math.hypot(s.vx, s.vy) || 1;
        vx = (s.vx / len) * speed;
        vy = (s.vy / len) * speed;
      },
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
  name: 'Rotate',
  description: 'Spins at a steady speed.',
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
  name: '8-direction movement',
  description: 'Walk in any direction with the arrow keys or WASD. Walls (solids) block it.',
  defaults: { speed: 100, walkAnimation: '', idleAnimation: '' },
  create(props, inst) {
    const speed = num(props.speed, 100);
    const walk = str(props.walkAnimation, '');
    const idle = str(props.idleAnimation, '');
    return {
      type: 'eightDirection',
      tick({ dt, input, world }) {
        let dx = input.axis('left', 'right');
        let dy = input.axis('up', 'down');
        if (dx !== 0 && dy !== 0) {
          dx *= Math.SQRT1_2;
          dy *= Math.SQRT1_2;
        }
        // Walls (solids) block movement; slide along them instead of sticking.
        if (world.solids.length) {
          moveX(world, inst, dx * speed * dt);
          moveY(world, inst, dy * speed * dt);
        } else {
          inst.x += dx * speed * dt;
          inst.y += dy * speed * dt;
        }
        if (dx !== 0) inst.mirrored = dx < 0;
        const moving = dx !== 0 || dy !== 0;
        if (moving && walk) inst.play(walk);
        else if (!moving && idle) inst.play(idle);
      },
    };
  },
});

/** Keeps the object's bounds inside the scene. Each side can be switched off (e.g. bottom, so you can fall into pits). */
registerBehavior('stayInScene', {
  name: 'Stay in scene',
  description: 'Can\'t leave the scene. Each side can be switched off, e.g. bottom, so you can fall into pits.',
  defaults: { left: true, right: true, top: true, bottom: true },
  create(props, inst) {
    const on = (k: string) => props[k] !== false;
    const [l, r, t, b] = [on('left'), on('right'), on('top'), on('bottom')];
    return {
      type: 'stayInScene',
      tick({ world }) {
        if (l && inst.left < 0) inst.x -= inst.left;
        if (r && inst.right > world.width) inst.x -= inst.right - world.width;
        if (t && inst.top < 0) inst.y -= inst.top;
        if (b && inst.bottom > world.height) inst.y -= inst.bottom - world.height;
      },
    };
  },
});

/** Blocks movement of platformer characters. `oneWay`: can be jumped through from below and stood on. */
registerBehavior('solid', {
  name: 'Solid',
  description: 'Blocks platformers and walkers. One-way: can be jumped through from below.',
  defaults: { oneWay: false },
  create(props, inst) {
    inst.solid = props.oneWay === true ? 'oneWay' : 'full';
    return { type: 'solid', tick() {} };
  },
});

/**
 * Side-view platformer movement: run, jump, gravity, landing on solids.
 *
 * Includes the "game feel" helpers players expect without noticing:
 * - coyote time: you can still jump for a moment after running off a ledge
 * - jump buffering: pressing jump just before landing still jumps
 * - variable jump height: releasing jump early cuts the jump short
 * Default numbers give a ~50 px jump and snappy, controllable movement.
 */
export class PlatformerBehavior implements BehaviorInstance {
  readonly type = 'platformer';
  vx = 0;
  vy = 0;
  onGround = false;
  private coyote = 0;
  private buffer = 0;
  private jumping = false;

  readonly maxSpeed: number;
  readonly acceleration: number;
  readonly deceleration: number;
  readonly airControl: number;
  readonly gravity: number;
  readonly maxFallSpeed: number;
  readonly jumpStrength: number;
  readonly jumpCut: number;
  readonly coyoteTime: number;
  readonly jumpBuffer: number;
  private anims: { idle: string; run: string; jump: string; fall: string };

  constructor(
    props: Record<string, VarValue>,
    private inst: Instance,
    world: World,
  ) {
    this.maxSpeed = num(props.maxSpeed, 110);
    this.acceleration = num(props.acceleration, 900);
    this.deceleration = num(props.deceleration, 1200);
    this.airControl = num(props.airControl, 0.75);
    this.gravity = num(props.gravity, 900);
    this.maxFallSpeed = num(props.maxFallSpeed, 400);
    this.jumpStrength = num(props.jumpStrength, 300);
    this.jumpCut = num(props.jumpCut, 0.45);
    this.coyoteTime = num(props.coyoteTime, 0.1);
    this.jumpBuffer = num(props.jumpBuffer, 0.12);
    this.anims = {
      idle: str(props.idleAnimation, ''),
      run: str(props.runAnimation, ''),
      jump: str(props.jumpAnimation, ''),
      fall: str(props.fallAnimation, ''),
    };
    this.onGround = isOnGround(world, inst);
  }

  getState() {
    return { vx: this.vx, vy: this.vy, onGround: this.onGround, coyote: this.coyote, buffer: this.buffer, jumping: this.jumping };
  }

  setState(state: unknown) {
    Object.assign(this, state as object);
  }

  tick({ dt, world, input }: TickContext) {
    const inst = this.inst;

    // Horizontal: accelerate toward the target speed, brake faster than you speed up.
    const dir = input.axis('left', 'right');
    const control = this.onGround ? 1 : this.airControl;
    if (dir !== 0) {
      const target = dir * this.maxSpeed;
      const turning = Math.sign(this.vx) !== dir && this.vx !== 0;
      const rate = (turning ? this.deceleration : this.acceleration) * control;
      this.vx = approach(this.vx, target, rate * dt);
      inst.mirrored = dir < 0;
    } else {
      this.vx = approach(this.vx, 0, this.deceleration * control * dt);
    }

    // Jump timing helpers.
    this.coyote = this.onGround ? this.coyoteTime : Math.max(0, this.coyote - dt);
    this.buffer = input.pressed('jump') ? this.jumpBuffer : Math.max(0, this.buffer - dt);
    if (this.buffer > 0 && this.coyote > 0) {
      this.vy = -this.jumpStrength;
      this.jumping = true;
      this.buffer = 0;
      this.coyote = 0;
      this.onGround = false;
    }
    // Let go early → shorter jump.
    if (this.jumping && this.vy < 0 && !input.isDown('jump')) {
      this.vy *= this.jumpCut;
      this.jumping = false;
    }

    // Gravity.
    this.vy = Math.min(this.maxFallSpeed, this.vy + this.gravity * dt);

    if (moveX(world, inst, this.vx * dt)) this.vx = 0;
    const hit = moveY(world, inst, this.vy * dt);
    if (hit === 'floor') {
      this.vy = 0;
      this.jumping = false;
    } else if (hit === 'ceiling') {
      this.vy = 0;
      this.jumping = false;
    }
    this.onGround = hit === 'floor' || (this.vy >= 0 && isOnGround(world, inst));

    // Animation.
    const a = this.anims;
    if (!this.onGround) {
      const name = this.vy < 0 ? a.jump : a.fall || a.jump;
      if (name) inst.play(name);
    } else if (Math.abs(this.vx) > 1 && a.run) inst.play(a.run);
    else if (a.idle) inst.play(a.idle);
  }
}

registerBehavior('platformer', {
  name: 'Platformer',
  description: 'Run and jump with gravity. Includes coyote time, jump buffering and variable jump height.',
  defaults: {
    maxSpeed: 110,
    acceleration: 900,
    deceleration: 1200,
    airControl: 0.75,
    gravity: 900,
    maxFallSpeed: 400,
    jumpStrength: 300,
    jumpCut: 0.45,
    coyoteTime: 0.1,
    jumpBuffer: 0.12,
    idleAnimation: '',
    runAnimation: '',
    jumpAnimation: '',
    fallAnimation: '',
  },
  create: (props, inst, world) => new PlatformerBehavior(props, inst, world),
});

/**
 * Keeps this object in view. `smoothing` 0 snaps; higher values glide
 * (roughly "how quickly it catches up", per second). Stays inside the scene.
 */
registerBehavior('cameraFollow', {
  name: 'Camera follow',
  description: 'Keeps this object in view. Smoothing 0 snaps; higher values glide.',
  defaults: { smoothing: 8, offsetX: 0, offsetY: -16 },
  create(props, inst, world) {
    const smoothing = num(props.smoothing, 8);
    const ox = num(props.offsetX, 0);
    const oy = num(props.offsetY, -16);
    // Start centred, so the camera doesn't swoop in when the scene begins
    // (but not when rebuilt by a live edit mid-game).
    if (world.tick === 0) {
      world.centerCameraOn(inst.x + ox, inst.y + oy);
      world.prevCamera.x = world.camera.x;
      world.prevCamera.y = world.camera.y;
    }
    return {
      type: 'cameraFollow',
      tick({ dt, world }) {
        const tx = clampCamera(inst.x + ox - world.viewWidth / 2, world.width, world.viewWidth);
        const ty = clampCamera(inst.y + oy - world.viewHeight / 2, world.height, world.viewHeight);
        const k = smoothing <= 0 ? 1 : 1 - Math.exp(-smoothing * dt);
        world.camera.x += (tx - world.camera.x) * k;
        world.camera.y += (ty - world.camera.y) * k;
      },
    };
  },
});

function approach(value: number, target: number, step: number): number {
  return value < target ? Math.min(target, value + step) : Math.max(target, value - step);
}
