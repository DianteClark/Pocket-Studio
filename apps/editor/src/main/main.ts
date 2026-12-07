import { app, BrowserWindow, dialog, ipcMain, net, protocol } from 'electron';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveInside } from '@pocket-studio/format/node';
import { loadProjectResponse } from './load.js';

const startedAt = Date.now();

// Project assets are served from a custom scheme so the renderer never gets
// raw file-system access: ps-asset://project/art/hero.png
protocol.registerSchemesAsPrivileged([
  { scheme: 'ps-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

let projectRoot: string | null = null;
let win: BrowserWindow | null = null;

const settingsFile = () => join(app.getPath('userData'), 'settings.json');

function readSettings(): { lastProject?: string } {
  try {
    return JSON.parse(readFileSync(settingsFile(), 'utf8'));
  } catch {
    return {};
  }
}

function writeSettings(s: { lastProject?: string }) {
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
}

/** The example project bundled with the app: opened on first run. */
function exampleProject(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'examples', 'test-scene')
    : join(app.getAppPath(), '..', '..', 'examples', 'test-scene');
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 640,
    minHeight: 400,
    backgroundColor: '#14141c',
    show: false, // shown when ready, so there's no white flash
    title: 'Pocket Studio',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.once('ready-to-show', () => {
    win?.show();
    if (process.env.PS_STARTUP_LOG) console.log(`[pocket-studio] window ready in ${Date.now() - startedAt} ms`);
  });
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(join(__dirname, '..', 'renderer', 'index.html'));

  // Automated self-test: PS_SELFTEST=out.png launches, waits for the game to
  // run, saves a screenshot plus startup timings, then quits.
  const selftest = process.env.PS_SELFTEST;
  if (selftest) {
    win.webContents.once('did-finish-load', async () => {
      const w = win!;
      const deadline = Date.now() + 15000;
      let info: { ok: boolean; firstFrameMs?: number; stats?: unknown } = { ok: false };
      while (Date.now() < deadline) {
        info = await w.webContents.executeJavaScript(
          `({ ok: !!window.__game && !!window.__firstFrameMs, firstFrameMs: window.__firstFrameMs, stats: window.__game && { ...window.__game.stats } })`,
        );
        if (info.ok) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const launchToFirstFrame = Date.now() - startedAt;
      await new Promise((r) => setTimeout(r, 1500));
      const stats = await w.webContents.executeJavaScript(`window.__game && { ...window.__game.stats }`);
      writeFileSync(selftest, (await w.webContents.capturePage()).toPNG());
      console.log(JSON.stringify({ selftest: info.ok ? 'pass' : 'fail', launchToFirstFrameMs: launchToFirstFrame, stats }));
      app.exit(info.ok ? 0 : 1);
    });
  }
}

app.whenReady().then(() => {
  protocol.handle('ps-asset', async (req) => {
    if (!projectRoot) return new Response('No project open', { status: 404 });
    const rel = decodeURIComponent(new URL(req.url).pathname.replace(/^\/+/, ''));
    let file: string;
    try {
      file = resolveInside(projectRoot, rel);
    } catch {
      return new Response('Forbidden', { status: 403 });
    }
    const res = await net.fetch(pathToFileURL(file).toString());
    // The editor page is a different origin from ps-asset://, and WebGL only
    // accepts cross-origin images that are explicitly CORS-approved.
    const headers = new Headers(res.headers);
    headers.set('Access-Control-Allow-Origin', '*');
    headers.set('Cache-Control', 'no-store');
    return new Response(res.body, { status: res.status, headers });
  });

  ipcMain.handle('project:choose', async () => {
    const opts = { title: 'Open a Pocket Studio project folder', properties: ['openDirectory' as const] };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });

  ipcMain.handle('project:load', async (_e, dir: unknown) => {
    if (typeof dir !== 'string') throw new Error('Expected a folder path');
    const res = await loadProjectResponse(dir);
    if (res.ok) {
      projectRoot = dir;
      writeSettings({ ...readSettings(), lastProject: dir });
      win?.setTitle(`${res.bundle.project.name} — Pocket Studio`);
    }
    return res;
  });

  ipcMain.handle('project:initial', () => readSettings().lastProject ?? exampleProject());

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
