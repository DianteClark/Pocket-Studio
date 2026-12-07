import type { InstanceData, LayerData, ObjectFile, ProjectBundle, SceneFile, VarValue } from '@pocket-studio/format';
import { createBehavior, type BehaviorInstance } from './behaviors.js';
import { EventRunner, type EventProblem } from './events/runner.js';
import type { Input } from './input.js';
import { hashString, Rng } from './math.js';

export type InstanceInit = Pick<InstanceData, 'x' | 'y' | 'angle' | 'scaleX' | 'scaleY' | 'variables'>;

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
  /** Index into the current animation's frame list. */
  animFrame = 0;
  animTime = 0;

  constructor(
    readonly id: string,
    readonly type: ObjectFile,
    readonly layer: Layer,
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
    this.destroyed = true;
  }
}

export class Layer {
  readonly instances: Instance[] = [];
  constructor(readonly data: LayerData) {}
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
  readonly layers: Layer[] = [];
  readonly rng: Rng;
  readonly width: number;
  readonly height: number;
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
  readonly events: EventRunner | null = null;
  private byId = new Map<string, Instance>();
  private spawnCount = 0;

  constructor(
    readonly bundle: ProjectBundle,
    readonly scene: SceneFile,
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
      this.layers.push(layer);
      for (const inst of ld.instances) this.add(layer, inst.id, inst.object, inst);
    }
    const sheet = scene.eventSheet ? bundle.events?.[scene.eventSheet] : undefined;
    if (sheet) {
      this.events = new EventRunner(sheet, this, this.globals, (target) => {
        this.pendingScene ??= { scene: target };
      });
    }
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
  instancesOf(objectId: string): Instance[] {
    const out: Instance[] = [];
    for (const i of this.instances()) if (i.type.id === objectId && !i.destroyed) out.push(i);
    return out;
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
    for (const b of type.behaviors) {
      const beh = createBehavior(b, inst, this);
      if (beh) inst.behaviors.push(beh);
    }
    layer.instances.push(inst);
    this.byId.set(id, inst);
    if (inst.solid !== 'none') this.solids.push(inst);
    return inst;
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
