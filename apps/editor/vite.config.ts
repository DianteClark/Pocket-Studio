import { readFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Connect, type Plugin } from 'vite';
import { resolveInside } from '@pocket-studio/format/node';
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

/**
 * Lets the editor UI run in a normal browser during development, without
 * Electron: serves the project at /__project/bundle.json and its files at
 * /__project/asset/<path>, and reloads the page when project files change.
 * Point it at any project with PS_PROJECT=/path/to/project.
 */
function projectServer(): Plugin {
  const handler: Connect.NextHandleFunction = async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://x');
    try {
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
      server.middlewares.use('/__project', handler);
      server.watcher.add(projectDir);
      server.watcher.on('change', (file) => {
        if (resolve(file).startsWith(projectDir)) server.ws.send({ type: 'full-reload' });
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use('/__project', handler);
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
