import type { Issue, ProjectBundle } from '@pocket-studio/format';

/** Result of loading a project, shared by the Electron and web hosts. */
export type LoadResponse =
  | {
      ok: true;
      root: string;
      bundle: ProjectBundle;
      migrated: boolean;
      /** Which file each scene/object/event sheet id came from. */
      files: { scenes: Record<string, string>; objects: Record<string, string>; events: Record<string, string>; tilesets: Record<string, string> };
      /** Image files in the project, for pickers (e.g. "New tileset"). */
      images?: string[];
    }
  | { ok: false; root: string; error: string; issues: Issue[] };

/** What the preload script exposes to the editor UI as `window.pocket`. */
export interface PocketBridge {
  /** Show a folder picker; null if cancelled. */
  chooseProject(): Promise<string | null>;
  loadProject(dir: string): Promise<LoadResponse>;
  /** Last opened project, or the bundled example on first run. */
  initialProject(): Promise<string>;
  assetUrl(path: string): string;
  /** Save JSON files into the open project (written as stable JSON). */
  writeFiles(writes: FileWrite[]): Promise<void>;
  /** Starter projects for "New project". */
  templates(): Promise<TemplateInfo[]>;
  /** Where new projects go by default (Documents/Pocket Studio). */
  defaultLocation(): Promise<string>;
  /** Pick a folder to create a project in; null if cancelled. */
  chooseLocation(): Promise<string | null>;
  /** Create a project from a starter and open it. */
  createProject(req: { template: string; parent: string; name: string }): Promise<LoadResponse>;
}

export interface TemplateInfo {
  id: string;
  name: string;
  description: string;
}

export interface FileWrite {
  /** Project-relative path, e.g. "scenes/level1.json". */
  path: string;
  data: unknown;
}

/** Only project data files may be written by the editor UI. */
export function isWritablePath(path: string): boolean {
  if (path.includes('..') || path.startsWith('/') || path.includes('\\')) return false;
  return path === 'project.json' || /^(scenes|objects|events|tilesets)\/[A-Za-z0-9 _.-]+\.json$/.test(path);
}
