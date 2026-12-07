import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadProject } from '@pocket-studio/format';
import { NodeFileSource } from '@pocket-studio/format/node';
import { EventTracer, Input, World } from '@pocket-studio/runtime';
import { explainMachine, explainObject } from '../src/renderer/editor/debug-model.js';

const DIR = fileURLToPath(new URL('../../../examples/platformer', import.meta.url));

async function setup() {
  const { bundle } = await loadProject(new NodeFileSource(DIR));
  const world = new World(bundle, bundle.scenes.level1!, new Input());
  world.tracer = new EventTracer();
  const step = (n = 1) => {
    for (let i = 0; i < n; i++) {
      world.input.update();
      world.step(1 / 60);
    }
  };
  const why = (id: string) => {
    const inst = world.getInstance(id)!;
    return explainObject(world.bundle, world.bundle.events['level1-events']!, world.tracer!.at(world.tick - 1), world.eventProblems, id, inst.type.id);
  };
  return { bundle, world, step, why };
}

describe('why did / didn’t an event run, for one object', () => {
  it('hero not touching a coin: event 2 didn’t run, with the distance', async () => {
    const s = await setup();
    s.step(3);
    const rows = s.why('hero1');
    expect(rows.map((r) => r.number)).toEqual([2, 4]);
    const collect = rows.find((r) => r.number === 2)!;
    expect(collect.status).toBe('blocked');
    expect(collect.summary).toMatch(/^Didn't run: “On collision with Coin” was false \(Not touching any Coin; nearest \(coin\d+\) is [\d.]+ px away\)\.$/);
    const pit = rows.find((r) => r.number === 4)!;
    expect(pit.status).toBe('blocked');
    expect(pit.lines[0]!.detail).toMatch(/^Inside the scene/);
  });

  it('a coin sees event 2 from its side, and the sub-event as not checked', async () => {
    const s = await setup();
    s.step(3);
    const coinId = s.world.instancesOf('coin')[0]!.id;
    const rows = s.why(coinId);
    const collect = rows.find((r) => r.number === 2)!;
    expect(collect.status).toBe('blocked');
    expect(collect.lines[0]!.detail).toMatch(/^Hero is [\d.]+ px away$/);
  });

  it('after a pickup: event 2 ran; next frame the coin is gone so it no longer touches one', async () => {
    const s = await setup();
    s.step();
    const coin = s.world.instancesOf('coin')[0]!;
    const hero = s.world.getInstance('hero1')!;
    hero.x = coin.x;
    hero.y = coin.y + 8;
    s.step();
    const rows = s.why('hero1');
    expect(rows.find((r) => r.number === 2)).toMatchObject({ status: 'ran', summary: 'Ran this frame: all its conditions were true.' });
    s.step();
    const later = s.why('hero1').find((r) => r.number === 2)!;
    expect(later.summary).toMatch(/Not touching any Coin/); // that coin was collected
  });

  it('switched-off and broken events say so', async () => {
    const s = await setup();
    const next = structuredClone(s.world.bundle);
    const sheet = next.events['level1-events']!;
    const pit = sheet.events.find((e) => e.id === 'pit')!;
    if (pit.kind === 'event') pit.disabled = true;
    sheet.events.push({
      kind: 'event',
      id: 'bad',
      conditions: [{ id: 'bad-c', type: 'object.compareProperty', object: 'hero', params: { property: 'X', comparison: '>', value: 'Nope' } }],
      actions: [],
      children: [],
    });
    s.world.hotReload(next);
    s.step(2);
    const rows = s.why('hero1');
    expect(rows.find((r) => r.eventId === 'pit')).toMatchObject({ status: 'off' });
    expect(rows.find((r) => r.eventId === 'bad')!.summary).toMatch(/^Never runs: it has a problem\. Value: Unknown name "Nope"/);
  });
});

describe('state machine in the debugger', () => {
  it('shows the state, why the arrow isn’t taken, then that it was', async () => {
    const s = await setup();
    s.step(3);
    const hero = () => s.world.getInstance('hero1')!;
    const m = () => explainMachine(s.world.bundle, s.world.tracer!.at(s.world.tick - 1), s.world.eventProblems, hero(), 'hero')!;
    let r = m();
    expect(r.state).toBe('Playing');
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({ label: 'Arrow Playing → Celebrating', status: 'blocked' });
    expect(r.rows[0]!.summary).toMatch(/^Not taken: “Coin.Count = 0” was false \(First value = 9, needs = 0\)\.$/);

    for (const c of s.world.instancesOf('coin')) c.destroy();
    s.step();
    r = m();
    expect(r.state).toBe('Celebrating');
    expect(r.rows[0]).toMatchObject({ label: 'Arrow Playing → Celebrating', status: 'ran', summary: 'Taken this frame: moved to Celebrating.' });
    expect(r.rows[1]).toMatchObject({ label: 'Celebrating event 1', status: 'ran' });
    s.step(2);
    r = m();
    expect(r.rows.map((x) => x.label)).toEqual(['Celebrating event 1']);
    expect(r.rows[0]!.status).toBe('blocked'); // in the air after the hop
    expect(r.rows[0]!.lines[0]!.detail).toMatch(/^In the air \(rising/);
  });
});
