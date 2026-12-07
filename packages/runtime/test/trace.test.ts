import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadProject } from '@pocket-studio/format';
import { NodeFileSource } from '@pocket-studio/format/node';
import { EventTracer, Input, Timeline, World } from '@pocket-studio/runtime';

const STEP = 1 / 60;
const DIR = fileURLToPath(new URL('../../../examples/platformer', import.meta.url));

async function traced() {
  const { bundle } = await loadProject(new NodeFileSource(DIR));
  const input = new Input();
  const world = new World(bundle, bundle.scenes.level1!, input);
  const tracer = new EventTracer();
  world.tracer = tracer;
  const step = (n = 1) => {
    for (let i = 0; i < n; i++) {
      input.update();
      world.step(STEP);
    }
  };
  const last = () => tracer.at(world.tick - 1)!;
  const checkFor = (conditionId: string) => last().conditions.find((c) => c.conditionId === conditionId)!;
  return { bundle, world, input, tracer, step, last, checkFor };
}

describe('event tracing', () => {
  it('records which events were checked and which ran', async () => {
    const t = await traced();
    t.step();
    expect(t.last().checked).toEqual(['won', 'start', 'collect', 'pit']); // the Hero's state machine arrow is checked first
    expect(t.last().ran).toEqual(['start']);
    t.step();
    expect(t.last().ran).toEqual([]);
    expect(t.tracer.runs.get('start')).toBe(1);
  });

  it('explains why "On start of scene" is false later', async () => {
    const t = await traced();
    t.step(5);
    expect(t.checkFor('start-c')).toMatchObject({ result: 'false', detail: 'Only on the first frame (this is frame 4)' });
  });

  it('explains a collision that did not happen, per object, with the distance', async () => {
    const t = await traced();
    t.step(3);
    const c = t.checkFor('collect-c');
    expect(c.result).toBe('false');
    const hero = c.instances.find((i) => i.id === 'hero1')!;
    expect(hero.pass).toBe(false);
    expect(hero.detail).toMatch(/^Not touching any Coin; nearest \(coin\d+\) is [\d.]+ px away$/);
    const coin = c.instances.find((i) => i.id.startsWith('coin'))!;
    expect(coin.detail).toMatch(/^Hero is [\d.]+ px away$/);
  });

  it('explains a collision that did happen, and the sub-event that followed', async () => {
    const t = await traced();
    t.step();
    const coin = t.world.instancesOf('coin')[0]!;
    const hero = t.world.getInstance('hero1')!;
    hero.x = coin.x;
    hero.y = coin.y + 8;
    t.step();
    const c = t.checkFor('collect-c');
    expect(c.result).toBe('true');
    expect(c.instances.find((i) => i.id === 'hero1')).toMatchObject({ pass: true, detail: 'Started touching Coin' });
    expect(c.instances.find((i) => i.id === coin.id)).toMatchObject({ pass: true, detail: 'Hero started touching it' });
    expect(t.last().ran).toContain('collect');
    // The sub-event (all coins collected?) was checked with values.
    expect(t.checkFor('all-c')).toMatchObject({ result: 'false', detail: 'Coins = 1, needs ≥ 9' });
  });

  it('marks conditions after a false one as skipped', async () => {
    const t = await traced();
    const next = structuredClone(t.world.bundle);
    next.events['level1-events']!.events.push({
      kind: 'event',
      id: 'two',
      conditions: [
        { id: 'two-a', type: 'system.compareGlobal', params: { variable: 'Coins', comparison: '>', value: 100 } },
        { id: 'two-b', type: 'object.isOutsideScene', object: 'hero', params: {} },
      ],
      actions: [],
      children: [],
    });
    t.world.hotReload(next);
    t.step();
    expect(t.checkFor('two-a')).toMatchObject({ result: 'false', detail: 'Coins = 0, needs > 100' });
    expect(t.checkFor('two-b').result).toBe('skipped');
  });

  it('explains position checks with the actual numbers', async () => {
    const t = await traced();
    t.step(2);
    const hero = t.checkFor('pit-c').instances[0]!;
    expect(hero).toMatchObject({ id: 'hero1', pass: false });
    expect(hero.detail).toMatch(/^Inside the scene \(top [\d.]+ of 288\)$/);
  });

  it('breakpoints: flags the tick when a watched event runs', async () => {
    const t = await traced();
    t.tracer.breakpoints.add('collect');
    t.step(3);
    expect(t.tracer.hit).toBeNull();
    const coin = t.world.instancesOf('coin')[0]!;
    const hero = t.world.getInstance('hero1')!;
    hero.x = coin.x;
    hero.y = coin.y + 8;
    t.step();
    expect(t.tracer.hit).toEqual({ eventId: 'collect', tick: 3 });
  });

  it('keeps a window of recent ticks, and rewind re-creates traces without re-counting', async () => {
    const t = await traced();
    t.tracer.maxTicks = 100;
    const tl = new Timeline();
    for (let i = 0; i < 300; i++) {
      t.input.update();
      tl.record(t.world, t.input.current);
      t.world.step(STEP);
    }
    expect(t.tracer.at(150)).toBeUndefined();
    expect(t.tracer.at(250)).toBeDefined();
    const runs = t.tracer.runs.get('start');
    t.tracer.live = false;
    tl.seek(t.world, t.input, 40, () => t.world.step(STEP));
    t.tracer.live = true;
    expect(t.tracer.at(39)?.tick).toBe(39);
    expect(t.tracer.at(250)).toBeUndefined(); // the old future is gone
    expect(t.tracer.runs.get('start')).toBe(runs);
  });

  it('tracing costs little: 5,000 sprites plus events within the logic budget', async () => {
    const t = await traced();
    for (let i = 0; i < 5000; i++) t.world.spawn('coin', 20 + (i % 1200), 20 + (i % 200));
    t.step(5);
    const t0 = performance.now();
    t.step(60);
    expect((performance.now() - t0) / 60).toBeLessThan(4);
  });
});
