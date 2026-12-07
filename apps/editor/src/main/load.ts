import { NewerFormatError, ProjectLoadError, loadProject } from '@pocket-studio/format';
import { NodeFileSource } from '@pocket-studio/format/node';
import type { LoadResponse } from '../shared/api.js';

/** Load a project folder into a response the UI can show, never throwing. */
export async function loadProjectResponse(root: string): Promise<LoadResponse> {
  try {
    const r = await loadProject(new NodeFileSource(root));
    return { ok: true, root, bundle: r.bundle, migrated: r.migrated, files: r.files };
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
