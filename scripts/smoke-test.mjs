// End-to-end smoke test: builds the editor UI, serves it, opens it in a real
// Chromium, and checks the example project actually runs.
//
//   npm run test:e2e                      (uses Playwright's Chromium or CHROME_PATH)
//   CHROME_PATH=/usr/bin/google-chrome npm run test:e2e
//
// Saves screenshots to test-results/ so a human can eyeball the render.
import { spawn, execSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';

const PORT = 4173;
const BASE = `http://localhost:${PORT}/`;
mkdirSync('test-results', { recursive: true });

const chromePath =
  process.env.CHROME_PATH ?? ['/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => existsSync(p));

// Hard limit: if anything hangs (browser launch, server), fail loudly instead of running forever.
const watchdog = setTimeout(() => {
  console.error('\n✗ Smoke test timed out after 3 minutes');
  stopServer();
  process.exit(1);
}, 180_000);

execSync('npm run build -w @pocket-studio/editor', { stdio: 'inherit' });

// Run Vite directly with node (not through npx/sh) in its own process group,
// so stopping it can't leave a stray server holding the script open.
const serverLog = [];
const server = spawn(
  process.execPath,
  ['../../node_modules/vite/bin/vite.js', 'preview', '--configLoader', 'runner', '--port', String(PORT), '--strictPort'],
  { cwd: 'apps/editor', stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' },
);
server.stdout.on('data', (d) => serverLog.push(String(d)));
server.stderr.on('data', (d) => serverLog.push(String(d)));
function stopServer() {
  if (server.exitCode !== null) return;
  try {
    if (process.platform !== 'win32') process.kill(-server.pid, 'SIGTERM');
    else server.kill();
  } catch {
    server.kill('SIGKILL');
  }
}
const failures = [];
const check = (ok, msg) => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${msg}`);
  if (!ok) failures.push(msg);
};

let browser;
try {
  console.log('\nStarting preview server…');
  await waitForServer(BASE);
  console.log(`Launching Chromium (${chromePath ?? 'Playwright default'})…`);
  browser = await chromium.launch({
    executablePath: chromePath,
    timeout: 30_000,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  console.log('\nExample project');
  const t0 = Date.now();
  await page.goto(BASE);
  await page.waitForFunction(() => window.__game && window.__firstFrameMs, null, { timeout: 15000 });
  const firstFrame = await page.evaluate(() => window.__firstFrameMs);
  check(true, `first frame drawn ${Math.round(firstFrame)} ms after page start (${Date.now() - t0} ms wall)`);
  await page.waitForTimeout(1500);
  const s1 = await page.evaluate(() => ({ ...window.__game.stats }));
  check(s1.instances === 10, `10 objects in the scene (got ${s1.instances})`);
  check(s1.quads === 10, `10 sprites drawn (got ${s1.quads})`);
  check(s1.drawCalls <= 4, `batched into ≤4 draw calls (got ${s1.drawCalls})`);
  check(s1.tick > 60, `logic is ticking (tick ${s1.tick})`);
  console.log(`    fps ${s1.fps} with 10 objects`);
  await page.screenshot({ path: 'test-results/01-example.png' });

  // Hold right arrow: the hero should walk right and switch to its walk animation.
  const heroBefore = await page.evaluate(() => window.__game.world.getInstance('hero1').x);
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(500);
  const walking = await page.evaluate(() => window.__game.world.getInstance('hero1').animation);
  await page.keyboard.up('ArrowRight');
  const heroAfter = await page.evaluate(() => window.__game.world.getInstance('hero1').x);
  check(heroAfter - heroBefore > 20, `hero moved right with the arrow key (${(heroAfter - heroBefore).toFixed(1)} px)`);
  check(walking === 'walk', `hero played its walk animation (${walking})`);

  // Check pixels actually reached the canvas (not just a blank clear colour).
  // Render a frame and read it back before the browser presents (and clears) it.
  const distinctColours = await page.evaluate(() => {
    const g = window.__game;
    g.render(1);
    const gl = g.renderer.gl;
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    const d = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, d);
    const set = new Set();
    for (let i = 0; i < d.length; i += 4) set.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
    return set.size;
  });
  check(distinctColours >= 8, `canvas shows real artwork (${distinctColours} distinct colours sampled)`);

  console.log('\nStress test: 5,000 extra sprites');
  await page.goto(`${BASE}?bench=5000`);
  await page.waitForFunction(() => window.__game, null, { timeout: 15000 });
  await page.waitForTimeout(3500);
  const s2 = await page.evaluate(() => ({ ...window.__game.stats }));
  await page.screenshot({ path: 'test-results/02-bench-5000.png' });
  check(s2.instances === 5010, `5,010 objects running (got ${s2.instances})`);
  check(s2.drawCalls <= 4, `still only ${s2.drawCalls} draw calls`);
  console.log(
    `    fps ${s2.fps}, logic ${s2.logicMs.toFixed(2)} ms, render ${s2.renderMs.toFixed(2)} ms per frame` +
      ' (software rendering here; a real GPU is much faster)',
  );
  check(s2.logicMs < 8, `logic under 8 ms per frame (${s2.logicMs.toFixed(2)} ms)`);

  check(errors.length === 0, `no console errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
} catch (e) {
  failures.push(String(e?.message ?? e));
  console.error(`\n✗ ${e?.stack ?? e}`);
  if (serverLog.length) console.error(`\nPreview server output:\n${serverLog.join('')}`);
} finally {
  await browser?.close().catch(() => {});
  stopServer();
  clearTimeout(watchdog);
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('\nAll smoke checks passed. Screenshots in test-results/');
process.exit(0);

async function waitForServer(url) {
  for (let i = 0; i < 200; i++) {
    if (server.exitCode !== null) throw new Error(`Preview server exited early:\n${serverLog.join('')}`);
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Preview server did not start within 30 s:\n${serverLog.join('')}`);
}
