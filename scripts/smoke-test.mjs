// End-to-end smoke test: builds the editor UI, serves it, opens it in a real
// Chromium, and checks the example projects actually run.
//
//   npm run test:e2e                      (uses Playwright's Chromium or CHROME_PATH)
//   CHROME_PATH=/usr/bin/google-chrome npm run test:e2e
//
// Saves screenshots to test-results/ so a human can eyeball the render.
import { spawn, execSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';

mkdirSync('test-results', { recursive: true });
const chromePath =
  process.env.CHROME_PATH ?? ['/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => existsSync(p));

const servers = [];
const failures = [];
const check = (ok, msg) => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${msg}`);
  if (!ok) failures.push(msg);
};

// Hard limit: if anything hangs (browser launch, server), fail loudly instead of running forever.
const watchdog = setTimeout(() => {
  console.error('\n✗ Smoke test timed out after 3 minutes');
  stopServers();
  process.exit(1);
}, 180_000);

execSync('npm run build -w @pocket-studio/editor', { stdio: 'inherit' });

let browser;
try {
  console.log('\nStarting preview servers…');
  const testScene = await startServer('examples/test-scene', 4173);
  const platformer = await startServer('examples/platformer', 4174);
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
  const stats = () => page.evaluate(() => ({ ...window.__game.stats }));
  const hero = () =>
    page.evaluate(() => {
      const h = window.__game.world.getInstance('hero1');
      return { x: h.x, y: h.y, animation: h.animation };
    });
  const open = async (url) => {
    await page.goto(url);
    await page.waitForFunction(() => window.__game && window.__firstFrameMs, null, { timeout: 15000 });
  };

  // ---------------------------------------------------------------- test scene
  console.log('\nTest scene');
  const t0 = Date.now();
  await open(testScene);
  const firstFrame = await page.evaluate(() => window.__firstFrameMs);
  check(true, `first frame drawn ${Math.round(firstFrame)} ms after page start (${Date.now() - t0} ms wall)`);
  await page.waitForTimeout(1500);
  const s1 = await stats();
  check(s1.instances === 10, `10 objects in the scene (got ${s1.instances})`);
  check(s1.quads === 10, `10 sprites drawn (got ${s1.quads})`);
  check(s1.drawCalls <= 4, `batched into ≤4 draw calls (got ${s1.drawCalls})`);
  check(s1.tick > 60, `logic is ticking (tick ${s1.tick})`);
  console.log(`    fps ${s1.fps} with 10 objects`);
  await page.screenshot({ path: 'test-results/01-test-scene.png' });

  const before = await hero();
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(500);
  const walking = await hero();
  await page.keyboard.up('ArrowRight');
  check(walking.x - before.x > 20, `hero moved right with the arrow key (${(walking.x - before.x).toFixed(1)} px)`);
  check(walking.animation === 'walk', `hero played its walk animation (${walking.animation})`);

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
  await page.goto(`${testScene}?bench=5000`);
  await page.waitForFunction(() => window.__game, null, { timeout: 15000 });
  await page.waitForTimeout(3500);
  const s2 = await stats();
  await page.screenshot({ path: 'test-results/02-bench-5000.png' });
  check(s2.instances === 5010, `5,010 objects running (got ${s2.instances})`);
  check(s2.drawCalls <= 4, `still only ${s2.drawCalls} draw calls`);
  console.log(
    `    fps ${s2.fps}, logic ${s2.logicMs.toFixed(2)} ms, render ${s2.renderMs.toFixed(2)} ms per frame` +
      ' (software rendering here; a real GPU is much faster)',
  );
  check(s2.logicMs < 8, `logic under 8 ms per frame (${s2.logicMs.toFixed(2)} ms)`);

  // ---------------------------------------------------------------- platformer
  console.log('\nPlatformer starter');
  await open(platformer);
  await page.waitForTimeout(800);
  const p0 = await page.evaluate(() => {
    const w = window.__game.world;
    const h = w.getInstance('hero1');
    return { onGround: h.behaviors.find((b) => b.type === 'platformer').onGround, cam: { ...w.camera } };
  });
  check(p0.onGround, 'hero is standing on the ground');
  await page.screenshot({ path: 'test-results/03-platformer-start.png' });

  const start = await hero();
  await page.keyboard.down('Space');
  await page.waitForTimeout(150);
  const midJump = await hero();
  await page.keyboard.up('Space');
  check(start.y - midJump.y > 10, `Space makes the hero jump (${(start.y - midJump.y).toFixed(1)} px up)`);
  check(midJump.animation === 'jump', `jump animation plays (${midJump.animation})`);

  await page.waitForTimeout(600);
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(1500);
  const running = await hero();
  const cam = await page.evaluate(() => ({ ...window.__game.world.camera }));
  await page.screenshot({ path: 'test-results/04-platformer-running.png' });
  await page.keyboard.up('ArrowRight');
  check(running.x - start.x > 100, `hero runs right (${(running.x - start.x).toFixed(0)} px)`);
  check(running.animation === 'run' || running.animation === 'fall' || running.animation === 'jump', `run animation plays (${running.animation})`);
  // Camera keeps the hero near the middle of the 320 px view (with a little smoothing lag).
  const offCentre = running.x - (cam.x + 160);
  check(cam.x > p0.cam.x && Math.abs(offCentre) < 24, `camera follows the hero (hero ${offCentre.toFixed(1)} px from view centre)`);

  check(errors.length === 0, `no console errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
} catch (e) {
  failures.push(String(e?.message ?? e));
  console.error(`\n✗ ${e?.stack ?? e}`);
  for (const s of servers) if (s.log.length) console.error(`\nServer output (${s.project}):\n${s.log.join('')}`);
} finally {
  await browser?.close().catch(() => {});
  stopServers();
  clearTimeout(watchdog);
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('\nAll smoke checks passed. Screenshots in test-results/');
process.exit(0);

/**
 * Serve the built editor UI for one project. Vite runs directly with node (not
 * through npx/sh) in its own process group, so stopping it can't leave a stray
 * server holding the script open.
 */
async function startServer(project, port) {
  const proc = spawn(
    process.execPath,
    ['../../node_modules/vite/bin/vite.js', 'preview', '--configLoader', 'runner', '--port', String(port), '--strictPort'],
    {
      cwd: 'apps/editor',
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: { ...process.env, PS_PROJECT: resolve(project) },
    },
  );
  const entry = { proc, project, log: [] };
  servers.push(entry);
  proc.stdout.on('data', (d) => entry.log.push(String(d)));
  proc.stderr.on('data', (d) => entry.log.push(String(d)));
  const url = `http://localhost:${port}/`;
  for (let i = 0; i < 200; i++) {
    if (proc.exitCode !== null) throw new Error(`Preview server for ${project} exited early:\n${entry.log.join('')}`);
    try {
      if ((await fetch(url)).ok) return url;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Preview server for ${project} did not start within 30 s:\n${entry.log.join('')}`);
}

function stopServers() {
  for (const { proc } of servers) {
    if (proc.exitCode !== null) continue;
    try {
      if (process.platform !== 'win32') process.kill(-proc.pid, 'SIGTERM');
      else proc.kill();
    } catch {
      proc.kill('SIGKILL');
    }
  }
}
