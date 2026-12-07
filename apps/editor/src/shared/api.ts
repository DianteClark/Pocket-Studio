import type { Issue, ProjectBundle } from '@pocket-studio/format';

/** Result of loading a project, shared by the Electron and web hosts. */
export type LoadResponse =
  | { ok: true; root: string; bundle: ProjectBundle; migrated: boolean }
  | { ok: false; root: string; error: string; issues: Issue[] };

/** What the preload script exposes to the editor UI as `window.pocket`. */
export interface PocketBridge {
  /** Show a folder picker; null if cancelled. */
  chooseProject(): Promise<string | null>;
  loadProject(dir: string): Promise<LoadResponse>;
  /** Last opened project, or the bundled example on first run. */
  initialProject(): Promise<string>;
  assetUrl(path: string): string;
}
