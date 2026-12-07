import type { ProjectBundle } from '@pocket-studio/format';
import { Input } from './input.js';
import { FixedStep } from './loop.js';
import { DEG } from './math.js';
import { Renderer, type Texture } from './renderer.js';
import { drawObject, drawTiles, loadProjectTextures, TextRenderer, type DrawAssets } from './sprites.js';
import { initialGlobals, World, type Instance } from './world.js';
import { Timeline } from './rewind.js';
import { EventTracer } from './events/trace.js';
import type { VarValue } from '@pocket-studio/format';

export interface GameOptions {
  canvas: HTMLCanvasElement;
  bundle: ProjectBundle;
  /** Turn a project-relative asset path ("art/hero.png") into a URL the browser can load. */
  assetUrl: (path: string) => string;
  /** Where to listen for keys. Defaults to window. Pass null for no keyboard (tests, replays). */
  inputTarget?: Window | HTMLElement | null;
  /** Scene to start in; defaults to the project's start scene. */
  scene?: string;
}

export interface GameStats {
  /** Frames drawn per second, averaged over the last second. */
  fps: number;
  /** Milliseconds spent on logic per frame (average). */
  logicMs: number;
  /** Milliseconds spent building and submitting draw calls per frame (average). */
  renderMs: number;
  instances: number;
  quads: number;
  drawCalls: number;
  tick: number;
}

/**
 * A running game: owns the world, the fixed-step loop, input and renderer.
 * The editor's preview and exported games both use this class unchanged.
 */
export class Game {
  bundle: ProjectBundle;
  readonly input: Input;
  readonly renderer: Renderer;
  readonly loop = new FixedStep();
  world: World;
  readonly stats: GameStats = { fps: 0, logicMs: 0, renderMs: 0, instances: 0, quads: 0, drawCalls: 0, tick: 0 };
  /** Paused games still render (so the editor can show them) but don't tick. */
  paused = false;
  /** Global variables: survive scene changes and "Restart scene", reset by restart(). */
  globals: Map<string, VarValue>;
  /** Recording of recent play, for rewind (see rewind.ts). */
  readonly timeline = new Timeline();
  /** Record play for rewind. On by default in the editor; exported games can switch it off. */
  recording = true;
  /** Playing back recorded input (after a rewind) instead of reading the keyboard. */
  replaying = false;
  /** What events did each tick, for the debugger. */
  readonly tracer = new EventTracer();
  /** Set when a breakpoint paused the game: which event, at which tick. */
  breakpointHit: { eventId: string; tick: number } | null = null;

  private textures = new Map<string, Texture>();
  private assets: DrawAssets;
  private raf = 0;
  private lastTime = -1;
  private resizeObserver: ResizeObserver | null = null;
  private frameCounter = { frames: 0, since: 0, logic: 0, render: 0 };

  constructor(private opts: GameOptions) {
    this.bundle = opts.bundle;
    const { project } = this.bundle;
    this.input = new Input();
    if (opts.inputTarget !== null) this.input.attach(opts.inputTarget ?? window);
    this.renderer = new Renderer(opts.canvas, project.resolution, { pixelArt: project.pixelArt });
    this.assets = { textures: this.textures, text: new TextRenderer(this.renderer, project.pixelArt) };
    this.globals = initialGlobals(this.bundle);
    this.world = this.createWorld(opts.scene ?? project.startScene);
  }

  private createWorld(sceneId: string): World {
    const scene = this.bundle.scenes[sceneId];
    if (!scene) throw new Error(`No scene with id "${sceneId}"`);
    const world = new World(this.bundle, scene, this.input, undefined, this.globals);
    world.tracer = this.tracer;
    return world;
  }

  /** Load every sprite sheet the project uses. Call before start(). */
  async load(): Promise<void> {
    await loadProjectTextures(this.renderer, Object.values(this.bundle.objects), this.opts.assetUrl, this.textures, Object.values(this.bundle.tilesets ?? {}));
  }

  /** Start the render loop and keep the canvas sized to its element. */
  start() {
    const canvas = this.opts.canvas;
    const fit = () => {
      const dpr = window.devicePixelRatio || 1;
      const r = canvas.getBoundingClientRect();
      this.renderer.resize(r.width * dpr, r.height * dpr);
    };
    fit();
    this.resizeObserver = new ResizeObserver(fit);
    this.resizeObserver.observe(canvas);
    const frame = (now: number) => {
      this.frame(now);
      this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
  }

  stop() {
    cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
    this.input.detach();
  }

  dispose() {
    this.stop();
    for (const t of this.textures.values()) t.dispose();
    this.assets.text?.dispose();
    this.renderer.dispose();
  }

  /**
   * Apply edits to the running game without restarting (see World.hotReload).
   * Loads any new sprite sheets first so nothing flickers.
   */
  async hotReload(next: ProjectBundle): Promise<void> {
    const bundle = structuredClone(next);
    await loadProjectTextures(this.renderer, Object.values(bundle.objects), this.opts.assetUrl, this.textures, Object.values(bundle.tilesets ?? {}));
    this.bundle = bundle;
    this.world.hotReload(bundle);
    // Snapshots of the future were made with the old project.
    this.timeline.dropKeyframesAfter(this.world.tick);
  }

  /**
   * "Play from here": move the player (the object the camera follows, or
   * failing that the first platformer / 8-direction object) to a spot, and
   * point the camera at it. Returns false if there's no obvious player.
   */
  placePlayer(x: number, y: number): boolean {
    const all = [...this.world.instances()];
    const has = (t: string) => (i: (typeof all)[number]) => i.behaviors.some((b) => b.type === t);
    const player = all.find(has('cameraFollow')) ?? all.find(has('platformer')) ?? all.find(has('eightDirection'));
    if (!player) return false;
    player.x = player.prevX = x;
    player.y = player.prevY = y;
    this.world.centerCameraOn(x, y);
    this.world.prevCamera.x = this.world.camera.x;
    this.world.prevCamera.y = this.world.camera.y;
    return true;
  }

  /** Start over completely: the current (or another) scene, with global variables reset. */
  restart(sceneId = this.world.scene.id) {
    this.globals = initialGlobals(this.bundle);
    this.world = this.createWorld(sceneId);
    this.loop.reset();
    this.timeline.clear();
    this.tracer.reset();
  }

  /** Advance one logic tick, including any scene change events asked for. */
  step() {
    if (this.replaying) {
      const rec = this.timeline.inputAt(this.world.tick);
      if (!rec) {
        // Reached the end of the recording: stop there, paused.
        this.replaying = false;
        this.paused = true;
        return;
      }
      this.timeline.rekey(this.world);
      this.input.replay(rec);
      this.world.step(this.loop.step);
      this.checkBreakpoint();
      return;
    }
    this.input.update();
    if (this.recording) this.timeline.record(this.world, this.input.current);
    this.world.step(this.loop.step);
    this.checkBreakpoint();
    const p = this.world.pendingScene;
    if (p) {
      this.world = this.createWorld(p.scene ?? this.world.scene.id);
      // Rewind stays within one run of a scene.
      this.timeline.clear();
    }
  }

  /** Camera as drawn (pixel-art projects snap it to whole pixels). */
  private drawnCamera() {
    const w = this.world;
    let x = w.camera.x;
    let y = w.camera.y;
    if (this.bundle.project.pixelArt) {
      x = Math.round(x);
      y = Math.round(y);
    }
    return { x, y };
  }

  /** Topmost visible object under a point on the canvas (CSS pixels from its top-left corner). */
  instanceAt(cssX: number, cssY: number): Instance | undefined {
    const dpr = window.devicePixelRatio || 1;
    const v = this.renderer.viewport;
    const lx = (cssX * dpr - v.x) / v.scale;
    const ly = (cssY * dpr - v.y) / v.scale;
    const res = this.bundle.project.resolution;
    if (lx < 0 || ly < 0 || lx > res.width || ly > res.height) return undefined;
    const cam = this.drawnCamera();
    const layers = this.world.layers;
    for (let li = layers.length - 1; li >= 0; li--) {
      const layer = layers[li]!;
      if (!layer.data.visible) continue;
      const wx = lx + cam.x * layer.data.parallaxX;
      const wy = ly + cam.y * layer.data.parallaxY;
      for (let i = layer.instances.length - 1; i >= 0; i--) {
        const inst = layer.instances[i]!;
        if (!inst.visible || inst.destroyed) continue;
        if (wx >= inst.left && wx <= inst.right && wy >= inst.top && wy <= inst.bottom) return inst;
      }
    }
    return undefined;
  }

  /** Where an object appears on the canvas, in CSS pixels (for highlighting it). */
  screenRectOf(inst: Instance): { left: number; top: number; width: number; height: number } {
    const dpr = window.devicePixelRatio || 1;
    const v = this.renderer.viewport;
    const cam = this.drawnCamera();
    const px = cam.x * inst.layer.data.parallaxX;
    const py = cam.y * inst.layer.data.parallaxY;
    const k = v.scale / dpr;
    return {
      left: (v.x / dpr) + (inst.left - px) * k,
      top: (v.y / dpr) + (inst.top - py) * k,
      width: inst.width * k,
      height: inst.height * k,
    };
  }

  /** Pause right after a tick in which a breakpoint event ran. */
  private checkBreakpoint() {
    const hit = this.tracer.hit;
    if (!hit) return;
    this.tracer.hit = null;
    this.breakpointHit = hit;
    this.paused = true;
    this.replaying = false;
  }

  /** The trace of the last tick that ran (what "now" looks like to the debugger). */
  get lastTrace() {
    return this.tracer.at(this.world.tick - 1);
  }

  // ------------------------------------------------------------------ rewind

  /** Pause and jump to the start of a recorded tick. Returns the tick reached. */
  seek(tick: number): number {
    this.paused = true;
    // Re-simulating past ticks must not count runs or trip breakpoints again.
    this.tracer.live = false;
    try {
      return this.timeline.seek(this.world, this.input, tick, () => this.world.step(this.loop.step));
    } finally {
      this.tracer.live = true;
    }
  }

  /** While paused: move one tick forward (replaying if it's recorded) or back. */
  stepFrame(delta: number) {
    this.paused = true;
    this.breakpointHit = null;
    const target = this.world.tick + delta;
    if (target <= this.timeline.end) {
      this.seek(target);
      return;
    }
    for (let i = 0; i < delta; i++) this.step();
  }

  /** Continue playing from the current (possibly rewound) moment; the old future is discarded. */
  resume() {
    this.breakpointHit = null;
    this.replaying = false;
    this.timeline.truncate(this.world.tick);
    this.input.update();
    this.paused = false;
  }

  /**
   * Play the recorded inputs again from the current moment, with the project
   * as it is now: rewind, tweak something, and watch the same attempt replay.
   */
  replay() {
    this.timeline.dropKeyframesAfter(this.world.tick);
    this.replaying = this.world.tick < this.timeline.end;
    this.paused = !this.replaying;
  }

  /** True when showing a moment in the past (paused after a rewind, or replaying). */
  get inPast(): boolean {
    return this.world.tick < this.timeline.end;
  }

  /** One display frame: run however many logic ticks are due, then draw. */
  frame(now: number) {
    const dt = this.lastTime < 0 ? 0 : (now - this.lastTime) / 1000;
    this.lastTime = now;
    const t0 = performance.now();
    let alpha = 1;
    if (!this.paused) {
      const r = this.loop.advance(dt);
      for (let i = 0; i < r.steps; i++) this.step();
      alpha = r.alpha;
    }
    const t1 = performance.now();
    this.render(alpha);
    const t2 = performance.now();
    this.updateStats(now, t1 - t0, t2 - t1);
  }

  /** Draw the world, interpolating positions between the last two ticks. */
  render(alpha = 1) {
    const r = this.renderer;
    const { project } = this.bundle;
    const pixelArt = project.pixelArt;
    const world = this.world;
    r.begin(project.backgroundColor, world.scene.backgroundColor);
    let camX = world.prevCamera.x + (world.camera.x - world.prevCamera.x) * alpha;
    let camY = world.prevCamera.y + (world.camera.y - world.prevCamera.y) * alpha;
    if (pixelArt) {
      camX = Math.round(camX);
      camY = Math.round(camY);
    }
    for (const layer of world.layers) {
      if (!layer.data.visible) continue;
      const lx = camX * layer.data.parallaxX;
      const ly = camY * layer.data.parallaxY;
      r.setCamera(lx, ly);
      if (layer.tiles) drawTiles(r, this.assets, layer.tiles.tileset, layer.tiles.grid, { x: lx, y: ly, width: world.viewWidth, height: world.viewHeight });
      for (const inst of layer.instances) {
        if (!inst.visible || inst.destroyed) continue;
        let x = inst.prevX + (inst.x - inst.prevX) * alpha;
        let y = inst.prevY + (inst.y - inst.prevY) * alpha;
        const angle = (inst.prevAngle + (inst.angle - inst.prevAngle) * alpha) * DEG;
        if (pixelArt && angle === 0) {
          x = Math.round(x);
          y = Math.round(y);
        }
        drawObject(r, this.assets, inst.type, x, y, angle, inst.scaleX, inst.scaleY, inst.mirrored, inst.frame, 1, inst.text);
      }
    }
    r.end();
  }

  private updateStats(now: number, logicMs: number, renderMs: number) {
    const c = this.frameCounter;
    c.frames++;
    c.logic += logicMs;
    c.render += renderMs;
    if (c.since === 0) c.since = now;
    const elapsed = now - c.since;
    if (elapsed >= 1000) {
      this.stats.fps = Math.round((c.frames * 1000) / elapsed);
      this.stats.logicMs = c.logic / c.frames;
      this.stats.renderMs = c.render / c.frames;
      c.frames = 0;
      c.logic = 0;
      c.render = 0;
      c.since = now;
    }
    this.stats.instances = this.world.instanceCount;
    this.stats.quads = this.renderer.stats.quads;
    this.stats.drawCalls = this.renderer.stats.drawCalls;
    this.stats.tick = this.world.tick;
  }
}
