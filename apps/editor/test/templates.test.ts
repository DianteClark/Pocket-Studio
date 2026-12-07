import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { loadProject } from '@pocket-studio/format';
import { NodeFileSource } from '@pocket-studio/format/node';
import { createFromTemplate, folderName, TEMPLATES } from '../src/main/templates.js';

const EXAMPLES = fileURLToPath(new URL('../../../examples', import.meta.url));
const tmp = await mkdtemp(join(tmpdir(), 'ps-new-'));
afterAll(() => rm(tmp, { recursive: true, force: true }));

describe('New project from a starter', () => {
  for (const t of TEMPLATES) {
    it(`${t.name}: creates a named copy that loads, in well under a second`, async () => {
      const t0 = performance.now();
      const dir = await createFromTemplate(EXAMPLES, t.id, tmp, `My ${t.name} Game`);
      const { bundle } = await loadProject(new NodeFileSource(dir));
      const ms = performance.now() - t0;
      expect(bundle.project.name).toBe(`My ${t.name} Game`);
      expect(dir.endsWith(`My ${t.name} Game`)).toBe(true);
      expect(ms).toBeLessThan(1000);
    });
  }

  it('never overwrites an existing folder', async () => {
    await mkdir(join(tmp, 'Taken'), { recursive: true });
    await writeFile(join(tmp, 'Taken', 'keep.txt'), 'mine');
    const dir = await createFromTemplate(EXAMPLES, 'blank', tmp, 'Taken');
    expect(dir.endsWith('Taken 2')).toBe(true);
    expect(await readFile(join(tmp, 'Taken', 'keep.txt'), 'utf8')).toBe('mine');
  });

  it('makes safe folder names', () => {
    expect(folderName('  Cool: Game?  ')).toBe('Cool Game');
    expect(folderName('a/b\\c')).toBe('abc');
    expect(folderName('...')).toBe('My Game');
    expect(folderName('Dots...')).toBe('Dots');
  });

  it('rejects unknown starters', async () => {
    await expect(createFromTemplate(EXAMPLES, 'nope', tmp, 'X')).rejects.toThrow(/Unknown starter/);
  });
});
