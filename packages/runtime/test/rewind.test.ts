import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadProject } from '@pocket-studio/format';
import { NodeFileSource } from '@pocket-studio/format/node';
import { Input, Timeline, World } from '@pocket-studio/runtime';

const STEP = 1 / 60;
const dir = (name: string) => fileURLToPath(new URL(`../../../examples/${name}`, import.meta.url));

/** A scripted player: run right, hop now and then, turn back sometimes. Deterministic. */
const KEYS = ['ArrowLeft', 'ArrowRight', 'Space', 'KeyX'];
function script(t: number): string[] {
  const keys: string[] = [];
  if (t % 400 < 300) keys.push('ArrowRight');
  else keys.push('ArrowLeft');
  if (t % 47 < 18) keys.push('Space');
  if (t % 90 === 5) keys.push('KeyX');
  return keys;
}

async function harness(project: string, opts: { maxTicks?: number } = {}) {
  const { bundle } = await loadProject(new NodeFileSource(dir(project)));
  const input = new Input();
  const world = new World(bundle, bundle.scenes[bundle.project.startScene]!, input);
  const timeline = new Timeline(opts.maxTicks);
  const live = (n: number) => {
    for (let i = 0; i < n; i++) {
      const t = world.tick;
      for (const k of KEYS) input.setKey(k, script(t).includes(k));
      input.update();
      timeline.record(world, input.current);
      world.step(STEP);
    }
  };
  const seek = (tick: number) => timeline.seek(world, input, tick, () => world.step(STEP));
  return { world, input, timeline, live, seek };
}

describe('save / restore', () => {
  it('restoring a saved state gives back exactly the same world', async () => {
    const h = await harness('platformer');
    h.live(200);
    const state = h.world.saveState();
    const before = h.world.snapshot();
    h.live(150);
    expect(h.world.snapshot()).not.toBe(before);
    h.world.loadState(state);
    expect(h.world.snapshot()).toBe(before);
  });

  it('a saved state is independent of later changes', async () => {
    const h = await harness('platformer');
    h.live(10);
    const state = h.world.saveState();
    h.world.globals.set('Coins', 99);
    h.world.getInstance('hero1')!.variables.set('x', 1);
    expect(new Map(state.globals).get('Coins')).toBe(0);
  });
});

describe('rewind', () => {
  for (const project of ['platformer', 'topdown', 'test-scene']) {
    it(`${project}: rewinding and replaying reproduces play exactly`, async () => {
      const h = await harness(project);
      const at = new Map<number, string>();
      for (let t = 0; t < 600; t++) {
        if (t % 50 === 0) at.set(t, h.world.snapshot());
        h.live(1);
      }
      const end = h.world.snapshot();
      for (const target of [550, 100, 0, 333 - (333 % 50), 250]) {
        expect(h.seek(target)).toBe(target);
        expect(h.world.snapshot(), `tick ${target}`).toBe(at.get(target));
      }
      expect(h.seek(600)).toBe(600);
      expect(h.world.snapshot()).toBe(end);
    });
  }

  it('rewinds through coin pickups and score changes (events state included)', async () => {
    const h = await harness('platformer');
    h.live(1);
    const coin = h.world.instancesOf('coin')[0]!;
    const hero = h.world.getInstance('hero1')!;
    hero.x = coin.x;
    hero.y = coin.y + 8;
    // Collected during the next tick; recordings start fresh here since we moved things by hand.
    h.timeline.clear(h.world.tick);
    h.live(1);
    expect(h.world.globals.get('Coins')).toBe(1);
    const afterPickup = h.world.snapshot();
    h.live(100);
    h.seek(h.timeline.start);
    expect(h.world.globals.get('Coins')).toBe(0);
    expect(h.world.getInstance(coin.id)).toBeDefined(); // the coin is back
    h.seek(h.timeline.start + 1);
    expect(h.world.snapshot()).toBe(afterPickup);
  });

  it('keeps only the most recent window, starting on a snapshot', async () => {
    const h = await harness('test-scene', { maxTicks: 120 });
    h.live(500);
    expect(h.timeline.end).toBe(500);
    expect(h.timeline.length).toBeLessThanOrEqual(120 + h.timeline.keyframeEvery);
    expect(h.timeline.start % h.timeline.keyframeEvery).toBe(0);
    expect(h.seek(0)).toBe(h.timeline.start); // clamped
  });

  it('resuming from the past starts a new future', async () => {
    const h = await harness('platformer');
    h.live(300);
    h.seek(120);
    h.timeline.truncate(120);
    expect(h.timeline.end).toBe(120);
    h.live(30);
    expect(h.timeline.end).toBe(150);
    const state = h.world.snapshot();
    h.seek(130);
    h.seek(150);
    expect(h.world.snapshot()).toBe(state);
  });

  it('rewind, edit, replay: a live edit applies to the replayed moment', async () => {
    const h = await harness('platformer');
    h.live(200);
    h.seek(60);
    const next = structuredClone(h.world.bundle);
    next.objects.hero!.behaviors.find((b) => b.type === 'platformer')!.props.jumpStrength = 500;
    h.world.hotReload(next);
    h.seek(200);
    const jump = (h.world.getInstance('hero1')!.behaviors.find((b) => b.type === 'platformer') as unknown as { jumpStrength: number }).jumpStrength;
    expect(jump).toBe(500);
  });

  it('recording stays cheap: 5,000 sprites still well within the logic budget', async () => {
    const { bundle } = await loadProject(new NodeFileSource(dir('test-scene')));
    const input = new Input();
    const world = new World(bundle, bundle.scenes.main!, input);
    for (let i = 0; i < 5000; i++) world.spawn('blob', 20 + (i % 280), 20 + (i % 140));
    const timeline = new Timeline();
    const t0 = performance.now();
    const ticks = 120;
    for (let i = 0; i < ticks; i++) {
      input.update();
      timeline.record(world, input.current);
      world.step(STEP);
    }
    expect((performance.now() - t0) / ticks).toBeLessThan(4);
  });
});

describe('replay after an edit', () => {
  it('replaying recorded input with a changed setting gives a different, consistent result', async () => {
    const h = await harness('platformer');
    h.live(240);
    const original = h.world.snapshot();
    h.seek(30);
    const next = structuredClone(h.world.bundle);
    next.objects.hero!.behaviors.find((b) => b.type === 'platformer')!.props.maxSpeed = 40;
    h.world.hotReload(next);
    h.timeline.dropKeyframesAfter(h.world.tick);
    // Replay: recorded inputs, refreshing snapshots as we go.
    while (h.world.tick < h.timeline.end) {
      h.timeline.rekey(h.world);
      h.input.replay(h.timeline.inputAt(h.world.tick)!);
      h.world.step(STEP);
    }
    const replayed = h.world.snapshot();
    expect(replayed).not.toBe(original); // slower hero → different outcome
    // And seeking within the new history is consistent with what was replayed.
    h.seek(90);
    h.seek(240);
    expect(h.world.snapshot()).toBe(replayed);
  });
});
