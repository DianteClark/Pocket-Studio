import type { InstanceData, ObjectFile, SceneFile } from '@pocket-studio/format';

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Corners {
  /** Four corners, clockwise from the object's own top-left. */
  points: [number, number][];
}

const DEG = Math.PI / 180;

function size(type: ObjectFile) {
  return type.kind === 'sprite'
    ? { w: type.frameWidth, h: type.frameHeight }
    : { w: type.width, h: type.height };
}

/** The four corners of a placed instance, including scale and rotation. */
export function corners(inst: InstanceData, type: ObjectFile): [number, number][] {
  const { w: bw, h: bh } = size(type);
  const w = bw * Math.abs(inst.scaleX ?? 1);
  const h = bh * Math.abs(inst.scaleY ?? 1);
  const x0 = -type.originX * w;
  const y0 = -type.originY * h;
  const a = (inst.angle ?? 0) * DEG;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const pts: [number, number][] = [
    [x0, y0],
    [x0 + w, y0],
    [x0 + w, y0 + h],
    [x0, y0 + h],
  ];
  return pts.map(([x, y]) => [inst.x + x * c - y * s, inst.y + x * s + y * c]);
}

/** Axis-aligned box around the instance (covers rotation). */
export function bounds(inst: InstanceData, type: ObjectFile): Rect {
  const pts = corners(inst, type);
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
}

/** Is world point (px, py) inside the instance's (possibly rotated) rectangle? */
export function containsPoint(inst: InstanceData, type: ObjectFile, px: number, py: number): boolean {
  const { w: bw, h: bh } = size(type);
  const w = bw * Math.abs(inst.scaleX ?? 1);
  const h = bh * Math.abs(inst.scaleY ?? 1);
  const a = -(inst.angle ?? 0) * DEG;
  const dx = px - inst.x;
  const dy = py - inst.y;
  const lx = dx * Math.cos(a) - dy * Math.sin(a) + type.originX * w;
  const ly = dx * Math.sin(a) + dy * Math.cos(a) + type.originY * h;
  return lx >= 0 && lx <= w && ly >= 0 && ly <= h;
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function normaliseRect(x0: number, y0: number, x1: number, y1: number): Rect {
  return { left: Math.min(x0, x1), top: Math.min(y0, y1), right: Math.max(x0, x1), bottom: Math.max(y0, y1) };
}

/**
 * Topmost instance under a point: last layer first, last-drawn first.
 * `skipLayer` lets hidden or locked layers be ignored.
 */
export function hitTest(
  scene: SceneFile,
  objects: Record<string, ObjectFile>,
  x: number,
  y: number,
  skipLayer: (layerId: string) => boolean = () => false,
): InstanceData | undefined {
  for (let li = scene.layers.length - 1; li >= 0; li--) {
    const layer = scene.layers[li]!;
    if (skipLayer(layer.id)) continue;
    for (let i = layer.instances.length - 1; i >= 0; i--) {
      const inst = layer.instances[i]!;
      const type = objects[inst.object];
      if (type && containsPoint(inst, type, x, y)) return inst;
    }
  }
  return undefined;
}

/** Instances whose bounds overlap a rectangle. */
export function instancesInRect(
  scene: SceneFile,
  objects: Record<string, ObjectFile>,
  rect: Rect,
  skipLayer: (layerId: string) => boolean = () => false,
): InstanceData[] {
  const out: InstanceData[] = [];
  for (const layer of scene.layers) {
    if (skipLayer(layer.id)) continue;
    for (const inst of layer.instances) {
      const type = objects[inst.object];
      if (type && rectsIntersect(bounds(inst, type), rect)) out.push(inst);
    }
  }
  return out;
}

/**
 * Where to put an object so its top-left corner lands on the grid cell under
 * (x, y). Used for painting: tiles fill cells exactly whatever their origin.
 */
export function cellPlacement(type: ObjectFile, x: number, y: number, grid: number): { x: number; y: number } {
  const { w, h } = size(type);
  const cx = Math.floor(x / grid) * grid;
  const cy = Math.floor(y / grid) * grid;
  return { x: cx + type.originX * w, y: cy + type.originY * h };
}

/**
 * Snap a moved instance so its top-left corner sits on the grid, keeping it
 * where the user dragged it to within half a cell.
 */
export function snapInstance(inst: InstanceData, type: ObjectFile, grid: number): { x: number; y: number } {
  const b = bounds(inst, type);
  const dx = Math.round(b.left / grid) * grid - b.left;
  const dy = Math.round(b.top / grid) * grid - b.top;
  return { x: inst.x + dx, y: inst.y + dy };
}
