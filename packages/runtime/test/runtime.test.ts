import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadProject, type ProjectBundle } from '@pocket-studio/format';
import { NodeFileSource } from '@pocket-studio/format/node';
import { FixedStep, Input, Rng, World, packColor } from '@pocket-studio/runtime';
import { msPerTick } from './budget.js';

const EXAMPLE = fileURLToPath(new URL('../../../examples/test-scene', import.meta.url));
const example = async (): Promise<ProjectBundle> => (await loadProject(new NodeFileSource(EXAMPLE))).bundle;
const STEP = 1 / 60;

describe('FixedStep', () => {
  it('runs exactly 60 ticks per second at any frame rate', () => {
    for (const hz of [30, 60, 75, 144, 240]) {
      const loop = new FixedStep();
      let ticks = 0;
      for (let f = 0; f < hz * 10; f++) ticks += loop.advance(1 / hz).steps;
      expect(Math.abs(ticks - 600), `${hz} Hz`).toBeLessThanOrEqual(1);
    }
  });
  it('caps catch-up after a long stall', () => {
    const loop = new FixedStep(1 / 60, 5);
    expect(loop.advance(3).steps).toBe(5);
    expect(loop.advance(1 / 60).steps).toBe(1);
  });
  it('reports interpolation alpha between 0 and 1', () => {
    const loop = new FixedStep();
    const { steps, alpha } = loop.advance(1.5 / 60);
    expect(steps).toBe(1);
    expect(alpha).toBeCloseTo(0.5, 5);
  });
});

describe('Input', () => {
  it('latches pressed for exactly one tick', () => {
    const input = new Input();
    input.setKey('Space', true);
    input.update();
    expect(input.pressed('jump')).toBe(true);
    expect(input.isDown('jump')).toBe(true);
    input.update();
    expect(input.pressed('jump')).toBe(false);
    expect(input.isDown('jump')).toBe(true);
    input.setKey('Space', false);
    input.update();
    expect(input.released('jump')).toBe(true);
  });
  it('a tap shorter than one tick still counts as one press', () => {
    const input = new Input();
    input.setKey('Space', true);
    input.setKey('Space', false);
    input.update();
    expect(input.pressed('jump')).toBe(true);
    expect(input.isDown('jump')).toBe(true);
    input.update();
    expect(input.isDown('jump')).toBe(false);
    expect(input.released('jump')).toBe(true);
  });

  it('keeps an action held while any of its keys is down', () => {
    const input = new Input();
    input.setKey('ArrowLeft', true);
    input.setKey('KeyA', true);
    input.setKey('ArrowLeft', false);
    input.update();
    expect(input.isDown('left')).toBe(true);
    expect(input.axis('left', 'right')).toBe(-1);
  });
});

describe('Rng', () => {
  it('is deterministic per seed', () => {
    const a = new Rng(42);
    const b = new Rng(42);
    for (let i = 0; i < 100; i++) expect(a.next()).toBe(b.next());
    expect(new Rng(1).next()).not.toBe(new Rng(2).next());
  });
});

describe('packColor', () => {
  it('packs premultiplied RGBA in WebGL byte order', () => {
    expect(packColor(1, 0, 0, 1)).toBe(0xff0000ff);
    expect(packColor(1, 1, 1, 0.5) >>> 24).toBe(128);
    expect(packColor(1, 1, 1, 0.5) & 0xff).toBe(128); // red premultiplied by alpha
  });
});

describe('World', () => {
  it('creates every instance in the example scene', async () => {
    const b = await example();
    const world = new World(b, b.scenes.main!, new Input());
    expect(world.instanceCount).toBe(10);
    expect(world.instancesOf('blob')).toHaveLength(6);
    expect(world.getInstance('hero1')?.animation).toBe('idle');
  });

  it('is deterministic: same scene + same input = same result', async () => {
    const b = await example();
    const run = () => {
      const input = new Input();
      const world = new World(b, b.scenes.main!, input);
      for (let t = 0; t < 600; t++) {
        input.setKey('ArrowRight', t % 120 < 60);
        input.setKey('ArrowDown', t % 90 < 30);
        input.update();
        world.step(STEP);
      }
      return world.snapshot();
    };
    expect(run()).toBe(run());
  });

  it('bouncing blobs stay inside the scene', async () => {
    const b = await example();
    const world = new World(b, b.scenes.main!, new Input());
    for (let t = 0; t < 60 * 30; t++) {
      world.step(STEP);
      for (const blob of world.instancesOf('blob')) {
        expect(blob.left).toBeGreaterThanOrEqual(-0.001);
        expect(blob.top).toBeGreaterThanOrEqual(-0.001);
        expect(blob.right).toBeLessThanOrEqual(world.width + 0.001);
        expect(blob.bottom).toBeLessThanOrEqual(world.height + 0.001);
      }
    }
  });

  it('eightDirection moves at its speed, normalises diagonals, and switches animation', async () => {
    const b = await example();
    const input = new Input();
    const world = new World(b, b.scenes.main!, input);
    const hero = world.getInstance('hero1')!;
    const x0 = hero.x;
    input.setKey('ArrowRight', true);
    for (let t = 0; t < 30; t++) {
      input.update();
      world.step(STEP);
    }
    expect(hero.x - x0).toBeCloseTo(90 * 0.5, 5); // speed 90 for half a second
    expect(hero.animation).toBe('walk');
    expect(hero.mirrored).toBe(false);

    input.setKey('ArrowRight', false);
    input.setKey('ArrowLeft', true);
    input.setKey('ArrowUp', true);
    const before = { x: hero.x, y: hero.y };
    input.update();
    world.step(STEP);
    const dist = Math.hypot(hero.x - before.x, hero.y - before.y);
    expect(dist).toBeCloseTo(90 * STEP, 5);
    expect(hero.mirrored).toBe(true);

    input.setKey('ArrowLeft', false);
    input.setKey('ArrowUp', false);
    input.update();
    world.step(STEP);
    expect(hero.animation).toBe('idle');
  });

  it('stayInScene keeps the hero on screen', async () => {
    const b = await example();
    const input = new Input();
    const world = new World(b, b.scenes.main!, input);
    const hero = world.getInstance('hero1')!;
    input.setKey('ArrowLeft', true);
    input.setKey('ArrowUp', true);
    for (let t = 0; t < 600; t++) {
      input.update();
      world.step(STEP);
    }
    expect(hero.left).toBeCloseTo(0, 5);
    expect(hero.top).toBeCloseTo(0, 5);
  });

  it('plays looping animations at their frame rate', async () => {
    const b = await example();
    const world = new World(b, b.scenes.main!, new Input());
    const blob = world.getInstance('blob1')!;
    // bounce animation: 4 frames at 8 fps → frame index 2 after 0.25 s, back to 0 after 0.5 s
    for (let t = 0; t < 15; t++) world.step(STEP);
    expect(blob.animFrame).toBe(2);
    for (let t = 0; t < 15; t++) world.step(STEP);
    expect(blob.animFrame).toBe(0);
  });

  it('spawns and destroys instances', async () => {
    const b = await example();
    const world = new World(b, b.scenes.main!, new Input());
    const before = world.instanceCount;
    const spawned = Array.from({ length: 5000 }, (_, i) => world.spawn('blob', 10 + (i % 300), 10 + (i % 160)));
    expect(world.instanceCount).toBe(before + 5000);
    expect(new Set(spawned.map((s) => s.id)).size).toBe(5000);
    for (const s of spawned) s.destroy();
    world.step(STEP);
    expect(world.instanceCount).toBe(before);
  });

  it('runs 5,000 sprites well inside a 60 fps logic budget', async () => {
    const b = await example();
    const world = new World(b, b.scenes.main!, new Input());
    for (let i = 0; i < 5000; i++) world.spawn('blob', 20 + (i % 280), 20 + (i % 140));
    // 16.7 ms per frame total; logic should use a small slice of it.
    expect(msPerTick(() => world.step(STEP))).toBeLessThan(4);
  });
});

describe('instancesOf (cached per-type index)', () => {
  /** What instancesOf must always equal: a full scan in draw order. */
  const scan = (w: World, type: string) => [...w.instances()].filter((i) => i.type.id === type && !i.destroyed).map((i) => i.id);
  const same = (w: World) => {
    for (const type of Object.keys(w.bundle.objects)) expect(w.instancesOf(type).map((i) => i.id), type).toEqual(scan(w, type));
  };

  it('stays correct through spawn, destroy, live edits and rewind', async () => {
    const b = await example();
    const world = new World(b, b.scenes.main!, new Input());
    same(world);
    const first = world.instancesOf('blob');
    const a = world.spawn('blob', 10, 10);
    same(world);
    expect(first).not.toContain(a); // lists handed out earlier are left as they were
    const saved = world.saveState();

    // Destroyed mid-tick: gone straight away, before cleanup at the end of the tick.
    world.instancesOf('blob')[0]!.destroy();
    same(world);
    world.step(STEP);
    same(world);

    // Live edit: reverse the blobs' draw order, and move one to the back layer.
    const next = structuredClone(world.bundle);
    const [back, front] = [next.scenes.main!.layers[0]!, next.scenes.main!.layers[1]!];
    front.instances.reverse();
    const blob = [...front.instances].reverse().find((i) => i.object === 'blob')!;
    front.instances.splice(front.instances.indexOf(blob), 1);
    back.instances.push(blob);
    const before = world.instancesOf('blob').map((i) => i.id);
    world.hotReload(next);
    same(world);
    expect(world.instancesOf('blob').map((i) => i.id)).not.toEqual(before);

    // Live edit: an object type removed entirely.
    const fewer = structuredClone(world.bundle);
    const gone = Object.keys(fewer.objects).find((id) => id !== 'blob')!;
    delete fewer.objects[gone];
    for (const l of fewer.scenes.main!.layers) l.instances = l.instances.filter((i) => i.object !== gone);
    world.hotReload(fewer);
    expect(world.instancesOf(gone)).toEqual([]);
    same(world);

    // Rewind restores the old set.
    world.hotReload(b);
    same(world); // fresh cache right before rewinding
    world.loadState(saved);
    same(world);
    expect(world.instancesOf('blob').map((i) => i.id)).toContain(a.id);
  });
});
