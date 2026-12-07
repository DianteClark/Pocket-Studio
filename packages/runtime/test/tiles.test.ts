import { describe, expect, it } from 'vitest';
import type { EventItem, ObjectFile, ProjectBundle, TilesetFile } from '@pocket-studio/format';
import { EventTracer, Input, PlatformerBehavior, Timeline, World } from '@pocket-studio/runtime';

const STEP = 1 / 60;

/** Tiles: 0 solid block, 1 one-way plank, 2 decoration, 10..25 a solid "Ground" terrain (10 + neighbour mask). */
const TILESET: TilesetFile = {
  id: 'ts',
  name: 'Tiles',
  image: 'art/tiles.png',
  tileWidth: 16,
  tileHeight: 16,
  tiles: {
    '0': { solid: 'solid' },
    '1': { solid: 'oneWay' },
    ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [String(10 + i), { solid: 'solid' as const }])),
  },
  terrains: [{ id: 'ground', name: 'Ground', tiles: Array.from({ length: 16 }, (_, i) => 10 + i) }],
};

const box = (id: string, behaviors: ObjectFile['behaviors']): ObjectFile =>
  ({ id, kind: 'box', name: id[0]!.toUpperCase() + id.slice(1), width: 16, height: 16, color: '#fff', originX: 0.5, originY: 1, behaviors }) as ObjectFile;

/**
 * A 20×12-tile level. `rows` are tile rows ("." empty). The player starts
 * standing at (x, y) with origin bottom-centre.
 */
function level(rows: string[], opts: { player?: { x: number; y: number }; move?: 'platformer' | 'eightDirection'; events?: EventItem[]; vars?: Record<string, number> } = {}) {
  const p = opts.player ?? { x: 40, y: 160 };
  const bundle: ProjectBundle = {
    project: { formatVersion: 4, name: 'T', resolution: { width: 320, height: 192 }, startScene: 's', pixelArt: true, backgroundColor: '#000', globals: {} },
    tilesets: { ts: structuredClone(TILESET) },
    objects: { player: { ...box('player', [{ type: opts.move ?? 'platformer', props: {} }]), ...(opts.vars ? { variables: opts.vars } : {}) } },
    events: { ev: { id: 'ev', name: 'E', events: opts.events ?? [] } },
    scenes: {
      s: {
        id: 's',
        name: 'S',
        width: 320,
        height: 192,
        backgroundColor: '#000',
        eventSheet: 'ev',
        layers: [
          { id: 'ground', name: 'Ground', parallaxX: 1, parallaxY: 1, visible: true, instances: [], tiles: { tileset: 'ts', rows } },
          { id: 'main', name: 'Main', parallaxX: 1, parallaxY: 1, visible: true, instances: [{ id: 'p', object: 'player', x: p.x, y: p.y }] },
        ],
      },
    },
  };
  const input = new Input();
  const world = new World(bundle, bundle.scenes.s!, input);
  const player = world.getInstance('p')!;
  const keys = new Set<string>();
  const step = (n = 1, held: string[] = []) => {
    for (let i = 0; i < n; i++) {
      for (const k of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Space', 'KeyX']) input.setKey(k, held.includes(k) || keys.has(k));
      input.update();
      world.step(STEP);
    }
  };
  const plat = () => player.behaviors.find((b) => b.type === 'platformer') as PlatformerBehavior;
  return { bundle, world, input, player, step, plat };
}

// 20 columns; floor of solid tiles on row 10 (y 160..176).
const FLOOR = '0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0';
const rows = (extra: Record<number, string> = {}) => Array.from({ length: 12 }, (_, r) => extra[r] ?? (r === 10 ? FLOOR : ''));

describe('tile collision', () => {
  it('a platformer stands on a floor of solid tiles', () => {
    const l = level(rows(), { player: { x: 40, y: 100 } });
    l.step(90);
    expect(l.player.y).toBe(160);
    expect(l.plat().onGround).toBe(true);
  });

  it('walls of tiles stop running; the player sits flush against them', () => {
    // A wall in column 6 (x 96..112), rows 8–9.
    const l = level(rows({ 8: '. . . . . . 0', 9: '. . . . . . 0' }));
    l.step(120, ['ArrowRight']);
    expect(l.player.right).toBeCloseTo(96, 6);
  });

  it('one-way tiles: jump up through them, land on top', () => {
    // Plank tiles in row 8 (top y = 128) over the player.
    const l = level(rows({ 8: '1 1 1 1 1 1' }));
    l.step(2);
    l.step(20, ['Space']); // jump: passes up through
    expect(l.player.y).toBeLessThan(128);
    l.step(80);
    expect(l.player.y).toBe(128); // landed on the planks
    expect(l.plat().onGround).toBe(true);
  });

  it('decorative tiles do not block', () => {
    const l = level(rows({ 9: '. . . . . . 2 2 2' }));
    l.step(120, ['ArrowRight']);
    expect(l.player.x).toBeGreaterThan(150);
  });

  it('8-direction movement is blocked by solid tiles', () => {
    const l = level(rows({ 9: '. . . . . . 0' }), { move: 'eightDirection', player: { x: 40, y: 160 } });
    l.step(120, ['ArrowRight']);
    expect(l.player.right).toBeCloseTo(96, 6);
  });
});

describe('tile events', () => {
  const ev = (id: string, conditions: object[], actions: object[]): EventItem =>
    ({ kind: 'event', id, conditions: conditions.map((c, i) => ({ id: `${id}-c${i}`, params: {}, ...c })), actions: actions.map((a, i) => ({ id: `${id}-a${i}`, params: {}, ...a })), children: [] }) as unknown as EventItem;

  it('Erase tile digs a hole the player falls through; Set tile with terrain fixes edges', () => {
    // A terrain strip on rows 10–11 under the player; X erases the two cells under them.
    const terrainRows = rows({ 10: Array(20).fill('25').join(' '), 11: Array(20).fill('25').join(' ') });
    const l = level(terrainRows, {
      events: [
        ev('dig', [{ type: 'input.pressed', params: { action: 'action' } }], [
          { type: 'tiles.erase', params: { x: 'Player.X', y: 'Player.Y + 8', layer: '' } },
          { type: 'tiles.erase', params: { x: 'Player.X', y: 'Player.Y + 24', layer: 'ground' } },
        ]),
      ],
    });
    l.step(5);
    expect(l.player.y).toBe(160);
    l.step(1, ['KeyX']);
    l.step(30);
    expect(l.player.y).toBeGreaterThan(176); // fell through the hole
    const map = l.world.tileLayer()!.tiles!;
    // Neighbours of the hole re-picked their tiles: left of it has nothing to its right now.
    const col = Math.floor(40 / 16);
    expect(map.at(col, 10)).toBe(-1);
    expect(map.at(col - 1, 10)).toBe(10 + 4 + 8); // down + left (no up, no right)
    expect(map.at(col + 1, 10)).toBe(10 + 2 + 4); // right + down
    // Fill it back with Set tile: edges heal.
    map.set(col, 10, 10);
    map.set(col, 11, 10);
    expect(map.at(col - 1, 10)).toBe(10 + 2 + 4 + 8);
    expect(map.at(col, 10)).toBe(10 + 2 + 4 + 8);
  });

  it('Tile at position compares, and explains itself for the debugger', () => {
    const l = level(rows(), {
      events: [ev('look', [{ type: 'tiles.compareAt', params: { x: 'Player.X', y: 'Player.Y + 1', layer: '', comparison: '=', tile: 0 } }], [{ type: 'object.setVar', object: 'player', params: { variable: 'OnTile', value: 1 } }])],
      vars: { OnTile: 0 },
    });
    l.world.tracer = new EventTracer();
    l.step(3);
    expect(l.player.variables.get('OnTile')).toBe(1);
    const check = l.world.tracer.at(l.world.tick - 1)!.conditions.find((c) => c.conditionId === 'look-c0')!;
    expect(check.detail).toBe('Tile at (40, 161) is 0, needs = 0');
  });

  it('reports a tile layer that is not in the scene', () => {
    const l = level(rows(), { events: [ev('bad', [], [{ type: 'tiles.erase', params: { x: 0, y: 0, layer: 'main' } }])] });
    expect(l.world.eventProblems.map((p) => p.message)).toEqual(['Tile layer: choose a tile layer of this scene']);
  });
});

describe('tiles with rewind and live editing', () => {
  it('rewind restores tiles the game changed', () => {
    const l = level(rows());
    const tl = new Timeline();
    const run = (n: number) => {
      for (let i = 0; i < n; i++) {
        l.input.update();
        tl.record(l.world, l.input.current);
        if (l.world.tick === 40) l.world.tileLayer()!.tiles!.set(5, 10, -1);
        l.world.step(STEP);
      }
    };
    run(30);
    expect(l.world.tileLayer()!.tiles!.at(5, 10)).toBe(0);
    run(30);
    expect(l.world.tileLayer()!.tiles!.at(5, 10)).toBe(-1);
    tl.seek(l.world, l.input, 30, () => l.world.step(STEP));
    expect(l.world.tileLayer()!.tiles!.at(5, 10)).toBe(0);
  });

  it('live edits apply edited cells but keep cells the game changed', () => {
    const l = level(rows());
    l.step(2);
    l.world.tileLayer()!.tiles!.set(3, 10, -1); // the game dug a hole
    const next = structuredClone(l.world.bundle);
    const layer = next.scenes.s!.layers[0]!;
    layer.tiles!.rows[9] = '. . . . . . . . 0'; // the editor adds a block elsewhere
    l.world.hotReload(next);
    const map = l.world.tileLayer()!.tiles!;
    expect(map.at(8, 9)).toBe(0);
    expect(map.at(3, 10)).toBe(-1);
  });

  it('live edits to the tileset (making a tile solid) apply straight away', () => {
    const l = level(rows({ 9: '. . . . . . 2' }));
    const next = structuredClone(l.world.bundle);
    next.tilesets.ts!.tiles!['2'] = { solid: 'solid' };
    l.world.hotReload(next);
    l.step(120, ['ArrowRight']);
    expect(l.player.right).toBeCloseTo(96, 6);
  });
});
