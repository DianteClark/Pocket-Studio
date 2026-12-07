import { decodeTiles, EMPTY_TILE, fixTerrain, setTile, tileAt, type TileGrid, type TileLayerData, type TilesetFile, type TileSolidity } from '@pocket-studio/format';
import type { Bounds } from './collision.js';

/**
 * A tile layer while the game runs: the grid (which events can change), its
 * tileset, and a quick lookup of which tile numbers are solid.
 */
export class TileMap {
  grid: TileGrid;
  /** Has the game changed any tile since the scene started (or the last live edit)? */
  changed = false;
  private solidity: (TileSolidity | undefined)[] = [];
  /** Any solid or one-way tile at all? Lets collision skip decorative layers. */
  hasSolid = false;

  constructor(
    public tileset: TilesetFile,
    data: TileLayerData,
  ) {
    this.grid = decodeTiles(data.rows);
    this.setTileset(tileset);
  }

  setTileset(tileset: TilesetFile) {
    this.tileset = tileset;
    this.solidity = [];
    for (const [k, v] of Object.entries(tileset.tiles ?? {})) if (v.solid) this.solidity[Number(k)] = v.solid;
    this.hasSolid = this.solidity.some(Boolean);
  }

  get tileWidth() {
    return this.tileset.tileWidth;
  }

  get tileHeight() {
    return this.tileset.tileHeight;
  }

  /** Tile number at a cell, or -1. */
  at(col: number, row: number): number {
    return tileAt(this.grid, col, row);
  }

  /** Tile number under a point in scene pixels, or -1. */
  atPoint(x: number, y: number): number {
    return this.at(Math.floor(x / this.tileWidth), Math.floor(y / this.tileHeight));
  }

  solidityOf(tile: number): TileSolidity | undefined {
    return tile === EMPTY_TILE ? undefined : this.solidity[tile];
  }

  /** Change one cell (tile -1 erases). Terrain tiles re-pick their edges, and so do their neighbours. */
  set(col: number, row: number, tile: number) {
    if (this.at(col, row) === tile) return;
    this.grid = setTile(this.grid, col, row, tile);
    this.grid = fixTerrain(this.grid, this.tileset, [[col, row]]);
    this.changed = true;
  }

  /**
   * First solid tile overlapping `b`, as bounds in scene pixels (a shared
   * object: copy it to keep it). One-way tiles count only when the mover's
   * bottom edge was at or above their top before the move (`fallingFrom`).
   */
  solidOverlapping(b: Bounds, fallingFrom: number | undefined, eps: number): Bounds | undefined {
    if (!this.hasSolid) return undefined;
    const tw = this.tileWidth;
    const th = this.tileHeight;
    const c0 = Math.max(0, Math.floor((b.left + eps) / tw));
    const c1 = Math.min(this.grid.cols - 1, Math.floor((b.right - eps) / tw));
    const r0 = Math.max(0, Math.floor((b.top + eps) / th));
    const r1 = Math.min(this.grid.rows - 1, Math.floor((b.bottom - eps) / th));
    const cells = this.grid.cells;
    const cols = this.grid.cols;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const s = this.solidity[cells[r * cols + c]!];
        if (!s) continue;
        if (s === 'oneWay' && (fallingFrom === undefined || fallingFrom > r * th + eps)) continue;
        HIT.left = c * tw;
        HIT.top = r * th;
        HIT.right = HIT.left + tw;
        HIT.bottom = HIT.top + th;
        return HIT;
      }
    }
    return undefined;
  }
}

const HIT: Bounds = { left: 0, top: 0, right: 0, bottom: 0 };
