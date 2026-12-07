import type { ObjectFile, VarValue } from '@pocket-studio/format';
import type { Instance, World } from '../world.js';

/**
 * The little expression language used in event parameters:
 *
 *   Score + 1                 "Coins: " + Coins           Hero.X - 16
 *   random(1, 6)              Self.Y > SceneHeight        Lives <= 0 ? "Game over" : ""
 *
 * Compiled once into plain closures (no eval), so it's fast and safe.
 * Names are checked when compiling, so typos are caught in the editor, not
 * mid-game.
 */

export type Value = number | string;

/** What a compiled expression can see while running. */
export interface ExprContext {
  world: World;
  globals: Map<string, VarValue>;
  /** The instance an object condition/action is currently working on. */
  self: Instance | null;
  /** Instances of an object type currently picked by the event's conditions. */
  picked(objectId: string): readonly Instance[];
}

export type Compiled = (ctx: ExprContext) => Value;

/** Names an expression may refer to. */
export interface ExprEnv {
  globals: ReadonlySet<string>;
  /** Object types by name (and by id). */
  objects: ReadonlyMap<string, ObjectFile>;
  /** Object type of `Self`, inside object conditions/actions. */
  self?: ObjectFile;
}

export class ExprError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(message);
    this.name = 'ExprError';
  }
}

// ---------------------------------------------------------------- tokens

type Tok =
  | { t: 'num'; v: number; p: number }
  | { t: 'str'; v: string; p: number }
  | { t: 'id'; v: string; p: number }
  | { t: 'op'; v: string; p: number }
  | { t: 'end'; p: number };

const OPS = ['<=', '>=', '<>', '!=', '==', '&&', '||', '+', '-', '*', '/', '%', '(', ')', ',', '.', '<', '>', '=', '?', ':', '!', '&', '|'];

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const m = /^[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?|^[0-9]+\.?/.exec(src.slice(i))!;
      out.push({ t: 'num', v: Number(m[0]), p: i });
      i += m[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let s = '';
      let j = i + 1;
      while (j < src.length && src[j] !== c) {
        if (src[j] === '\\' && j + 1 < src.length) {
          const n = src[j + 1]!;
          s += n === 'n' ? '\n' : n;
          j += 2;
        } else s += src[j++];
      }
      if (j >= src.length) throw new ExprError('Text is missing its closing quote', i);
      out.push({ t: 'str', v: s, p: i });
      i = j + 1;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i))!;
      out.push({ t: 'id', v: m[0], p: i });
      i += m[0].length;
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (!op) throw new ExprError(`Unexpected "${c}"`, i);
    out.push({ t: 'op', v: op, p: i });
    i += op.length;
  }
  out.push({ t: 'end', p: src.length });
  return out;
}

// ---------------------------------------------------------------- values

const num = (v: Value): number => {
  if (typeof v === 'number') return v;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const finite = (n: number) => (Number.isFinite(n) ? n : 0);
/** Numbers as people expect to read them: 3, 2.5, 0.3333 (not 0.30000000000000004). */
export const toText = (v: Value | VarValue): string =>
  typeof v === 'number' ? String(Math.round(v * 10000) / 10000) : String(v);
const truthy = (v: Value) => (typeof v === 'number' ? v !== 0 : v !== '');
const toValue = (v: VarValue | undefined): Value => (typeof v === 'boolean' ? (v ? 1 : 0) : (v ?? 0));

// ---------------------------------------------------------------- parser + compiler

const SYSTEM_VALUES: Record<string, (ctx: ExprContext) => Value> = {
  SceneWidth: (c) => c.world.width,
  SceneHeight: (c) => c.world.height,
  ViewWidth: (c) => c.world.viewWidth,
  ViewHeight: (c) => c.world.viewHeight,
  CameraX: (c) => c.world.camera.x,
  CameraY: (c) => c.world.camera.y,
  Time: (c) => c.world.tick / 60,
  Tick: (c) => c.world.tick,
  true: () => 1,
  false: () => 0,
};

const DEG = Math.PI / 180;
type Fn = (ctx: ExprContext, args: Value[]) => Value;
const FUNCTIONS: Record<string, { min: number; max: number; fn: Fn; help: string }> = {
  random: {
    min: 1,
    max: 2,
    help: 'random(max) or random(min, max)',
    fn: (c, a) => (a.length === 1 ? c.world.rng.range(0, num(a[0]!)) : c.world.rng.range(num(a[0]!), num(a[1]!))),
  },
  choose: { min: 1, max: 99, help: 'choose(a, b, c…)', fn: (c, a) => a[Math.floor(c.world.rng.next() * a.length)]! },
  min: { min: 1, max: 99, help: 'min(a, b…)', fn: (_c, a) => Math.min(...a.map(num)) },
  max: { min: 1, max: 99, help: 'max(a, b…)', fn: (_c, a) => Math.max(...a.map(num)) },
  clamp: { min: 3, max: 3, help: 'clamp(value, low, high)', fn: (_c, a) => Math.max(num(a[1]!), Math.min(num(a[2]!), num(a[0]!))) },
  abs: { min: 1, max: 1, help: 'abs(x)', fn: (_c, a) => Math.abs(num(a[0]!)) },
  round: { min: 1, max: 1, help: 'round(x)', fn: (_c, a) => Math.round(num(a[0]!)) },
  floor: { min: 1, max: 1, help: 'floor(x)', fn: (_c, a) => Math.floor(num(a[0]!)) },
  ceil: { min: 1, max: 1, help: 'ceil(x)', fn: (_c, a) => Math.ceil(num(a[0]!)) },
  int: { min: 1, max: 1, help: 'int(x)', fn: (_c, a) => Math.trunc(num(a[0]!)) },
  sqrt: { min: 1, max: 1, help: 'sqrt(x)', fn: (_c, a) => finite(Math.sqrt(num(a[0]!))) },
  sin: { min: 1, max: 1, help: 'sin(degrees)', fn: (_c, a) => Math.sin(num(a[0]!) * DEG) },
  cos: { min: 1, max: 1, help: 'cos(degrees)', fn: (_c, a) => Math.cos(num(a[0]!) * DEG) },
  distance: {
    min: 4,
    max: 4,
    help: 'distance(x1, y1, x2, y2)',
    fn: (_c, a) => Math.hypot(num(a[2]!) - num(a[0]!), num(a[3]!) - num(a[1]!)),
  },
  angle: {
    min: 4,
    max: 4,
    help: 'angle(x1, y1, x2, y2) in degrees',
    fn: (_c, a) => Math.atan2(num(a[3]!) - num(a[1]!), num(a[2]!) - num(a[0]!)) / DEG,
  },
  len: { min: 1, max: 1, help: 'len(text)', fn: (_c, a) => toText(a[0]!).length },
  str: { min: 1, max: 1, help: 'str(x)', fn: (_c, a) => toText(a[0]!) },
  number: { min: 1, max: 1, help: 'number(text)', fn: (_c, a) => num(a[0]!) },
  pad: {
    min: 2,
    max: 2,
    help: 'pad(number, digits): pad(7, 3) is "007"',
    fn: (_c, a) => toText(Math.trunc(num(a[0]!))).padStart(Math.max(0, Math.trunc(num(a[1]!))), '0'),
  },
};

/** Properties every object has in expressions (Hero.X, Self.Angle…). */
export const OBJECT_PROPERTIES = ['X', 'Y', 'Angle', 'Width', 'Height', 'Count'] as const;

function instanceProp(type: ObjectFile, prop: string, pos: number): ((i: Instance | undefined, c: ExprContext) => Value) {
  switch (prop) {
    case 'X':
      return (i) => i?.x ?? 0;
    case 'Y':
      return (i) => i?.y ?? 0;
    case 'Angle':
      return (i) => i?.angle ?? 0;
    case 'Width':
      return (i) => i?.width ?? 0;
    case 'Height':
      return (i) => i?.height ?? 0;
    case 'Count':
      return (_i, c) => c.world.instancesOf(type.id).length;
    case 'Text':
      if (type.kind === 'text') return (i) => i?.text ?? '';
      break;
    case 'Animation':
      if (type.kind === 'sprite') return (i) => i?.animation ?? '';
      break;
    case 'State':
      if (type.stateMachine) {
        const names = new Map(type.stateMachine.states.map((s) => [s.id, s.name]));
        return (i) => names.get(i?.state ?? '') ?? '';
      }
      break;
    case 'StateTime':
      if (type.stateMachine) return (i) => i?.stateTime ?? 0;
      break;
  }
  if (type.variables && prop in type.variables) return (i) => toValue(i?.variables.get(prop));
  const options = [
    ...OBJECT_PROPERTIES,
    ...(type.kind === 'text' ? ['Text'] : []),
    ...(type.kind === 'sprite' ? ['Animation'] : []),
    ...(type.stateMachine ? ['State', 'StateTime'] : []),
    ...Object.keys(type.variables ?? {}),
  ];
  throw new ExprError(`${type.name} has no "${prop}". Try ${options.join(', ')}`, pos);
}

class Parser {
  private i = 0;
  constructor(
    private toks: Tok[],
    private env: ExprEnv,
  ) {}

  private peek() {
    return this.toks[this.i]!;
  }
  private next() {
    return this.toks[this.i++]!;
  }
  private isOp(v: string) {
    const t = this.peek();
    return t.t === 'op' && t.v === v;
  }
  private expect(v: string) {
    const t = this.next();
    if (t.t !== 'op' || t.v !== v) throw new ExprError(`Expected "${v}"`, t.p);
  }

  parse(): Compiled {
    if (this.peek().t === 'end') throw new ExprError('Enter a value', 0);
    const e = this.ternary();
    const t = this.peek();
    if (t.t !== 'end') throw new ExprError(`Unexpected ${t.t === 'op' ? `"${t.v}"` : 'text'} here`, t.p);
    return e;
  }

  private ternary(): Compiled {
    const cond = this.or();
    if (!this.isOp('?')) return cond;
    this.next();
    const a = this.ternary();
    this.expect(':');
    const b = this.ternary();
    return (c) => (truthy(cond(c)) ? a(c) : b(c));
  }

  private or(): Compiled {
    let left = this.and();
    while (this.isOp('|') || this.isOp('||') || (this.peek().t === 'id' && (this.peek() as { v: string }).v === 'or')) {
      this.next();
      const l = left;
      const r = this.and();
      left = (c) => (truthy(l(c)) || truthy(r(c)) ? 1 : 0);
    }
    return left;
  }

  private and(): Compiled {
    let left = this.compare();
    while (this.isOp('&') || this.isOp('&&') || (this.peek().t === 'id' && (this.peek() as { v: string }).v === 'and')) {
      this.next();
      const l = left;
      const r = this.compare();
      left = (c) => (truthy(l(c)) && truthy(r(c)) ? 1 : 0);
    }
    return left;
  }

  private compare(): Compiled {
    let left = this.additive();
    for (;;) {
      const t = this.peek();
      if (t.t !== 'op' || !['=', '==', '!=', '<>', '<', '<=', '>', '>='].includes(t.v)) return left;
      this.next();
      const l = left;
      const r = this.additive();
      left = compareFn(t.v, l, r);
    }
  }

  private additive(): Compiled {
    let left = this.multiplicative();
    for (;;) {
      if (this.isOp('+')) {
        this.next();
        const l = left;
        const r = this.multiplicative();
        left = (c) => {
          const a = l(c);
          const b = r(c);
          return typeof a === 'string' || typeof b === 'string' ? toText(a) + toText(b) : finite(a + b);
        };
      } else if (this.isOp('-')) {
        this.next();
        const l = left;
        const r = this.multiplicative();
        left = (c) => finite(num(l(c)) - num(r(c)));
      } else return left;
    }
  }

  private multiplicative(): Compiled {
    let left = this.unary();
    for (;;) {
      const t = this.peek();
      if (t.t !== 'op' || !['*', '/', '%'].includes(t.v)) return left;
      this.next();
      const l = left;
      const r = this.unary();
      if (t.v === '*') left = (c) => finite(num(l(c)) * num(r(c)));
      else if (t.v === '/') left = (c) => finite(num(l(c)) / num(r(c)));
      else left = (c) => finite(num(l(c)) % num(r(c)));
    }
  }

  private unary(): Compiled {
    if (this.isOp('-')) {
      this.next();
      const e = this.unary();
      return (c) => -num(e(c));
    }
    if (this.isOp('!') || (this.peek().t === 'id' && (this.peek() as { v: string }).v === 'not')) {
      this.next();
      const e = this.unary();
      return (c) => (truthy(e(c)) ? 0 : 1);
    }
    return this.primary();
  }

  private primary(): Compiled {
    const t = this.next();
    if (t.t === 'num') {
      const v = t.v;
      return () => v;
    }
    if (t.t === 'str') {
      const v = t.v;
      return () => v;
    }
    if (t.t === 'op' && t.v === '(') {
      const e = this.ternary();
      this.expect(')');
      return e;
    }
    if (t.t === 'id') return this.identifier(t.v, t.p);
    if (t.t === 'end') throw new ExprError('The expression ends too early', t.p);
    throw new ExprError(`Unexpected "${t.v}"`, t.p);
  }

  private identifier(name: string, pos: number): Compiled {
    // Function call
    if (this.isOp('(')) {
      const f = FUNCTIONS[name];
      if (!f) throw new ExprError(`Unknown function "${name}"`, pos);
      this.next();
      const args: Compiled[] = [];
      if (!this.isOp(')')) {
        do args.push(this.ternary());
        while (this.isOp(',') && this.next());
      }
      this.expect(')');
      if (args.length < f.min || args.length > f.max) throw new ExprError(`Use ${f.help}`, pos);
      return (c) => f.fn(c, args.map((a) => a(c)));
    }
    // Self.Prop / Object.Prop
    if (this.isOp('.')) {
      this.next();
      const p = this.next();
      if (p.t !== 'id') throw new ExprError(`Expected a property after "${name}."`, p.p);
      if (name === 'Self') {
        const self = this.env.self;
        if (!self) throw new ExprError('"Self" only works in conditions and actions that belong to an object', pos);
        const get = instanceProp(self, p.v, p.p);
        return (c) => get(c.self ?? undefined, c);
      }
      const type = this.env.objects.get(name);
      if (!type) throw new ExprError(`No object called "${name}"`, pos);
      const get = instanceProp(type, p.v, p.p);
      const id = type.id;
      // The instance in focus: Self if it's this type, else the first picked one.
      return (c) => get(c.self && c.self.type.id === id ? c.self : c.picked(id)[0], c);
    }
    if (this.env.globals.has(name)) return (c) => toValue(c.globals.get(name));
    const sys = SYSTEM_VALUES[name];
    if (sys) return sys;
    if (this.env.objects.has(name)) throw new ExprError(`"${name}" is an object: use ${name}.X, ${name}.Y, ${name}.Count…`, pos);
    if (FUNCTIONS[name]) throw new ExprError(`"${name}" is a function: use ${FUNCTIONS[name]!.help}`, pos);
    throw new ExprError(`Unknown name "${name}". Is it a global variable that hasn't been added yet?`, pos);
  }
}

function compareFn(op: string, l: Compiled, r: Compiled): Compiled {
  const cmp = compare(op);
  return (c) => (cmp(l(c), r(c)) ? 1 : 0);
}

/** Comparison used by both expressions and "compare" conditions. Mixed number/text compares as text. */
export function compare(op: string): (a: Value, b: Value) => boolean {
  const both = (f: (x: number, y: number) => boolean, g: (x: string, y: string) => boolean) => (a: Value, b: Value) =>
    typeof a === 'number' && typeof b === 'number' ? f(a, b) : g(toText(a), toText(b));
  switch (op) {
    case '=':
    case '==':
      return both((x, y) => Math.abs(x - y) < 1e-9, (x, y) => x === y);
    case '!=':
    case '<>':
      return both((x, y) => Math.abs(x - y) >= 1e-9, (x, y) => x !== y);
    case '<':
      return both((x, y) => x < y, (x, y) => x < y);
    case '<=':
      return both((x, y) => x <= y + 1e-9, (x, y) => x <= y);
    case '>':
      return both((x, y) => x > y, (x, y) => x > y);
    case '>=':
      return both((x, y) => x >= y - 1e-9, (x, y) => x >= y);
  }
  throw new Error(`Unknown comparison ${op}`);
}

/** Compile an expression, or throw an ExprError explaining what's wrong and where. */
export function compileExpr(src: string | number | boolean, env: ExprEnv): Compiled {
  if (typeof src === 'number') return () => src;
  if (typeof src === 'boolean') return () => (src ? 1 : 0);
  return new Parser(tokenize(src), env).parse();
}

export { num as toNumber, truthy };
