import type { TerrainData, TileLayerData, TilesetFile } from './types.js';

/** A tile layer's cells, decoded: `cells[row * cols + col]` is a tile number, or -1 for empty. */
export interface TileGrid {
  cols: number;
  rows: number;
  cells: Int32Array;
}

export const EMPTY_TILE = -1;

/** Decode the row strings of a tile layer. Unknown tokens become empty cells. */
export function decodeTiles(rows: readonly string[]): TileGrid {
  const parsed = rows.map((r) => (r.trim() ? r.trim().split(/\s+/) : []));
  const cols = parsed.reduce((m, r) => Math.max(m, r.length), 0);
  const cells = new Int32Array(cols * parsed.length).fill(EMPTY_TILE);
  parsed.forEach((tokens, y) => {
    tokens.forEach((t, x) => {
      if (t === '.') return;
      const n = Number(t);
      if (Number.isInteger(n) && n >= 0) cells[y * cols + x] = n;
    });
  });
  return { cols, rows: parsed.length, cells };
}

/** Encode a grid back to row strings, dropping trailing empty cells and rows. */
export function encodeTiles(grid: TileGrid): string[] {
  const out: string[] = [];
  for (let y = 0; y < grid.rows; y++) {
    let end = grid.cols;
    while (end > 0 && grid.cells[y * grid.cols + end - 1] === EMPTY_TILE) end--;
    const tokens: string[] = [];
    for (let x = 0; x < end; x++) {
      const v = grid.cells[y * grid.cols + x]!;
      tokens.push(v === EMPTY_TILE ? '.' : String(v));
    }
    out.push(tokens.join(' '));
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}

export function tileAt(grid: TileGrid, col: number, row: number): number {
  if (col < 0 || row < 0 || col >= grid.cols || row >= grid.rows) return EMPTY_TILE;
  return grid.cells[row * grid.cols + col]!;
}

/** Set a cell, growing the grid if needed. Returns the (possibly new) grid. */
export function setTile(grid: TileGrid, col: number, row: number, tile: number): TileGrid {
  if (col < 0 || row < 0) return grid;
  if (col >= grid.cols || row >= grid.rows) {
    if (tile === EMPTY_TILE) return grid;
    const cols = Math.max(grid.cols, col + 1);
    const rows = Math.max(grid.rows, row + 1);
    const cells = new Int32Array(cols * rows).fill(EMPTY_TILE);
    for (let y = 0; y < grid.rows; y++) cells.set(grid.cells.subarray(y * grid.cols, (y + 1) * grid.cols), y * cols);
    grid = { cols, rows, cells };
  }
  grid.cells[row * grid.cols + col] = tile;
  return grid;
}

/** Which terrain (if any) a tile number belongs to. */
export function terrainOf(tileset: TilesetFile, tile: number): TerrainData | undefined {
  if (tile === EMPTY_TILE) return undefined;
  return tileset.terrains?.find((t) => t.tiles.includes(tile));
}

/** Neighbour mask for a cell: up 1, right 2, down 4, left 8, counting cells of the same terrain. */
export function terrainMask(grid: TileGrid, tileset: TilesetFile, terrain: TerrainData, col: number, row: number): number {
  const same = (c: number, r: number) => terrainOf(tileset, tileAt(grid, c, r))?.id === terrain.id;
  return (same(col, row - 1) ? 1 : 0) | (same(col + 1, row) ? 2 : 0) | (same(col, row + 1) ? 4 : 0) | (same(col - 1, row) ? 8 : 0);
}

/**
 * After cells changed: re-pick the tile of every terrain cell in and around
 * them, so edges and corners match their neighbours. Returns the grid.
 */
export function fixTerrain(grid: TileGrid, tileset: TilesetFile, changed: Iterable<[number, number]>): TileGrid {
  if (!tileset.terrains?.length) return grid;
  const todo = new Set<number>();
  for (const [c, r] of changed) {
    for (const [dc, dr] of [[0, 0], [0, -1], [1, 0], [0, 1], [-1, 0]] as const) {
      const cc = c + dc;
      const rr = r + dr;
      if (cc >= 0 && rr >= 0 && cc < grid.cols && rr < grid.rows) todo.add(rr * grid.cols + cc);
    }
  }
  // Decide every new tile from the grid as it stands, then write them all.
  const updates: [number, number][] = [];
  for (const i of todo) {
    const c = i % grid.cols;
    const r = (i - c) / grid.cols;
    const terrain = terrainOf(tileset, grid.cells[i]!);
    if (!terrain) continue;
    const want = terrain.tiles[terrainMask(grid, tileset, terrain, c, r)];
    if (want !== undefined && want !== grid.cells[i]) updates.push([i, want]);
  }
  for (const [i, t] of updates) grid.cells[i] = t;
  return grid;
}

/** A new, empty tile layer using a tileset. */
export function emptyTileLayer(tileset: string): TileLayerData {
  return { tileset, rows: [] };
}
