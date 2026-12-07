import type { ObjectFile } from '@pocket-studio/format';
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

/** Unscaled size of an object type: one sprite frame, or the box. */
export function objectSize(type: ObjectFile): { width: number; height: number } {
  return type.kind === 'sprite'
    ? { width: type.frameWidth, height: type.frameHeight }
    : { width: type.width, height: type.height };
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
  textures: ReadonlyMap<string, Texture>,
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
) {
  const { width, height } = objectSize(type);
  const w = width * scaleX * (mirrored ? -1 : 1);
  const h = height * scaleY;
  if (type.kind === 'sprite') {
    const tex = textures.get(type.image);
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
): Promise<Map<string, Texture>> {
  const paths = new Set<string>();
  for (const o of objects) if (o.kind === 'sprite' && !into.has(o.image)) paths.add(o.image);
  await Promise.all(
    [...paths].map(async (path) => {
      into.set(path, r.createTexture(await loadImage(assetUrl(path))));
    }),
  );
  return into;
}
