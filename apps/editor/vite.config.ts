import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Connect, type Plugin } from 'vite';
import { resolveInside, writeJsonFile } from '@pocket-studio/format/node';
import { isWritablePath, type FileWrite } from './src/shared/api.js';
import { loadProjectResponse } from './src/main/load.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const projectDir = resolve(process.env.PS_PROJECT ?? resolve(here, '../../examples/platformer'));

const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.json': 'application/json',
};

let lastWrite = 0;

function readBody(req: Connect.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      body += c;
      if (body.length > 50_000_000) reject(new Error('Too large'));
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

/**
 * Lets the editor UI run in a normal browser during development, without
 * Electron: serves the project at /__project/bundle.json and its files at
 * /__project/asset/<path>, and reloads the page when project files change.
 * Point it at any project with PS_PROJECT=/path/to/project.
 */
function projectServer(): Plugin {
  const makeHandler = (allowWrite: boolean): Connect.NextHandleFunction => async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://x');
    try {
      if (url.pathname === '/write' && req.method === 'POST') {
        if (!allowWrite) {
          res.statusCode = 403;
          res.end('Saving is disabled on this server');
          return;
        }
        const writes = JSON.parse(await readBody(req)) as FileWrite[];
        for (const w of writes) {
          if (!isWritablePath(w.path)) {
            res.statusCode = 403;
            res.end(`Not allowed to write ${w.path}`);
            return;
          }
        }
        lastWrite = Date.now();
        for (const w of writes) await writeJsonFile(projectDir, w.path, w.data);
        res.end('ok');
        return;
      }
      if (url.pathname === '/bundle.json') {
        const body = JSON.stringify(await loadProjectResponse(projectDir));
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(body);
        return;
      }
      if (url.pathname.startsWith('/asset/')) {
        const rel = decodeURIComponent(url.pathname.slice('/asset/'.length));
        const data = await readFile(resolveInside(projectDir, rel));
        res.setHeader('Content-Type', MIME[extname(rel).toLowerCase()] ?? 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        res.end(data);
        return;
      }
    } catch {
      res.statusCode = 404;
      res.end('Not found');
      return;
    }
    next();
  };
  return {
    name: 'pocket-studio-project',
    configureServer(server) {
      // The dev server is for working on a project, so saving is on.
      server.middlewares.use('/__project', makeHandler(true));
      // Reload when project files change outside the editor (not from our own saves: the editor already has them).
      server.watcher.add(projectDir);
      server.watcher.on('change', (file) => {
        if (!resolve(file).startsWith(projectDir)) return;
        if (Date.now() - lastWrite < 1500) return;
        server.ws.send({ type: 'full-reload' });
      });
    },
    configurePreviewServer(server) {
      // Preview serves built files; saving only when explicitly allowed (used by the smoke test on a temp copy).
      server.middlewares.use('/__project', makeHandler(process.env.PS_ALLOW_WRITE === '1'));
    },
  };
}

export default defineConfig({
  root: resolve(here, 'src/renderer'),
  base: './',
  plugins: [projectServer()],
  build: {
    outDir: resolve(here, 'dist/renderer'),
    emptyOutDir: true,
    target: 'es2022',
  },
  server: { port: 5173 },
  preview: { port: 4173 },
});
