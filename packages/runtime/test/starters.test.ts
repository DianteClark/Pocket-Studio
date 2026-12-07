import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadProject } from '@pocket-studio/format';
import { NodeFileSource } from '@pocket-studio/format/node';
import { Input, World } from '@pocket-studio/runtime';

const dir = (name: string) => fileURLToPath(new URL(`../../../examples/${name}`, import.meta.url));

describe('starter projects', () => {
  for (const name of ['platformer', 'topdown', 'blank']) {
    it(`${name}: loads cleanly, events have no problems, and runs`, async () => {
      const { bundle } = await loadProject(new NodeFileSource(dir(name)));
      const input = new Input();
      const world = new World(bundle, bundle.scenes[bundle.project.startScene]!, input);
      expect(world.eventProblems).toEqual([]);
      input.setKey('ArrowRight', true);
      for (let i = 0; i < 120; i++) {
        input.update();
        world.step(1 / 60);
      }
      expect(world.tick).toBe(120);
    });
  }

  it('top-down: the explorer walks, is stopped by walls, and collects gems', async () => {
    const { bundle } = await loadProject(new NodeFileSource(dir('topdown')));
    const input = new Input();
    const world = new World(bundle, bundle.scenes.world!, input);
    const ex = world.getInstance('explorer1')!;
    const step = (n: number) => {
      for (let i = 0; i < n; i++) {
        input.update();
        world.step(1 / 60);
      }
    };
    // Walk up the path until the top wall stops us.
    input.setKey('ArrowUp', true);
    step(300);
    input.setKey('ArrowUp', false);
    expect(ex.top).toBeCloseTo(16, 5);
    // Teleport onto a gem.
    const gem = world.instancesOf('gem')[0]!;
    const total = world.instancesOf('gem').length;
    ex.x = gem.x;
    ex.y = gem.y;
    step(1);
    expect(world.globals.get('Gems')).toBe(1);
    expect(world.instancesOf('gemText')[0]!.text).toBe(`Gems: 1 / ${total}`);
  });
});
