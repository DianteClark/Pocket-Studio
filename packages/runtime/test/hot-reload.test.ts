import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadProject, type ProjectBundle } from '@pocket-studio/format';
import { NodeFileSource } from '@pocket-studio/format/node';
import { Input, World, type PlatformerBehavior } from '@pocket-studio/runtime';

const STEP = 1 / 60;
const DIR = fileURLToPath(new URL('../../../examples/platformer', import.meta.url));

async function running(ticks = 60) {
  const { bundle } = await loadProject(new NodeFileSource(DIR));
  const input = new Input();
  const world = new World(structuredClone(bundle), bundle.scenes.level1!, input);
  const step = (n = 1) => {
    for (let i = 0; i < n; i++) {
      input.update();
      world.step(STEP);
    }
  };
  step(ticks);
  /** Make an edit the way the editor does: a fresh copy of the project, changed, handed to the world. */
  const edit = (fn: (b: ProjectBundle) => void) => {
    const next = structuredClone(world.bundle);
    fn(next);
    world.hotReload(next);
  };
  return { world, input, step, edit };
}

const scene = (b: ProjectBundle) => b.scenes.level1!;
const layer = (b: ProjectBundle, id: string) => scene(b).layers.find((l) => l.id === id)!;

describe('live editing (hot reload)', () => {
  it('moving an object in the editor moves it in the running game, without restarting', async () => {
    const r = await running();
    const tick = r.world.tick;
    r.input.setKey('ArrowRight', true);
    r.step(30);
    const hero = r.world.getInstance('hero1')!;
    const heroX = hero.x;
    r.edit((b) => {
      const plank = layer(b, 'level').instances.find((i) => i.id === 'p0-0')!;
      plank.y -= 32;
    });
    expect(r.world.getInstance('p0-0')!.y).toBe(192 - 32);
    expect(r.world.tick).toBe(tick + 30); // same game, still running
    expect(hero.x).toBe(heroX); // the player wasn't touched
    expect(r.world.globals.get('Total')).toBe(9);
  });

  it('adds new objects, removes deleted ones, and does not resurrect collected coins', async () => {
    const r = await running();
    r.world.getInstance('coin1')!.destroy(); // collected during play
    r.step();
    r.edit((b) => {
      const lvl = layer(b, 'level');
      lvl.instances = lvl.instances.filter((i) => i.id !== 'coin2'); // deleted in the editor
      lvl.instances.push({ id: 'newcoin', object: 'coin', x: 100, y: 100 }); // painted in the editor
      lvl.instances.find((i) => i.id === 'coin1')!.x += 16; // edited, but already collected
    });
    expect(r.world.getInstance('newcoin')).toBeDefined();
    expect(r.world.getInstance('coin2')).toBeUndefined();
    expect(r.world.getInstance('coin1')).toBeUndefined();
  });

  it('new tiles become solid immediately', async () => {
    const r = await running();
    // Paint a ground tile at column 6, row 14 (x 96..112, y 224..240), as the editor would.
    r.edit((b) => {
      const rows = layer(b, 'level').tiles!.rows;
      const tokens = rows[14]!.split(' ');
      tokens[6] = '0';
      rows[14] = tokens.join(' ');
    });
    const hero = r.world.getInstance('hero1')!;
    r.input.setKey('ArrowRight', true);
    r.step(60);
    expect(hero.right).toBeLessThanOrEqual(96 + 1e-6); // blocked by the new tile
  });

  it('tuning a behavior applies at once and keeps the player moving', async () => {
    const r = await running();
    const hero = r.world.getInstance('hero1')!;
    r.input.setKey('ArrowRight', true);
    r.step(40);
    const before = hero.behaviors.find((b) => b.type === 'platformer') as PlatformerBehavior;
    const vx = before.vx;
    expect(vx).toBeGreaterThan(50);
    r.edit((b) => {
      const p = b.objects.hero!.behaviors.find((x) => x.type === 'platformer')!;
      p.props.jumpStrength = 500;
    });
    const after = hero.behaviors.find((b) => b.type === 'platformer') as PlatformerBehavior;
    expect(after).not.toBe(before);
    expect(after.jumpStrength).toBe(500);
    expect(after.vx).toBe(vx); // momentum kept
    expect(r.world.camera.x).toBeGreaterThanOrEqual(0); // camera didn't snap back
  });

  it('edited events recompile; globals keep their current values', async () => {
    const r = await running();
    r.world.globals.set('Coins', 4);
    r.edit((b) => {
      b.project.globals.Lives = 3;
      const sheet = b.events['level1-events']!;
      sheet.events.push({
        kind: 'event',
        id: 'tick',
        conditions: [{ id: 'tc', type: 'system.everyTick', params: {} }],
        actions: [{ id: 'ta', type: 'system.addGlobal', params: { variable: 'Lives', value: 1 } }],
        children: [],
      });
    });
    expect(r.world.eventProblems).toEqual([]);
    r.step(10);
    expect(r.world.globals.get('Lives')).toBe(13);
    expect(r.world.globals.get('Coins')).toBe(4);
  });

  it('text edited in the editor updates unless events have changed it', async () => {
    const r = await running(1);
    const label = r.world.instancesOf('scoreText')[0]!;
    expect(label.text).toBe('Coins: 0 / 9'); // set by events
    r.edit((b) => {
      const t = b.objects.scoreText!;
      if (t.kind === 'text') {
        t.text = 'Score';
        t.color = '#ffff00';
      }
    });
    expect(label.text).toBe('Coins: 0 / 9');
    expect(label.type.kind === 'text' && label.type.color).toBe('#ffff00');
  });

  it('layers can be added, reordered and hidden live', async () => {
    const r = await running();
    r.edit((b) => {
      const s = scene(b);
      s.layers.reverse();
      s.layers.push({ id: 'fx', name: 'FX', parallaxX: 1, parallaxY: 1, visible: true, instances: [{ id: 'spark', object: 'coin', x: 50, y: 50 }] });
      s.layers.find((l) => l.id === 'sky')!.visible = false;
    });
    expect(r.world.layers.map((l) => l.id)).toEqual(['hud', 'player', 'level', 'sky', 'fx']);
    expect(r.world.layers.find((l) => l.id === 'sky')!.data.visible).toBe(false);
    expect(r.world.getInstance('spark')!.layer.id).toBe('fx');
  });
});
