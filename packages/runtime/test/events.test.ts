import { describe, expect, it } from 'vitest';
import type { EventItem, ObjectFile, ProjectBundle } from '@pocket-studio/format';
import { compileExpr, ExprError, Input, World, exprEnv, CONDITIONS, ACTIONS, type Value } from '@pocket-studio/runtime';

const STEP = 1 / 60;
const box = (id: string, name: string, extra: Partial<ObjectFile> = {}): ObjectFile =>
  ({ id, kind: 'box', name, width: 10, height: 10, color: '#fff', originX: 0, originY: 0, behaviors: [], ...extra }) as ObjectFile;

/** Build a tiny project whose single scene runs the given events. */
function project(events: EventItem[], opts: { globals?: Record<string, number | string>; instances?: { id: string; object: string; x: number; y: number }[] } = {}) {
  const bundle: ProjectBundle = {
    tilesets: {},
    project: { formatVersion: 3, name: 'T', resolution: { width: 320, height: 180 }, startScene: 's', pixelArt: true, backgroundColor: '#000', globals: opts.globals ?? { Score: 0 } },
    objects: {
      hero: box('hero', 'Hero', { variables: { Health: 3 } }),
      coin: box('coin', 'Coin'),
      label: { id: 'label', kind: 'text', name: 'Label', text: 'start', width: 100, height: 10, fontSize: 8, color: '#fff', align: 'left', originX: 0, originY: 0, behaviors: [] },
    },
    scenes: {
      s: {
        id: 's', name: 'S', width: 320, height: 180, backgroundColor: '#000', eventSheet: 'ev',
        layers: [{ id: 'l', name: 'L', parallaxX: 1, parallaxY: 1, visible: true, instances: opts.instances ?? [
          { id: 'h', object: 'hero', x: 0, y: 0 },
          { id: 'c1', object: 'coin', x: 30, y: 0 },
          { id: 'c2', object: 'coin', x: 60, y: 0 },
          { id: 't', object: 'label', x: 0, y: 100 },
        ] }],
      },
    },
    events: { ev: { id: 'ev', name: 'Events', events } },
  };
  const input = new Input();
  const world = new World(bundle, bundle.scenes.s!, input);
  const step = (n = 1) => { for (let i = 0; i < n; i++) { input.update(); world.step(STEP); } };
  return { bundle, world, input, step };
}

let uid = 0;
const id = () => `x${++uid}`;
const ev = (conditions: unknown[], actions: unknown[], children: EventItem[] = []): EventItem =>
  ({ kind: 'event', id: id(), conditions: conditions.map((c) => ({ id: id(), params: {}, ...(c as object) })), actions: actions.map((a) => ({ id: id(), params: {}, ...(a as object) })), children }) as EventItem;

describe('tile events in a scene without tile layers', () => {
  // Full tile behaviour (digging, terrain, rewind) is covered in tiles.test.ts.
  it('Tile at position reads -1 (empty), and Set / Erase tile do nothing', () => {
    const p = project([
      ev(
        [{ type: 'tiles.compareAt', params: { x: 5, y: 5, layer: '', comparison: '=', tile: -1 } }],
        [
          { type: 'tiles.set', params: { tile: 3, x: 5, y: 5, layer: '' } },
          { type: 'tiles.erase', params: { x: 5, y: 5, layer: '' } },
          { type: 'system.addGlobal', params: { variable: 'Score', value: 1 } },
        ],
      ),
    ]);
    p.step(2);
    expect(p.world.eventProblems).toEqual([]);
    expect(p.world.globals.get('Score')).toBe(2);
  });
});

describe('expressions', () => {
  const b = project([]).bundle;
  const env = exprEnv(b, b.objects.hero);
  const world = project([]).world;
  const run = (src: string): Value => compileExpr(src, env)({ world, globals: new Map<string, string | number>([['Score', 7], ['Name', 'Ada']]), self: world.getInstance('h')!, picked: (o) => world.instancesOf(o) });

  it('does arithmetic with precedence and parentheses', () => {
    expect(run('1 + 2 * 3')).toBe(7);
    expect(run('(1 + 2) * 3')).toBe(9);
    expect(run('10 % 4 - -1')).toBe(3);
    expect(run('7 / 0')).toBe(0); // never Infinity or NaN
  });
  it('joins text with +, and prints numbers nicely', () => {
    expect(run('"Coins: " + Score')).toBe('Coins: 7');
    expect(run('"x" + 0.1 + 0.2')).toBe('x0.10.2');
    expect(run('"" + (0.1 + 0.2)')).toBe('0.3');
    expect(run('pad(Score, 3)')).toBe('007');
  });
  it('reads globals, system values, objects and Self', () => {
    expect(run('Score * 2')).toBe(14);
    expect(run('SceneWidth')).toBe(320);
    expect(run('Coin.Count')).toBe(2);
    expect(run('Coin.X')).toBe(30); // first coin
    expect(run('Self.Health + 1')).toBe(4);
    expect(run('Label.Text')).toBe('start');
  });
  it('compares, combines and chooses', () => {
    expect(run('Score > 5 and Score < 10')).toBe(1);
    expect(run('Score = 7 ? "yes" : "no"')).toBe('yes');
    expect(run('not (Score > 100)')).toBe(1);
    expect(run('max(3, Score, 5)')).toBe(7);
    expect(run('distance(0, 0, 3, 4)')).toBe(5);
  });
  it('explains mistakes in plain words, with a position', () => {
    const err = (src: string) => {
      try {
        compileExpr(src, env);
      } catch (e) {
        return (e as ExprError).message;
      }
      return 'no error';
    };
    expect(err('Scroe + 1')).toMatch(/Unknown name "Scroe"/);
    expect(err('Coin')).toMatch(/"Coin" is an object: use Coin\.X/);
    expect(err('Coin.Speed')).toMatch(/Coin has no "Speed"\. Try X, Y/);
    expect(err('random()')).toMatch(/random\(max\) or random\(min, max\)/);
    expect(err('"unclosed')).toMatch(/closing quote/);
    expect(err('1 +')).toMatch(/ends too early/);
    expect(err('')).toMatch(/Enter a value/);
  });
});

describe('event sheets', () => {
  it('collecting coins: collision trigger picks the coin, adds to score, updates text', () => {
    const p = project([
      ev([{ type: 'system.onStart' }], [{ type: 'text.setText', object: 'label', params: { text: '"Coins: " + Score' } }]),
      ev(
        [{ type: 'object.onCollision', object: 'hero', params: { other: 'coin' } }],
        [
          { type: 'object.destroy', object: 'coin' },
          { type: 'system.addGlobal', params: { variable: 'Score', value: 1 } },
          { type: 'text.setText', object: 'label', params: { text: '"Coins: " + Score' } },
        ],
      ),
    ]);
    expect(p.world.eventProblems).toEqual([]);
    p.step();
    expect(p.world.getInstance('t')!.text).toBe('Coins: 0');
    p.world.getInstance('h')!.x = 25; // touch coin 1 only
    p.step();
    expect(p.world.globals.get('Score')).toBe(1);
    expect(p.world.getInstance('c1')).toBeUndefined();
    expect(p.world.getInstance('c2')).toBeDefined(); // only the touched coin is destroyed
    expect(p.world.getInstance('t')!.text).toBe('Coins: 1');
    p.step(5);
    expect(p.world.globals.get('Score')).toBe(1); // a trigger fires once, not every tick
  });

  it('on collision fires again only after the objects separate', () => {
    const p = project([ev([{ type: 'object.onCollision', object: 'hero', params: { other: 'coin' } }], [{ type: 'system.addGlobal', params: { variable: 'Score', value: 1 } }])]);
    const h = p.world.getInstance('h')!;
    h.x = 25;
    p.step(3);
    h.x = -50;
    p.step();
    h.x = 25;
    p.step();
    expect(p.world.globals.get('Score')).toBe(2);
  });

  it('conditions narrow the picked objects; sub-events inherit the picks', () => {
    const p = project([
      ev(
        [{ type: 'object.compareProperty', object: 'coin', params: { property: 'X', comparison: '>', value: 40 } }],
        [{ type: 'object.setVar', object: 'hero', params: { variable: 'Health', value: 'Coin.X' } }],
        [ev([{ type: 'system.everyTick' }], [{ type: 'object.moveBy', object: 'coin', params: { dx: 0, dy: 5 } }])],
      ),
    ]);
    p.step();
    expect(p.world.getInstance('c1')!.y).toBe(0); // not picked (x 30)
    expect(p.world.getInstance('c2')!.y).toBe(5); // picked (x 60)
    expect(p.world.getInstance('h')!.variables.get('Health')).toBe(60); // Coin.X = first picked coin
  });

  it('inverted conditions pick the opposite', () => {
    const p = project([ev([{ type: 'object.compareProperty', object: 'coin', params: { property: 'X', comparison: '>', value: 40 }, negated: true }], [{ type: 'object.destroy', object: 'coin' }])]);
    p.step();
    expect(p.world.getInstance('c1')).toBeUndefined();
    expect(p.world.getInstance('c2')).toBeDefined();
  });

  it('every X seconds fires on schedule', () => {
    const p = project([ev([{ type: 'system.every', params: { seconds: 0.5 } }], [{ type: 'system.addGlobal', params: { variable: 'Score', value: 1 } }])]);
    p.step(60); // 1 second: fires at 0 and 0.5
    expect(p.world.globals.get('Score')).toBe(2);
  });

  it('input conditions use controls, not keys', () => {
    const p = project([ev([{ type: 'input.pressed', params: { action: 'jump' } }], [{ type: 'system.addGlobal', params: { variable: 'Score', value: 1 } }])]);
    p.input.setKey('Space', true);
    p.step(10);
    expect(p.world.globals.get('Score')).toBe(1);
  });

  it('create picks the new object for the following actions', () => {
    const p = project([ev([{ type: 'system.onStart' }], [
      { type: 'system.create', params: { object: 'coin', x: 200, y: 50 } },
      { type: 'object.moveBy', object: 'coin', params: { dx: 1, dy: 0 } },
    ])]);
    p.step();
    const coins = p.world.instancesOf('coin').map((c) => c.x).sort((a, b) => a - b);
    expect(coins).toEqual([30, 60, 201]);
  });

  it('restart and scene changes are requested for the game to carry out', () => {
    const p = project([ev([{ type: 'system.compareGlobal', params: { variable: 'Score', comparison: '>=', value: 3 } }], [{ type: 'system.restartScene' }])], { globals: { Score: 3 } });
    p.step();
    expect(p.world.pendingScene).toEqual({ scene: null });
  });

  it('disabled events and groups do not run, but keep their numbers', () => {
    const p = project([
      { kind: 'group', id: 'g', name: 'Off', disabled: true, children: [ev([{ type: 'system.everyTick' }], [{ type: 'system.addGlobal', params: { variable: 'Score', value: 100 } }])] },
      { ...ev([{ type: 'system.everyTick' }], [{ type: 'system.addGlobal', params: { variable: 'Score', value: 10 } }]), disabled: true } as EventItem,
      { kind: 'comment', id: 'n', text: 'notes' },
      ev([{ type: 'system.everyTick' }], [{ type: 'system.addGlobal', params: { variable: 'Nope', value: 1 } }]),
    ]);
    p.step();
    expect(p.world.globals.get('Score')).toBe(0);
    expect(p.world.eventProblems).toEqual([expect.objectContaining({ eventNumber: 3, message: expect.stringMatching(/no global variable called "Nope"/) })]);
  });

  it('reports every broken condition and action, and skips just those events', () => {
    const p = project([
      ev([{ type: 'system.everyTick' }], [{ type: 'system.addGlobal', params: { variable: 'Score', value: 'Scroe + 1' } }]),
      ev([{ type: 'made.up' }], []),
      ev([{ type: 'text.setText', object: 'hero', params: {} }], []),
      ev([{ type: 'object.destroy' }], [{ type: 'object.destroy' }]),
      ev([{ type: 'system.everyTick' }], [{ type: 'system.addGlobal', params: { variable: 'Score', value: 1 } }]),
    ]);
    const msgs = p.world.eventProblems.map((x) => `${x.eventNumber}: ${x.message}`);
    expect(msgs).toEqual([
      expect.stringMatching(/^1: Amount: Unknown name "Scroe"/),
      expect.stringMatching(/^2: Unknown condition "made.up"/),
      expect.stringMatching(/^3: Unknown condition "text.setText"/),
      expect.stringMatching(/^4: Unknown condition "object.destroy"/),
      expect.stringMatching(/^4: This needs an object/),
    ]);
    p.step(3);
    expect(p.world.globals.get('Score')).toBe(3); // the healthy event still runs
  });

  it('catalog entries are complete and uniquely named', () => {
    const ids = new Set<string>();
    for (const d of [...CONDITIONS, ...ACTIONS]) {
      expect(ids.has(d.type)).toBe(false);
      ids.add(d.type);
      expect(d.name && d.description && d.display).toBeTruthy();
      for (const p of d.params) expect(d.display.includes(`{${p.id}}`) || p.type === 'layer').toBe(true);
    }
  });

  it('events are deterministic', () => {
    const make = () => {
      const p = project([ev([{ type: 'system.every', params: { seconds: 0.1 } }], [{ type: 'system.create', params: { object: 'coin', x: 'random(300)', y: 'random(170)' } }])]);
      p.step(120);
      return p.world.snapshot();
    };
    expect(make()).toBe(make());
  });
});
