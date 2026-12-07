import { describe, expect, it } from 'vitest';
import { decodeTiles, encodeTiles, type TilesetFile } from '@pocket-studio/format';
import { floodCells, lineCells, paintCells, pickBrush, rectCells } from '../src/renderer/editor/tiles-model.js';

// Terrain "ground": tile = 100 + neighbour mask (up 1, right 2, down 4, left 8). Tile 5: a plain tile.
const TS: TilesetFile = {
  id: 'ts',
  name: 'T',
  image: 'x.png',
  tileWidth: 16,
  tileHeight: 16,
  terrains: [{ id: 'ground', name: 'Ground', tiles: Array.from({ length: 16 }, (_, i) => 100 + i) }],
};
const B = { cols: 10, rows: 6 };

describe('tile painting', () => {
  it('a terrain rectangle gets edges and corners from its neighbours', () => {
    const { grid, changed } = paintCells(decodeTiles([]), TS, rectCells(1, 1, 3, 2), { kind: 'terrain', terrain: 'ground' }, B);
    expect(changed).toBe(true);
    expect(encodeTiles(grid)).toEqual(['', '. 106 114 112', '. 103 111 109']);
  });

  it('painting the same terrain again changes nothing; a plain tile breaks the edge', () => {
    let { grid } = paintCells(decodeTiles([]), TS, rectCells(0, 0, 2, 0), { kind: 'terrain', terrain: 'ground' }, B);
    expect(paintCells(grid, TS, [[1, 0]], { kind: 'terrain', terrain: 'ground' }, B).changed).toBe(false);
    ({ grid } = paintCells(grid, TS, [[1, 0]], { kind: 'tile', tile: 5 }, B));
    expect(encodeTiles(grid)).toEqual(['100 5 100']); // the ends no longer have ground beside them
  });

  it('erasing fixes the terrain around the hole, and stays inside the scene', () => {
    let { grid } = paintCells(decodeTiles([]), TS, rectCells(0, 0, 2, 2), { kind: 'terrain', terrain: 'ground' }, B);
    ({ grid } = paintCells(grid, TS, [[1, 1], [50, 50]], { kind: 'erase' }, B));
    expect(encodeTiles(grid)).toEqual(['106 110 112', '105 . 105', '103 110 109']);
    expect(grid.cols).toBe(3); // the out-of-scene cell didn't grow the grid
  });

  it('fill covers the connected area (a whole terrain counts as one), within the scene', () => {
    const { grid } = paintCells(decodeTiles([]), TS, rectCells(0, 2, 3, 3), { kind: 'terrain', terrain: 'ground' }, B);
    expect(floodCells(grid, TS, 1, 3, B)).toHaveLength(8); // all the ground, whatever edge tile
    expect(floodCells(grid, TS, 0, 0, B)).toHaveLength(10 * 6 - 8); // the empty sky around it, inside the scene
    expect(floodCells(grid, TS, 20, 0, B)).toEqual([]);
  });

  it('the eyedropper picks up terrains as terrains', () => {
    const { grid } = paintCells(decodeTiles(['. . 5']), TS, [[0, 0]], { kind: 'terrain', terrain: 'ground' }, B);
    expect(pickBrush(grid, TS, 0, 0)).toEqual({ kind: 'terrain', terrain: 'ground' });
    expect(pickBrush(grid, TS, 2, 0)).toEqual({ kind: 'tile', tile: 5 });
    expect(pickBrush(grid, TS, 1, 0)).toEqual({ kind: 'erase' });
  });

  it('fast strokes are joined up cell by cell', () => {
    expect(lineCells(0, 0, 3, 1)).toEqual([[0, 0], [1, 0], [2, 1], [3, 1]]);
  });
});
