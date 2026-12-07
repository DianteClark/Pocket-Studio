import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadProject, type InstanceData, type ObjectFile, type ProjectBundle } from '@pocket-studio/format';
import { NodeFileSource } from '@pocket-studio/format/node';
import { Input, PlatformerBehavior, World, type Instance } from '@pocket-studio/runtime';

const STEP = 1 / 60;

const box = (id: string, w: number, h: number, behaviors: ObjectFile['behaviors'], ox = 0, oy = 0): ObjectFile => ({
  id,
  kind: 'box',
  name: id,
  width: w,
  height: h,
  color: '#ffffff',
  originX: ox,
  originY: oy,
  behaviors,
});

/** A tiny test level: 16×16 player (origin bottom-centre) plus whatever blocks you place. */
function level(blocks: InstanceData[], opts: { player?: { x: number; y: number }; follow?: boolean } = {}) {
  const player = opts.player ?? { x: 100, y: 200 };
  const bundle: ProjectBundle = {
    tilesets: {},
    project: {
      formatVersion: 1,
      name: 'T',
      resolution: { width: 320, height: 180 },
      startScene: 's',
      pixelArt: true,
      backgroundColor: '#000',
      globals: {},
    },
    events: {},
    objects: {
      player: box(
        'player',
        16,
        16,
        [
          { type: 'platformer', props: {} },
          ...(opts.follow ? [{ type: 'cameraFollow', props: { smoothing: 0, offsetX: 0, offsetY: 0 } }] : []),
        ],
        0.5,
        1,
      ),
      block: box('block', 16, 16, [{ type: 'solid', props: { oneWay: false } }]),
      plank: box('plank', 16, 8, [{ type: 'solid', props: { oneWay: true } }]),
      floor: box('floor', 2000, 16, [{ type: 'solid', props: {} }]),
    },
    scenes: {
      s: {
        id: 's',
        name: 'S',
        width: 2000,
        height: 400,
        backgroundColor: '#000',
        layers: [
          {
            id: 'l',
            name: 'L',
            parallaxX: 1,
            parallaxY: 1,
            visible: true,
            instances: [{ id: 'floor', object: 'floor', x: 0, y: 200 }, ...blocks, { id: 'p', object: 'player', ...player }],
          },
        ],
      },
    },
  };
  const input = new Input();
  const world = new World(bundle, bundle.scenes.s!, input);
  const p = world.getInstance('p')!;
  const beh = p.behaviors.find((b) => b.type === 'platformer') as PlatformerBehavior;
  const run = (ticks: number, keys: string[] = []) => {
    for (const k of ['ArrowLeft', 'ArrowRight', 'Space']) input.setKey(k, keys.includes(k));
    for (let i = 0; i < ticks; i++) {
      input.update();
      world.step(STEP);
    }
  };
  return { world, p, beh, run, input };
}

/** Hold jump and record the highest point reached. */
function jumpPeak(l: ReturnType<typeof level>, holdTicks: number): number {
  const startY = l.p.y;
  let peak = 0;
  for (let i = 0; i < 180; i++) {
    l.run(1, i < holdTicks ? ['Space'] : []);
    peak = Math.max(peak, startY - l.p.y);
  }
  return peak;
}

describe('platformer', () => {
  it('falls with gravity and lands flush on the floor', () => {
    const l = level([], { player: { x: 100, y: 100 } });
    l.run(120);
    expect(l.p.bottom).toBeCloseTo(200, 6);
    expect(l.beh.onGround).toBe(true);
    expect(l.beh.vy).toBe(0);
  });

  it('runs along the floor without snagging, up to max speed', () => {
    const l = level([]);
    l.run(5);
    const x0 = l.p.x;
    l.run(120, ['ArrowRight']);
    expect(l.beh.vx).toBeCloseTo(l.beh.maxSpeed, 6);
    expect(l.p.x - x0).toBeGreaterThan(l.beh.maxSpeed * 1.5);
    expect(l.p.bottom).toBeCloseTo(200, 6);
  });

  it('stops flush against a wall', () => {
    const l = level([{ id: 'w', object: 'block', x: 160, y: 184 }]);
    l.run(120, ['ArrowRight']);
    expect(l.p.right).toBeCloseTo(160, 6);
    expect(l.beh.vx).toBe(0);
  });

  it('a full jump peaks at v²/2g (~50 px with defaults)', () => {
    const l = level([]);
    l.run(5);
    const expected = l.beh.jumpStrength ** 2 / (2 * l.beh.gravity);
    const peak = jumpPeak(l, 60);
    expect(Math.abs(peak - expected)).toBeLessThan(3);
    expect(l.beh.onGround).toBe(true);
  });

  it('a tapped jump is much lower than a held one', () => {
    const tapped = jumpPeak((() => { const l = level([]); l.run(5); return l; })(), 2);
    const held = jumpPeak((() => { const l = level([]); l.run(5); return l; })(), 60);
    expect(tapped).toBeLessThan(held * 0.5);
    expect(tapped).toBeGreaterThan(5);
  });

  it('coyote time: can still jump a few frames after running off a ledge', () => {
    // A floating ledge high above the floor, so there's a long fall after walking off.
    const make = () => level(
      [{ id: 'ledge', object: 'block', x: 84, y: 100 }],
      { player: { x: 92, y: 100 } },
    );
    // Walk right until we've left the ledge, then wait `late` ticks and press jump.
    const tryJump = (late: number) => {
      const l = make();
      l.run(3);
      let left = 0;
      while (l.beh.onGround && left++ < 120) l.run(1, ['ArrowRight']);
      l.run(late);
      const y = l.p.y;
      l.run(1, ['Space']);
      l.run(2, ['Space']);
      return l.p.y < y; // moved up → the jump happened
    };
    expect(tryJump(2)).toBe(true); // within 0.1 s
    expect(tryJump(12)).toBe(false); // 0.2 s: too late
  });

  it('jump buffering: pressing jump just before landing still jumps', () => {
    const l = level([], { player: { x: 100, y: 150 } });
    // Fall until just above the floor, press jump, keep holding.
    while (l.p.bottom < 196) l.run(1);
    l.run(1, ['Space']);
    l.run(10, ['Space']);
    expect(l.p.bottom).toBeLessThan(195);
    expect(l.beh.vy).toBeLessThan(0);
  });

  it('bumps its head on a ceiling and falls back down', () => {
    const l = level([{ id: 'c', object: 'block', x: 92, y: 160 }]);
    l.run(5);
    l.run(20, ['Space']);
    expect(l.p.top).toBeGreaterThanOrEqual(176 - 1e-6);
    l.run(60);
    expect(l.p.bottom).toBeCloseTo(200, 6);
  });

  it('one-way platforms: jump up through, then land on top', () => {
    const planks = [0, 1, 2, 3].map((i) => ({ id: `k${i}`, object: 'plank', x: 72 + i * 16, y: 170 }));
    const l = level(planks);
    l.run(5);
    l.run(25, ['Space']); // rise through the planks
    expect(l.p.bottom).toBeLessThan(170);
    l.run(90);
    expect(l.p.bottom).toBeCloseTo(170, 6);
    expect(l.beh.onGround).toBe(true);
  });

  it('one-way platforms never block sideways movement', () => {
    const l = level([{ id: 'k', object: 'plank', x: 120, y: 190 }]);
    l.run(5);
    l.run(60, ['ArrowRight']);
    expect(l.p.x).toBeGreaterThan(140);
  });

  it('fast falls cannot tunnel through thin platforms', () => {
    const l = level([{ id: 'k', object: 'plank', x: 92, y: 100 }], { player: { x: 100, y: 0 } });
    l.beh.vy = 2000; // absurd speed, still capped and sub-stepped
    l.run(60);
    expect(l.p.bottom).toBeCloseTo(100, 6);
  });

  it('switches mirroring with direction', () => {
    const l = level([]);
    l.run(5, ['ArrowLeft']);
    expect(l.p.mirrored).toBe(true);
    l.run(5, ['ArrowRight']);
    expect(l.p.mirrored).toBe(false);
  });
});

describe('camera', () => {
  it('starts centred on the followed object and stays inside the scene', () => {
    const l = level([], { player: { x: 30, y: 200 }, follow: true });
    expect(l.world.camera.x).toBe(0); // clamped at the left edge
    l.run(600, ['ArrowRight']);
    const p: Instance = l.p;
    expect(l.world.camera.x).toBeCloseTo(p.x - 160, 0);
    l.run(2000, ['ArrowRight']);
    expect(l.world.camera.x).toBe(2000 - 320); // clamped at the right edge
  });
});

describe('platformer starter project', () => {
  it('loads, and the hero lands and can run the whole level', async () => {
    const dir = fileURLToPath(new URL('../../../examples/platformer', import.meta.url));
    const { bundle } = await loadProject(new NodeFileSource(dir));
    const input = new Input();
    const world = new World(bundle, bundle.scenes.level1!, input);
    const hero = world.getInstance('hero1')!;
    const beh = hero.behaviors.find((b) => b.type === 'platformer') as PlatformerBehavior;
    for (let i = 0; i < 30; i++) {
      input.update();
      world.step(STEP);
    }
    expect(beh.onGround).toBe(true);
    // Hold right and keep hopping: should get past the stairs and the raised section.
    input.setKey('ArrowRight', true);
    for (let i = 0; i < 60 * 20; i++) {
      input.setKey('Space', i % 40 < 20);
      input.update();
      world.step(STEP);
    }
    expect(hero.x).toBeGreaterThan(world.width - 64);
    expect(hero.animation).toMatch(/run|jump|fall/);
  });
});

describe('platformer starter events', () => {
  it('collecting coins updates the score, and falling into a pit restarts the level', async () => {
    const dir = fileURLToPath(new URL('../../../examples/platformer', import.meta.url));
    const { bundle } = await loadProject(new NodeFileSource(dir));
    const input = new Input();
    let world = new World(bundle, bundle.scenes.level1!, input);
    expect(world.eventProblems).toEqual([]);
    const step = () => {
      input.update();
      world.step(STEP);
      if (world.pendingScene) world = new World(bundle, bundle.scenes[world.pendingScene.scene ?? 'level1']!, input, undefined, world.globals);
    };
    step();
    const label = () => world.instancesOf('scoreText')[0]!.text;
    expect(label()).toBe('Coins: 0 / 9');
    // Teleport the hero onto a coin.
    const coin = world.instancesOf('coin')[0]!;
    const hero = world.getInstance('hero1')!;
    hero.x = coin.x;
    hero.y = coin.y + 8;
    step();
    expect(world.globals.get('Coins')).toBe(1);
    expect(label()).toBe('Coins: 1 / 9');
    expect(world.instancesOf('coin')).toHaveLength(8);
    // Walk into the first pit: should restart with coins back and score reset.
    const h = world.getInstance('hero1')!;
    h.x = 22 * 16 + 8;
    h.y = 200;
    for (let i = 0; i < 120; i++) step();
    expect(world.tick).toBeLessThan(100); // a fresh world
    expect(world.instancesOf('coin')).toHaveLength(9);
    expect(world.globals.get('Coins')).toBe(0);
  });
});
