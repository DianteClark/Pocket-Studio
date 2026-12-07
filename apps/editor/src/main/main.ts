import { app, BrowserWindow, dialog, ipcMain, net, protocol } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveInside, writeJsonFile } from '@pocket-studio/format/node';
import { isWritablePath, type FileWrite } from '../shared/api.js';
import { loadProjectResponse } from './load.js';
import { createFromTemplate, TEMPLATES } from './templates.js';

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

/** Folder holding the starter projects (examples/ in development, bundled resources when packaged). */
function examplesRoot(): string {
  return app.isPackaged ? join(process.resourcesPath, 'examples') : join(app.getAppPath(), '..', '..', 'examples');
}

/** The example project bundled with the app: opened on first run. */
function exampleProject(): string {
  return join(examplesRoot(), 'platformer');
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

  // Automated self-test: PS_SELFTEST=out.png launches, waits for the editor,
  // saves a screenshot plus startup timings, presses Play, saves out-play.png,
  // then quits. Exits non-zero if the editor or the game fails to start.
  const selftest = process.env.PS_SELFTEST;
  if (selftest) {
    const poll = async (expr: string, ms: number) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (await win!.webContents.executeJavaScript(expr)) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    };
    win.webContents.once('did-finish-load', async () => {
      const w = win!;
      const editorOk = await poll('!!(window.__editor && window.__firstFrameMs)', 15000);
      const launchToEditorMs = Date.now() - startedAt;
      await new Promise((r) => setTimeout(r, 500));
      writeFileSync(selftest, (await w.webContents.capturePage()).toPNG());
      await w.webContents.executeJavaScript('window.__editor && window.__editor.startPlay()');
      const gameOk = await poll('!!(window.__game && window.__game.stats.tick > 30)', 15000);
      await new Promise((r) => setTimeout(r, 1200));
      const stats = await w.webContents.executeJavaScript('window.__game && { ...window.__game.stats }');
      writeFileSync(selftest.replace(/\.png$/, '') + '-play.png', (await w.webContents.capturePage()).toPNG());
      // New project → playing, through the real UI, timed.
      let newProjectMs: number | null = null;
      let newOk = true;
      /** The New project step that didn't happen in time, if any. */
      let newFailedAt: string | null = null;
      if (process.env.PS_PROJECTS_DIR) {
        const step = async (name: string, js: string, ms: number) => {
          if (newFailedAt) return;
          if (!(await poll(js, ms))) newFailedAt = name;
        };
        await w.webContents.executeJavaScript('window.__editor.stopPlay()');
        await w.webContents.executeJavaScript('window.__selftestOld = window.__editor; true');
        const t0 = Date.now();
        await w.webContents.executeJavaScript(`document.getElementById('new').click()`);
        await step('dialog opens', `!!document.querySelector('.template-card[data-template="platformer"]')`, 5000);
        if (!newFailedAt) await w.webContents.executeJavaScript(`document.querySelector('.new-project .btn.primary').click()`);
        // A new editor (not the one from before), showing the new project.
        await step('new project opens', `!!window.__editor && window.__editor !== window.__selftestOld && document.getElementById('project-name').textContent === 'My Game'`, 10000);
        if (!newFailedAt) await w.webContents.executeJavaScript(`document.getElementById('play').click()`);
        await step('game starts', '!!(window.__game && window.__game.stats.tick > 0)', 10000);
        newOk = !newFailedAt;
        newProjectMs = Date.now() - t0;
      }
      const ok = editorOk && gameOk && newOk;
      console.log(JSON.stringify({ selftest: ok ? 'pass' : 'fail', editorOk, gameOk, newOk, ...(newFailedAt ? { newFailedAt } : {}), launchToEditorMs, newProjectToPlayingMs: newProjectMs, stats }));
      app.exit(ok ? 0 : 1);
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

  ipcMain.handle('project:write', async (_e, writes: unknown) => {
    if (!projectRoot) throw new Error('No project open');
    if (!Array.isArray(writes)) throw new Error('Expected a list of files');
    for (const w of writes as FileWrite[]) {
      if (typeof w?.path !== 'string' || !isWritablePath(w.path)) throw new Error(`Not allowed to write ${String(w?.path)}`);
    }
    for (const w of writes as FileWrite[]) await writeJsonFile(projectRoot, w.path, w.data);
  });

  ipcMain.handle('project:templates', () => TEMPLATES);
  ipcMain.handle('project:defaultLocation', () => process.env.PS_PROJECTS_DIR ?? join(app.getPath('documents'), 'Pocket Studio'));
  ipcMain.handle('project:chooseLocation', async () => {
    const opts = { title: 'Where should the new project go?', properties: ['openDirectory' as const, 'createDirectory' as const] };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle('project:create', async (_e, req: { template: unknown; parent: unknown; name: unknown }) => {
    if (typeof req?.template !== 'string' || typeof req.parent !== 'string' || typeof req.name !== 'string') throw new Error('Bad request');
    mkdirSync(req.parent, { recursive: true });
    const dir = await createFromTemplate(examplesRoot(), req.template, req.parent, req.name);
    const res = await loadProjectResponse(dir);
    if (res.ok) {
      projectRoot = dir;
      writeSettings({ ...readSettings(), lastProject: dir });
      win?.setTitle(`${res.bundle.project.name} — Pocket Studio`);
    }
    return res;
  });

  // The last project, unless it has been moved or deleted since: then the starter.
  ipcMain.handle('project:initial', () => {
    const last = readSettings().lastProject;
    return last && existsSync(join(last, 'project.json')) ? last : exampleProject();
  });

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
