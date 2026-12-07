import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  FORMAT_VERSION,
  MemorySource,
  NewerFormatError,
  ProjectLoadError,
  isValidId,
  loadProject,
  newId,
  stableStringify,
} from '@pocket-studio/format';
import { NodeFileSource, resolveInside, writeJsonFile } from '@pocket-studio/format/node';

const EXAMPLE = fileURLToPath(new URL('../../../examples/test-scene', import.meta.url));

function minimalFiles(overrides: Record<string, unknown> = {}): Record<string, string> {
  const files: Record<string, unknown> = {
    'project.json': {
      formatVersion: 3,
      name: 'T',
      resolution: { width: 100, height: 100 },
      startScene: 's1',
      pixelArt: true,
      backgroundColor: '#000',
      globals: { Score: 0 },
    },
    'scenes/s1.json': {
      id: 's1',
      name: 'S',
      width: 100,
      height: 100,
      backgroundColor: '#111111',
      layers: [
        { id: 'l', name: 'L', parallaxX: 1, parallaxY: 1, visible: true, instances: [{ id: 'i1', object: 'box', x: 1, y: 2 }] },
      ],
    },
    'objects/box.json': {
      id: 'box',
      kind: 'box',
      name: 'Box',
      width: 10,
      height: 10,
      color: '#ff0000',
      originX: 0.5,
      originY: 0.5,
      behaviors: [],
    },
    ...overrides,
  };
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, JSON.stringify(v)]));
}

describe('stableStringify', () => {
  it('sorts keys at every level and ends with a newline', () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [{ z: 1, y: 2 }] } })).toBe(
      '{\n  "a": {\n    "c": [\n      {\n        "y": 2,\n        "z": 1\n      }\n    ],\n    "d": 2\n  },\n  "b": 1\n}\n',
    );
  });
  it('gives identical output regardless of key insertion order', () => {
    expect(stableStringify({ x: 1, y: 2 })).toBe(stableStringify({ y: 2, x: 1 }));
  });
  it('drops undefined and refuses NaN/Infinity', () => {
    expect(stableStringify({ a: undefined, b: 1 })).toBe('{\n  "b": 1\n}\n');
    expect(() => stableStringify({ a: NaN })).toThrow();
  });
});

describe('ids', () => {
  it('generates valid unique ids', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId()));
    expect(ids.size).toBe(1000);
    for (const id of ids) expect(isValidId(id)).toBe(true);
  });
  it('rejects bad ids', () => {
    expect(isValidId('')).toBe(false);
    expect(isValidId('has space')).toBe(false);
    expect(isValidId('../x')).toBe(false);
  });
});

describe('loadProject', () => {
  it('loads a minimal project', async () => {
    const { bundle, migrated } = await loadProject(new MemorySource(minimalFiles()));
    expect(migrated).toBe(false);
    expect(bundle.project.startScene).toBe('s1');
    expect(Object.keys(bundle.objects)).toEqual(['box']);
  });

  it('loads the example project, and its files are already in stable form', async () => {
    const { bundle, files } = await loadProject(new NodeFileSource(EXAMPLE));
    expect(bundle.project.name).toBe('Test Scene');
    expect(bundle.scenes.main?.layers.length).toBe(2);
    for (const path of ['project.json', ...Object.values(files.scenes), ...Object.values(files.objects)]) {
      const text = await readFile(join(EXAMPLE, path), 'utf8');
      expect(stableStringify(JSON.parse(text)), path).toBe(text);
    }
  });

  it('reports every problem at once, with file and path', async () => {
    const files = minimalFiles({
      'scenes/s1.json': {
        id: 's1',
        name: 'S',
        width: 100,
        height: 100,
        backgroundColor: 'red',
        layers: [
          {
            id: 'l',
            name: 'L',
            parallaxX: 1,
            parallaxY: 1,
            visible: true,
            instances: [
              { id: 'i1', object: 'missing', x: 1, y: 2 },
              { id: 'i1', object: 'box', x: 'nope', y: 2 },
            ],
          },
        ],
      },
    });
    const err = await loadProject(new MemorySource(files)).catch((e) => e);
    expect(err).toBeInstanceOf(ProjectLoadError);
    const msgs = (err as ProjectLoadError).issues.map((i) => `${i.file}|${i.path}|${i.message}`);
    expect(msgs).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^scenes\/s1.json\|backgroundColor\|/),
        expect.stringMatching(/instances\[0\]\.object\|no object has id "missing"/),
        expect.stringMatching(/instances\[1\]\.id\|duplicate instance id/),
        expect.stringMatching(/instances\[1\]\.x\|should be a number/),
      ]),
    );
  });

  it('reports invalid JSON with the file name', async () => {
    const files = { ...minimalFiles(), 'objects/box.json': '{ broken' };
    const err = (await loadProject(new MemorySource(files)).catch((e) => e)) as ProjectLoadError;
    expect(err.issues[0]?.file).toBe('objects/box.json');
    expect(err.issues[0]?.message).toMatch(/not valid JSON/);
  });

  it('refuses a missing start scene', async () => {
    const files = minimalFiles();
    const p = JSON.parse(files['project.json']!);
    p.startScene = 'nope';
    files['project.json'] = JSON.stringify(p);
    const err = (await loadProject(new MemorySource(files)).catch((e) => e)) as ProjectLoadError;
    expect(err.issues.map((i) => i.path)).toContain('startScene');
  });

  it('refuses projects from a newer format version with a clear message', async () => {
    const files = minimalFiles();
    const p = JSON.parse(files['project.json']!);
    p.formatVersion = FORMAT_VERSION + 1;
    files['project.json'] = JSON.stringify(p);
    await expect(loadProject(new MemorySource(files))).rejects.toBeInstanceOf(NewerFormatError);
  });

  it('validates sprite animations', async () => {
    const files = minimalFiles({
      'objects/box.json': {
        id: 'box',
        kind: 'sprite',
        name: 'S',
        image: 'art/x.png',
        frameWidth: 16,
        frameHeight: 16,
        originX: 0.5,
        originY: 0.5,
        animations: { run: { frames: [], fps: 8, loop: true } },
        defaultAnimation: 'idle',
        behaviors: [],
      },
    });
    const err = (await loadProject(new MemorySource(files)).catch((e) => e)) as ProjectLoadError;
    const paths = err.issues.map((i) => i.path);
    expect(paths).toContain('animations.run.frames');
    expect(paths).toContain('defaultAnimation');
  });
});

describe('format version 2: events, globals, text', () => {
  const sheet = (events: unknown[]) => ({ id: 'ev', name: 'Events', events });
  const event = (over: Record<string, unknown> = {}) => ({
    kind: 'event',
    id: 'e1',
    conditions: [{ id: 'c1', type: 'system.onStart', params: {} }],
    actions: [{ id: 'a1', type: 'object.destroy', object: 'box', params: {} }],
    children: [],
    ...over,
  });

  it('upgrades a version 1 project (saved fixture) in memory', async () => {
    const dir = fileURLToPath(new URL('./fixtures/v1', import.meta.url));
    const r = await loadProject(new NodeFileSource(dir));
    expect(r.migrated).toBe(true);
    expect(r.fromVersion).toBe(1);
    expect(r.bundle.project.formatVersion).toBe(FORMAT_VERSION);
    expect(r.bundle.project.globals).toEqual({});
    expect(r.bundle.events).toEqual({});
  });

  it('upgrades a version 2 project (saved fixture, with events) in memory', async () => {
    const dir = fileURLToPath(new URL('./fixtures/v2', import.meta.url));
    const r = await loadProject(new NodeFileSource(dir));
    expect(r.migrated).toBe(true);
    expect(r.fromVersion).toBe(2);
    expect(r.bundle.project.formatVersion).toBe(FORMAT_VERSION);
    expect(Object.keys(r.bundle.events)).toEqual(['level1-events']);
  });

  it('validates state machines', async () => {
    const sm = {
      initial: 'idle',
      states: [
        { id: 'idle', name: 'Idle', x: 0, y: 0, events: [] },
        { id: 'idle', name: 'Again', x: 0, y: 0, events: [{ kind: 'event', id: 'e', conditions: [], actions: [{ id: 'a', type: 'object.destroy', object: 'ghost', params: {} }], children: [] }] },
      ],
      transitions: [
        { id: 't1', from: '*', to: 'idle', conditions: [] },
        { id: 't2', from: 'nowhere', to: 'gone', conditions: [] },
      ],
    };
    const files = minimalFiles({
      'objects/box.json': { id: 'box', kind: 'box', name: 'Box', width: 10, height: 10, color: '#f00', originX: 0, originY: 0, behaviors: [], stateMachine: sm },
    });
    const err = (await loadProject(new MemorySource(files)).catch((e) => e)) as ProjectLoadError;
    const msgs = err.issues.map((i) => `${i.path}|${i.message}`);
    expect(msgs).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^stateMachine\.states\[1\]\.id\|duplicate state id "idle"/),
        expect.stringMatching(/^stateMachine\.states\[1\]\.events\[0\]\.actions\[0\]\.object\|no object has id "ghost"/),
        expect.stringMatching(/^stateMachine\.transitions\[1\]\.from\|no state has id "nowhere"/),
        expect.stringMatching(/^stateMachine\.transitions\[1\]\.to\|no state has id "gone"/),
      ]),
    );
    expect(msgs.some((m) => m.startsWith('stateMachine.transitions[0]'))).toBe(false); // "*" is allowed
  });

  it('loads event sheets and links them to scenes', async () => {
    const files = minimalFiles({ 'events/ev.json': sheet([event(), { kind: 'comment', id: 'n1', text: 'hi' }]) });
    const s = JSON.parse(files['scenes/s1.json']!);
    s.eventSheet = 'ev';
    files['scenes/s1.json'] = JSON.stringify(s);
    const { bundle, files: f } = await loadProject(new MemorySource(files));
    expect(bundle.events.ev?.events).toHaveLength(2);
    expect(f.events.ev).toBe('events/ev.json');
  });

  it('reports bad event sheets: missing objects, duplicate ids, unknown kinds, dangling links', async () => {
    const files = minimalFiles({
      'events/ev.json': sheet([
        event({ actions: [{ id: 'a1', type: 'object.destroy', object: 'ghost', params: {} }] }),
        event({ id: 'e1' }),
        { kind: 'mystery', id: 'm1' },
      ]),
    });
    const s = JSON.parse(files['scenes/s1.json']!);
    s.eventSheet = 'nope';
    files['scenes/s1.json'] = JSON.stringify(s);
    const err = (await loadProject(new MemorySource(files)).catch((e) => e)) as ProjectLoadError;
    const msgs = err.issues.map((i) => `${i.file}|${i.path}|${i.message}`);
    expect(msgs).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/events\/ev.json\|events\[0\]\.actions\[0\]\.object\|no object has id "ghost"/),
        expect.stringMatching(/events\[1\]\.id\|duplicate id "e1"/),
        expect.stringMatching(/events\[2\]\.kind\|/),
        expect.stringMatching(/scenes\/s1.json\|eventSheet\|no event sheet has id "nope"/),
      ]),
    );
  });

  it('validates global variable names and text objects', async () => {
    const files = minimalFiles({
      'objects/label.json': { id: 'label', kind: 'text', name: 'Label', text: 'Hi', width: 50, height: 10, fontSize: 8, color: '#fff', align: 'middle', originX: 0, originY: 0, behaviors: [] },
    });
    const p = JSON.parse(files['project.json']!);
    p.globals = { 'bad name': 1, Lives: 3 };
    files['project.json'] = JSON.stringify(p);
    const err = (await loadProject(new MemorySource(files)).catch((e) => e)) as ProjectLoadError;
    const paths = err.issues.map((i) => i.path);
    expect(paths).toContain('globals.bad name');
    expect(paths).toContain('align');
    expect(paths).not.toContain('globals.Lives');
  });
});

describe('node file helpers', () => {
  it('refuses paths that leave the project folder', () => {
    expect(() => resolveInside('/proj', '../etc/passwd')).toThrow();
    expect(() => resolveInside('/proj', 'scenes/../../x')).toThrow();
    expect(resolveInside('/proj', 'scenes/a.json')).toBe(join('/proj', 'scenes/a.json'));
  });

  it('writes stable JSON that round-trips through the loader', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ps-'));
    try {
      const files = minimalFiles();
      for (const [path, text] of Object.entries(files)) await writeJsonFile(dir, path, JSON.parse(text));
      const { bundle } = await loadProject(new NodeFileSource(dir));
      expect(bundle.objects.box?.name).toBe('Box');
      const text = await readFile(join(dir, 'objects/box.json'), 'utf8');
      expect(text).toBe(stableStringify(JSON.parse(text)));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
