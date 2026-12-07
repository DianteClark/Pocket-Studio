import { FORMAT_VERSION } from './types.js';

/**
 * Upgrades raw project data from an older format version to the current one.
 * Each entry upgrades from version N to N + 1. Migrations work on raw parsed
 * JSON (not typed data) because old files don't match today's types.
 *
 * When adding one: bump FORMAT_VERSION, append a function here, and add a
 * fixture test under packages/format/test/fixtures/v<N>.
 */
export interface RawProject {
  project: Record<string, unknown>;
  scenes: Record<string, unknown>;
  objects: Record<string, unknown>;
  events: Record<string, unknown>;
  tilesets?: Record<string, unknown>;
}

type Migration = (raw: RawProject) => RawProject;

const MIGRATIONS: Record<number, Migration> = {
  // v1 → v2: event sheets and global variables arrived. Old projects simply have none.
  1: (raw) => {
    raw.project.globals ??= {};
    raw.events ??= {};
    return raw;
  },
  // v2 → v3: object types may have a state machine. Nothing to convert; the
  // version bump makes older Pocket Studio refuse v3 files instead of silently
  // dropping their state machines.
  2: (raw) => raw,
  // v3 → v4: tilesets and tile layers arrived. Old projects have none.
  3: (raw) => {
    raw.tilesets ??= {};
    return raw;
  },
};

export class NewerFormatError extends Error {
  constructor(readonly fileVersion: number) {
    super(
      `This project was saved by a newer version of Pocket Studio (format ${fileVersion}, ` +
        `this app reads up to ${FORMAT_VERSION}). Update Pocket Studio to open it.`,
    );
    this.name = 'NewerFormatError';
  }
}

/** Returns upgraded data and whether anything changed (so the editor can back up first). */
export function migrate(raw: RawProject): { raw: RawProject; migrated: boolean; fromVersion: number } {
  const fromVersion = Number(raw.project.formatVersion ?? 1);
  if (fromVersion > FORMAT_VERSION) throw new NewerFormatError(fromVersion);
  let version = fromVersion;
  let data = raw;
  while (version < FORMAT_VERSION) {
    const step = MIGRATIONS[version];
    if (!step) throw new Error(`No migration from format ${version} to ${version + 1}`);
    data = step(data);
    version += 1;
    data.project.formatVersion = version;
  }
  return { raw: data, migrated: version !== fromVersion, fromVersion };
}
