import { Game } from '@pocket-studio/runtime';
import type { LoadResponse, PocketBridge } from '../shared/api.js';

declare global {
  interface Window {
    pocket?: PocketBridge;
    /** Exposed for automated smoke tests and debugging from the console. */
    __game?: Game;
    __firstFrameMs?: number;
  }
}

/** Where projects come from: Electron (real folders) or the Vite dev server (browser preview). */
interface Host {
  initial(): Promise<LoadResponse>;
  choose: (() => Promise<LoadResponse | null>) | null;
  assetUrl(path: string): string;
}

const electronHost = (b: PocketBridge): Host => ({
  initial: async () => b.loadProject(await b.initialProject()),
  choose: async () => {
    const dir = await b.chooseProject();
    return dir ? b.loadProject(dir) : null;
  },
  assetUrl: b.assetUrl,
});

const webHost: Host = {
  initial: async () => (await fetch('./__project/bundle.json')).json(),
  choose: null,
  assetUrl: (p) => `./__project/asset/${p.split('/').map(encodeURIComponent).join('/')}`,
};

const host = window.pocket ? electronHost(window.pocket) : webHost;
const params = new URLSearchParams(location.search);

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>('game');
const statsEl = $('stats');
const playBtn = $<HTMLButtonElement>('play');
const statsBtn = $<HTMLButtonElement>('stats-toggle');
const openBtn = $<HTMLButtonElement>('open');
const hint = $('hint');

let game: Game | null = null;
let statsVisible = params.has('stats') || params.has('bench');

openBtn.hidden = !host.choose;
$('error-open').hidden = !host.choose;

async function open(res: LoadResponse) {
  game?.dispose();
  game = null;
  window.__game = undefined;
  $('error').hidden = true;
  $('project-name').textContent = res.ok ? res.bundle.project.name : res.root;

  if (!res.ok) {
    showError(res.error, res.issues.map((i) => ({ where: `${i.file}${i.path ? ` → ${i.path}` : ''}`, msg: i.message })));
    return;
  }
  try {
    const g = new Game({ canvas, bundle: res.bundle, assetUrl: host.assetUrl, inputTarget: window });
    await g.load();
    const bench = Number(params.get('bench') ?? 0);
    if (bench > 0) spawnBlobs(g, bench);
    g.start();
    game = g;
    window.__game = g;
    requestAnimationFrame(() => {
      window.__firstFrameMs ??= performance.now();
    });
    updatePlayButton();
    canvas.focus();
  } catch (e) {
    showError((e as Error).message, []);
  }
}

function showError(message: string, issues: { where: string; msg: string }[]) {
  $('error-message').textContent = message;
  const list = $('error-issues');
  list.replaceChildren(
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

/** Stress test: fill the scene with bouncing sprites. */
function spawnBlobs(g: Game, n: number) {
  const objects = Object.values(g.bundle.objects);
  const target = objects.find((o) => o.id === 'blob') ?? objects.find((o) => o.kind === 'sprite') ?? objects[0];
  if (!target) return;
  const w = g.world;
  for (let i = 0; i < n; i++) w.spawn(target.id, w.rng.range(16, w.width - 16), w.rng.range(16, w.height - 16));
}

function togglePause() {
  if (!game) return;
  game.paused = !game.paused;
  updatePlayButton();
}

function updatePlayButton() {
  playBtn.textContent = game?.paused ? 'Play' : 'Pause';
}

function restart() {
  game?.restart();
  if (game?.paused) togglePause();
  canvas.focus();
}

async function chooseProject() {
  if (!host.choose) return;
  const res = await host.choose();
  if (res) await open(res);
}

function setStatsVisible(v: boolean) {
  statsVisible = v;
  statsEl.hidden = !v;
  statsBtn.classList.toggle('on', v);
}

function renderStats() {
  if (statsVisible && game) {
    const s = game.stats;
    const fpsClass = s.fps >= 58 ? 'good' : s.fps >= 45 ? 'warn' : 'bad';
    statsEl.innerHTML =
      `<b class="${fpsClass}">${s.fps}</b> fps<br>` +
      `logic <b>${s.logicMs.toFixed(2)}</b> ms<br>` +
      `render <b>${s.renderMs.toFixed(2)}</b> ms<br>` +
      `objects <b>${s.instances.toLocaleString()}</b><br>` +
      `sprites drawn <b>${s.quads.toLocaleString()}</b><br>` +
      `draw calls <b>${s.drawCalls}</b><br>` +
      `tick <b>${s.tick.toLocaleString()}</b>`;
  }
  setTimeout(renderStats, 250);
}

playBtn.onclick = togglePause;
$('restart').onclick = restart;
$('stress').onclick = () => game && spawnBlobs(game, 1000);
statsBtn.onclick = () => setStatsVisible(!statsVisible);
openBtn.onclick = chooseProject;
$('error-open').onclick = chooseProject;

window.addEventListener('keydown', (e) => {
  if (e.code === 'F5') {
    e.preventDefault();
    restart();
  } else if (e.code === 'F8') {
    e.preventDefault();
    togglePause();
  } else if (e.code === 'F3') {
    e.preventDefault();
    setStatsVisible(!statsVisible);
  } else if (e.code === 'KeyO' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    void chooseProject();
  }
});

// Fade the controls hint after the first key press.
window.addEventListener('keydown', () => hint.classList.add('gone'), { once: true });

setStatsVisible(statsVisible);
renderStats();
host.initial().then(open, (e) => showError(`Could not load the project: ${(e as Error).message}`, []));
