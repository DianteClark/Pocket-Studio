import type { ObjectFile, TextObjectFile, TileGrid, TilesetFile } from '@pocket-studio/format';
import { packColor } from './math.js';
import type { Renderer, Texture } from './renderer.js';

export const WHITE = packColor(1, 1, 1, 1);

const colorCache = new Map<string, number>();
/** Packed colour for a #hex string (optionally faded), cached. */
export function hexToPacked(hex: string, alpha = 1): number {
  const key = alpha === 1 ? hex : `${hex}@${alpha}`;
  let c = colorCache.get(key);
  if (c === undefined) {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map((x) => x + x).join('') : h;
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16) / 255;
    c = packColor(n(0), n(2), n(4), (full.length === 8 ? n(6) : 1) * alpha);
    colorCache.set(key, c);
  }
  return c;
}

/** Unscaled size of an object type: one sprite frame, or the box / text box. */
export function objectSize(type: ObjectFile): { width: number; height: number } {
  return type.kind === 'sprite'
    ? { width: type.frameWidth, height: type.frameHeight }
    : { width: type.width, height: type.height };
}

/** What drawObject needs besides the renderer: loaded sprite sheets, and a text rasteriser. */
export interface DrawAssets {
  textures: ReadonlyMap<string, Texture>;
  text?: TextRenderer;
}

/**
 * Turns text into textures, cached by object type + content, so a score that
 * changes once a second costs one small upload per change, not per frame.
 * In pixel-art projects text is rendered at the game's resolution with hard
 * edges so it matches the art.
 */
export class TextRenderer {
  private cache = new Map<string, Texture>();
  private canvas: HTMLCanvasElement | null = null;

  constructor(
    private r: Renderer,
    private pixelArt: boolean,
    /** Extra resolution for smooth (non-pixel-art) text. */
    private oversample = pixelArt ? 1 : 2,
  ) {}

  get(type: TextObjectFile, text: string): Texture {
    const key = `${type.id}\u0000${type.width}x${type.height}@${type.fontSize}${type.color}${type.align}${type.shadow ?? ''}\u0000${text}`;
    let tex = this.cache.get(key);
    if (tex) {
      // Refresh recency.
      this.cache.delete(key);
      this.cache.set(key, tex);
      return tex;
    }
    tex = this.rasterise(type, text);
    this.cache.set(key, tex);
    if (this.cache.size > 256) {
      const [oldKey, old] = this.cache.entries().next().value as [string, Texture];
      old.dispose();
      this.cache.delete(oldKey);
    }
    return tex;
  }

  private rasterise(type: TextObjectFile, text: string): Texture {
    const k = this.oversample;
    const w = Math.max(1, Math.ceil(type.width * k));
    const h = Math.max(1, Math.ceil(type.height * k));
    this.canvas ??= document.createElement('canvas');
    const c = this.canvas;
    c.width = w;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: this.pixelArt })!;
    ctx.clearRect(0, 0, w, h);
    const size = type.fontSize * k;
    ctx.font = `bold ${size}px ui-monospace, 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', monospace`;
    const css = (c: string) => (c.length === 4 || c.length === 7 ? c : c.slice(0, 7));
    ctx.textBaseline = 'top';
    ctx.textAlign = type.align;
    const off = type.shadow ? k : 0;
    const x = type.align === 'left' ? 0 : type.align === 'center' ? (w - off) / 2 : w - off;
    const lineHeight = Math.round(size * 1.2);
    const lines = wrap(ctx, text, w - off);
    const pass = (color: string, dx: number) => {
      ctx.fillStyle = color;
      let y = 0;
      for (const line of lines) {
        ctx.fillText(line, x + dx, y + dx);
        y += lineHeight;
        if (y > h) break;
      }
    };
    if (type.shadow) pass(css(type.shadow), off);
    pass(css(type.color), 0);
    if (this.pixelArt) {
      // Hard edges: every pixel fully on or off, so text matches pixel art.
      const img = ctx.getImageData(0, 0, w, h);
      const d = img.data;
      for (let i = 3; i < d.length; i += 4) d[i] = d[i]! >= 110 ? 255 : 0;
      ctx.putImageData(img, 0, 0);
    }
    return this.r.createTexture(c);
  }

  dispose() {
    for (const t of this.cache.values()) t.dispose();
    this.cache.clear();
  }
}

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    const words = para.split(' ');
    let line = '';
    for (const word of words) {
      const next = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(next).width > width) {
        out.push(line);
        line = word;
      } else line = next;
    }
    out.push(line);
  }
  return out;
}

/** The sprite-sheet frame an object shows when it isn't running (its default animation's first frame). */
export function restingFrame(type: ObjectFile): number {
  return type.kind === 'sprite' ? (type.animations[type.defaultAnimation]?.frames[0] ?? 0) : 0;
}

/**
 * Queue one object for drawing. Shared by the running game and the editor so
 * both draw every object exactly the same way.
 * `angle` is in radians. Sprites whose texture isn't loaded yet are skipped.
 */
export function drawObject(
  r: Renderer,
  assets: DrawAssets,
  type: ObjectFile,
  x: number,
  y: number,
  angle: number,
  scaleX: number,
  scaleY: number,
  mirrored: boolean,
  frame: number,
  /** 0..1; the editor draws placement previews semi-transparent. */
  alpha = 1,
  /** Current text of a text object (defaults to the type's text). */
  text?: string,
) {
  const { width, height } = objectSize(type);
  const w = width * scaleX * (mirrored ? -1 : 1);
  const h = height * scaleY;
  if (type.kind === 'text') {
    const tex = assets.text?.get(type, text ?? type.text);
    if (!tex) return;
    r.quad(tex, x, y, w, h, type.originX, type.originY, angle, 0, 0, 1, 1, alpha === 1 ? WHITE : packColor(1, 1, 1, alpha));
  } else if (type.kind === 'sprite') {
    const tex = assets.textures.get(type.image);
    if (!tex) return;
    const cols = Math.max(1, Math.floor(tex.width / type.frameWidth));
    const fx = (frame % cols) * type.frameWidth;
    const fy = Math.floor(frame / cols) * type.frameHeight;
    r.quad(
      tex, x, y, w, h, type.originX, type.originY, angle,
      fx / tex.width, fy / tex.height,
      (fx + type.frameWidth) / tex.width, (fy + type.frameHeight) / tex.height,
      alpha === 1 ? WHITE : packColor(1, 1, 1, alpha),
    );
  } else {
    r.quad(r.white, x, y, w, h, type.originX, type.originY, angle, 0, 0, 1, 1, alpha === 1 ? hexToPacked(type.color) : hexToPacked(type.color, alpha));
  }
}

/**
 * Draw the visible part of a tile grid. `view` is the area on screen in
 * scene pixels (for this layer's camera), so off-screen tiles cost nothing.
 */
export function drawTiles(
  r: Renderer,
  assets: DrawAssets,
  tileset: TilesetFile,
  grid: TileGrid,
  view: { x: number; y: number; width: number; height: number },
  alpha = 1,
) {
  const tex = assets.textures.get(tileset.image);
  if (!tex) return;
  const tw = tileset.tileWidth;
  const th = tileset.tileHeight;
  const perRow = Math.max(1, Math.floor(tex.width / tw));
  const c0 = Math.max(0, Math.floor(view.x / tw));
  const r0 = Math.max(0, Math.floor(view.y / th));
  const c1 = Math.min(grid.cols - 1, Math.floor((view.x + view.width) / tw));
  const r1 = Math.min(grid.rows - 1, Math.floor((view.y + view.height) / th));
  const color = alpha === 1 ? WHITE : packColor(1, 1, 1, alpha);
  const u = tw / tex.width;
  const v = th / tex.height;
  for (let row = r0; row <= r1; row++) {
    for (let col = c0; col <= c1; col++) {
      const t = grid.cells[row * grid.cols + col]!;
      if (t < 0) continue;
      const fx = t % perRow;
      const fy = (t - fx) / perRow;
      r.quad(tex, col * tw, row * th, tw, th, 0, 0, 0, fx * u, fy * v, (fx + 1) * u, (fy + 1) * v, color);
    }
  }
}

export function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // Required for WebGL when assets come from another origin (the editor's ps-asset:// scheme).
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Could not load image ${url}`));
    img.src = url;
  });
}

/** Load every sprite sheet a project uses into textures for a renderer. */
export async function loadProjectTextures(
  r: Renderer,
  objects: Iterable<ObjectFile>,
  assetUrl: (path: string) => string,
  into = new Map<string, Texture>(),
  tilesets: Iterable<TilesetFile> = [],
): Promise<Map<string, Texture>> {
  const paths = new Set<string>();
  for (const o of objects) if (o.kind === 'sprite' && !into.has(o.image)) paths.add(o.image);
  for (const t of tilesets) if (!into.has(t.image)) paths.add(t.image);
  await Promise.all(
    [...paths].map(async (path) => {
      into.set(path, r.createTexture(await loadImage(assetUrl(path))));
    }),
  );
  return into;
}
