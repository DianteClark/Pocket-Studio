import type { FileWrite, LoadResponse, PocketBridge } from '../shared/api.js';
import { App, type Host } from './app.js';
import { openNewProjectDialog } from './editor/new-project.js';

declare global {
  interface Window {
    pocket?: PocketBridge;
    /** Set once the editor has drawn for the first time (startup timing / tests). */
    __firstFrameMs?: number;
  }
}

/** Where projects come from: Electron (real folders) or the Vite dev server (browser preview). */
interface ProjectHost extends Host {
  initial(): Promise<LoadResponse>;
  choose: (() => Promise<LoadResponse | null>) | null;
}

const electronHost = (b: PocketBridge): ProjectHost => ({
  initial: async () => b.loadProject(await b.initialProject()),
  choose: async () => {
    const dir = await b.chooseProject();
    return dir ? b.loadProject(dir) : null;
  },
  assetUrl: b.assetUrl,
  writeFiles: b.writeFiles,
});

const webHost: ProjectHost = {
  initial: async () => (await fetch('./__project/bundle.json')).json(),
  choose: null,
  assetUrl: (p) => `./__project/asset/${p.split('/').map(encodeURIComponent).join('/')}`,
  async writeFiles(writes: FileWrite[]) {
    const res = await fetch('./__project/write', { method: 'POST', body: JSON.stringify(writes) });
    if (!res.ok) throw new Error(await res.text());
  },
};

const host = window.pocket ? electronHost(window.pocket) : webHost;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

let app: App | null = null;

$('open').hidden = !host.choose;
$('new').hidden = !window.pocket;

async function newProject() {
  if (!window.pocket) return;
  await app?.saveNow();
  await openNewProjectDialog(window.pocket, (res) => void open(res));
}
$('new').onclick = () => void newProject();
$('error-open').hidden = !host.choose;

async function open(res: LoadResponse) {
  await app?.dispose();
  app = null;
  $('error').hidden = true;
  $('project-name').textContent = res.ok ? res.bundle.project.name : res.root;
  document.title = res.ok ? `${res.bundle.project.name} — Pocket Studio` : 'Pocket Studio';
  if (!res.ok) {
    document.body.classList.add('no-project');
    showError(res.error, res.issues.map((i) => ({ where: `${i.file}${i.path ? ` → ${i.path}` : ''}`, msg: i.message })));
    return;
  }
  document.body.classList.remove('no-project');
  try {
    app = new App(res, host);
    await app.start();
    requestAnimationFrame(() => {
      window.__firstFrameMs ??= performance.now();
    });
  } catch (e) {
    showError((e as Error).message, []);
  }
}

function showError(message: string, issues: { where: string; msg: string }[]) {
  $('error-message').textContent = message;
  $('error-issues').replaceChildren(
    ...issues.slice(0, 50).map((i) => {
      const li = document.createElement('li');
      const where = document.createElement('span');
      where.className = 'where';
      where.textContent = i.where;
      li.append(where, `: ${i.msg}`);
      return li;
    }),
  );
  $('error').hidden = false;
}

async function chooseProject() {
  if (!host.choose) return;
  await app?.saveNow();
  const res = await host.choose();
  if (res) await open(res);
}

$('open').onclick = chooseProject;
$('error-open').onclick = chooseProject;
window.addEventListener('keydown', (e) => {
  if (e.code === 'KeyO' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    void chooseProject();
  }
  if (e.code === 'KeyN' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    void newProject();
  }
});

host.initial().then(open, (e) => showError(`Could not load the project: ${(e as Error).message}`, []));
