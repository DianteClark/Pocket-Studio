import { decodeTiles, setTile as setTileOn, tileAt, type InstanceData, type LayerData, type ObjectFile, type ProjectBundle, type SceneFile, type VarValue } from '@pocket-studio/format';
import { createBehavior, type BehaviorInstance } from './behaviors.js';
import { EventRunner, type EventProblem } from './events/runner.js';
import type { EventTracer } from './events/trace.js';
import type { Input } from './input.js';
import { hashString, Rng } from './math.js';
import { TileMap } from './tiles.js';

export type InstanceInit = Pick<InstanceData, 'x' | 'y' | 'angle' | 'scaleX' | 'scaleY' | 'variables'>;

/** Everything needed to put a running world back exactly as it was (rewind). */
export interface WorldState {
  tick: number;
  rng: number;
  spawnCount: number;
  camera: { x: number; y: number };
  prevCamera: { x: number; y: number };
  globals: [string, VarValue][];
  layers: { id: string; instances: InstanceState[]; tiles?: Int32Array; tileCols?: number }[];
  events: Map<string, unknown> | null;
}

export interface InstanceState {
  id: string;
  type: string;
  x: number;
  y: number;
  angle: number;
  scaleX: number;
  scaleY: number;
  prevX: number;
  prevY: number;
  prevAngle: number;
  visible: boolean;
  mirrored: boolean;
  variables: [string, VarValue][];
  animation: string;
  animFrame: number;
  animTime: number;
  text: string;
  state: string;
  stateTime: number;
  stateEnteredTick: number;
  behaviors: [string, unknown][];
}

/** A placed object in the running game. */
export class Instance {
  x: number;
  y: number;
  angle: number; // degrees
  scaleX: number;
  scaleY: number;
  /** Previous tick's transform, for interpolated rendering. */
  prevX: number;
  prevY: number;
  prevAngle: number;
  visible = true;
  /** Draw mirrored horizontally (facing left) without touching scaleX. */
  mirrored = false;
  destroyed = false;
  /** Set by the "solid" behavior: blocks movement fully, or only from above (one-way platform). */
  solid: 'none' | 'full' | 'oneWay' = 'none';
  readonly variables: Map<string, VarValue>;
  readonly behaviors: BehaviorInstance[] = [];

  animation = '';
  /** Current text, for text objects. */
  text = '';
  /** State machine: current state id ('' until the machine first runs). */
  state = '';
  /** Seconds spent in the current state. */
  stateTime = 0;
  /** Tick the current state was entered (for "On entering state"). */
  stateEnteredTick = -1;
  /** Index into the current animation's frame list. */
  animFrame = 0;
  animTime = 0;

  constructor(
    readonly id: string,
    /** The object type. Replaced (not mutated) when the type is edited live. */
    public type: ObjectFile,
    /** The layer it's on. Changes if it's moved to another layer live. */
    public layer: Layer,
    data: InstanceInit,
  ) {
    this.x = this.prevX = data.x;
    this.y = this.prevY = data.y;
    this.angle = this.prevAngle = data.angle ?? 0;
    this.scaleX = data.scaleX ?? 1;
    this.scaleY = data.scaleY ?? 1;
    this.variables = new Map(Object.entries({ ...type.variables, ...data.variables }));
    if (type.kind === 'sprite') this.animation = type.defaultAnimation;
    if (type.kind === 'text') this.text = type.text;
  }

  /** Unscaled size of one frame (sprite) or the box. */
  get baseWidth(): number {
    return this.type.kind === 'sprite' ? this.type.frameWidth : this.type.width;
  }
  get baseHeight(): number {
    return this.type.kind === 'sprite' ? this.type.frameHeight : this.type.height;
  }
  get width(): number {
    return this.baseWidth * Math.abs(this.scaleX);
  }
  get height(): number {
    return this.baseHeight * Math.abs(this.scaleY);
  }

  /** Axis-aligned bounds, ignoring rotation. */
  get left(): number {
    return this.x - this.type.originX * this.width;
  }
  get top(): number {
    return this.y - this.type.originY * this.height;
  }
  get right(): number {
    return this.left + this.width;
  }
  get bottom(): number {
    return this.top + this.height;
  }

  /** Switch animation; restarts it only if it's a different one (or `restart` is set). */
  play(name: string, restart = false) {
    if (this.type.kind !== 'sprite' || !(name in this.type.animations)) return;
    if (name === this.animation && !restart) return;
    this.animation = name;
    this.animFrame = 0;
    this.animTime = 0;
  }

  /** Current sprite-sheet frame index. */
  get frame(): number {
    if (this.type.kind !== 'sprite') return 0;
    const anim = this.type.animations[this.animation];
    return anim?.frames[this.animFrame] ?? 0;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    structureVersion++;
  }
}

/**
 * Bumped whenever the set or order of live instances may have changed
 * (created, destroyed, moved between layers, retyped, restored). World's
 * per-type index is rebuilt lazily when it sees a new value.
 */
let structureVersion = 0;
const NO_INSTANCES: readonly Instance[] = Object.freeze([]);

export class Layer {
  instances: Instance[] = [];
  /** The tile grid, on tile layers. */
  tiles: TileMap | null = null;
  constructor(public data: LayerData) {}
  get id() {
    return this.data.id;
  }
}

export interface TickContext {
  dt: number;
  world: World;
  input: Input;
}

/** A running scene: layers of instances plus the game's shared state. */
export class World {
  layers: Layer[] = [];
  readonly rng: Rng;
  width: number;
  height: number;
  /** Logic ticks since the scene started. */
  tick = 0;
  /** Instances that block movement. */
  solids: Instance[] = [];
  /** Size of the visible area: the project's resolution. */
  readonly viewWidth: number;
  readonly viewHeight: number;
  /** Top-left of the visible area, in scene coordinates. */
  readonly camera = { x: 0, y: 0 };
  /** Camera position at the previous tick, for interpolated rendering. */
  readonly prevCamera = { x: 0, y: 0 };
  /** Set by events asking to restart (scene: null) or change scene. The Game acts on it after the tick. */
  pendingScene: { scene: string | null } | null = null;
  /** The scene's compiled event sheet, if it has one. */
  events: EventRunner | null = null;
  /** Records what events did each tick, for the debugger (set by the Game). */
  tracer: EventTracer | null = null;
  private byId = new Map<string, Instance>();
  private spawnCount = 0;
  /** Live instances by object type, in draw order; see instancesOf. */
  private byType = new Map<string, Instance[]>();
  private byTypeVersion = -1;

  constructor(
    public bundle: ProjectBundle,
    public scene: SceneFile,
    readonly input: Input,
    seed = hashString(scene.id),
    /** Global variables. Pass the same map across scenes so they carry over. */
    readonly globals: Map<string, VarValue> = initialGlobals(bundle),
  ) {
    this.rng = new Rng(seed);
    this.width = scene.width;
    this.height = scene.height;
    this.viewWidth = bundle.project.resolution.width;
    this.viewHeight = bundle.project.resolution.height;
    for (const ld of scene.layers) {
      const layer = new Layer(ld);
      layer.tiles = this.makeTiles(ld);
      this.layers.push(layer);
      for (const inst of ld.instances) this.add(layer, inst.id, inst.object, inst);
    }
    this.compileEvents();
  }

  private makeTiles(ld: LayerData): TileMap | null {
    const tileset = ld.tiles && this.bundle.tilesets?.[ld.tiles.tileset];
    return tileset ? new TileMap(tileset, ld.tiles!) : null;
  }

  /** Does anything block movement (solid objects or solid tiles)? */
  get hasSolids(): boolean {
    return this.solids.length > 0 || this.layers.some((l) => l.tiles?.hasSolid);
  }

  /** A layer by id, or the first tile layer when no id is given. */
  tileLayer(layerId?: string): Layer | undefined {
    return layerId ? this.layers.find((l) => l.id === layerId && l.tiles) : this.layers.find((l) => l.tiles);
  }

  private compileEvents() {
    // Always a runner: state machines run even in scenes without an event sheet.
    const sheet = (this.scene.eventSheet ? this.bundle.events?.[this.scene.eventSheet] : undefined) ?? { id: '', name: '', events: [] };
    const prev = this.events;
    this.events = new EventRunner(sheet, this, this.globals, (target) => {
      this.pendingScene ??= { scene: target };
    });
    // Keep stateful conditions' memory across recompiles (live edits).
    if (prev) this.events.loadState(prev.saveState());
  }

  /** Problems found compiling this scene's events (empty if none). */
  get eventProblems(): EventProblem[] {
    return this.events?.problems ?? [];
  }

  get instanceCount(): number {
    return this.byId.size;
  }

  getInstance(id: string): Instance | undefined {
    return this.byId.get(id);
  }

  *instances(): IterableIterator<Instance> {
    for (const l of this.layers) yield* l.instances;
  }

  /** Every live instance of an object type. */
  /**
   * Live copies of an object type, in draw order. Cached: rebuilt in one pass
   * only after something structural changed, so asking every tick (state
   * machines, Coin.Count, picking) doesn't scan the whole scene each time.
   * The list is shared: don't modify it.
   */
  instancesOf(objectId: string): readonly Instance[] {
    if (this.byTypeVersion !== structureVersion) {
      this.byType.clear();
      for (const l of this.layers) {
        for (const i of l.instances) {
          if (i.destroyed) continue;
          let list = this.byType.get(i.type.id);
          if (!list) this.byType.set(i.type.id, (list = []));
          list.push(i);
        }
      }
      this.byTypeVersion = structureVersion;
    }
    return this.byType.get(objectId) ?? NO_INSTANCES;
  }

  /** Create a new instance at runtime. */
  spawn(objectId: string, x: number, y: number, layerId?: string): Instance {
    const layer = (layerId && this.layers.find((l) => l.id === layerId)) || this.layers.at(-1);
    if (!layer) throw new Error('Scene has no layers');
    let id: string;
    do id = `spawn-${++this.spawnCount}`;
    while (this.byId.has(id));
    return this.add(layer, id, objectId, { x, y });
  }

  private add(layer: Layer, id: string, objectId: string, data: InstanceInit): Instance {
    const type = this.bundle.objects[objectId];
    if (!type) throw new Error(`Unknown object "${objectId}"`);
    const inst = new Instance(id, type, layer, data);
    this.buildBehaviors(inst);
    layer.instances.push(inst);
    this.byId.set(id, inst);
    structureVersion++;
    if (inst.solid !== 'none') this.solids.push(inst);
    return inst;
  }

  /** (Re)create an instance's behaviors from its type, carrying over running state like velocity. */
  private buildBehaviors(inst: Instance) {
    const old = new Map(inst.behaviors.map((b) => [b.type, b]));
    // Rebuilding (live edit / rewind) mustn't consume random numbers: the game's
    // future should be the same as if nothing had been rebuilt.
    const rebuilding = inst.behaviors.length > 0;
    const rng = this.rng.state;
    inst.behaviors.length = 0;
    inst.solid = 'none';
    for (const b of inst.type.behaviors) {
      const beh = createBehavior(b, inst, this);
      if (!beh) continue;
      const prev = old.get(beh.type);
      const state = prev?.getState?.();
      if (state !== undefined) beh.setState?.(state);
      inst.behaviors.push(beh);
    }
    if (rebuilding) this.rng.state = rng;
  }

  // ------------------------------------------------------------------ rewind

  /** A complete, independent copy of the world's state. */
  saveState(): WorldState {
    return {
      tick: this.tick,
      rng: this.rng.state,
      spawnCount: this.spawnCount,
      camera: { ...this.camera },
      prevCamera: { ...this.prevCamera },
      globals: structuredClone([...this.globals]),
      layers: this.layers.map((l) => ({
        id: l.id,
        ...(l.tiles ? { tiles: l.tiles.grid.cells.slice(), tileCols: l.tiles.grid.cols } : {}),
        instances: l.instances
          .filter((i) => !i.destroyed)
          .map((i) => ({
            id: i.id,
            type: i.type.id,
            x: i.x,
            y: i.y,
            angle: i.angle,
            scaleX: i.scaleX,
            scaleY: i.scaleY,
            prevX: i.prevX,
            prevY: i.prevY,
            prevAngle: i.prevAngle,
            visible: i.visible,
            mirrored: i.mirrored,
            variables: structuredClone([...i.variables]),
            animation: i.animation,
            animFrame: i.animFrame,
            animTime: i.animTime,
            text: i.text,
            state: i.state,
            stateTime: i.stateTime,
            stateEnteredTick: i.stateEnteredTick,
            behaviors: i.behaviors.map((b) => [b.type, structuredClone(b.getState?.())] as [string, unknown]),
          })),
      })),
      events: this.events?.saveState() ?? null,
    };
  }

  /**
   * Put the world back to a saved state. Uses the project as it is now, so
   * after a live edit you can rewind and replay with the change in place.
   */
  loadState(s: WorldState) {
    this.tick = s.tick;
    this.rng.state = s.rng;
    this.spawnCount = s.spawnCount;
    Object.assign(this.camera, s.camera);
    Object.assign(this.prevCamera, s.prevCamera);
    this.globals.clear();
    for (const [k, v] of s.globals) this.globals.set(k, v);
    this.pendingScene = null;
    this.byId.clear();
    const existing = new Map(this.layers.map((l) => [l.id, l]));
    this.layers = [];
    for (const ls of s.layers) {
      const data = this.scene.layers.find((l) => l.id === ls.id) ?? existing.get(ls.id)?.data;
      if (!data) continue;
      const layer = new Layer(data);
      layer.tiles = this.makeTiles(data);
      if (layer.tiles && ls.tiles && ls.tileCols !== undefined) {
        layer.tiles.grid = { cols: ls.tileCols, rows: ls.tileCols ? ls.tiles.length / ls.tileCols : 0, cells: ls.tiles.slice() };
        layer.tiles.changed = true;
      }
      this.layers.push(layer);
      for (const is of ls.instances) {
        const type = this.bundle.objects[is.type];
        if (!type) continue;
        const inst = new Instance(is.id, type, layer, { x: is.x, y: is.y, angle: is.angle, scaleX: is.scaleX, scaleY: is.scaleY });
        inst.prevX = is.prevX;
        inst.prevY = is.prevY;
        inst.prevAngle = is.prevAngle;
        inst.visible = is.visible;
        inst.mirrored = is.mirrored;
        inst.variables.clear();
        for (const [k, v] of is.variables) inst.variables.set(k, v);
        inst.animation = is.animation;
        inst.animFrame = is.animFrame;
        inst.animTime = is.animTime;
        inst.text = is.text;
        inst.state = is.state;
        inst.stateTime = is.stateTime;
        inst.stateEnteredTick = is.stateEnteredTick;
        layer.instances.push(inst);
        this.byId.set(inst.id, inst);
      }
    }
    // Behaviors after every instance exists (some look at the world, e.g. "on ground").
    this.solids = [];
    for (const ls of s.layers)
      for (const is of ls.instances) {
        const inst = this.byId.get(is.id);
        if (!inst) continue;
        this.buildBehaviors(inst);
        const saved = new Map(is.behaviors);
        for (const b of inst.behaviors) if (saved.has(b.type)) b.setState?.(structuredClone(saved.get(b.type)));
      }
    this.solids = [...this.instances()].filter((i) => i.solid !== 'none');
    if (s.events && this.events) this.events.loadState(s.events);
    structureVersion++;
    // Behaviors created above may have drawn random numbers; put the sequence back.
    this.rng.state = s.rng;
  }

  // ------------------------------------------------------------------ live editing

  /**
   * Apply edited project data to the running game without restarting it.
   * Only what changed is touched: a moved block moves, a deleted coin
   * disappears, a tweaked jump strength applies on the next jump, edited
   * events recompile. Everything else (where the player is, the score…) stays.
   */
  hotReload(next: ProjectBundle) {
    const prev = this.bundle;
    this.bundle = next;
    let recompile = JSON.stringify(Object.keys(prev.project.globals ?? {})) !== JSON.stringify(Object.keys(next.project.globals ?? {}));

    // New global variables start at their starting value; existing ones keep the value they have now.
    for (const [k, v] of Object.entries(next.project.globals ?? {})) if (!this.globals.has(k)) this.globals.set(k, v);

    // Object types: work out once which ones changed.
    const changed = new Set<string>();
    for (const [id, type] of Object.entries(next.objects)) {
      const old = prev.objects[id];
      if (!old || JSON.stringify(old) !== JSON.stringify(type)) changed.add(id);
    }
    for (const inst of [...this.instances()]) {
      const type = next.objects[inst.type.id];
      if (!type) {
        inst.destroy();
        recompile = true;
        continue;
      }
      if (!changed.has(type.id)) {
        inst.type = type;
        continue;
      }
      recompile = true;
      const oldType = inst.type;
      inst.type = type;
      for (const [k, v] of Object.entries(type.variables ?? {})) if (!inst.variables.has(k)) inst.variables.set(k, v);
      if (type.kind === 'sprite' && !(inst.animation in type.animations)) inst.play(type.defaultAnimation, true);
      if (type.kind === 'text' && oldType.kind === 'text' && inst.text === oldType.text) inst.text = type.text;
      // A state that no longer exists: start the machine again from its initial state.
      if (inst.state && !type.stateMachine?.states.some((st) => st.id === inst.state)) {
        inst.state = '';
        inst.stateTime = 0;
      }
      this.buildBehaviors(inst);
    }
    if (Object.keys(prev.objects).join() !== Object.keys(next.objects).join()) recompile = true;

    // The scene being played.
    const nextScene = next.scenes[this.scene.id];
    if (nextScene) {
      const prevScene = prev.scenes[this.scene.id] ?? this.scene;
      if (JSON.stringify(prevScene) !== JSON.stringify(nextScene)) this.patchScene(prevScene, nextScene);
      // Tileset edits (solid tiles, terrains) apply even when the scene itself didn't change.
      for (const layer of this.layers) {
        const ts = layer.tiles && next.tilesets?.[layer.tiles.tileset.id];
        if (layer.tiles && ts && ts !== layer.tiles.tileset) layer.tiles.setTileset(ts);
      }
      const prevSheet = prevScene.eventSheet ? prev.events?.[prevScene.eventSheet] : undefined;
      const nextSheet = nextScene.eventSheet ? next.events?.[nextScene.eventSheet] : undefined;
      if (JSON.stringify(prevSheet) !== JSON.stringify(nextSheet)) recompile = true;
      this.scene = nextScene;
    }
    if (Object.keys(prev.scenes).join() !== Object.keys(next.scenes).join()) recompile = true;

    this.solids = [...this.instances()].filter((i) => i.solid !== 'none' && !i.destroyed);
    this.removeDestroyed();
    structureVersion++; // types swapped, layers reordered
    if (recompile) this.compileEvents();
  }

  private patchScene(prev: SceneFile, next: SceneFile) {
    this.width = next.width;
    this.height = next.height;

    // Layers: add new ones, drop removed ones, update settings, follow the new order.
    const byId = new Map(this.layers.map((l) => [l.id, l]));
    const layers: Layer[] = [];
    for (const ld of next.layers) {
      const layer = byId.get(ld.id) ?? new Layer(ld);
      layer.data = ld;
      layers.push(layer);
      byId.delete(ld.id);
    }
    for (const gone of byId.values()) for (const i of gone.instances) i.destroy();
    this.layers = layers;
    for (const layer of layers) this.patchTiles(layer, prev.layers.find((l) => l.id === layer.id)?.tiles);
    const layerOf = (id: string) => this.layers.find((l) => l.id === id)!;

    // Instances placed in the editor.
    const before = new Map<string, { data: InstanceData; layer: string }>();
    for (const l of prev.layers) for (const i of l.instances) before.set(i.id, { data: i, layer: l.id });
    const after = new Map<string, { data: InstanceData; layer: string; index: number }>();
    for (const l of next.layers) l.instances.forEach((i, index) => after.set(i.id, { data: i, layer: l.id, index }));

    for (const [id, was] of before) {
      if (!after.has(id)) this.byId.get(id)?.destroy();
      void was;
    }
    for (const [id, now] of after) {
      const was = before.get(id);
      const live = this.byId.get(id);
      if (!was) {
        if (!live) this.add(layerOf(now.layer), id, now.data.object, now.data);
        continue;
      }
      if (!live || live.destroyed) continue; // e.g. a coin already collected: don't bring it back
      if (JSON.stringify(was) === JSON.stringify({ data: now.data, layer: now.layer })) continue;
      if (was.data.object !== now.data.object) {
        live.destroy();
        this.byId.delete(id);
        this.add(layerOf(now.layer), id, now.data.object, now.data);
        continue;
      }
      const a = was.data;
      const b = now.data;
      if (a.x !== b.x) live.x = live.prevX = b.x;
      if (a.y !== b.y) live.y = live.prevY = b.y;
      if ((a.angle ?? 0) !== (b.angle ?? 0)) live.angle = live.prevAngle = b.angle ?? 0;
      if ((a.scaleX ?? 1) !== (b.scaleX ?? 1)) live.scaleX = b.scaleX ?? 1;
      if ((a.scaleY ?? 1) !== (b.scaleY ?? 1)) live.scaleY = b.scaleY ?? 1;
      for (const [k, v] of Object.entries(b.variables ?? {})) if (a.variables?.[k] !== v) live.variables.set(k, v);
      if (was.layer !== now.layer) {
        live.layer.instances = live.layer.instances.filter((i) => i !== live);
        live.layer = layerOf(now.layer);
        live.layer.instances.push(live);
      }
    }

    // Keep the editor's draw order; things spawned during play stay on top.
    for (const layer of this.layers) {
      const order = (i: Instance) => {
        const a = after.get(i.id);
        return a && a.layer === layer.id ? a.index : Number.MAX_SAFE_INTEGER;
      };
      layer.instances.sort((p, q) => order(p) - order(q));
    }
    for (const layer of this.layers) for (const i of layer.instances) i.layer = layer;
  }

  /**
   * Bring a tile layer up to date with the edited project. If the game hasn't
   * changed any tiles, take the edited grid as is; otherwise apply just the
   * cells the editor changed, so tiles the game dug out or placed stay that way.
   */
  private patchTiles(layer: Layer, before: LayerData['tiles']) {
    const now = layer.data.tiles;
    const tileset = now && this.bundle.tilesets?.[now.tileset];
    if (!now || !tileset) {
      layer.tiles = null;
      return;
    }
    const map = layer.tiles;
    if (!map || !before || before.tileset !== now.tileset) {
      layer.tiles = new TileMap(tileset, now);
      return;
    }
    map.setTileset(tileset);
    if (JSON.stringify(before.rows) === JSON.stringify(now.rows)) return;
    if (!map.changed) {
      map.grid = decodeTiles(now.rows);
      return;
    }
    const a = decodeTiles(before.rows);
    const b = decodeTiles(now.rows);
    for (let r = 0; r < Math.max(a.rows, b.rows); r++) {
      for (let c = 0; c < Math.max(a.cols, b.cols); c++) {
        const t = tileAt(b, c, r);
        if (tileAt(a, c, r) !== t) map.grid = setTileOn(map.grid, c, r, t);
      }
    }
  }

  /** Move the camera so (x, y) is centred, kept inside the scene. */
  centerCameraOn(x: number, y: number) {
    this.camera.x = clampCamera(x - this.viewWidth / 2, this.width, this.viewWidth);
    this.camera.y = clampCamera(y - this.viewHeight / 2, this.height, this.viewHeight);
  }

  /** Advance one fixed logic tick. */
  step(dt: number) {
    const ctx: TickContext = { dt, world: this, input: this.input };
    this.prevCamera.x = this.camera.x;
    this.prevCamera.y = this.camera.y;
    for (const layer of this.layers) {
      for (const inst of layer.instances) {
        inst.prevX = inst.x;
        inst.prevY = inst.y;
        inst.prevAngle = inst.angle;
      }
    }
    for (const layer of this.layers) {
      // Index loop: behaviors may spawn into this layer while we iterate.
      for (let i = 0; i < layer.instances.length; i++) {
        const inst = layer.instances[i]!;
        if (inst.destroyed) continue;
        for (const b of inst.behaviors) b.tick(ctx);
        animate(inst, dt);
      }
    }
    this.events?.tick(dt);
    this.removeDestroyed();
    this.tick++;
  }

  private removeDestroyed() {
    if (this.solids.some((s) => s.destroyed)) this.solids = this.solids.filter((s) => !s.destroyed);
    for (const layer of this.layers) {
      let w = 0;
      for (const inst of layer.instances) {
        if (inst.destroyed) this.byId.delete(inst.id);
        else layer.instances[w++] = inst;
      }
      layer.instances.length = w;
    }
  }

  /** Compact snapshot of every instance's state, for determinism tests and (later) rewind. */
  snapshot(): string {
    const globals = [...this.globals].map(([k, v]) => `${k}=${String(v)}`).join(',');
    const parts: string[] = [`t${this.tick}|r${this.rng.state}|c${this.camera.x.toFixed(4)},${this.camera.y.toFixed(4)}|g${globals}`];
    for (const i of this.instances()) {
      parts.push(`${i.id}:${i.x.toFixed(4)},${i.y.toFixed(4)},${i.angle.toFixed(4)},${i.animation}#${i.animFrame}${i.text ? `"${i.text}"` : ''}`);
    }
    return parts.join('\n');
  }
}

/** Global variables at their starting values. */
export function initialGlobals(bundle: ProjectBundle): Map<string, VarValue> {
  return new Map(Object.entries(bundle.project.globals ?? {}));
}

/** Keep the view inside the scene; centre it when the scene is smaller than the view. */
export function clampCamera(pos: number, sceneSize: number, viewSize: number): number {
  if (sceneSize <= viewSize) return (sceneSize - viewSize) / 2;
  return Math.max(0, Math.min(sceneSize - viewSize, pos));
}

function animate(inst: Instance, dt: number) {
  if (inst.type.kind !== 'sprite') return;
  const anim = inst.type.animations[inst.animation];
  if (!anim || anim.fps <= 0 || anim.frames.length < 2) return;
  inst.animTime += dt;
  const frameTime = 1 / anim.fps;
  // Epsilon: 15 ticks of 1/60 s must count as exactly 0.25 s despite float error.
  while (inst.animTime >= frameTime - 1e-9) {
    inst.animTime -= frameTime;
    if (inst.animFrame + 1 < anim.frames.length) inst.animFrame++;
    else if (anim.loop) inst.animFrame = 0;
    else {
      inst.animTime = 0;
      break;
    }
  }
}
