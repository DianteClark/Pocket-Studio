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
      formatVersion: 1,
      name: 'T',
      resolution: { width: 100, height: 100 },
      startScene: 's1',
      pixelArt: true,
      backgroundColor: '#000',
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
