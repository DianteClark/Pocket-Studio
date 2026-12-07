/**
 * File-system helpers. Node / Electron main process only: never import this
 * from the runtime or the editor's renderer.
 */
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import type { FileSource } from './load.js';
import { stableStringify } from './stable-json.js';

/** Resolve a project-relative path, refusing anything that escapes the project folder. */
export function resolveInside(root: string, relPath: string): string {
  const full = normalize(join(root, relPath));
  const rel = relative(root, full);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path leaves the project folder: ${relPath}`);
  }
  return full;
}

export class NodeFileSource implements FileSource {
  constructor(readonly root: string) {}

  async readText(path: string): Promise<string> {
    return readFile(resolveInside(this.root, path), 'utf8');
  }

  async list(dir: string): Promise<string[]> {
    try {
      const entries = await readdir(resolveInside(this.root, dir), { withFileTypes: true });
      return entries.filter((e) => e.isFile()).map((e) => e.name);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
  }
}

/**
 * Save data as stable JSON. Writes to a temp file then renames, so a crash
 * mid-save never leaves a half-written project file.
 */
export async function writeJsonFile(root: string, relPath: string, data: unknown): Promise<void> {
  const full = resolveInside(root, relPath);
  await mkdir(dirname(full), { recursive: true });
  const tmp = `${full}.${process.pid}.tmp`;
  await writeFile(tmp, stableStringify(data), 'utf8');
  await rename(tmp, full);
}
