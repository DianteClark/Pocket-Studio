import { migrate, type RawProject } from './migrate.js';
import type { ProjectBundle } from './types.js';
import { formatIssues, validateBundle, type Issue } from './validate.js';

/**
 * Where project files come from. Implemented over the file system (Node /
 * Electron main process), over HTTP for web previews, or in memory for tests.
 */
export interface FileSource {
  /** Read a UTF-8 file by project-relative path ("scenes/level1.json"). */
  readText(path: string): Promise<string>;
  /** List file names (not paths) directly inside a project-relative folder. Missing folder → []. */
  list(dir: string): Promise<string[]>;
}

export interface ProjectFiles {
  scenes: Record<string, string>;
  objects: Record<string, string>;
  events: Record<string, string>;
  tilesets: Record<string, string>;
}

export class ProjectLoadError extends Error {
  constructor(readonly issues: Issue[]) {
    super(`Project has ${issues.length} problem${issues.length === 1 ? '' : 's'}:\n${formatIssues(issues)}`);
    this.name = 'ProjectLoadError';
  }
}

export interface LoadResult {
  bundle: ProjectBundle;
  /** True if the files were in an older format and were upgraded in memory. */
  migrated: boolean;
  fromVersion: number;
  /** Which file each scene/object/event sheet id was loaded from. */
  files: ProjectFiles;
}

async function readJson(source: FileSource, path: string, issues: Issue[]): Promise<unknown> {
  let text: string;
  try {
    text = await source.readText(path);
  } catch {
    issues.push({ file: path, path: '', message: 'file could not be read' });
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    issues.push({ file: path, path: '', message: `not valid JSON (${(e as Error).message})` });
    return undefined;
  }
}

async function readFolder(
  source: FileSource,
  dir: string,
  issues: Issue[],
): Promise<{ items: Record<string, unknown>; files: Record<string, string> }> {
  const items: Record<string, unknown> = {};
  const files: Record<string, string> = {};
  const names = (await source.list(dir)).filter((n) => n.endsWith('.json')).sort();
  for (const name of names) {
    const path = `${dir}/${name}`;
    const data = await readJson(source, path, issues);
    if (data === undefined) continue;
    const id = (data as { id?: unknown }).id;
    if (typeof id !== 'string') {
      issues.push({ file: path, path: 'id', message: 'missing id' });
      continue;
    }
    if (items[id]) {
      issues.push({ file: path, path: 'id', message: `duplicate id "${id}" (also in ${files[id]})` });
      continue;
    }
    items[id] = data;
    files[id] = path;
  }
  return { items, files };
}

/** Load, migrate and validate a whole project. Throws ProjectLoadError listing every problem. */
export async function loadProject(source: FileSource): Promise<LoadResult> {
  const issues: Issue[] = [];
  const project = await readJson(source, 'project.json', issues);
  if (project === undefined || typeof project !== 'object' || project === null) {
    if (issues.length === 0) issues.push({ file: 'project.json', path: '', message: 'should be an object' });
    throw new ProjectLoadError(issues);
  }
  const scenes = await readFolder(source, 'scenes', issues);
  const objects = await readFolder(source, 'objects', issues);
  const events = await readFolder(source, 'events', issues);
  const tilesets = await readFolder(source, 'tilesets', issues);
  if (issues.length) throw new ProjectLoadError(issues);

  const raw: RawProject = {
    project: project as Record<string, unknown>,
    scenes: scenes.items,
    objects: objects.items,
    events: events.items,
    tilesets: tilesets.items,
  };
  const m = migrate(raw);
  const bundle = m.raw as unknown as ProjectBundle;
  const files = { scenes: scenes.files, objects: objects.files, events: events.files, tilesets: tilesets.files };

  const problems = validateBundle(bundle, files);
  if (problems.length) throw new ProjectLoadError(problems);
  return { bundle, migrated: m.migrated, fromVersion: m.fromVersion, files };
}

/** In-memory FileSource, handy for tests and for projects created before first save. */
export class MemorySource implements FileSource {
  constructor(private files: Record<string, string>) {}
  async readText(path: string) {
    const f = this.files[path];
    if (f === undefined) throw new Error(`No such file: ${path}`);
    return f;
  }
  async list(dir: string) {
    const prefix = `${dir}/`;
    return Object.keys(this.files)
      .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
      .map((p) => p.slice(prefix.length));
  }
}
