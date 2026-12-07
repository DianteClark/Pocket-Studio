import { describe, expect, it } from 'vitest';
import type { ObjectFile, ProjectBundle, StateMachineData } from '@pocket-studio/format';
import { checkStateMachine, EventTracer, Input, Timeline, World, compileExpr, exprEnv } from '@pocket-studio/runtime';

const STEP = 1 / 60;

function machine(): StateMachineData {
  return {
    initial: 'ground',
    states: [
      {
        id: 'ground',
        name: 'Ground',
        x: 0,
        y: 0,
        events: [
          {
            kind: 'event',
            id: 'g-enter',
            conditions: [{ id: 'g-enter-c', type: 'state.onEnter', object: 'hero', params: {} }],
            actions: [{ id: 'g-enter-a', type: 'object.addVar', object: 'hero', params: { variable: 'Landings', value: 1 } }],
            children: [],
          },
        ],
      },
      {
        id: 'air',
        name: 'Air',
        x: 200,
        y: 0,
        events: [
          {
            kind: 'event',
            id: 'a-enter',
            conditions: [{ id: 'a-enter-c', type: 'state.onEnter', object: 'hero', params: {} }],
            actions: [{ id: 'a-enter-a', type: 'object.addVar', object: 'hero', params: { variable: 'Jumps', value: 1 } }],
            children: [],
          },
        ],
      },
      { id: 'tired', name: 'Tired', x: 100, y: 150, events: [] },
    ],
    transitions: [
      { id: 't-up', from: 'ground', to: 'air', conditions: [{ id: 't-up-c', type: 'platformer.isOnGround', object: 'hero', params: {}, negated: true }] },
      { id: 't-down', from: 'air', to: 'ground', conditions: [{ id: 't-down-c', type: 'platformer.isOnGround', object: 'hero', params: {} }] },
      { id: 't-tired', from: '*', to: 'tired', conditions: [{ id: 't-tired-c', type: 'object.compareVar', object: 'hero', params: { variable: 'Jumps', comparison: '>=', value: 3 } }] },
    ],
  };
}

function project(sm = machine()) {
  const box = (id: string, extra: Partial<ObjectFile>): ObjectFile =>
    ({ id, kind: 'box', name: id[0]!.toUpperCase() + id.slice(1), width: 16, height: 16, color: '#fff', originX: 0.5, originY: 1, behaviors: [], ...extra }) as ObjectFile;
  const bundle: ProjectBundle = {
    tilesets: {},
    project: { formatVersion: 3, name: 'T', resolution: { width: 320, height: 180 }, startScene: 's', pixelArt: true, backgroundColor: '#000', globals: { Hops: 0 } },
    objects: {
      hero: box('hero', { behaviors: [{ type: 'platformer', props: {} }], variables: { Jumps: 0, Landings: 0 }, stateMachine: sm }),
      floor: box('floor', { width: 2000, originX: 0, originY: 0, behaviors: [{ type: 'solid', props: {} }] }),
    },
    scenes: {
      s: {
        id: 's', name: 'S', width: 2000, height: 400, backgroundColor: '#000', eventSheet: 'ev',
        layers: [{ id: 'l', name: 'L', parallaxX: 1, parallaxY: 1, visible: true, instances: [{ id: 'f', object: 'floor', x: 0, y: 200 }, { id: 'h', object: 'hero', x: 100, y: 200 }] }],
      },
    },
    events: {
      ev: {
        id: 'ev',
        name: 'Events',
        events: [
          {
            kind: 'event',
            id: 'count',
            conditions: [
              { id: 'count-c1', type: 'state.isIn', object: 'hero', params: { state: 'air' } },
              { id: 'count-c2', type: 'state.onEnter', object: 'hero', params: {} },
            ],
            actions: [{ id: 'count-a', type: 'system.addGlobal', params: { variable: 'Hops', value: 1 } }],
            children: [],
          },
        ],
      },
    },
  };
  const input = new Input();
  const world = new World(bundle, bundle.scenes.s!, input);
  const step = (n = 1, keys: string[] = []) => {
    for (let i = 0; i < n; i++) {
      for (const k of ['Space']) input.setKey(k, keys.includes(k));
      input.update();
      world.step(STEP);
    }
  };
  const hero = world.getInstance('h')!;
  return { bundle, world, input, step, hero };
}

describe('state machines', () => {
  it('starts in the initial state and runs its "On entering state" once', () => {
    const p = project();
    p.step(10);
    expect(p.hero.state).toBe('ground');
    expect(p.hero.variables.get('Landings')).toBe(1);
    expect(p.hero.stateTime).toBeCloseTo(10 / 60, 6);
    expect(p.world.eventProblems).toEqual([]);
  });

  it('follows transitions: jumping goes to Air, landing back to Ground, each entered once', () => {
    const p = project();
    p.step(5);
    p.step(3, ['Space']);
    expect(p.hero.state).toBe('air');
    expect(p.hero.variables.get('Jumps')).toBe(1);
    expect(p.world.globals.get('Hops')).toBe(1); // sheet events see the state too
    p.step(90);
    expect(p.hero.state).toBe('ground');
    expect(p.hero.variables.get('Landings')).toBe(2);
    expect(p.hero.variables.get('Jumps')).toBe(1);
  });

  it('"any state" transitions apply from every state', () => {
    const p = project();
    for (let j = 0; j < 3; j++) {
      p.step(3, ['Space']);
      p.step(90);
    }
    expect(p.hero.state).toBe('tired');
  });

  it('time in state, go to state, and Self.State / Self.StateTime', () => {
    const sm = machine();
    sm.states[0]!.events.push({
      kind: 'event',
      id: 'nap',
      conditions: [{ id: 'nap-c', type: 'state.timeIn', object: 'hero', params: { comparison: '>=', seconds: 0.5 } }],
      actions: [{ id: 'nap-a', type: 'state.goTo', object: 'hero', params: { state: 'tired' } }],
      children: [],
    });
    const p = project(sm);
    p.step(29);
    expect(p.hero.state).toBe('ground');
    p.step(2);
    expect(p.hero.state).toBe('tired');
    const env = exprEnv(p.bundle, p.bundle.objects.hero);
    const ctx = { world: p.world, globals: p.world.globals, self: p.hero, picked: () => [] };
    expect(compileExpr('Self.State', env)(ctx)).toBe('Tired');
    expect(compileExpr('Hero.StateTime < 0.1', env)(ctx)).toBe(1);
  });

  it('reports problems with where they are', () => {
    const sm = machine();
    sm.transitions[0]!.conditions[0]!.params = { variable: 'Nope' };
    sm.transitions[0]!.conditions[0]!.type = 'object.compareVar';
    sm.states[1]!.events[0]!.kind === 'event' && (sm.states[1]!.events[0]!.actions[0]!.params.value = 'Typo + 1');
    const p = project(sm);
    const msgs = p.world.eventProblems.map((x) => `${x.where}: ${x.message}`);
    expect(msgs).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^Hero › Ground → Air: Hero has no variable called "Nope"/),
        expect.stringMatching(/^Hero › state Air: Amount: Unknown name "Typo"/),
      ]),
    );
    expect(checkStateMachine(p.bundle, 'hero').length).toBe(msgs.length);
  });

  it('traces transitions for the debugger', () => {
    const p = project();
    p.world.tracer = new EventTracer();
    p.step(5);
    const trace = p.world.tracer.at(p.world.tick - 1)!;
    expect(trace.checked).toContain('t-up');
    const c = trace.conditions.find((x) => x.conditionId === 't-up-c')!;
    expect(c.result).toBe('false');
    expect(c.instances[0]).toMatchObject({ id: 'h', pass: false, detail: 'On the ground' });
  });

  it('rewinds exactly, including states', () => {
    const p = project();
    const tl = new Timeline();
    const run = (n: number) => {
      for (let i = 0; i < n; i++) {
        p.input.setKey('Space', p.world.tick % 100 < 10);
        p.input.update();
        tl.record(p.world, p.input.current);
        p.world.step(STEP);
      }
    };
    run(150);
    const mid = p.world.snapshot() + p.hero.state;
    run(200);
    tl.seek(p.world, p.input, 150, () => p.world.step(STEP));
    expect(p.world.snapshot() + p.world.getInstance('h')!.state).toBe(mid);
  });

  it('live edits: removing the current state restarts from the initial one', () => {
    const p = project();
    p.step(3, ['Space']);
    expect(p.hero.state).toBe('air');
    const next = structuredClone(p.world.bundle);
    const sm = next.objects.hero!.stateMachine!;
    sm.states = sm.states.filter((s) => s.id !== 'air');
    sm.transitions = sm.transitions.filter((t) => t.from !== 'air' && t.to !== 'air');
    p.world.hotReload(next);
    p.step();
    expect(p.world.getInstance('h')!.state).toBe('ground');
  });
});

describe('platformer starter state machine', () => {
  it('the Hero starts Playing and celebrates (hops) once every coin is collected', async () => {
    const { fileURLToPath } = await import('node:url');
    const { loadProject } = await import('@pocket-studio/format');
    const { NodeFileSource } = await import('@pocket-studio/format/node');
    const { bundle } = await loadProject(new NodeFileSource(fileURLToPath(new URL('../../../examples/platformer', import.meta.url))));
    const input = new Input();
    const world = new World(bundle, bundle.scenes.level1!, input);
    const step = (n: number) => {
      for (let i = 0; i < n; i++) {
        input.update();
        world.step(STEP);
      }
    };
    step(30);
    const hero = world.getInstance('hero1')!;
    expect(hero.state).toBe('playing');
    expect(world.eventProblems).toEqual([]);
    for (const c of world.instancesOf('coin')) c.destroy();
    step(5);
    expect(hero.state).toBe('celebrating');
    const ys: number[] = [];
    for (let i = 0; i < 120; i++) {
      step(1);
      ys.push(hero.y);
    }
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(10); // hopping
  });
});
