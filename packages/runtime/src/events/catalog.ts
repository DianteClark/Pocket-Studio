import type { ObjectFile, ObjectKind, ParamValue, VarValue } from '@pocket-studio/format';
import { overlaps } from '../collision.js';
import { DEFAULT_ACTIONS } from '../input.js';
import type { PlatformerBehavior } from '../behaviors.js';
import type { Instance, World } from '../world.js';
import { compare, compileExpr, toNumber, toText, type Compiled, type ExprContext, type ExprEnv, type Value } from './expr.js';
import { fmt, needs, type ConditionCheck, type EventTracer } from './trace.js';

/**
 * Every condition and action events can use. Each entry describes itself
 * (for the editor's pickers and the sentence shown in the sheet) and knows
 * how to compile itself into a fast closure for the runtime.
 *
 * Adding one: add an entry below and a test in packages/runtime/test/events.test.ts.
 */

export type ParamType =
  | 'number' // expression giving a number
  | 'text' // expression giving text (or a number)
  | 'value' // expression giving either
  | 'comparison'
  | 'object' // another object type
  | 'inputAction' // left/right/up/down/jump/action
  | 'global' // a global variable name
  | 'variable' // an instance variable name of the object
  | 'property' // X / Y / Angle / Width / Height
  | 'scene'
  | 'animation'
  | 'layer'
  | 'state' // a state of the object's state machine
  | 'tileLayer' // a tile layer of the scene ('' = the first one)
  | 'boolean';

export interface ParamDef {
  id: string;
  name: string;
  type: ParamType;
  default: ParamValue;
  hint?: string;
}

interface AceBase {
  /** Stable id stored in files, e.g. "object.onCollision". */
  type: string;
  /** Where it's listed in the editor. "object" entries need an object. */
  category: 'system' | 'input' | 'object';
  name: string;
  description: string;
  /** Sentence shown in the sheet; {param} is replaced by the parameter's value. */
  display: string;
  params: ParamDef[];
  /** Only for these object kinds (e.g. text actions). */
  kinds?: ObjectKind[];
  /** Only for objects with this behavior (e.g. "platformer"). */
  behavior?: string;
  /** Only for objects that have a state machine. */
  stateMachine?: boolean;
}

export interface ConditionDef extends AceBase {
  /** Fires once at a moment (shown with a ⚡), rather than being true for a while. */
  trigger?: boolean;
  /** May be inverted ("is NOT overlapping"). */
  invertible?: boolean;
  compile(p: CompiledParams, info: CompileInfo): ConditionFn;
}

export interface ActionDef extends AceBase {
  compile(p: CompiledParams, info: CompileInfo): ActionFn;
}

/** State the runner hands to conditions and actions each tick. */
export interface EventContext extends ExprContext {
  dt: number;
  /** Replace the picked instances of an object type for the rest of this event. */
  pick(objectId: string, list: readonly Instance[]): void;
  requestScene(sceneId: string | null): void;
  /** When tracing: the record of the condition being checked right now. */
  check: ConditionCheck | null;
  tracer: EventTracer | null;
  /** Move an instance to a state of its machine. */
  enterState(inst: Instance, stateId: string): void;
}

export type ConditionFn = (ctx: EventContext, negated: boolean) => boolean;
export type ActionFn = (ctx: EventContext) => void;

export interface CompileInfo {
  /** The object this condition/action belongs to, if any. */
  object?: ObjectFile;
  env: ExprEnv;
  world: World;
  /**
   * Persistent state for this condition/action (e.g. "which pairs were touching
   * last tick"). Kept by the runner so rewind can save and restore it; never
   * keep such state in closure variables.
   */
  state<T>(init: () => T): () => T;
}

/** Parameters after compiling: expressions become closures, other values stay as they are. */
export type CompiledParams = Record<string, ParamValue | Compiled>;

export const COMPARISONS: { id: string; label: string }[] = [
  { id: '=', label: '=' },
  { id: '!=', label: '≠' },
  { id: '<', label: '<' },
  { id: '<=', label: '≤' },
  { id: '>', label: '>' },
  { id: '>=', label: '≥' },
];

export const INPUT_ACTIONS = Object.keys(DEFAULT_ACTIONS);

export const PROPERTIES = ['X', 'Y', 'Angle', 'Width', 'Height'];

const comparison: ParamDef = { id: 'comparison', name: 'Comparison', type: 'comparison', default: '=' };
const ex = (p: CompiledParams, id: string) => p[id] as Compiled;
const str = (p: CompiledParams, id: string) => String(p[id] ?? '');

/**
 * Filter the picked instances of the condition's object, respecting "inverted".
 * `test` may return [result, explanation]; when tracing, each instance's
 * verdict and explanation is recorded for the debugger.
 */
function filterPicked(ctx: EventContext, objectId: string, negated: boolean, test: (i: Instance) => boolean | [boolean, string]): boolean {
  const list: Instance[] = [];
  const check = ctx.check;
  try {
    for (const i of ctx.picked(objectId)) {
      if (i.destroyed) continue;
      // Once the record is full, stop building explanations (they're the costly part).
      if (check && ctx.tracer?.isFull(check)) {
        check.truncated = true;
        ctx.check = null;
      }
      const r = test(i);
      const ok = (Array.isArray(r) ? r[0] : r) !== negated;
      if (ok) list.push(i);
      if (ctx.check && ctx.tracer) ctx.tracer.addInstance(ctx.check, { id: i.id, pass: ok, detail: Array.isArray(r) ? r[1] : undefined });
    }
  } finally {
    ctx.check = check;
  }
  ctx.pick(objectId, list);
  return list.length > 0;
}

/** Attach a plain-language explanation to the condition being traced. */
function explain(ctx: EventContext, detail: () => string) {
  if (ctx.check) ctx.check.detail = detail();
}

/** Distance between the centres of two instances. */
function gap(a: Instance, b: Instance): number {
  const dx = Math.max(0, Math.max(a.left, b.left) - Math.min(a.right, b.right));
  const dy = Math.max(0, Math.max(a.top, b.top) - Math.min(a.bottom, b.bottom));
  return Math.hypot(dx, dy);
}

function nearest(a: Instance, others: readonly Instance[]): { inst: Instance; d: number } | null {
  let best: { inst: Instance; d: number } | null = null;
  for (const b of others) {
    if (b === a || b.destroyed) continue;
    const d = gap(a, b);
    if (!best || d < best.d) best = { inst: b, d };
  }
  return best;
}

function withSelf<T>(ctx: EventContext, inst: Instance, f: () => T): T {
  const prev = ctx.self;
  ctx.self = inst;
  try {
    return f();
  } finally {
    ctx.self = prev;
  }
}

function propOf(i: Instance, prop: string): number {
  switch (prop) {
    case 'X':
      return i.x;
    case 'Y':
      return i.y;
    case 'Angle':
      return i.angle;
    case 'Width':
      return i.width;
    case 'Height':
      return i.height;
  }
  return 0;
}

function setVar(i: Instance | Map<string, VarValue>, name: string, v: Value) {
  const map = i instanceof Map ? i : i.variables;
  map.set(name, v);
}

function platformerOf(i: Instance): PlatformerBehavior | undefined {
  return i.behaviors.find((b) => b.type === 'platformer') as PlatformerBehavior | undefined;
}

/** Overlap test between two instances (axis-aligned bounds). */
function touching(a: Instance, b: Instance) {
  return a !== b && !a.destroyed && !b.destroyed && overlaps(a, b);
}

// ======================================================================
// Conditions
// ======================================================================

export const CONDITIONS: ConditionDef[] = [
  {
    type: 'system.onStart',
    category: 'system',
    name: 'On start of scene',
    description: 'Runs once, when the scene begins.',
    display: 'On start of scene',
    params: [],
    trigger: true,
    compile: () => (ctx) => {
      explain(ctx, () => (ctx.world.tick === 0 ? 'This is the first frame' : `Only on the first frame (this is frame ${ctx.world.tick})`));
      return ctx.world.tick === 0;
    },
  },
  {
    type: 'system.everyTick',
    category: 'system',
    name: 'Every tick',
    description: 'Runs every tick (60 times a second).',
    display: 'Every tick',
    params: [],
    compile: () => () => true,
  },
  {
    type: 'system.every',
    category: 'system',
    name: 'Every X seconds',
    description: 'Runs repeatedly, once per interval.',
    display: 'Every {seconds} seconds',
    params: [{ id: 'seconds', name: 'Seconds', type: 'number', default: 1 }],
    trigger: true,
    compile: (p, info) => {
      const mem = info.state(() => ({ next: -1 }));
      return (ctx) => {
        const m = mem();
        const now = ctx.world.tick / 60;
        if (m.next < 0 || ctx.world.tick === 0) m.next = now;
        if (now + 1e-9 >= m.next) {
          m.next = now + Math.max(1 / 60, toNumber(ex(p, 'seconds')(ctx)));
          explain(ctx, () => `Fired at ${fmt(now)} s; next at ${fmt(m.next)} s`);
          return true;
        }
        explain(ctx, () => `Next at ${fmt(m.next)} s (now ${fmt(now)} s)`);
        return false;
      };
    },
  },
  {
    type: 'system.compareGlobal',
    category: 'system',
    name: 'Compare global variable',
    description: 'True when a global variable compares as chosen, e.g. Lives ≤ 0.',
    display: '{variable} {comparison} {value}',
    params: [
      { id: 'variable', name: 'Variable', type: 'global', default: '' },
      comparison,
      { id: 'value', name: 'Value', type: 'value', default: 0 },
    ],
    invertible: true,
    compile: (p) => {
      const name = str(p, 'variable');
      const op = str(p, 'comparison');
      const cmp = compare(op);
      const value = ex(p, 'value');
      return (ctx, neg) => {
        const a = toValueOf(ctx.globals.get(name));
        const b = value(ctx);
        explain(ctx, () => `${name} = ${fmt(a)}, ${neg ? 'inverted: ' : ''}${needs(op, b)}`);
        return cmp(a, b) !== neg;
      };
    },
  },
  {
    type: 'system.compareValues',
    category: 'system',
    name: 'Compare two values',
    description: 'Compare any two expressions, e.g. Hero.X > SceneWidth / 2.',
    display: '{first} {comparison} {second}',
    params: [
      { id: 'first', name: 'First value', type: 'value', default: 0 },
      comparison,
      { id: 'second', name: 'Second value', type: 'value', default: 0 },
    ],
    invertible: true,
    compile: (p) => {
      const a = ex(p, 'first');
      const b = ex(p, 'second');
      const op = str(p, 'comparison');
      const cmp = compare(op);
      return (ctx, neg) => {
        const x = a(ctx);
        const y = b(ctx);
        explain(ctx, () => `First value = ${fmt(x)}, ${neg ? 'inverted: ' : ''}${needs(op, y)}`);
        return cmp(x, y) !== neg;
      };
    },
  },
  {
    type: 'input.pressed',
    category: 'input',
    name: 'On button pressed',
    description: 'The moment a control (jump, left…) is pressed.',
    display: 'On {action} pressed',
    params: [{ id: 'action', name: 'Control', type: 'inputAction', default: 'jump' }],
    trigger: true,
    compile: (p) => {
      const a = str(p, 'action');
      return (ctx) => {
        const r = ctx.world.input.pressed(a);
        explain(ctx, () => (r ? `${a} was pressed this frame` : ctx.world.input.isDown(a) ? `${a} is held, but was pressed earlier` : `${a} is not pressed`));
        return r;
      };
    },
  },
  {
    type: 'input.down',
    category: 'input',
    name: 'Button is held',
    description: 'True while a control is held down.',
    display: '{action} is held',
    params: [{ id: 'action', name: 'Control', type: 'inputAction', default: 'action' }],
    invertible: true,
    compile: (p) => {
      const a = str(p, 'action');
      return (ctx, neg) => {
        const down = ctx.world.input.isDown(a);
        explain(ctx, () => `${a} is ${down ? 'held' : 'not held'}${neg ? ' (inverted)' : ''}`);
        return down !== neg;
      };
    },
  },
  {
    type: 'input.released',
    category: 'input',
    name: 'On button released',
    description: 'The moment a control is let go.',
    display: 'On {action} released',
    params: [{ id: 'action', name: 'Control', type: 'inputAction', default: 'jump' }],
    trigger: true,
    compile: (p) => {
      const a = str(p, 'action');
      return (ctx) => {
        const r = ctx.world.input.released(a);
        explain(ctx, () => (r ? `${a} was let go this frame` : `${a} wasn't let go this frame`));
        return r;
      };
    },
  },
  {
    type: 'object.onCollision',
    category: 'object',
    name: 'On collision with another object',
    description: 'The moment this object starts touching the other one. Both are picked for the actions.',
    display: 'On collision with {other}',
    params: [{ id: 'other', name: 'Object', type: 'object', default: '' }],
    trigger: true,
    compile: (p, info) => {
      const self = info.object!.id;
      const other = str(p, 'other');
      const otherName = info.world.bundle.objects[other]?.name ?? other;
      // Pairs touching last tick, so only new contacts fire.
      const mem = info.state(() => ({ before: new Set<string>(), lastTick: -1 }));
      return (ctx) => {
        const m = mem();
        const before = m.before;
        const now = new Set<string>();
        const hitsA = new Set<Instance>();
        const hitsB = new Set<Instance>();
        const all = ctx.world.instancesOf(other);
        const fresh = ctx.world.tick !== m.lastTick;
        const tracing = !!(ctx.check && ctx.tracer);
        for (const a of ctx.picked(self)) {
          let touchingAny = false;
          for (const b of all) {
            if (!touching(a, b)) continue;
            touchingAny = true;
            const key = `${a.id}|${b.id}`;
            now.add(key);
            if (!before.has(key)) {
              hitsA.add(a);
              hitsB.add(b);
            }
          }
          if (tracing && !ctx.tracer!.isFull(ctx.check!)) {
            let detail: string;
            if (hitsA.has(a)) detail = `Started touching ${otherName}`;
            else if (touchingAny) detail = `Already touching ${otherName} since an earlier frame (this fires only when contact starts)`;
            else {
              const n = nearest(a, all);
              detail = n ? `Not touching any ${otherName}; nearest (${n.inst.id}) is ${fmt(n.d)} px away` : `There are no ${otherName} objects`;
            }
            ctx.tracer!.addInstance(ctx.check!, { id: a.id, pass: hitsA.has(a), detail });
          }
        }
        // Remember contacts once per tick (the same event can be re-evaluated in sub-events).
        if (fresh) {
          m.before = now;
          m.lastTick = ctx.world.tick;
        }
        if (tracing) {
          const selfName = info.object!.name;
          const selves = ctx.picked(self);
          for (const b of all) {
            if (ctx.tracer!.isFull(ctx.check!)) break;
            const hit = hitsB.has(b);
            const n = hit ? null : nearest(b, selves);
            ctx.tracer!.addInstance(ctx.check!, {
              id: b.id,
              pass: hit,
              detail: hit ? `${selfName} started touching it` : n ? `${selfName} is ${fmt(n.d)} px away` : `No ${selfName} to touch it`,
            });
          }
        }
        ctx.pick(self, [...hitsA]);
        ctx.pick(other, ctx.picked(other).filter((b) => hitsB.has(b)));
        return hitsA.size > 0;
      };
    },
  },
  {
    type: 'object.isOverlapping',
    category: 'object',
    name: 'Is overlapping another object',
    description: 'True while this object touches the other one.',
    display: 'Is overlapping {other}',
    params: [{ id: 'other', name: 'Object', type: 'object', default: '' }],
    invertible: true,
    compile: (p, info) => {
      const self = info.object!.id;
      const other = str(p, 'other');
      const otherName = info.world.bundle.objects[other]?.name ?? other;
      return (ctx, neg) => {
        const others = ctx.picked(other);
        const touched = new Set<Instance>();
        const ok = filterPicked(ctx, self, neg, (a) => {
          let hit = false;
          for (const b of others) if (touching(a, b)) {
            hit = true;
            touched.add(b);
          }
          if (!ctx.check) return hit;
          const n = hit ? null : nearest(a, others);
          return [hit, hit ? `Touching ${otherName}` : n ? `Not touching; nearest ${otherName} is ${fmt(n.d)} px away` : `There are no ${otherName} objects`];
        });
        if (!neg) ctx.pick(other, others.filter((b) => touched.has(b)));
        return ok;
      };
    },
  },
  {
    type: 'object.compareProperty',
    category: 'object',
    name: 'Compare position, angle or size',
    description: 'e.g. Y > SceneHeight (fell off the bottom).',
    display: '{property} {comparison} {value}',
    params: [
      { id: 'property', name: 'Property', type: 'property', default: 'X' },
      comparison,
      { id: 'value', name: 'Value', type: 'number', default: 0 },
    ],
    invertible: true,
    compile: (p, info) => {
      const prop = str(p, 'property');
      const op = str(p, 'comparison');
      const cmp = compare(op);
      const value = ex(p, 'value');
      return (ctx, neg) =>
        filterPicked(ctx, info.object!.id, neg, (i) =>
          withSelf(ctx, i, () => {
            const a = propOf(i, prop);
            const b = value(ctx);
            const r = cmp(a, b);
            return ctx.check ? [r, `${prop} = ${fmt(a)}, ${neg ? 'inverted: ' : ''}${needs(op, b)}`] : r;
          }),
        );
    },
  },
  {
    type: 'object.compareVar',
    category: 'object',
    name: 'Compare instance variable',
    description: 'Compare a variable that each copy of this object has, e.g. Health ≤ 0.',
    display: '{variable} {comparison} {value}',
    params: [{ id: 'variable', name: 'Variable', type: 'variable', default: '' }, comparison, { id: 'value', name: 'Value', type: 'value', default: 0 }],
    invertible: true,
    compile: (p, info) => {
      const name = str(p, 'variable');
      const op = str(p, 'comparison');
      const cmp = compare(op);
      const value = ex(p, 'value');
      return (ctx, neg) =>
        filterPicked(ctx, info.object!.id, neg, (i) =>
          withSelf(ctx, i, () => {
            const a = toValueOf(i.variables.get(name));
            const b = value(ctx);
            const r = cmp(a, b);
            return ctx.check ? [r, `${name} = ${fmt(a)}, ${neg ? 'inverted: ' : ''}${needs(op, b)}`] : r;
          }),
        );
    },
  },
  {
    type: 'object.isOutsideScene',
    category: 'object',
    name: 'Is outside the scene',
    description: 'True when the object is completely outside the scene, e.g. fell into a pit.',
    display: 'Is outside the scene',
    params: [],
    invertible: true,
    compile: (_p, info) => (ctx, neg) =>
      filterPicked(ctx, info.object!.id, neg, (i) => {
        const w = ctx.world;
        const out = i.right < 0 || i.left > w.width || i.bottom < 0 || i.top > w.height;
        if (!ctx.check) return out;
        return [out, out ? `Outside (top ${fmt(i.top)}, scene height ${fmt(w.height)})` : `Inside the scene (top ${fmt(i.top)} of ${fmt(w.height)})`];
      }),
  },
  {
    type: 'object.isVisible',
    category: 'object',
    name: 'Is visible',
    description: 'True if the object is shown.',
    display: 'Is visible',
    params: [],
    invertible: true,
    compile: (_p, info) => (ctx, neg) => filterPicked(ctx, info.object!.id, neg, (i) => (ctx.check ? [i.visible, i.visible ? 'Visible' : 'Hidden'] : i.visible)),
  },
  {
    type: 'platformer.isOnGround',
    category: 'object',
    name: 'Is on the ground',
    description: 'True while the platformer is standing on something.',
    display: 'Is on the ground',
    params: [],
    behavior: 'platformer',
    invertible: true,
    compile: (_p, info) => (ctx, neg) =>
      filterPicked(ctx, info.object!.id, neg, (i) => {
        const b = platformerOf(i);
        const on = b?.onGround ?? false;
        if (!ctx.check) return on;
        return [on, on ? 'On the ground' : `In the air (${b && b.vy < 0 ? 'rising' : 'falling'} at ${fmt(Math.abs(b?.vy ?? 0))} px/s)`];
      }),
  },
  {
    type: 'platformer.isFalling',
    category: 'object',
    name: 'Is falling',
    description: 'True while the platformer is moving downward in the air.',
    display: 'Is falling',
    params: [],
    behavior: 'platformer',
    invertible: true,
    compile: (_p, info) => (ctx, neg) =>
      filterPicked(ctx, info.object!.id, neg, (i) => {
        const b = platformerOf(i);
        const falling = !!b && !b.onGround && b.vy > 0;
        if (!ctx.check) return falling;
        return [falling, b?.onGround ? 'On the ground' : `Moving ${b && b.vy > 0 ? 'down' : 'up'} at ${fmt(Math.abs(b?.vy ?? 0))} px/s`];
      }),
  },
  {
    type: 'tiles.compareAt',
    category: 'system',
    name: 'Tile at position',
    description: 'Check which tile is at a point in the scene, e.g. under the Hero’s feet. Empty cells are -1.',
    display: 'Tile at ({x}, {y}) on {layer} {comparison} {tile}',
    params: [
      { id: 'x', name: 'X', type: 'number', default: 0 },
      { id: 'y', name: 'Y', type: 'number', default: 0 },
      { id: 'layer', name: 'Tile layer', type: 'tileLayer', default: '' },
      comparison,
      { id: 'tile', name: 'Tile number', type: 'number', default: 0 },
    ],
    invertible: true,
    compile: (p) => {
      const x = ex(p, 'x');
      const y = ex(p, 'y');
      const t = ex(p, 'tile');
      const layer = str(p, 'layer') || undefined;
      const op = str(p, 'comparison');
      const cmp = compare(op);
      return (ctx, neg) => {
        const map = ctx.world.tileLayer(layer)?.tiles;
        const px = toNumber(x(ctx));
        const py = toNumber(y(ctx));
        const tile = map ? map.atPoint(px, py) : -1;
        const want = t(ctx);
        explain(ctx, () =>
          map
            ? `Tile at (${fmt(px)}, ${fmt(py)}) is ${tile < 0 ? 'empty (-1)' : tile}, ${neg ? 'inverted: ' : ''}${needs(op, want)}`
            : 'This scene has no tile layer',
        );
        return cmp(tile, want) !== neg;
      };
    },
  },
  {
    type: 'state.onEnter',
    category: 'object',
    name: 'On entering state',
    description: 'The moment this object enters its current state. Use it inside a state for one-off actions (play a sound, set a speed…).',
    display: 'On entering state',
    params: [],
    trigger: true,
    stateMachine: true,
    compile: (_p, info) => (ctx, neg) =>
      filterPicked(ctx, info.object!.id, neg, (i) => {
        const now = i.stateEnteredTick === ctx.world.tick;
        if (!ctx.check) return now;
        return [now, now ? `Entered ${stateName(i)} this frame` : `In ${stateName(i)} for ${fmt(i.stateTime)} s already`];
      }),
  },
  {
    type: 'state.isIn',
    category: 'object',
    name: 'Is in state',
    description: 'True while this object is in a particular state of its state machine.',
    display: 'Is in state {state}',
    params: [{ id: 'state', name: 'State', type: 'state', default: '' }],
    invertible: true,
    stateMachine: true,
    compile: (p, info) => {
      const id = str(p, 'state');
      return (ctx, neg) =>
        filterPicked(ctx, info.object!.id, neg, (i) => (ctx.check ? [i.state === id, `In state ${stateName(i)}`] : i.state === id));
    },
  },
  {
    type: 'state.timeIn',
    category: 'object',
    name: 'Time in state',
    description: 'Compare how long this object has been in its current state, e.g. ≥ 0.5 seconds.',
    display: 'Time in state {comparison} {seconds} s',
    params: [{ ...comparison, default: '>=' }, { id: 'seconds', name: 'Seconds', type: 'number', default: 1 }],
    invertible: true,
    stateMachine: true,
    compile: (p, info) => {
      const op = str(p, 'comparison');
      const cmp = compare(op);
      const secs = ex(p, 'seconds');
      return (ctx, neg) =>
        filterPicked(ctx, info.object!.id, neg, (i) =>
          withSelf(ctx, i, () => {
            const b = secs(ctx);
            const r = cmp(i.stateTime, b);
            return ctx.check ? [r, `In ${stateName(i)} for ${fmt(i.stateTime)} s, ${needs(op, b)}`] : r;
          }),
        );
    },
  },
];

function stateName(i: Instance): string {
  return i.type.stateMachine?.states.find((s) => s.id === i.state)?.name ?? (i.state || '(none)');
}

// ======================================================================
// Actions
// ======================================================================

/** Run `f` for every picked instance, with Self set. */
const each = (objectId: string, f: (ctx: EventContext, i: Instance) => void): ActionFn => (ctx) => {
  for (const i of [...ctx.picked(objectId)]) if (!i.destroyed) withSelf(ctx, i, () => f(ctx, i));
};

export const ACTIONS: ActionDef[] = [
  {
    type: 'system.setGlobal',
    category: 'system',
    name: 'Set global variable',
    description: 'Give a global variable a new value.',
    display: 'Set {variable} to {value}',
    params: [
      { id: 'variable', name: 'Variable', type: 'global', default: '' },
      { id: 'value', name: 'Value', type: 'value', default: 0 },
    ],
    compile: (p) => {
      const name = str(p, 'variable');
      const v = ex(p, 'value');
      return (ctx) => setVar(ctx.globals, name, v(ctx));
    },
  },
  {
    type: 'system.addGlobal',
    category: 'system',
    name: 'Add to global variable',
    description: 'Add to a number (use a negative number to subtract).',
    display: 'Add {value} to {variable}',
    params: [
      { id: 'variable', name: 'Variable', type: 'global', default: '' },
      { id: 'value', name: 'Amount', type: 'number', default: 1 },
    ],
    compile: (p) => {
      const name = str(p, 'variable');
      const v = ex(p, 'value');
      return (ctx) => setVar(ctx.globals, name, toNumber(toValueOf(ctx.globals.get(name))) + toNumber(v(ctx)));
    },
  },
  {
    type: 'system.restartScene',
    category: 'system',
    name: 'Restart scene',
    description: 'Start this scene again from how it was built. Global variables keep their values.',
    display: 'Restart the scene',
    params: [],
    compile: () => (ctx) => ctx.requestScene(null),
  },
  {
    type: 'system.goToScene',
    category: 'system',
    name: 'Go to scene',
    description: 'Switch to another scene (next level, game over screen…).',
    display: 'Go to {scene}',
    params: [{ id: 'scene', name: 'Scene', type: 'scene', default: '' }],
    compile: (p) => {
      const scene = str(p, 'scene');
      return (ctx) => ctx.requestScene(scene);
    },
  },
  {
    type: 'system.create',
    category: 'system',
    name: 'Create object',
    description: 'Add a new copy of an object to the scene. The new one is picked for the following actions.',
    display: 'Create {object} at ({x}, {y})',
    params: [
      { id: 'object', name: 'Object', type: 'object', default: '' },
      { id: 'x', name: 'X', type: 'number', default: 0 },
      { id: 'y', name: 'Y', type: 'number', default: 0 },
      { id: 'layer', name: 'Layer', type: 'layer', default: '' },
    ],
    compile: (p) => {
      const obj = str(p, 'object');
      const layer = str(p, 'layer') || undefined;
      const x = ex(p, 'x');
      const y = ex(p, 'y');
      return (ctx) => {
        const inst = ctx.world.spawn(obj, toNumber(x(ctx)), toNumber(y(ctx)), layer);
        ctx.pick(obj, [inst]);
      };
    },
  },
  {
    type: 'object.destroy',
    category: 'object',
    name: 'Destroy',
    description: 'Remove the object from the scene.',
    display: 'Destroy',
    params: [],
    compile: (_p, info) => each(info.object!.id, (_c, i) => i.destroy()),
  },
  {
    type: 'object.setPosition',
    category: 'object',
    name: 'Set position',
    description: 'Move the object to an exact spot.',
    display: 'Set position to ({x}, {y})',
    params: [
      { id: 'x', name: 'X', type: 'number', default: 'Self.X' },
      { id: 'y', name: 'Y', type: 'number', default: 'Self.Y' },
    ],
    compile: (p, info) => {
      const x = ex(p, 'x');
      const y = ex(p, 'y');
      return each(info.object!.id, (c, i) => {
        const nx = toNumber(x(c));
        const ny = toNumber(y(c));
        i.x = nx;
        i.y = ny;
      });
    },
  },
  {
    type: 'object.moveBy',
    category: 'object',
    name: 'Move by',
    description: 'Move the object by an amount (ignores solids).',
    display: 'Move by ({dx}, {dy})',
    params: [
      { id: 'dx', name: 'Δ X', type: 'number', default: 0 },
      { id: 'dy', name: 'Δ Y', type: 'number', default: 0 },
    ],
    compile: (p, info) => {
      const dx = ex(p, 'dx');
      const dy = ex(p, 'dy');
      return each(info.object!.id, (c, i) => {
        i.x += toNumber(dx(c));
        i.y += toNumber(dy(c));
      });
    },
  },
  {
    type: 'object.setAngle',
    category: 'object',
    name: 'Set angle',
    description: 'Rotate the object to an angle in degrees.',
    display: 'Set angle to {angle}°',
    params: [{ id: 'angle', name: 'Angle', type: 'number', default: 0 }],
    compile: (p, info) => {
      const a = ex(p, 'angle');
      return each(info.object!.id, (c, i) => (i.angle = toNumber(a(c))));
    },
  },
  {
    type: 'object.setVisible',
    category: 'object',
    name: 'Show or hide',
    description: 'Make the object visible or invisible.',
    display: 'Set visible: {visible}',
    params: [{ id: 'visible', name: 'Visible', type: 'boolean', default: true }],
    compile: (p, info) => {
      const v = p.visible === true;
      return each(info.object!.id, (_c, i) => (i.visible = v));
    },
  },
  {
    type: 'object.setVar',
    category: 'object',
    name: 'Set instance variable',
    description: 'Give each picked copy of this object a value for one of its variables.',
    display: 'Set {variable} to {value}',
    params: [
      { id: 'variable', name: 'Variable', type: 'variable', default: '' },
      { id: 'value', name: 'Value', type: 'value', default: 0 },
    ],
    compile: (p, info) => {
      const name = str(p, 'variable');
      const v = ex(p, 'value');
      return each(info.object!.id, (c, i) => setVar(i, name, v(c)));
    },
  },
  {
    type: 'object.addVar',
    category: 'object',
    name: 'Add to instance variable',
    description: 'Add to one of the object’s number variables (negative to subtract).',
    display: 'Add {value} to {variable}',
    params: [
      { id: 'variable', name: 'Variable', type: 'variable', default: '' },
      { id: 'value', name: 'Amount', type: 'number', default: 1 },
    ],
    compile: (p, info) => {
      const name = str(p, 'variable');
      const v = ex(p, 'value');
      return each(info.object!.id, (c, i) => setVar(i, name, toNumber(toValueOf(i.variables.get(name))) + toNumber(v(c))));
    },
  },
  {
    type: 'object.spawnHere',
    category: 'object',
    name: 'Spawn another object here',
    description: 'Create another object at this one’s position (sparkles, bullets…).',
    display: 'Spawn {object} here',
    params: [{ id: 'object', name: 'Object', type: 'object', default: '' }],
    compile: (p, info) => {
      const obj = str(p, 'object');
      return (ctx) => {
        const made: Instance[] = [];
        for (const i of [...ctx.picked(info.object!.id)]) if (!i.destroyed) made.push(ctx.world.spawn(obj, i.x, i.y, i.layer.id));
        ctx.pick(obj, made);
      };
    },
  },
  {
    type: 'sprite.playAnimation',
    category: 'object',
    name: 'Play animation',
    description: 'Switch to one of the sprite’s animations.',
    display: 'Play animation {animation}',
    params: [{ id: 'animation', name: 'Animation', type: 'animation', default: '' }],
    kinds: ['sprite'],
    compile: (p, info) => {
      const name = str(p, 'animation');
      return each(info.object!.id, (_c, i) => i.play(name));
    },
  },
  {
    type: 'text.setText',
    category: 'object',
    name: 'Set text',
    description: 'Change what the text says. Join text and values with +, e.g. "Coins: " + Coins.',
    display: 'Set text to {text}',
    params: [{ id: 'text', name: 'Text', type: 'text', default: '""' }],
    kinds: ['text'],
    compile: (p, info) => {
      const t = ex(p, 'text');
      return each(info.object!.id, (c, i) => (i.text = toText(t(c))));
    },
  },
  {
    type: 'tiles.set',
    category: 'system',
    name: 'Set tile',
    description: 'Place a tile at a point in the scene (the cell under it). Terrain tiles fix up their edges, and their neighbours’, like painting in the editor.',
    display: 'Set tile {tile} at ({x}, {y}) on {layer}',
    params: [
      { id: 'tile', name: 'Tile number', type: 'number', default: 0 },
      { id: 'x', name: 'X', type: 'number', default: 0 },
      { id: 'y', name: 'Y', type: 'number', default: 0 },
      { id: 'layer', name: 'Tile layer', type: 'tileLayer', default: '' },
    ],
    compile: (p) => {
      const t = ex(p, 'tile');
      const x = ex(p, 'x');
      const y = ex(p, 'y');
      const layer = str(p, 'layer') || undefined;
      return (ctx) => {
        const map = ctx.world.tileLayer(layer)?.tiles;
        if (!map) return;
        const tile = Math.floor(toNumber(t(ctx)));
        map.set(Math.floor(toNumber(x(ctx)) / map.tileWidth), Math.floor(toNumber(y(ctx)) / map.tileHeight), tile < 0 ? -1 : tile);
      };
    },
  },
  {
    type: 'tiles.erase',
    category: 'system',
    name: 'Erase tile',
    description: 'Remove the tile at a point in the scene, e.g. a breakable block. Terrain around it fixes up its edges.',
    display: 'Erase tile at ({x}, {y}) on {layer}',
    params: [
      { id: 'x', name: 'X', type: 'number', default: 0 },
      { id: 'y', name: 'Y', type: 'number', default: 0 },
      { id: 'layer', name: 'Tile layer', type: 'tileLayer', default: '' },
    ],
    compile: (p) => {
      const x = ex(p, 'x');
      const y = ex(p, 'y');
      const layer = str(p, 'layer') || undefined;
      return (ctx) => {
        const map = ctx.world.tileLayer(layer)?.tiles;
        if (map) map.set(Math.floor(toNumber(x(ctx)) / map.tileWidth), Math.floor(toNumber(y(ctx)) / map.tileHeight), -1);
      };
    },
  },
  {
    type: 'state.goTo',
    category: 'object',
    name: 'Go to state',
    description: 'Move this object to another state of its state machine straight away.',
    display: 'Go to state {state}',
    params: [{ id: 'state', name: 'State', type: 'state', default: '' }],
    stateMachine: true,
    compile: (p, info) => {
      const id = str(p, 'state');
      return each(info.object!.id, (c, i) => c.enterState(i, id));
    },
  },
  {
    type: 'platformer.jump',
    category: 'object',
    name: 'Jump / bounce',
    description: 'Launch the platformer upward, e.g. after stomping an enemy.',
    display: 'Jump with strength {strength}',
    params: [{ id: 'strength', name: 'Strength', type: 'number', default: 300 }],
    behavior: 'platformer',
    compile: (p, info) => {
      const s = ex(p, 'strength');
      return each(info.object!.id, (c, i) => {
        const b = platformerOf(i);
        if (b) {
          b.vy = -toNumber(s(c));
          b.onGround = false;
        }
      });
    },
  },
];

function toValueOf(v: VarValue | undefined): Value {
  return typeof v === 'boolean' ? (v ? 1 : 0) : (v ?? 0);
}

export const CONDITION_BY_TYPE = new Map(CONDITIONS.map((d) => [d.type, d]));
export const ACTION_BY_TYPE = new Map(ACTIONS.map((d) => [d.type, d]));

/** Does this condition/action make sense for an object type? */
export function appliesTo(def: AceBase, type: ObjectFile | undefined): boolean {
  if (def.category !== 'object') return !type;
  if (!type) return false;
  if (def.kinds && !def.kinds.includes(type.kind)) return false;
  if (def.behavior && !type.behaviors.some((b) => b.type === def.behavior)) return false;
  if (def.stateMachine && !type.stateMachine) return false;
  return true;
}

export { compileExpr };
export type { Value };
