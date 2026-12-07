import { cp, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonFile } from '@pocket-studio/format/node';
import type { TemplateInfo } from '../shared/api.js';

/** Starter projects offered by "New project". Each is a folder in examples/. */
export const TEMPLATES: TemplateInfo[] = [
  {
    id: 'platformer',
    name: 'Platformer',
    description: 'Run and jump through a level. Coins, a score and pits are already set up.',
  },
  {
    id: 'topdown',
    name: 'Top-down',
    description: 'Walk around a little world seen from above, with walls and gems to find.',
  },
  {
    id: 'blank',
    name: 'Blank',
    description: 'Coloured boxes, no art: a player that runs and jumps, and some blocks. Swap in your own art later.',
  },
];

/** Turn a project name into a safe folder name. */
export function folderName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return cleaned || 'My Game';
}

async function isEmptyOrMissing(dir: string): Promise<boolean> {
  try {
    if (!(await stat(dir)).isDirectory()) return false;
    return (await readdir(dir)).length === 0;
  } catch {
    return true;
  }
}

/**
 * Copy a starter into a new folder inside `parentDir` and give it a name.
 * Never overwrites: if "My Game" exists, uses "My Game 2", and so on.
 * Returns the new project's folder.
 */
export async function createFromTemplate(templatesRoot: string, templateId: string, parentDir: string, name: string): Promise<string> {
  const template = TEMPLATES.find((t) => t.id === templateId);
  if (!template) throw new Error(`Unknown starter "${templateId}"`);
  const base = folderName(name);
  let dest = join(parentDir, base);
  for (let n = 2; !(await isEmptyOrMissing(dest)); n++) dest = join(parentDir, `${base} ${n}`);
  await cp(join(templatesRoot, template.id), dest, {
    recursive: true,
    filter: (src) => !src.includes('.engine'),
  });
  const project = JSON.parse(await readFile(join(dest, 'project.json'), 'utf8'));
  project.name = name.trim() || 'My Game';
  await writeJsonFile(dest, 'project.json', project);
  return dest;
}
