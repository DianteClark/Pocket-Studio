import { drawObject, drawTiles, hexToPacked, loadProjectTextures, Renderer, restingFrame, TextRenderer, type DrawAssets, type Texture } from '@pocket-studio/runtime';
import { encodeTiles, tileAt, type InstanceData, type LayerData, type ObjectFile, type TileGrid, type TilesetFile } from '@pocket-studio/format';
import { floodCells, gridOf, lineCells, paintCells, pickBrush, rectCells, type TileBrush, type TileMode } from './tiles-model.js';
import type { ProjectDoc } from './document.js';
import {
  cellPlacement,
  containsPoint,
  corners,
  hitTest,
  instancesInRect,
  normaliseRect,
  snapInstance,
  type Rect,
} from './geometry.js';

export type Tool =
  | { kind: 'select' }
  | { kind: 'paint'; objectId: string }
  /** Paint tiles on a tile layer. */
  | { kind: 'tiles'; layerId: string; brush: TileBrush; mode: TileMode };

type Drag =
  | { kind: 'pan'; sx: number; sy: number; camX: number; camY: number }
  | {
      kind: 'move';
      startX: number;
      startY: number;
      anchor: string;
      origins: Map<string, { x: number; y: number }>;
      moved: boolean;
      /** Clicked an already-selected object without shift: select just it if no drag happens. */
      selectOnlyOnClick: string | null;
    }
  | { kind: 'marquee'; x0: number; y0: number; x1: number; y1: number; base: Set<string> }
  | { kind: 'paint'; erase: boolean; lastX: number; lastY: number }
  | { kind: 'tiles'; erase: boolean; startC: number; startR: number; lastC: number; lastR: number; grid: TileGrid; changed: boolean };

export interface ViewStatus {
  x: number | null;
  y: number | null;
  zoom: number;
}

const ACCENT = '#6c8cff';
const ZOOMS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 5, 6, 8, 10, 12, 16];
const EDITOR_BG = '#101017';
const DEG = Math.PI / 180;

/**
 * The scene editing canvas. Draws the scene with the engine's own renderer (so
 * it looks exactly like the game), with a 2D overlay on top for the grid,
 * selection and hover outlines. Handles mouse interaction; keyboard shortcuts
 * live in the app and call the public methods here.
 */
export class SceneView {
  readonly el: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  private overlay: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private renderer: Renderer;
  private textures = new Map<string, Texture>();
  private assets: DrawAssets;
  private drag: Drag | null = null;
  private raf = 0;
  private spaceDown = false;
  private resizeObserver: ResizeObserver;
  private unsubscribe: () => void;

  /** Camera: top-left of the view in scene units, and screen pixels per scene unit. */
  cam = { x: 0, y: 0, zoom: 2 };
  tool: Tool = { kind: 'select' };
  activeLayer: string;
  readonly hiddenLayers = new Set<string>();
  snap = true;
  grid = 16;
  hover: string | null = null;
  private mouse: { x: number; y: number } | null = null;

  onStatus: (s: ViewStatus) => void = () => {};
  onToolChange: (t: Tool) => void = () => {};

  constructor(
    private doc: ProjectDoc,
    private assetUrl: (path: string) => string,
  ) {
    this.el = document.createElement('div');
    this.el.className = 'scene-view';
    this.el.tabIndex = 0;
    this.canvas = document.createElement('canvas');
    this.overlay = document.createElement('canvas');
    this.overlay.className = 'overlay';
    this.el.append(this.canvas, this.overlay);
    this.ctx = this.overlay.getContext('2d')!;
    this.renderer = new Renderer(this.canvas, { width: 1, height: 1 }, { pixelArt: doc.bundle.project.pixelArt, offscreen: false });
    this.assets = { textures: this.textures, text: new TextRenderer(this.renderer, doc.bundle.project.pixelArt) };
    this.activeLayer = doc.scene.layers.at(-1)?.id ?? '';
    this.grid = guessGrid(doc);

    this.el.addEventListener('pointerdown', this.onPointerDown);
    this.el.addEventListener('pointermove', this.onPointerMove);
    this.el.addEventListener('pointerup', this.onPointerUp);
    this.el.addEventListener('pointercancel', this.onPointerUp);
    this.el.addEventListener('pointerleave', () => {
      this.mouse = null;
      this.hover = null;
      this.emitStatus();
      this.requestDraw();
    });
    this.el.addEventListener('wheel', this.onWheel, { passive: false });
    this.el.addEventListener('contextmenu', (e) => e.preventDefault());
    this.el.addEventListener('keydown', (e) => {
      if (e.code === 'Space') {
        this.spaceDown = true;
        this.el.classList.add('panning');
        e.preventDefault();
      }
    });
    this.el.addEventListener('keyup', (e) => {
      if (e.code === 'Space') {
        this.spaceDown = false;
        this.el.classList.remove('panning');
      }
    });
    this.resizeObserver = new ResizeObserver(() => this.requestDraw());
    this.resizeObserver.observe(this.el);
    this.unsubscribe = doc.onChange(() => this.requestDraw());
  }

  async load() {
    await loadProjectTextures(this.renderer, Object.values(this.doc.bundle.objects), this.assetUrl, this.textures, Object.values(this.doc.bundle.tilesets));
    this.requestDraw();
  }

  /** Load images added since (e.g. a new tileset). */
  async loadMissingTextures() {
    const missing = Object.values(this.doc.bundle.tilesets).some((t) => !this.textures.has(t.image));
    if (missing) await this.load();
  }

  destroy() {
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    this.unsubscribe();
    for (const t of this.textures.values()) t.dispose();
    this.assets.text?.dispose();
    this.renderer.dispose();
    this.el.remove();
  }

  // ------------------------------------------------------------------ camera

  /**
   * Show the scene at a comfortable, crisp zoom: big enough that one game
   * screen fills the view (whole-number zoom for pixel art), or the whole
   * scene if it's smaller than that. Starts at the scene's left edge.
   */
  frameScene() {
    const r = this.el.getBoundingClientRect();
    const s = this.doc.scene;
    if (r.width === 0) return;
    const res = this.doc.bundle.project.resolution;
    const fitScreen = Math.min((r.width - 32) / res.width, (r.height - 32) / res.height);
    const fitScene = Math.min((r.width - 32) / s.width, (r.height - 32) / s.height);
    let zoom = Math.max(fitScreen, fitScene);
    zoom = zoom >= 1 ? Math.floor(zoom) : (ZOOMS.filter((z) => z <= zoom).at(-1) ?? 0.25);
    this.cam.zoom = zoom;
    const viewW = r.width / zoom;
    const viewH = r.height / zoom;
    this.cam.x = s.width <= viewW ? (s.width - viewW) / 2 : -16 / zoom;
    this.cam.y = s.height <= viewH ? (s.height - viewH) / 2 : s.height - viewH + 16 / zoom;
    this.roundCamera();
    this.emitStatus();
    this.requestDraw();
  }

  /** Zoom out (or in) so the whole scene is visible, centred. */
  fitScene() {
    const r = this.el.getBoundingClientRect();
    const s = this.doc.scene;
    if (r.width === 0) return;
    const fit = Math.min((r.width - 48) / s.width, (r.height - 48) / s.height);
    this.cam.zoom = fit >= 1 ? Math.floor(fit) : fit;
    this.cam.x = (s.width - r.width / this.cam.zoom) / 2;
    this.cam.y = (s.height - r.height / this.cam.zoom) / 2;
    this.roundCamera();
    this.emitStatus();
    this.requestDraw();
  }

  /** Zoom one step in or out, keeping the point under (cx, cy) in place. */
  zoomBy(steps: number, cx?: number, cy?: number) {
    const r = this.el.getBoundingClientRect();
    const px = cx ?? r.width / 2;
    const py = cy ?? r.height / 2;
    const before = this.toWorld(px, py);
    let i = ZOOMS.findIndex((z) => z >= this.cam.zoom - 1e-6);
    if (i < 0) i = ZOOMS.length - 1;
    i = Math.max(0, Math.min(ZOOMS.length - 1, i + steps));
    this.cam.zoom = ZOOMS[i]!;
    this.cam.x = before.x - px / this.cam.zoom;
    this.cam.y = before.y - py / this.cam.zoom;
    this.roundCamera();
    this.emitStatus();
    this.requestDraw();
  }

  setZoom(zoom: number) {
    const r = this.el.getBoundingClientRect();
    const c = this.toWorld(r.width / 2, r.height / 2);
    this.cam.zoom = zoom;
    this.cam.x = c.x - r.width / 2 / zoom;
    this.cam.y = c.y - r.height / 2 / zoom;
    this.roundCamera();
    this.emitStatus();
    this.requestDraw();
  }

  /** Keep scene pixels on whole screen pixels so pixel art stays crisp while panning. */
  private roundCamera() {
    const z = this.cam.zoom * devicePixelRatio;
    this.cam.x = Math.round(this.cam.x * z) / z;
    this.cam.y = Math.round(this.cam.y * z) / z;
  }

  /** Scene position under the mouse, or null if it's outside the view. */
  get mouseWorld(): { x: number; y: number } | null {
    return this.mouse;
  }

  toWorld(px: number, py: number) {
    return { x: this.cam.x + px / this.cam.zoom, y: this.cam.y + py / this.cam.zoom };
  }

  toScreen(wx: number, wy: number) {
    return { x: (wx - this.cam.x) * this.cam.zoom, y: (wy - this.cam.y) * this.cam.zoom };
  }

  /** Centre the view on the selection (or do nothing if empty). */
  centerOnSelection() {
    const sel = this.doc.selectedInstances();
    if (!sel.length) return;
    const x = sel.reduce((a, s) => a + s.inst.x, 0) / sel.length;
    const y = sel.reduce((a, s) => a + s.inst.y, 0) / sel.length;
    const r = this.el.getBoundingClientRect();
    this.cam.x = x - r.width / 2 / this.cam.zoom;
    this.cam.y = y - r.height / 2 / this.cam.zoom;
    this.roundCamera();
    this.requestDraw();
  }

  setTool(tool: Tool) {
    this.tool = tool;
    if (tool.kind === 'tiles') this.activeLayer = tool.layerId;
    this.el.classList.toggle('painting', tool.kind !== 'select');
    this.onToolChange(tool);
    this.requestDraw();
  }

  // ------------------------------------------------------------------ input

  private local(e: PointerEvent | WheelEvent) {
    const r = this.el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private skipLayer = (id: string) => this.hiddenLayers.has(id);

  private onPointerDown = (e: PointerEvent) => {
    this.el.focus();
    const p = this.local(e);
    const w = this.toWorld(p.x, p.y);
    this.el.setPointerCapture(e.pointerId);

    // Pan: middle button, or Space + drag, or right-drag with the select tool.
    if (e.button === 1 || (e.button === 0 && this.spaceDown) || (e.button === 2 && this.tool.kind === 'select')) {
      this.drag = { kind: 'pan', sx: p.x, sy: p.y, camX: this.cam.x, camY: this.cam.y };
      this.el.classList.add('panning');
      return;
    }

    if (this.tool.kind === 'tiles') {
      this.tileDown(e, w.x, w.y);
      return;
    }

    if (this.tool.kind === 'paint') {
      const erase = e.button === 2 || e.altKey;
      this.doc.begin(erase ? 'Erase' : 'Paint');
      this.drag = { kind: 'paint', erase, lastX: w.x, lastY: w.y };
      this.paintAt(w.x, w.y, erase);
      this.doc.preview();
      return;
    }

    if (e.button !== 0) return;
    const hit = hitTest(this.doc.scene, this.doc.bundle.objects, w.x, w.y, this.skipLayer);
    if (hit) {
      let selectOnlyOnClick: string | null = null;
      if (e.shiftKey || e.ctrlKey || e.metaKey) {
        this.doc.toggleSelected(hit.id);
        if (!this.doc.selection.has(hit.id)) return; // just deselected: no drag
      } else if (!this.doc.selection.has(hit.id)) {
        this.doc.setSelection([hit.id]);
      } else if (this.doc.selection.size > 1) {
        selectOnlyOnClick = hit.id;
      }
      const origins = new Map<string, { x: number; y: number }>();
      for (const { inst } of this.doc.selectedInstances()) origins.set(inst.id, { x: inst.x, y: inst.y });
      this.drag = { kind: 'move', startX: w.x, startY: w.y, anchor: hit.id, origins, moved: false, selectOnlyOnClick };
    } else {
      const additive = e.shiftKey || e.ctrlKey || e.metaKey;
      if (!additive) this.doc.setSelection([]);
      this.drag = { kind: 'marquee', x0: w.x, y0: w.y, x1: w.x, y1: w.y, base: new Set(this.doc.selection) };
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    const p = this.local(e);
    const w = this.toWorld(p.x, p.y);
    this.mouse = w;
    const d = this.drag;

    if (!d) {
      const hit = this.tool.kind === 'select' ? hitTest(this.doc.scene, this.doc.bundle.objects, w.x, w.y, this.skipLayer) : undefined;
      this.hover = hit?.id ?? null;
    } else if (d.kind === 'pan') {
      this.cam.x = d.camX - (p.x - d.sx) / this.cam.zoom;
      this.cam.y = d.camY - (p.y - d.sy) / this.cam.zoom;
      this.roundCamera();
    } else if (d.kind === 'move') {
      const dist = Math.hypot(w.x - d.startX, w.y - d.startY) * this.cam.zoom;
      if (!d.moved && dist < 3) return; // ignore tiny jitters on click
      if (!d.moved) {
        d.moved = true;
        this.doc.begin('Move');
      }
      this.moveSelection(d, w.x - d.startX, w.y - d.startY, !e.altKey);
      this.doc.preview();
    } else if (d.kind === 'marquee') {
      d.x1 = w.x;
      d.y1 = w.y;
      const rect = normaliseRect(d.x0, d.y0, d.x1, d.y1);
      const inside = instancesInRect(this.doc.scene, this.doc.bundle.objects, rect, this.skipLayer).map((i) => i.id);
      this.doc.setSelection([...d.base, ...inside]);
    } else if (d.kind === 'tiles') {
      this.tileMove(d, w.x, w.y);
    } else if (d.kind === 'paint') {
      // Fill in between samples so fast strokes don't leave gaps.
      const steps = Math.max(1, Math.ceil(Math.hypot(w.x - d.lastX, w.y - d.lastY) / (this.grid / 2)));
      for (let i = 1; i <= steps; i++) {
        this.paintAt(d.lastX + ((w.x - d.lastX) * i) / steps, d.lastY + ((w.y - d.lastY) * i) / steps, d.erase);
      }
      d.lastX = w.x;
      d.lastY = w.y;
      this.doc.preview();
    }
    this.emitStatus();
    this.requestDraw();
  };

  private onPointerUp = (e: PointerEvent) => {
    const d = this.drag;
    this.drag = null;
    this.el.classList.toggle('panning', this.spaceDown);
    if (this.el.hasPointerCapture(e.pointerId)) this.el.releasePointerCapture(e.pointerId);
    if (!d) return;
    if (d.kind === 'move') {
      if (d.moved) this.doc.commit();
      else if (d.selectOnlyOnClick) this.doc.setSelection([d.selectOnlyOnClick]);
    } else if (d.kind === 'paint') {
      this.doc.commit();
    } else if (d.kind === 'tiles') {
      this.tileUp(d);
    }
    this.requestDraw();
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const p = this.local(e);
    if (e.ctrlKey || e.metaKey) {
      // Ctrl+wheel, and trackpad pinch (which browsers report as ctrl+wheel), zoom.
      this.zoomBy(e.deltaY < 0 ? 1 : -1, p.x, p.y);
      return;
    }
    const dx = e.shiftKey ? e.deltaY : e.deltaX;
    const dy = e.shiftKey ? 0 : e.deltaY;
    this.cam.x += dx / this.cam.zoom;
    this.cam.y += dy / this.cam.zoom;
    this.roundCamera();
    this.requestDraw();
  };

  private moveSelection(d: Extract<Drag, { kind: 'move' }>, dx: number, dy: number, snap: boolean) {
    const pixel = this.doc.bundle.project.pixelArt;
    const anchorOrigin = d.origins.get(d.anchor)!;
    const anchor = this.doc.find(d.anchor)?.inst;
    const type = anchor && this.doc.bundle.objects[anchor.object];
    let ax = anchorOrigin.x + dx;
    let ay = anchorOrigin.y + dy;
    if (anchor && type && snap && this.snap) {
      const s = snapInstance({ ...anchor, x: ax, y: ay }, type, this.grid);
      ax = s.x;
      ay = s.y;
    } else if (pixel) {
      ax = Math.round(ax);
      ay = Math.round(ay);
    }
    const ddx = ax - anchorOrigin.x;
    const ddy = ay - anchorOrigin.y;
    for (const [id, o] of d.origins) {
      const inst = this.doc.find(id)?.inst;
      if (!inst) continue;
      inst.x = o.x + ddx;
      inst.y = o.y + ddy;
    }
  }

  /** Place (or erase) at a scene position, on the active layer. */
  private paintAt(x: number, y: number, erase: boolean) {
    const layer = this.doc.layer(this.activeLayer);
    if (!layer || this.hiddenLayers.has(layer.id)) return;
    if (erase) {
      const victims = layer.instances.filter((i) => {
        const t = this.doc.bundle.objects[i.object];
        return t && containsPoint(i, t, x, y);
      });
      if (victims.length) this.doc.removeInstances(victims.map((v) => v.id));
      return;
    }
    if (this.tool.kind !== 'paint') return;
    const type = this.doc.bundle.objects[this.tool.objectId];
    if (!type) return;
    const pos = this.placement(type, x, y);
    if (!pos) return;
    // Don't stack identical copies in the same spot.
    if (layer.instances.some((i) => i.object === type.id && i.x === pos.x && i.y === pos.y)) return;
    const inst = this.doc.addInstance(layer.id, type.id, pos.x, pos.y);
    this.doc.setSelection([inst.id], false);
  }

  // ------------------------------------------------------------------ tiles

  /** The tile layer and tileset the tile tool paints on, if it's usable. */
  private tileTarget(): { layer: LayerData; tileset: TilesetFile; bounds: { cols: number; rows: number } } | null {
    if (this.tool.kind !== 'tiles') return null;
    const layer = this.doc.layer(this.tool.layerId);
    const tileset = layer?.tiles && this.doc.bundle.tilesets[layer.tiles.tileset];
    if (!layer || !tileset || this.hiddenLayers.has(layer.id)) return null;
    const s = this.doc.scene;
    return { layer, tileset, bounds: { cols: Math.ceil(s.width / tileset.tileWidth), rows: Math.ceil(s.height / tileset.tileHeight) } };
  }

  private cellAt(tileset: TilesetFile, x: number, y: number): [number, number] {
    return [Math.floor(x / tileset.tileWidth), Math.floor(y / tileset.tileHeight)];
  }

  private tileDown(e: PointerEvent, x: number, y: number) {
    const t = this.tileTarget();
    if (!t || this.tool.kind !== 'tiles') return;
    const [c, r] = this.cellAt(t.tileset, x, y);
    const cached = gridOf(t.layer)!;
    // Work on a copy: the cached grid belongs to the rows as they were before this stroke.
    const grid = { cols: cached.cols, rows: cached.rows, cells: cached.cells.slice() };
    if (e.altKey && e.button === 0) {
      // Eyedropper: pick up the tile (or terrain) under the mouse.
      this.setTool({ ...this.tool, brush: pickBrush(grid, t.tileset, c, r) });
      return;
    }
    const erase = e.button === 2;
    this.doc.begin(erase ? 'Erase tiles' : this.tool.mode === 'fill' ? 'Fill tiles' : 'Paint tiles');
    const d: Extract<Drag, { kind: 'tiles' }> = { kind: 'tiles', erase, startC: c, startR: r, lastC: c, lastR: r, grid, changed: false };
    this.drag = d;
    if (this.tool.mode === 'fill') this.applyTiles(d, floodCells(grid, t.tileset, c, r, t.bounds));
    else if (this.tool.mode === 'brush') this.applyTiles(d, [[c, r]]);
  }

  private tileMove(d: Extract<Drag, { kind: 'tiles' }>, x: number, y: number) {
    const t = this.tileTarget();
    if (!t || this.tool.kind !== 'tiles') return;
    const [c, r] = this.cellAt(t.tileset, x, y);
    if (c === d.lastC && r === d.lastR) return;
    if (this.tool.mode === 'brush') this.applyTiles(d, lineCells(d.lastC, d.lastR, c, r));
    d.lastC = c;
    d.lastR = r;
  }

  private tileUp(d: Extract<Drag, { kind: 'tiles' }>) {
    if (this.tool.kind === 'tiles' && this.tool.mode === 'rect') this.applyTiles(d, rectCells(d.startC, d.startR, d.lastC, d.lastR));
    this.doc.commit();
  }

  /** Paint cells into the layer (part of the current stroke's undo step). */
  private applyTiles(d: Extract<Drag, { kind: 'tiles' }>, cells: [number, number][]) {
    const t = this.tileTarget();
    if (!t || this.tool.kind !== 'tiles') return;
    const res = paintCells(d.grid, t.tileset, cells, d.erase ? { kind: 'erase' } : this.tool.brush, t.bounds);
    if (!res.changed) return;
    d.grid = res.grid;
    d.changed = true;
    t.layer.tiles!.rows = encodeTiles(res.grid);
    this.doc.preview();
  }

  private placement(type: ObjectFile, x: number, y: number): { x: number; y: number } | null {
    if (this.snap) return cellPlacement(type, x, y, this.grid);
    return { x: Math.round(x), y: Math.round(y) };
  }

  // ------------------------------------------------------------------ drawing

  requestDraw() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
    });
  }

  private emitStatus() {
    this.onStatus({ x: this.mouse ? Math.floor(this.mouse.x) : null, y: this.mouse ? Math.floor(this.mouse.y) : null, zoom: this.cam.zoom });
  }

  private draw() {
    const rect = this.el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    const dpr = devicePixelRatio || 1;
    const W = Math.round(rect.width * dpr);
    const H = Math.round(rect.height * dpr);
    const { scene, bundle } = { scene: this.doc.scene, bundle: this.doc.bundle };
    const r = this.renderer;

    // Engine pass: the scene exactly as the game draws it.
    r.setResolution(W, H);
    r.resize(W, H);
    r.begin(EDITOR_BG, EDITOR_BG, this.cam.x, this.cam.y, this.cam.zoom * dpr);
    r.quad(r.white, 0, 0, scene.width, scene.height, 0, 0, 0, 0, 0, 1, 1, hexToPacked(scene.backgroundColor));
    const view = { x: this.cam.x, y: this.cam.y, width: rect.width / this.cam.zoom, height: rect.height / this.cam.zoom };
    for (const layer of scene.layers) {
      if (this.hiddenLayers.has(layer.id)) continue;
      const tileset = layer.tiles && bundle.tilesets[layer.tiles.tileset];
      if (tileset) drawTiles(r, this.assets, tileset, gridOf(layer)!, view);
      for (const inst of layer.instances) {
        const type = bundle.objects[inst.object];
        if (!type) continue;
        drawObject(r, this.assets, type, inst.x, inst.y, (inst.angle ?? 0) * DEG, inst.scaleX ?? 1, inst.scaleY ?? 1, false, restingFrame(type));
      }
    }
    const ghost = this.ghost();
    if (ghost) drawObject(r, this.assets, ghost.type, ghost.x, ghost.y, 0, 1, 1, false, restingFrame(ghost.type), 0.55);
    const tilePreview = this.tilePreview();
    if (tilePreview) drawTiles(r, this.assets, tilePreview.tileset, tilePreview.grid, view, 0.85);
    r.end();

    // Overlay pass: grid, outlines, marquee.
    const o = this.overlay;
    if (o.width !== W || o.height !== H) {
      o.width = W;
      o.height = H;
    }
    const c = this.ctx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, rect.width, rect.height);
    this.drawGrid(c, rect.width, rect.height);

    const tl = this.toScreen(0, 0);
    c.strokeStyle = 'rgba(255,255,255,0.35)';
    c.lineWidth = 1;
    c.strokeRect(Math.round(tl.x) - 0.5, Math.round(tl.y) - 0.5, scene.width * this.cam.zoom + 1, scene.height * this.cam.zoom + 1);

    if (this.hover && !this.doc.selection.has(this.hover)) {
      const f = this.doc.find(this.hover);
      if (f) this.outline(c, f.inst, 'rgba(255,255,255,0.55)', 1);
    }
    for (const { inst } of this.doc.selectedInstances()) this.outline(c, inst, ACCENT, 2, true);

    const d = this.drag;
    if (d?.kind === 'marquee') {
      const m = normaliseRect(d.x0, d.y0, d.x1, d.y1);
      const a = this.toScreen(m.left, m.top);
      const b = this.toScreen(m.right, m.bottom);
      c.fillStyle = 'rgba(108,140,255,0.12)';
      c.fillRect(a.x, a.y, b.x - a.x, b.y - a.y);
      c.strokeStyle = ACCENT;
      c.lineWidth = 1;
      c.strokeRect(a.x + 0.5, a.y + 0.5, b.x - a.x, b.y - a.y);
    }
    if (this.tool.kind === 'paint' && this.mouse && (d?.kind === 'paint' ? d.erase : false)) {
      this.eraseCursor(c, this.mouse.x, this.mouse.y);
    }
    this.tileCursor(c);
  }

  /** Cells the tile tool would paint now: the hovered cell, or the rectangle being dragged. */
  private tileCursorCells(): { tileset: TilesetFile; cells: [number, number][] } | null {
    const t = this.tileTarget();
    if (!t || !this.mouse || this.tool.kind !== 'tiles') return null;
    const d = this.drag;
    if (d?.kind === 'tiles' && this.tool.mode === 'rect') return { tileset: t.tileset, cells: rectCells(d.startC, d.startR, d.lastC, d.lastR) };
    if (d?.kind === 'pan') return null;
    return { tileset: t.tileset, cells: [this.cellAt(t.tileset, this.mouse.x, this.mouse.y)] };
  }

  /** Semi-transparent preview of the brush (or the rectangle) before it's painted. */
  private tilePreview(): { tileset: TilesetFile; grid: TileGrid } | null {
    const t = this.tileTarget();
    const cur = this.tileCursorCells();
    if (!t || !cur || this.tool.kind !== 'tiles' || this.tool.brush.kind === 'erase' || this.tool.mode === 'fill') return null;
    if (this.drag?.kind === 'tiles' && (this.drag.erase || this.tool.mode === 'brush')) return null;
    const grid = gridOf(t.layer)!;
    const copy = { cols: grid.cols, rows: grid.rows, cells: grid.cells.slice() };
    const painted = paintCells(copy, t.tileset, cur.cells, this.tool.brush, t.bounds).grid;
    // Only the cells that differ (terrain edges around them included).
    const out = { cols: painted.cols, rows: painted.rows, cells: new Int32Array(painted.cells.length).fill(-1) };
    for (let r = 0; r < painted.rows; r++)
      for (let c = 0; c < painted.cols; c++) {
        const v = painted.cells[r * painted.cols + c]!;
        if (v !== tileAt(grid, c, r)) out.cells[r * out.cols + c] = v;
      }
    return { tileset: t.tileset, grid: out };
  }

  private tileCursor(c: CanvasRenderingContext2D) {
    const cur = this.tileCursorCells();
    if (!cur || this.tool.kind !== 'tiles') return;
    const erase = this.drag?.kind === 'tiles' ? this.drag.erase : this.tool.brush.kind === 'erase';
    const { tileWidth: tw, tileHeight: th } = cur.tileset;
    const cs = cur.cells;
    const c0 = Math.min(...cs.map((x) => x[0]));
    const r0 = Math.min(...cs.map((x) => x[1]));
    const c1 = Math.max(...cs.map((x) => x[0]));
    const r1 = Math.max(...cs.map((x) => x[1]));
    const a = this.toScreen(c0 * tw, r0 * th);
    const b = this.toScreen((c1 + 1) * tw, (r1 + 1) * th);
    c.strokeStyle = 'rgba(0,0,0,0.6)';
    c.lineWidth = 3;
    c.strokeRect(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5, Math.round(b.x - a.x) - 1, Math.round(b.y - a.y) - 1);
    c.strokeStyle = erase ? '#ff6b7a' : ACCENT;
    c.lineWidth = 1.5;
    c.strokeRect(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5, Math.round(b.x - a.x) - 1, Math.round(b.y - a.y) - 1);
  }

  private ghost(): { type: ObjectFile; x: number; y: number } | null {
    if (this.tool.kind !== 'paint' || !this.mouse || (this.drag?.kind === 'paint' && this.drag.erase)) return null;
    const type = this.doc.bundle.objects[this.tool.objectId];
    if (!type) return null;
    const pos = this.placement(type, this.mouse.x, this.mouse.y);
    return pos ? { type, ...pos } : null;
  }

  private drawGrid(c: CanvasRenderingContext2D, w: number, h: number) {
    const g = this.grid * this.cam.zoom;
    if (g < 6) return;
    const s = this.doc.scene;
    const a = this.toScreen(0, 0);
    const b = this.toScreen(s.width, s.height);
    const x0 = Math.max(a.x, 0);
    const y0 = Math.max(a.y, 0);
    const x1 = Math.min(b.x, w);
    const y1 = Math.min(b.y, h);
    c.beginPath();
    for (let x = a.x + Math.ceil((x0 - a.x) / g) * g; x <= x1; x += g) {
      c.moveTo(Math.round(x) + 0.5, y0);
      c.lineTo(Math.round(x) + 0.5, y1);
    }
    for (let y = a.y + Math.ceil((y0 - a.y) / g) * g; y <= y1; y += g) {
      c.moveTo(x0, Math.round(y) + 0.5);
      c.lineTo(x1, Math.round(y) + 0.5);
    }
    c.strokeStyle = `rgba(255,255,255,${g >= 24 ? 0.07 : 0.045})`;
    c.lineWidth = 1;
    c.stroke();
  }

  private outline(c: CanvasRenderingContext2D, inst: InstanceData, color: string, width: number, showOrigin = false) {
    const type = this.doc.bundle.objects[inst.object];
    if (!type) return;
    const pts = corners(inst, type).map(([x, y]) => this.toScreen(x, y));
    c.beginPath();
    pts.forEach((p, i) => (i ? c.lineTo(p.x, p.y) : c.moveTo(p.x, p.y)));
    c.closePath();
    c.strokeStyle = 'rgba(0,0,0,0.6)';
    c.lineWidth = width + 2;
    c.stroke();
    c.strokeStyle = color;
    c.lineWidth = width;
    c.stroke();
    if (showOrigin) {
      const o = this.toScreen(inst.x, inst.y);
      c.fillStyle = color;
      c.fillRect(Math.round(o.x) - 2, Math.round(o.y) - 2, 4, 4);
    }
  }

  private eraseCursor(c: CanvasRenderingContext2D, x: number, y: number) {
    const a = this.toScreen(x, y);
    c.strokeStyle = '#ff6b7a';
    c.lineWidth = 2;
    c.beginPath();
    c.arc(a.x, a.y, 6, 0, Math.PI * 2);
    c.stroke();
  }

  /** Screen-space rectangle of an instance (for tests and tooltips). */
  screenRect(id: string): Rect | null {
    const f = this.doc.find(id);
    const type = f && this.doc.bundle.objects[f.inst.object];
    if (!f || !type) return null;
    const pts = corners(f.inst, type).map(([x, y]) => this.toScreen(x, y));
    return {
      left: Math.min(...pts.map((p) => p.x)),
      top: Math.min(...pts.map((p) => p.y)),
      right: Math.max(...pts.map((p) => p.x)),
      bottom: Math.max(...pts.map((p) => p.y)),
    };
  }
}

/** Pick a grid size: the scene's tile size if it has tile layers, else the most common object size (16 if unsure). */
function guessGrid(doc: ProjectDoc): number {
  for (const layer of doc.scene.layers) {
    const ts = layer.tiles && doc.bundle.tilesets[layer.tiles.tileset];
    if (ts) return ts.tileWidth;
  }
  const counts = new Map<number, number>();
  for (const layer of doc.scene.layers)
    for (const inst of layer.instances) {
      const t = doc.bundle.objects[inst.object];
      if (!t) continue;
      const w = t.kind === 'sprite' ? t.frameWidth : t.width;
      if (w >= 8 && w <= 64 && Number.isInteger(w)) counts.set(w, (counts.get(w) ?? 0) + 1);
    }
  let best = 16;
  let n = 0;
  for (const [w, c] of counts) if (c > n) [best, n] = [w, c];
  return best;
}
