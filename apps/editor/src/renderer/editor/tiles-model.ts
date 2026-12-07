import { decodeTiles, EMPTY_TILE, fixTerrain, setTile, tileAt, type LayerData, type TileGrid, type TilesetFile } from '@pocket-studio/format';

/** What the tile brush puts down: one tile, a terrain (auto-tiled), or nothing (erase). */
export type TileBrush = { kind: 'tile'; tile: number } | { kind: 'terrain'; terrain: string } | { kind: 'erase' };

export type TileMode = 'brush' | 'rect' | 'fill';

/** Decoded grids, cached by the rows array they came from (edits and undo make new arrays). */
const cache = new WeakMap<readonly string[], TileGrid>();
export function gridOf(layer: LayerData): TileGrid | null {
  if (!layer.tiles) return null;
  let g = cache.get(layer.tiles.rows);
  if (!g) {
    g = decodeTiles(layer.tiles.rows);
    cache.set(layer.tiles.rows, g);
  }
  return g;
}

/** The tile a brush writes into a cell before terrain fix-up. */
function brushTile(tileset: TilesetFile, brush: TileBrush): number {
  if (brush.kind === 'erase') return EMPTY_TILE;
  if (brush.kind === 'tile') return brush.tile;
  const t = tileset.terrains?.find((x) => x.id === brush.terrain);
  // Any tile of the terrain will do: fixTerrain picks the right one from its neighbours.
  return t ? t.tiles[15]! : EMPTY_TILE;
}

/**
 * Paint cells with a brush. Cells outside `bounds` (the scene, in cells) are
 * skipped. Terrain edges around the changed cells are fixed up. Returns the
 * new grid and whether anything changed.
 */
export function paintCells(
  grid: TileGrid,
  tileset: TilesetFile,
  cells: Iterable<[number, number]>,
  brush: TileBrush,
  bounds: { cols: number; rows: number },
): { grid: TileGrid; changed: boolean } {
  const tile = brushTile(tileset, brush);
  const touched: [number, number][] = [];
  for (const [c, r] of cells) {
    if (c < 0 || r < 0 || c >= bounds.cols || r >= bounds.rows) continue;
    const before = tileAt(grid, c, r);
    // A terrain brush over the same terrain changes nothing (don't reset edges).
    if (brush.kind === 'terrain' && before !== EMPTY_TILE && tileset.terrains?.find((t) => t.id === brush.terrain)?.tiles.includes(before)) continue;
    if (before === tile) continue;
    grid = setTile(grid, c, r, tile);
    touched.push([c, r]);
  }
  if (!touched.length) return { grid, changed: false };
  return { grid: fixTerrain(grid, tileset, touched), changed: true };
}

/** Every cell of the rectangle between two cells (inclusive). */
export function rectCells(c0: number, r0: number, c1: number, r1: number): [number, number][] {
  const out: [number, number][] = [];
  for (let r = Math.min(r0, r1); r <= Math.max(r0, r1); r++) for (let c = Math.min(c0, c1); c <= Math.max(c0, c1); c++) out.push([c, r]);
  return out;
}

/**
 * Cells connected to (col, row) that hold the same tile (4-way), within
 * bounds. Filling an empty area is limited to the scene. Terrain cells count
 * as the same tile when they're the same terrain, so a fill over a grass
 * field replaces the whole field.
 */
export function floodCells(grid: TileGrid, tileset: TilesetFile, col: number, row: number, bounds: { cols: number; rows: number }): [number, number][] {
  if (col < 0 || row < 0 || col >= bounds.cols || row >= bounds.rows) return [];
  const start = tileAt(grid, col, row);
  const terrain = start === EMPTY_TILE ? undefined : tileset.terrains?.find((t) => t.tiles.includes(start));
  const same = (t: number) => (terrain ? terrain.tiles.includes(t) : t === start);
  const seen = new Uint8Array(bounds.cols * bounds.rows);
  const out: [number, number][] = [];
  const stack: [number, number][] = [[col, row]];
  while (stack.length) {
    const [c, r] = stack.pop()!;
    if (c < 0 || r < 0 || c >= bounds.cols || r >= bounds.rows) continue;
    const i = r * bounds.cols + c;
    if (seen[i] || !same(tileAt(grid, c, r))) continue;
    seen[i] = 1;
    out.push([c, r]);
    stack.push([c + 1, r], [c - 1, r], [c, r + 1], [c, r - 1]);
  }
  return out;
}

/** The brush that would recreate the cell's tile (eyedropper): its terrain if it has one. */
export function pickBrush(grid: TileGrid, tileset: TilesetFile, col: number, row: number): TileBrush {
  const t = tileAt(grid, col, row);
  if (t === EMPTY_TILE) return { kind: 'erase' };
  const terrain = tileset.terrains?.find((x) => x.tiles.includes(t));
  return terrain ? { kind: 'terrain', terrain: terrain.id } : { kind: 'tile', tile: t };
}

/** Cells along a line between two cells (for fast strokes). */
export function lineCells(c0: number, r0: number, c1: number, r1: number): [number, number][] {
  const out: [number, number][] = [];
  const n = Math.max(Math.abs(c1 - c0), Math.abs(r1 - r0), 1);
  for (let i = 0; i <= n; i++) out.push([Math.round(c0 + ((c1 - c0) * i) / n), Math.round(r0 + ((r1 - r0) * i) / n)]);
  return out;
}
