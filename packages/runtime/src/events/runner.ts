import type { ActionData, ConditionData, EventItem, EventSheetFile, ObjectFile, ProjectBundle, VarValue } from '@pocket-studio/format';
import type { Instance, World } from '../world.js';
import {
  ACTION_BY_TYPE,
  appliesTo,
  CONDITION_BY_TYPE,
  type ActionFn,
  type CompiledParams,
  type ConditionFn,
  type EventContext,
  type ParamDef,
} from './catalog.js';
import { compileExpr, ExprError, type ExprEnv } from './expr.js';

/** A problem found while compiling an event sheet: shown in the editor and when playing. */
export interface EventProblem {
  /** Id of the condition/action (or event) at fault. */
  id: string;
  /** 1-based event number, as shown in the sheet. */
  eventNumber: number;
  message: string;
}

type CompiledItem =
  | { kind: 'event'; id: string; conditions: { id: string; fn: ConditionFn; negated: boolean }[]; actions: ActionFn[]; children: CompiledItem[] }
  | { kind: 'group'; children: CompiledItem[] };

/** Expression environment for a project: global names and objects by name/id. */
export function exprEnv(bundle: ProjectBundle, self?: ObjectFile): ExprEnv {
  const objects = new Map<string, ObjectFile>();
  for (const o of Object.values(bundle.objects)) {
    objects.set(o.id, o);
    objects.set(o.name, o);
  }
  return { globals: new Set(Object.keys(bundle.project.globals ?? {})), objects, self };
}

/**
 * Compiles an event sheet once into closures, then runs it every tick.
 * Broken conditions/actions are reported in `problems` and skipped (their
 * event never runs), so one typo doesn't stop the whole game.
 */
export class EventRunner {
  readonly problems: EventProblem[] = [];
  /** Persistent state of stateful conditions, by condition id (see CompileInfo.state). */
  private memory = new Map<string, unknown>();
  private items: CompiledItem[];
  private sol = new Map<string, Instance[]>();
  private ctx: EventContext;

  constructor(
    readonly sheet: EventSheetFile,
    private world: World,
    globals: Map<string, VarValue>,
    requestScene: (sceneId: string | null) => void,
  ) {
    const sol = () => this.sol;
    this.ctx = {
      world,
      globals,
      self: null,
      dt: 1 / 60,
      picked(objectId) {
        return sol().get(objectId) ?? world.instancesOf(objectId);
      },
      pick(objectId, list) {
        sol().set(objectId, list);
      },
      requestScene,
      check: null,
      tracer: null,
    };
    let n = 0;
    this.items = this.compileList(sheet.events, () => ++n);
  }

  private compileList(items: EventItem[], number: () => number): CompiledItem[] {
    const out: CompiledItem[] = [];
    for (const item of items) {
      if (item.kind === 'comment') continue;
      if (item.kind === 'group') {
        // Count the events inside even when disabled, so numbers match the sheet.
        const children = this.compileList(item.children, number);
        if (!item.disabled) out.push({ kind: 'group', children });
        continue;
      }
      const eventNumber = number();
      let broken = false;
      const conditions: { id: string; fn: ConditionFn; negated: boolean }[] = [];
      for (const c of item.conditions) {
        const fn = this.compileCondition(c, eventNumber);
        if (fn) conditions.push({ id: c.id, fn, negated: !!c.negated });
        else broken = true;
      }
      const actions: ActionFn[] = [];
      for (const a of item.actions) {
        const fn = this.compileAction(a, eventNumber);
        if (fn) actions.push(fn);
        else broken = true;
      }
      const children = this.compileList(item.children, number);
      if (!item.disabled && !broken) out.push({ kind: 'event', id: item.id, conditions, actions, children });
    }
    return out;
  }

  private problem(id: string, eventNumber: number, message: string) {
    this.problems.push({ id, eventNumber, message });
  }

  private compileParams(
    defs: ParamDef[],
    data: ConditionData | ActionData,
    object: ObjectFile | undefined,
    eventNumber: number,
  ): CompiledParams | null {
    const bundle = this.world.bundle;
    const env = exprEnv(bundle, object);
    const out: CompiledParams = {};
    let ok = true;
    for (const def of defs) {
      const raw = data.params[def.id] ?? def.default;
      try {
        switch (def.type) {
          case 'number':
          case 'text':
          case 'value':
            out[def.id] = compileExpr(raw, env);
            break;
          case 'object':
            if (typeof raw !== 'string' || !bundle.objects[raw]) throw new Error(`${def.name}: choose an object`);
            out[def.id] = raw;
            break;
          case 'global':
            if (typeof raw !== 'string' || !(raw in (bundle.project.globals ?? {}))) {
              throw new Error(raw ? `There's no global variable called "${String(raw)}"` : `${def.name}: choose a global variable`);
            }
            out[def.id] = raw;
            break;
          case 'variable':
            if (typeof raw !== 'string' || !raw) throw new Error(`${def.name}: enter a variable name`);
            if (object && !(raw in (object.variables ?? {}))) throw new Error(`${object.name} has no variable called "${raw}"`);
            out[def.id] = raw;
            break;
          case 'scene':
            if (typeof raw !== 'string' || !bundle.scenes[raw]) throw new Error(`${def.name}: choose a scene`);
            out[def.id] = raw;
            break;
          case 'animation':
            if (object?.kind === 'sprite' && !(String(raw) in object.animations)) {
              throw new Error(`${object.name} has no animation called "${String(raw)}"`);
            }
            out[def.id] = raw;
            break;
          default:
            out[def.id] = raw;
        }
      } catch (e) {
        ok = false;
        const msg = e instanceof ExprError ? `${def.name}: ${e.message}` : (e as Error).message;
        this.problem(data.id, eventNumber, msg);
      }
    }
    return ok ? out : null;
  }

  private resolveObject(data: ConditionData | ActionData, eventNumber: number, needsObject: boolean): ObjectFile | undefined | null {
    if (!needsObject) return undefined;
    const obj = data.object ? this.world.bundle.objects[data.object] : undefined;
    if (!obj) {
      this.problem(data.id, eventNumber, 'This needs an object, but none is chosen');
      return null;
    }
    return obj;
  }

  private compileCondition(c: ConditionData, eventNumber: number): ConditionFn | null {
    const def = CONDITION_BY_TYPE.get(c.type);
    if (!def) {
      this.problem(c.id, eventNumber, `Unknown condition "${c.type}"`);
      return null;
    }
    const object = this.resolveObject(c, eventNumber, def.category === 'object');
    if (object === null) return null;
    if (!appliesTo(def, object)) {
      this.problem(c.id, eventNumber, `"${def.name}" doesn't work with ${object?.name ?? 'this'}${def.behavior ? ` (it needs the ${def.behavior} behavior)` : ''}`);
      return null;
    }
    const params = this.compileParams(def.params, c, object, eventNumber);
    if (!params) return null;
    return def.compile(params, this.info(c.id, object));
  }

  private info(id: string, object: ObjectFile | undefined) {
    const memory = this.memory;
    return {
      object,
      env: exprEnv(this.world.bundle, object),
      world: this.world,
      state<T>(init: () => T) {
        return () => {
          let v = memory.get(id) as T | undefined;
          if (v === undefined) {
            v = init();
            memory.set(id, v);
          }
          return v;
        };
      },
    };
  }

  /** Snapshot of the runner's persistent state (for rewind). */
  saveState(): Map<string, unknown> {
    return structuredClone(this.memory);
  }

  loadState(state: Map<string, unknown>) {
    this.memory.clear();
    for (const [k, v] of structuredClone(state)) this.memory.set(k, v);
  }

  private compileAction(a: ActionData, eventNumber: number): ActionFn | null {
    const def = ACTION_BY_TYPE.get(a.type);
    if (!def) {
      this.problem(a.id, eventNumber, `Unknown action "${a.type}"`);
      return null;
    }
    const object = this.resolveObject(a, eventNumber, def.category === 'object');
    if (object === null) return null;
    if (!appliesTo(def, object)) {
      this.problem(a.id, eventNumber, `"${def.name}" doesn't work with ${object?.name ?? 'this'}${def.behavior ? ` (it needs the ${def.behavior} behavior)` : ''}`);
      return null;
    }
    const params = this.compileParams(def.params, a, object, eventNumber);
    if (!params) return null;
    return def.compile(params, this.info(a.id, object));
  }

  /** Run the sheet once (one logic tick). */
  tick(dt: number) {
    this.ctx.dt = dt;
    const tracer = this.world.tracer?.enabled ? this.world.tracer : null;
    this.ctx.tracer = tracer;
    tracer?.beginTick(this.world.tick);
    this.run(this.items, new Map());
    tracer?.endTick();
  }

  private run(items: CompiledItem[], parentSol: Map<string, Instance[]>) {
    for (const item of items) {
      if (item.kind === 'group') {
        this.run(item.children, parentSol);
        continue;
      }
      // Each event starts from its parent's picks; its conditions narrow them down.
      this.sol = new Map(parentSol);
      this.ctx.self = null;
      const tracer = this.ctx.tracer;
      tracer?.eventChecked(item.id);
      let pass = true;
      for (const c of item.conditions) {
        if (!pass) {
          // Not checked: an earlier condition was false.
          const skipped = tracer?.condition(item.id, c.id);
          if (skipped) skipped.result = 'skipped';
          continue;
        }
        const check = tracer?.condition(item.id, c.id) ?? null;
        this.ctx.check = check;
        const ok = c.fn(this.ctx, c.negated);
        this.ctx.check = null;
        if (check) check.result = ok ? 'true' : 'false';
        if (!ok) pass = false;
      }
      if (!pass) continue;
      tracer?.eventRan(item.id, this.world.tick);
      for (const a of item.actions) a(this.ctx);
      if (item.children.length) this.run(item.children, this.sol);
    }
  }
}

/**
 * Check an event sheet without running anything: every problem the runtime
 * would report (unknown names, missing objects, bad expressions). The editor
 * uses this to flag mistakes as you type.
 */
export function checkEventSheet(bundle: ProjectBundle, sheet: EventSheetFile): EventProblem[] {
  const stub = { bundle } as unknown as World;
  return new EventRunner(sheet, stub, new Map(), () => {}).problems;
}
