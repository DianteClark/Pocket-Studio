import { NewerFormatError, ProjectLoadError, loadProject } from '@pocket-studio/format';
import { NodeFileSource } from '@pocket-studio/format/node';
import type { LoadResponse } from '../shared/api.js';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

/** Load a project folder into a response the UI can show, never throwing. */
export async function loadProjectResponse(root: string): Promise<LoadResponse> {
  try {
    const r = await loadProject(new NodeFileSource(root));
    return { ok: true, root, bundle: r.bundle, migrated: r.migrated, files: r.files, images: await listImages(root) };
  } catch (e) {
    if (e instanceof ProjectLoadError) {
      return { ok: false, root, error: 'This project has problems that need fixing first.', issues: e.issues };
    }
    if (e instanceof NewerFormatError) return { ok: false, root, error: e.message, issues: [] };
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      return { ok: false, root, error: `No Pocket Studio project here (project.json not found).`, issues: [] };
    }
    return { ok: false, root, error: `Could not open project: ${err.message}`, issues: [] };
  }
}

/**
 * Image files in the project (project-relative paths, sorted), for pickers
 * like "New tileset". Skips hidden folders (.engine, .git) and node_modules.
 */
export async function listImages(root: string, dir = '', out: string[] = [], depth = 0): Promise<string[]> {
  if (depth > 6 || out.length > 2000) return out;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(join(root, dir), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (e.isDirectory()) await listImages(root, rel, out, depth + 1);
    else if (/\.(png|gif|jpe?g|webp)$/i.test(e.name)) out.push(rel);
  }
  return depth === 0 ? out.sort() : out;
}
