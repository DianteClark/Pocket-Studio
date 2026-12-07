import type { ActionData, ConditionData, EventItem, EventSheetFile, ObjectFile, ProjectBundle, StateMachineData, VarValue } from '@pocket-studio/format';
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
  /** 1-based event number, as shown in the sheet (or within a state). */
  eventNumber: number;
  message: string;
  /** Set for problems inside a state machine, e.g. "Hero › state Jump". */
  where?: string;
}

type CompiledCondition = { id: string; fn: ConditionFn; negated: boolean };

interface CompiledMachine {
  typeId: string;
  initial: string;
  states: Map<string, { name: string; animation?: string; items: CompiledItem[] }>;
  transitions: { id: string; from: string; to: string; conditions: CompiledCondition[] }[];
}

type CompiledItem =
  | { kind: 'event'; id: string; conditions: CompiledCondition[]; actions: ActionFn[]; children: CompiledItem[] }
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
  private machines: CompiledMachine[] = [];
  private sol = new Map<string, readonly Instance[]>();
  private ctx: EventContext;
  /** Where problems found right now are (state machine context), if not the main sheet. */
  private where: string | undefined;

  constructor(
    readonly sheet: EventSheetFile,
    private world: World,
    globals: Map<string, VarValue>,
    requestScene: (sceneId: string | null) => void,
    /** Compile the project's state machines too (off when only checking a sheet). */
    withMachines = true,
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
      enterState: (inst, stateId) => this.enterState(inst, stateId),
    };
    let n = 0;
    this.items = this.compileList(sheet.events, () => ++n);
    if (withMachines) {
      for (const type of Object.values(world.bundle.objects)) {
        if (type.stateMachine) this.machines.push(this.compileMachine(type, type.stateMachine));
      }
    }
    this.where = undefined;
  }

  private compileMachine(type: ObjectFile, sm: StateMachineData): CompiledMachine {
    const names = new Map(sm.states.map((st) => [st.id, st.name]));
    const states: CompiledMachine['states'] = new Map();
    for (const st of sm.states) {
      this.where = `${type.name} › state ${st.name}`;
      let n = 0;
      states.set(st.id, { name: st.name, animation: st.animation, items: this.compileList(st.events, () => ++n) });
    }
    const transitions: CompiledMachine['transitions'] = [];
    for (const t of sm.transitions) {
      this.where = `${type.name} › ${t.from === '*' ? 'any state' : (names.get(t.from) ?? t.from)} → ${names.get(t.to) ?? t.to}`;
      const conditions: CompiledCondition[] = [];
      let broken = false;
      for (const c of t.conditions) {
        // Conditions about the object itself apply to the copy whose state this is.
        const fn = this.compileCondition(c, 0);
        if (fn) conditions.push({ id: c.id, fn, negated: !!c.negated });
        else broken = true;
      }
      if (!broken) transitions.push({ id: t.id, from: t.from, to: t.to, conditions });
    }
    return { typeId: type.id, initial: sm.initial, states, transitions };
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
      const conditions: CompiledCondition[] = [];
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
    this.problems.push(this.where ? { id, eventNumber, message, where: this.where } : { id, eventNumber, message });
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
          case 'state':
            if (!object?.stateMachine?.states.some((st) => st.id === raw)) {
              throw new Error(object?.stateMachine ? `${def.name}: choose one of ${object.name}'s states` : `${object?.name ?? 'This object'} has no state machine`);
            }
            out[def.id] = raw;
            break;
          case 'tileLayer': {
            const scene = (this.world as { scene?: { layers: { id: string; tiles?: unknown }[] } }).scene;
            if (raw && scene && !scene.layers.some((l) => l.id === raw && l.tiles)) throw new Error(`${def.name}: choose a tile layer of this scene`);
            out[def.id] = String(raw ?? '');
            break;
          }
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

  /** Run state machines, then the sheet, once (one logic tick). */
  tick(dt: number) {
    this.ctx.dt = dt;
    const tracer = this.world.tracer?.enabled ? this.world.tracer : null;
    this.ctx.tracer = tracer;
    tracer?.beginTick(this.world.tick);
    for (const m of this.machines) this.runMachine(m, dt);
    this.run(this.items, new Map());
    tracer?.endTick();
  }

  /** Put an instance into a state of its machine (runs "On entering state" this tick). */
  enterState(inst: Instance, stateId: string) {
    inst.state = stateId;
    inst.stateTime = 0;
    inst.stateEnteredTick = this.world.tick;
    const st = inst.type.stateMachine?.states.find((s) => s.id === stateId);
    if (st?.animation) inst.play(st.animation, true);
  }

  /** While running a state machine: whose (for tracing). */
  private owner: string | undefined;

  private runMachine(m: CompiledMachine, dt: number) {
    for (const inst of this.world.instancesOf(m.typeId)) {
      if (inst.destroyed) continue;
      if (!m.states.has(inst.state)) this.enterState(inst, m.initial);
      const self = new Map([[m.typeId, [inst]]]);
      this.owner = inst.id;
      // Transitions out of the current state (or from "any state"), first match wins.
      for (const t of m.transitions) {
        if (t.from !== inst.state && !(t.from === '*' && t.to !== inst.state)) continue;
        this.sol = new Map(self);
        this.ctx.self = null;
        this.ctx.tracer?.eventChecked(t.id);
        if (this.checkConditions(t.id, t.conditions)) {
          this.ctx.tracer?.eventRan(t.id, this.world.tick);
          this.enterState(inst, t.to);
          break;
        }
      }
      const state = m.states.get(inst.state);
      if (state) this.run(state.items, self);
      if (!inst.destroyed) inst.stateTime += dt;
    }
    this.owner = undefined;
  }

  /** Check an event's (or transition's) conditions in order, tracing each. Narrows this.sol. */
  private checkConditions(eventId: string, conditions: CompiledCondition[]): boolean {
    const tracer = this.ctx.tracer;
    let pass = true;
    for (const c of conditions) {
      if (!pass) {
        const skipped = tracer?.condition(eventId, c.id);
        if (skipped) {
          skipped.result = 'skipped';
          if (this.owner) skipped.owner = this.owner;
        }
        continue;
      }
      const check = tracer?.condition(eventId, c.id) ?? null;
      this.ctx.check = check;
      const ok = c.fn(this.ctx, c.negated);
      this.ctx.check = null;
      if (check) {
        check.result = ok ? 'true' : 'false';
        if (this.owner) check.owner = this.owner;
      }
      if (!ok) pass = false;
    }
    return pass;
  }

  private run(items: CompiledItem[], parentSol: Map<string, readonly Instance[]>) {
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
      if (!this.checkConditions(item.id, item.conditions)) continue;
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
  return new EventRunner(sheet, stub, new Map(), () => {}, false).problems;
}

/** Check one object type's state machine (all its states' events and transitions). */
export function checkStateMachine(bundle: ProjectBundle, objectId: string): EventProblem[] {
  const type = bundle.objects[objectId];
  if (!type?.stateMachine) return [];
  const only = { ...bundle, objects: { ...bundle.objects } };
  // Compile just this machine: hide the others' machines.
  for (const [id, o] of Object.entries(only.objects)) if (id !== objectId && o.stateMachine) only.objects[id] = { ...o, stateMachine: undefined };
  const stub = { bundle: only } as unknown as World;
  return new EventRunner({ id: '', name: '', events: [] }, stub, new Map(), () => {}).problems;
}
