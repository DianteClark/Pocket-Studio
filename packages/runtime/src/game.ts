import type { ProjectBundle } from '@pocket-studio/format';
import { Input } from './input.js';
import { FixedStep } from './loop.js';
import { DEG, packColor } from './math.js';
import { Renderer, type Texture } from './renderer.js';
import { World } from './world.js';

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
  readonly bundle: ProjectBundle;
  readonly input: Input;
  readonly renderer: Renderer;
  readonly loop = new FixedStep();
  world: World;
  readonly stats: GameStats = { fps: 0, logicMs: 0, renderMs: 0, instances: 0, quads: 0, drawCalls: 0, tick: 0 };
  /** Paused games still render (so the editor can show them) but don't tick. */
  paused = false;

  private textures = new Map<string, Texture>();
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
    this.world = this.createWorld(opts.scene ?? project.startScene);
  }

  private createWorld(sceneId: string): World {
    const scene = this.bundle.scenes[sceneId];
    if (!scene) throw new Error(`No scene with id "${sceneId}"`);
    return new World(this.bundle, scene, this.input);
  }

  /** Load every sprite sheet the project uses. Call before start(). */
  async load(): Promise<void> {
    const paths = new Set<string>();
    for (const o of Object.values(this.bundle.objects)) if (o.kind === 'sprite') paths.add(o.image);
    await Promise.all(
      [...paths].map(async (path) => {
        const img = await loadImage(this.opts.assetUrl(path));
        this.textures.set(path, this.renderer.createTexture(img));
      }),
    );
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
    this.renderer.dispose();
  }

  /** Restart the current (or another) scene from its saved state. */
  restart(sceneId = this.world.scene.id) {
    this.world = this.createWorld(sceneId);
    this.loop.reset();
  }

  /** One display frame: run however many logic ticks are due, then draw. */
  frame(now: number) {
    const dt = this.lastTime < 0 ? 0 : (now - this.lastTime) / 1000;
    this.lastTime = now;
    const t0 = performance.now();
    let alpha = 1;
    if (!this.paused) {
      const r = this.loop.advance(dt);
      for (let i = 0; i < r.steps; i++) {
        this.input.update();
        this.world.step(this.loop.step);
      }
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
      r.setCamera(camX * layer.data.parallaxX, camY * layer.data.parallaxY);
      for (const inst of layer.instances) {
        if (!inst.visible || inst.destroyed) continue;
        let x = inst.prevX + (inst.x - inst.prevX) * alpha;
        let y = inst.prevY + (inst.y - inst.prevY) * alpha;
        const angle = (inst.prevAngle + (inst.angle - inst.prevAngle) * alpha) * DEG;
        if (pixelArt && angle === 0) {
          x = Math.round(x);
          y = Math.round(y);
        }
        const w = inst.baseWidth * inst.scaleX * (inst.mirrored ? -1 : 1);
        const h = inst.baseHeight * inst.scaleY;
        const type = inst.type;
        if (type.kind === 'sprite') {
          const tex = this.textures.get(type.image);
          if (!tex) continue;
          const cols = Math.max(1, Math.floor(tex.width / type.frameWidth));
          const f = inst.frame;
          const fx = (f % cols) * type.frameWidth;
          const fy = Math.floor(f / cols) * type.frameHeight;
          r.quad(
            tex, x, y, w, h, type.originX, type.originY, angle,
            fx / tex.width, fy / tex.height,
            (fx + type.frameWidth) / tex.width, (fy + type.frameHeight) / tex.height,
            WHITE,
          );
        } else {
          r.quad(r.white, x, y, w, h, type.originX, type.originY, angle, 0, 0, 1, 1, boxColor(type.color));
        }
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

const WHITE = packColor(1, 1, 1, 1);
const colorCache = new Map<string, number>();
function boxColor(hex: string): number {
  let c = colorCache.get(hex);
  if (c === undefined) {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map((x) => x + x).join('') : h;
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16) / 255;
    c = packColor(n(0), n(2), n(4), full.length === 8 ? n(6) : 1);
    colorCache.set(hex, c);
  }
  return c;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // Required for WebGL when assets come from another origin (the editor's ps-asset:// scheme).
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Could not load image ${url}`));
    img.src = url;
  });
}
