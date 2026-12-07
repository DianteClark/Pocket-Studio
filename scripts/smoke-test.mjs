// End-to-end smoke test: builds the editor UI, serves it, and drives it in a
// real Chromium like a person would: select, drag, undo, paint, delete,
// autosave, play, reload.
//
//   npm run test:e2e                      (uses Playwright's Chromium or CHROME_PATH)
//   CHROME_PATH=/usr/bin/google-chrome npm run test:e2e
//
// Editing happens on a temporary copy of the platformer starter, never the
// real example. Screenshots go to test-results/ for a human to eyeball.
import { spawn, execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
const tempProject = mkdtempSync(join(tmpdir(), 'pocket-smoke-'));
cpSync('examples/platformer', tempProject, { recursive: true });

// Hard limit: if anything hangs (browser launch, server), fail loudly instead of running forever.
const watchdog = setTimeout(() => {
  console.error('\n✗ Smoke test timed out after 3 minutes');
  cleanup();
  process.exit(1);
}, 180_000);

execSync('npm run build -w @pocket-studio/editor', { stdio: 'inherit' });

let browser;
try {
  console.log('\nStarting preview servers…');
  const testScene = await startServer(resolve('examples/test-scene'), 4173, false);
  const platformer = await startServer(tempProject, 4174, true);
  console.log(`Launching Chromium (${chromePath ?? 'Playwright default'})…`);
  browser = await chromium.launch({
    executablePath: chromePath,
    timeout: 30_000,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 820 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  const openEditor = async (url) => {
    await page.goto(url);
    await page.waitForFunction(() => window.__editor && window.__firstFrameMs, null, { timeout: 15000 });
    await page.waitForTimeout(300);
  };
  const play = async () => {
    await page.click('#play');
    await page.waitForFunction(() => window.__game && window.__game.stats.tick > 0, null, { timeout: 15000 });
  };
  const stop = async () => {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !window.__game, null, { timeout: 5000 });
  };
  const stats = () => page.evaluate(() => ({ ...window.__game.stats }));
  const gameHero = () =>
    page.evaluate(() => {
      const h = window.__game.world.getInstance('hero1');
      return { x: h.x, y: h.y, animation: h.animation };
    });
  const docInst = (id) => page.evaluate((id) => {
    const f = window.__editor.doc.find(id);
    return f ? { ...f.inst, layer: f.layer.id } : null;
  }, id);
  /** Page coordinates of the centre of an instance in the scene view. */
  const centreOf = (id) =>
    page.evaluate((id) => {
      const v = window.__editor.view;
      const r = v.screenRect(id);
      const b = v.el.getBoundingClientRect();
      return { x: b.left + (r.left + r.right) / 2, y: b.top + (r.top + r.bottom) / 2 };
    }, id);
  /** Page coordinates of a scene position. */
  const scenePoint = (x, y) =>
    page.evaluate(({ x, y }) => {
      const v = window.__editor.view;
      const s = v.toScreen(x, y);
      const b = v.el.getBoundingClientRect();
      return { x: b.left + s.x, y: b.top + s.y };
    }, { x, y });

  // ================================================================ editor
  console.log('\nEditor');
  const t0 = Date.now();
  await openEditor(platformer);
  const firstFrame = await page.evaluate(() => window.__firstFrameMs);
  check(firstFrame < 2000, `editor ready ${Math.round(firstFrame)} ms after page start (${Date.now() - t0} ms wall)`);
  check((await page.textContent('#project-name')) === 'Platformer Starter', 'project name shown');
  check((await page.locator('.palette-item').count()) === 5, 'objects palette lists all 5 object types');
  await page.screenshot({ path: 'test-results/01-editor.png' });

  // Select the hero by clicking it.
  const heroPos = await centreOf('hero1');
  await page.mouse.click(heroPos.x, heroPos.y);
  const selected = await page.evaluate(() => [...window.__editor.doc.selection]);
  check(selected.length === 1 && selected[0] === 'hero1', `clicking the hero selects it (${selected.join(',')})`);
  check((await page.textContent('.inspector h3')) === 'Hero', 'inspector shows the hero');

  // Drag it 3 grid cells right: should land exactly 48 px over (snapped).
  const before = await docInst('hero1');
  await page.mouse.move(heroPos.x, heroPos.y);
  await page.mouse.down();
  const zoom = await page.evaluate(() => window.__editor.view.cam.zoom);
  for (let i = 1; i <= 10; i++) await page.mouse.move(heroPos.x + (50 * zoom * i) / 10, heroPos.y);
  await page.mouse.up();
  const moved = await docInst('hero1');
  // The hero is centred on its x, so snapping puts its left edge (x - 8) on a 16 px grid line.
  check((moved.x - 8) % 16 === 0 && Math.abs(moved.x - before.x - 50) <= 8 && moved.y === before.y,
    `dragging snaps the object's edge to the grid (moved ${moved.x - before.x} px, left edge at ${moved.x - 8})`);
  check(Number(await page.inputValue('.inspector input[type=number]')) === moved.x, 'inspector X updates after the drag');

  // Undo / redo.
  await page.keyboard.press('Control+z');
  check((await docInst('hero1')).x === before.x, 'Ctrl+Z undoes the move');
  await page.keyboard.press('Control+Shift+z');
  check((await docInst('hero1')).x === moved.x, 'Ctrl+Shift+Z redoes it');

  // Type a new Y into the inspector.
  const yInput = page.locator('.inspector input[type=number]').nth(1);
  await yInput.fill('224');
  await yInput.press('Enter');
  check((await docInst('hero1')).y === 224, 'typing in the inspector moves the object');

  // Paint planks into the sky on the Level layer, as a 4-cell stroke.
  await page.click('.layer-row[data-layer-id="level"]');
  await page.click('.palette-item[data-object-id="plank"]');
  check(await page.evaluate(() => window.__editor.view.tool.kind === 'paint'), 'picking an object switches to painting');
  const countBefore = await page.evaluate(() => window.__editor.doc.layer('level').instances.length);
  const a = await scenePoint(192 + 8, 96 + 8);
  const b = await scenePoint(192 + 3 * 16 + 8, 96 + 8);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(a.x + ((b.x - a.x) * i) / 8, a.y);
  await page.mouse.up();
  const painted = await page.evaluate(() =>
    window.__editor.doc.layer('level').instances.filter((i) => i.object === 'plank' && i.y === 96).map((i) => i.x).sort((p, q) => p - q),
  );
  check(JSON.stringify(painted) === '[192,208,224,240]', `painting fills grid cells (${JSON.stringify(painted)})`);
  // Same stroke again must not stack duplicates.
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 8 });
  await page.mouse.up();
  const countAfter = await page.evaluate(() => window.__editor.doc.layer('level').instances.length);
  check(countAfter - countBefore === 4, `repainting the same cells adds nothing (${countAfter - countBefore} added in total)`);

  // Right-drag erases one of them.
  const e1 = await scenePoint(240 + 8, 96 + 8);
  await page.mouse.move(e1.x, e1.y);
  await page.mouse.down({ button: 'right' });
  await page.mouse.up({ button: 'right' });
  const afterErase = await page.evaluate(() => window.__editor.doc.layer('level').instances.length);
  check(afterErase === countAfter - 1, 'right-click erases while painting');
  await page.keyboard.press('Escape');
  check(await page.evaluate(() => window.__editor.view.tool.kind === 'select'), 'Esc returns to the select tool');

  // Marquee-select the painted tiles and delete one with the Delete key.
  const m0 = await scenePoint(188, 90);
  const m1 = await scenePoint(214, 110);
  await page.mouse.move(m0.x, m0.y);
  await page.mouse.down();
  await page.mouse.move(m1.x, m1.y, { steps: 5 });
  await page.mouse.up();
  const marquee = await page.evaluate(() => window.__editor.doc.selection.size);
  check(marquee === 2, `dragging a box selects what it touches (${marquee} selected)`);
  await page.keyboard.press('Delete');
  const afterDelete = await page.evaluate(() => window.__editor.doc.layer('level').instances.length);
  check(afterDelete === afterErase - 2, 'Delete removes the selection');
  await page.screenshot({ path: 'test-results/02-editor-edited.png' });

  // Autosave writes the scene to disk as valid, stable JSON.
  await page.waitForFunction(() => window.__editor.doc.dirty.size === 0, null, { timeout: 5000 });
  check((await page.textContent('#save-status')) === 'All changes saved', 'autosave finishes and says so');
  const saved = JSON.parse(readFileSync(join(tempProject, 'scenes/level1.json'), 'utf8'));
  const savedHero = saved.layers.find((l) => l.id === 'player').instances.find((i) => i.id === 'hero1');
  check(savedHero.x === moved.x && savedHero.y === 224, `hero position saved to disk (${savedHero.x}, ${savedHero.y})`);
  const savedPlanks = saved.layers.find((l) => l.id === 'level').instances.filter((i) => i.object === 'plank' && i.y === 96);
  check(savedPlanks.length === 1, `painted objects saved to disk (${savedPlanks.length} left after erase + delete)`);
  const raw = readFileSync(join(tempProject, 'scenes/level1.json'), 'utf8');
  check(raw.endsWith('\n') && raw.indexOf('"backgroundColor"') < raw.indexOf('"height"'), 'saved file uses sorted, stable JSON');

  // Play runs the edited scene; Esc returns to the editor.
  await play();
  const g0 = await gameHero();
  check(Math.abs(g0.x - moved.x) < 1, 'Play runs the edited level (hero starts where it was dragged)');
  await page.waitForTimeout(600);
  const h0 = await gameHero();
  await page.keyboard.down('Space');
  await page.waitForTimeout(150);
  const h1 = await gameHero();
  await page.keyboard.up('Space');
  check(h0.y - h1.y > 10, `the hero jumps in Play mode (${(h0.y - h1.y).toFixed(1)} px)`);
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(1200);
  await page.screenshot({ path: 'test-results/03-playing.png' });
  await page.keyboard.up('ArrowRight');
  const ps = await stats();
  check(ps.drawCalls <= 8, `play mode batches the level into ${ps.drawCalls} draw calls`);
  await stop();
  check(await page.isVisible('.scene-view'), 'Esc stops the game and returns to the editor');
  check((await docInst('hero1')).x === moved.x, 'playing does not change the scene being edited');

  // Reload: the edits are still there.
  await openEditor(platformer);
  check((await docInst('hero1')).x === moved.x, 'edits survive a reload');

  // ================================================================ events
  console.log('\nEvents');
  await page.keyboard.press('Control+2');
  await page.waitForSelector('.events-view .ev-event');
  check((await page.locator('.ev-event').count()) === 4, 'starter has 4 events');
  check(await page.isHidden('#events-badge'), 'starter events have no problems');
  await page.screenshot({ path: 'test-results/05-events.png' });

  // Build "On action pressed → Add 5 to Coins" through the dialog.
  await page.click('.ev-tools .btn.primary');
  await page.click('.ace-dialog .subject:has-text("Controls")');
  await page.click('.ace-dialog .def-item:has-text("On button pressed")');
  await page.selectOption('.ace-dialog select', 'action');
  await page.click('.ace-dialog .btn.primary:has-text("Done")');
  const newEvent = page.locator('.ev-event').last();
  await newEvent.locator('.btn.add-ace:has-text("Add action")').click();
  await page.click('.ace-dialog .subject:has-text("System")');
  await page.click('.ace-dialog .def-item:has-text("Add to global variable")');
  await page.selectOption('.ace-dialog select', 'Coins');
  const amount = page.locator('.ace-dialog input.expr');
  await amount.fill('Coinz + 5');
  check(await page.locator('.ace-dialog .btn.primary:has-text("Done")').isDisabled(), 'a typo in an expression disables Done');
  check((await page.textContent('.ace-dialog .field-msg')).includes('Unknown name "Coinz"'), 'the typo is explained under the field');
  await amount.fill('5');
  await page.click('.ace-dialog .btn.primary:has-text("Done")');
  const lastText = await newEvent.innerText();
  check(/On action pressed/.test(lastText) && /Add 5 to Coins/.test(lastText), `new event reads as a sentence (${lastText.replace(/\s+/g, ' ').trim()})`);
  check(await page.isHidden('#events-badge'), 'the new event has no problems');

  // Undo / redo the action.
  await page.keyboard.press('Control+z');
  check(!/Add 5 to Coins/.test(await page.locator('.ev-event').last().innerText()), 'Ctrl+Z removes the action');
  await page.keyboard.press('Control+Shift+z');
  check(/Add 5 to Coins/.test(await page.locator('.ev-event').last().innerText()), 'Ctrl+Shift+Z puts it back');

  // A broken event is flagged, then fixed.
  await page.evaluate(() => {
    const doc = window.__editor.doc;
    doc.editSheet(doc.sheet.id, 'Break', (sh) => {
      sh.events.at(-1).actions[0].params.value = 'Nope';
    });
  });
  await page.waitForSelector('#events-badge:not([hidden])');
  check((await page.textContent('#events-badge')) === '1', 'a broken expression shows a problem badge');
  check((await page.locator('.ace.broken').count()) === 1, 'the broken action is marked in the sheet');
  await page.keyboard.press('Control+z');
  await page.waitForSelector('#events-badge[hidden]', { state: 'attached' });

  // Saved to disk.
  await page.waitForFunction(() => window.__editor.doc.dirty.size === 0, null, { timeout: 5000 });
  const sheetFile = JSON.parse(readFileSync(join(tempProject, 'events/level1-events.json'), 'utf8'));
  check(sheetFile.events.length === 5 && sheetFile.events.at(-1).actions[0].params.value === 5, 'the event sheet is saved to disk');

  // Play: the rules work.
  await play();
  const g = () => page.evaluate(() => ({ coins: window.__game.globals.get('Coins'), text: window.__game.world.instancesOf('scoreText')[0]?.text, count: window.__game.world.instancesOf('coin').length, tick: window.__game.world.tick }));
  await page.waitForTimeout(300);
  check((await g()).text === 'Coins: 0 / 9', `score text starts at "Coins: 0 / 9" (${(await g()).text})`);
  await page.keyboard.press('KeyX');
  await page.waitForTimeout(150);
  check((await g()).coins === 5, `pressing X runs the new event (Coins ${(await g()).coins})`);
  await page.evaluate(() => {
    const w = window.__game.world;
    const coin = w.instancesOf('coin')[0];
    const hero = w.getInstance('hero1');
    hero.x = coin.x;
    hero.y = coin.y + 8;
  });
  await page.waitForTimeout(150);
  const afterCoin = await g();
  check(afterCoin.coins === 6 && afterCoin.count === 8 && afterCoin.text === 'Coins: 6 / 9', `touching a coin collects it (${afterCoin.text}, ${afterCoin.count} left)`);
  await page.screenshot({ path: 'test-results/06-coin-collected.png' });
  await page.evaluate(() => {
    const h = window.__game.world.getInstance('hero1');
    h.x = 22 * 16 + 8;
    h.y = 230;
  });
  await page.waitForFunction(() => window.__game.world.tick >= 1 && window.__game.world.tick < 30 && window.__game.world.instancesOf('coin').length === 9, null, { timeout: 5000 });
  check((await g()).text === 'Coins: 0 / 9', 'falling into a pit restarts the level and resets the score');
  await stop();
  await page.keyboard.press('Control+1');
  check(await page.isVisible('.scene-view'), 'Ctrl+1 returns to the scene');

  // ================================================================ live editing
  console.log('\nLive editing');
  await play();
  await page.click('#split');
  check(await page.isVisible('.scene-view'), 'Edit while playing shows the editor next to the game');
  // Tag the running world: if anything restarted the game, the tag would be gone.
  const tick0 = await page.evaluate(() => {
    window.__game.world.__smokeTag = 'still-the-same-game';
    return window.__game.world.tick;
  });

  // Tune the hero's jump in the inspector while the game runs.
  const heroBox = await centreOf('hero1');
  await page.mouse.click(heroBox.x, heroBox.y);
  const jumpField = page.locator('.behavior:has-text("Platformer") label:has-text("Jump strength") input');
  await jumpField.fill('420');
  await jumpField.press('Enter');
  await page.waitForFunction(() => {
    const h = window.__game.world.getInstance('hero1');
    return h.behaviors.find((b) => b.type === 'platformer').jumpStrength === 420;
  }, null, { timeout: 3000 });
  check(true, 'changing Jump strength applies to the running game');

  // Drag a coin in the editor: it moves in the game too.
  // A coin that's visible in the (half-width) editor view.
  const liveCoin = await page.evaluate(() => {
    const v = window.__editor.view;
    const b = v.el.getBoundingClientRect();
    return window.__game.world.instancesOf('coin').map((c) => c.id).find((id) => {
      const r = v.screenRect(id);
      return r && r.left > 10 && r.right < b.width - 10 && r.top > 10 && r.bottom < b.height - 10;
    });
  });
  const coinBefore = await page.evaluate((id) => window.__game.world.getInstance(id).x, liveCoin);
  const cp = await centreOf(liveCoin);
  await page.mouse.move(cp.x, cp.y);
  await page.mouse.down();
  const z = await page.evaluate(() => window.__editor.view.cam.zoom);
  await page.mouse.move(cp.x + 32 * z, cp.y, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(100);
  const coinAfter = await page.evaluate((id) => window.__game.world.getInstance(id).x, liveCoin);
  const coinInEditor = (await docInst(liveCoin)).x;
  check(coinAfter === coinInEditor && coinAfter - coinBefore > 20, `dragging a coin moves it in the running game (${coinAfter - coinBefore} px, matching the editor)`);
  const after = await page.evaluate(() => ({ tick: window.__game.world.tick, tag: window.__game.world.__smokeTag }));
  check(after.tag === 'still-the-same-game' && after.tick > tick0, `the game kept running through the edits, no restart (tick ${tick0} → ${after.tick})`);
  await page.screenshot({ path: 'test-results/07-edit-while-playing.png' });

  // Undo the jump change: the game follows.
  await page.click('#game');
  await page.click('#undo');
  await page.click('#undo');
  await page.waitForFunction(() => window.__game.world.getInstance('hero1').behaviors.find((b) => b.type === 'platformer').jumpStrength === 300, null, { timeout: 3000 });
  check(true, 'undo applies to the running game as well');
  await page.click('#play');
  await page.waitForFunction(() => !window.__game, null, { timeout: 5000 });

  // Play from here: P starts with the hero at the mouse.
  const spot = await scenePoint(200, 150);
  await page.mouse.move(spot.x, spot.y);
  await page.keyboard.press('KeyP');
  await page.waitForFunction(() => window.__game && window.__game.world.tick > 0, null, { timeout: 10000 });
  const placed = await page.evaluate(() => ({ x: window.__game.world.getInstance('hero1').x, cam: window.__game.world.camera.x }));
  check(Math.abs(placed.x - 200) < 4, `P plays from the mouse position (hero at x ${placed.x.toFixed(0)})`);
  await stop();

  // ================================================================ rewind
  console.log('\nRewind');
  await play();
  check(await page.isVisible('#timeline'), 'the rewind timeline shows while playing');
  await page.keyboard.down('ArrowRight');
  await page.keyboard.down('Space');
  await page.waitForTimeout(400);
  await page.keyboard.up('Space');
  await page.waitForTimeout(900);
  await page.keyboard.up('ArrowRight');
  await page.keyboard.press('F8');
  await page.waitForTimeout(100);
  const live = await page.evaluate(() => ({ tick: window.__game.world.tick, x: window.__game.world.getInstance('hero1').x, snap: window.__game.world.snapshot() }));
  check((await page.textContent('#tl-label')).startsWith('Paused at'), `F8 pauses (${await page.textContent('#tl-label')})`);

  // Drag the playhead back to a third of the way.
  const track = await page.locator('#tl-track').boundingBox();
  await page.mouse.move(track.x + track.width * 0.33, track.y + track.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width * 0.3, track.y + track.height / 2, { steps: 3 });
  await page.mouse.up();
  const rewound = await page.evaluate(() => ({ tick: window.__game.world.tick, x: window.__game.world.getInstance('hero1').x }));
  check(rewound.tick < live.tick * 0.5 && rewound.x < live.x, `dragging the timeline rewinds (tick ${live.tick} → ${rewound.tick}, hero x ${live.x.toFixed(0)} → ${rewound.x.toFixed(0)})`);
  check((await page.textContent('#tl-label')).startsWith('Rewound to'), 'the label says it is rewound');
  await page.screenshot({ path: 'test-results/08-rewound.png' });

  await page.click('#game');
  const beforeStep = await page.evaluate(() => window.__game.world.tick);
  await page.keyboard.press('Period');
  const afterStep = await page.evaluate(() => window.__game.world.tick);
  check(afterStep === beforeStep + 1, `"." steps forward one frame (${beforeStep} → ${afterStep}, rewound at ${rewound.tick})`);
  await page.keyboard.press('Comma');
  check((await page.evaluate(() => window.__game.world.tick)) === rewound.tick, '"," steps back one frame');

  // Replay to the end: with nothing changed, it lands exactly where play did.
  await page.click('#tl-replay');
  await page.waitForFunction((t) => window.__game.world.tick >= t && window.__game.paused, live.tick, { timeout: 10000 });
  const replayed = await page.evaluate(() => window.__game.world.snapshot());
  check(replayed === live.snap, 'Replay reproduces the run exactly');

  // Rewind and continue from the past: the old future is dropped.
  await page.evaluate(() => window.__game.seek(60));
  await page.click('#tl-toggle');
  await page.waitForTimeout(200);
  const resumed = await page.evaluate(() => ({ paused: window.__game.paused, end: window.__game.timeline.end, tick: window.__game.world.tick }));
  check(!resumed.paused && resumed.end < live.tick && resumed.end === resumed.tick, `▶ continues from the rewound moment (recording now ends at ${resumed.end})`);
  await stop();

  // ================================================================ debugger
  console.log('\nDebugger');
  await page.keyboard.press('Control+1');
  await play();
  await page.waitForFunction(() => window.__game.world.tick > 20);
  const heroOnScreen = await page.evaluate(() => {
    const g = window.__game;
    const r = g.screenRectOf(g.world.getInstance('hero1'));
    const c = document.getElementById('game').getBoundingClientRect();
    return { x: c.left + r.left + r.width / 2, y: c.top + r.top + r.height / 2 };
  });
  await page.mouse.click(heroOnScreen.x, heroOnScreen.y);
  await page.waitForSelector('.debug-target');
  check((await page.textContent('.debug-target b')) === 'Hero', 'clicking the hero in the game inspects it');
  check(await page.isVisible('#debug-box'), 'the inspected object is outlined in the game');
  const why = await page.textContent('.debug');
  check(/Event 2.*didn’t run/s.test(why) && /Not touching any Coin; nearest \(coin\d+\) is [\d.]+ px away/.test(why), 'the debugger explains why event 2 didn’t run, with the distance');
  await page.screenshot({ path: 'test-results/09-debugger.png' });

  // Click the event in the debugger: the sheet opens beside the game with live marks.
  await page.click('.why-row:has-text("Event 2")');
  await page.waitForSelector('.events-view.live');
  await page.waitForTimeout(300);
  check(await page.isVisible('.scene-view') === false && await page.isVisible('.events-view'), 'clicking an event in the debugger shows it in the sheet');
  check((await page.locator('.ace.condition.cond-false').count()) >= 2, 'conditions are marked ✓ / ✗ live in the sheet');
  check((await page.textContent('.ev-event[data-id="start"] .ev-runs')) === '×1', 'events show how many times they ran');

  // Breakpoint on "collect": pause the moment a coin is picked up.
  const collectGutter = '.ev-event[data-id="collect"] > .ev-row .ev-gutter';
  await page.hover(collectGutter);
  await page.click(`${collectGutter} .bp-tool`);
  check(await page.isVisible(`${collectGutter}.bp .ev-bp`), 'a breakpoint dot appears on the event');
  await page.evaluate(() => {
    const w = window.__game.world;
    const coin = w.instancesOf('coin')[0];
    const hero = w.getInstance('hero1');
    hero.x = coin.x;
    hero.y = coin.y + 8;
  });
  await page.waitForFunction(() => window.__game.paused && window.__game.breakpointHit, null, { timeout: 5000 });
  await page.waitForTimeout(200);
  check((await page.textContent('#tl-label')).includes('Breakpoint: event 2 ran'), `the game pauses at the breakpoint (${await page.textContent('#tl-label')})`);
  check(await page.isVisible('.debug-break'), 'the debugger says which breakpoint paused the game');
  check((await page.evaluate(() => window.__game.globals.get('Coins'))) === 1, 'paused right after the event ran (Coins = 1)');
  await page.screenshot({ path: 'test-results/10-breakpoint.png' });

  // Rewind one frame: the debugger now shows the moment before the pickup.
  await page.click('#game');
  await page.keyboard.press('Comma');
  await page.waitForTimeout(250);
  check((await page.evaluate(() => window.__game.globals.get('Coins'))) === 0, 'rewinding a frame undoes the pickup');
  await page.hover(collectGutter);
  await page.click(`${collectGutter} .bp-tool`);
  await page.click('#game');
  await page.keyboard.press('F8');
  await page.waitForFunction(() => !window.__game.paused, null, { timeout: 3000 });
  check(true, 'F8 continues');
  await stop();

  // ================================================================ state machines
  console.log('\nState machines');
  await page.keyboard.press('Control+3');
  await page.waitForSelector('.states-view .sm-state');
  check((await page.locator('.sm-state').count()) === 2, 'the Hero starter has a 2-state machine');
  check((await page.textContent('.sm-state:has(.sm-start) .sm-name')) === 'Playing', 'Playing is the start state');
  check((await page.textContent('.sm-tlabel')) === 'Coin.Count = 0', 'the arrow reads as its condition');
  await page.screenshot({ path: 'test-results/11-states.png' });

  // Drag a state box: its position is saved (snapped to 8 px).
  const cel = await page.locator('.sm-state:has-text("Celebrating")').boundingBox();
  await page.mouse.move(cel.x + 40, cel.y + 30);
  await page.mouse.down();
  await page.mouse.move(cel.x + 80, cel.y + 70, { steps: 4 });
  await page.mouse.up();
  const heroFile = () => JSON.parse(readFileSync(join(tempProject, 'objects/hero.json'), 'utf8'));
  const savedNow = async () => page.waitForFunction(() => window.__editor.doc.dirty.size === 0, null, { timeout: 5000 });
  await savedNow();
  const movedState = heroFile().stateMachine.states.find((x) => x.id === 'celebrating');
  check(movedState.x === 432 && movedState.y === 112, `dragging a state moves it, snapped (${movedState.x}, ${movedState.y})`);

  // Add a "Dizzy" state: X makes the hero dizzy (a hop), and it recovers after 1 s.
  await page.click('.sm-toolbar .btn.primary:has-text("State")');
  const nameInput = page.locator('.sm-state-fields input');
  await nameInput.fill('Dizzy');
  await nameInput.press('Enter');
  await nameInput.blur();
  await page.waitForSelector('.sm-state:has-text("Dizzy")');
  check(true, 'a new state can be added and named');
  await page.click('.states-view .ev-tools .btn.primary');
  await page.click('.ace-dialog .subject:has-text("Hero")');
  await page.click('.ace-dialog .def-item:has-text("On entering state")');
  await page.click('.ace-dialog .btn.primary:has-text("Done")');
  await page.locator('.states-view .ev-event').last().locator('.btn.add-ace:has-text("Add action")').click();
  await page.click('.ace-dialog .subject:has-text("Hero")');
  await page.click('.ace-dialog .def-item:has-text("Jump / bounce")');
  await page.click('.ace-dialog .btn.primary:has-text("Done")');
  const dizzyEvent = await page.locator('.states-view .ev-event').last().innerText();
  check(/On entering state/.test(dizzyEvent) && /Jump with strength 300/.test(dizzyEvent), `the state's own events read as sentences (${dizzyEvent.replace(/\s+/g, ' ').trim()})`);

  await page.click('.sm-state:has-text("Playing")');
  await page.selectOption('.sm-to', { label: 'Dizzy' });
  await page.click('.ace-dialog .subject:has-text("Controls")');
  await page.click('.ace-dialog .def-item:has-text("On button pressed")');
  await page.selectOption('.ace-dialog select', 'action');
  await page.click('.ace-dialog .btn.primary:has-text("Done")');
  await page.click('.sm-state:has-text("Dizzy")');
  await page.selectOption('.sm-to', { label: 'Playing' });
  await page.click('.ace-dialog .subject:has-text("Hero")');
  await page.click('.ace-dialog .def-item:has-text("Time in state")');
  await page.click('.ace-dialog .btn.primary:has-text("Done")');
  check((await page.locator('.sm-tlabel').allTextContents()).includes('Time in state ≥ 1 s'), 'arrows can be added with conditions');
  check((await page.locator('.sm-toolbar .badge.error').count()) === 0, 'the machine has no problems');
  await savedNow();
  const sm = heroFile().stateMachine;
  check(sm.states.length === 3 && sm.transitions.length === 3 && sm.states.find((x) => x.name === 'Dizzy').events.length === 1, 'the machine is saved in the object file');

  // Undo removes the last arrow; redo brings it back.
  await page.click('.sm-diagram', { position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+z');
  check((await page.locator('.sm-tlabel').count()) === 2, 'Ctrl+Z removes the last arrow');
  await page.keyboard.press('Control+Shift+z');
  check((await page.locator('.sm-tlabel').count()) === 3, 'Ctrl+Shift+Z puts it back');

  // Play beside the diagram: the current state lights up and follows the game.
  await play();
  await page.click('#split');
  await page.waitForSelector('.sm-state.current');
  check((await page.textContent('.sm-state.current .sm-name')) === 'Playing', 'while playing, the current state lights up');
  await page.click('#game');
  await page.keyboard.press('KeyX');
  const dizzyId = sm.states.find((x) => x.name === 'Dizzy').id;
  await page.waitForFunction((id) => window.__game.world.getInstance('hero1').state === id, dizzyId, { timeout: 2000 });
  await page.waitForTimeout(200);
  check((await page.textContent('.sm-state.current .sm-name')) === 'Dizzy', 'pressing X moves the hero to Dizzy, live in the diagram');
  check((await page.evaluate(() => window.__game.world.getInstance('hero1').y)) < 224, 'entering Dizzy made the hero hop');
  const heroAt = await page.evaluate(() => {
    const g = window.__game;
    const r = g.screenRectOf(g.world.getInstance('hero1'));
    const c = document.getElementById('game').getBoundingClientRect();
    return { x: c.left + r.left + r.width / 2, y: c.top + r.top + r.height / 2 };
  });
  await page.mouse.click(heroAt.x, heroAt.y);
  await page.waitForSelector('.why-state');
  check((await page.textContent('.why-state')) === 'Dizzy', 'the debugger shows the inspected object\'s state');
  check(/Arrow Dizzy → Playing.*not taken/is.test(await page.textContent('.debug')), 'and why its arrows were or weren\'t taken');
  await page.screenshot({ path: 'test-results/12-states-live.png' });
  await page.waitForFunction(() => window.__game.world.getInstance('hero1').state === 'playing', null, { timeout: 3000 });
  check(true, 'after 1 s in Dizzy the hero goes back to Playing');
  await stop();

  // ================================================================ tiles
  console.log('\nTiles');
  await page.keyboard.press('Control+1');
  await page.waitForTimeout(200);
  const levelRows = () => page.evaluate(() => window.__editor.doc.layer('level').tiles.rows);
  const cellsOf = (rows, r, c0, c1) => (rows[r] ?? '').split(' ').slice(c0, c1 + 1).join(' ');
  const dragCells = async (c0, r0, c1, r1, button = 'left') => {
    const p0 = await scenePoint(c0 * 16 + 8, r0 * 16 + 8);
    const p1 = await scenePoint(c1 * 16 + 8, r1 * 16 + 8);
    await page.mouse.move(p0.x, p0.y);
    await page.mouse.down({ button });
    await page.mouse.move(p1.x, p1.y, { steps: 6 });
    await page.mouse.up({ button });
  };
  check((await page.locator('.tile-palette .terrain-item[data-terrain="ground"]').count()) === 1, 'the tile panel offers the Ground terrain');
  await page.click('.tile-palette .terrain-item[data-terrain="ground"]');
  check((await page.textContent('#status-tool')).startsWith('Painting Ground'), `picking a terrain switches to tile painting (${await page.textContent('#status-tool')})`);

  // A 3-cell brush stroke in the sky (row 8, columns 20–22): ends and middle get the right edges.
  await dragCells(20, 8, 22, 8);
  check(cellsOf(await levelRows(), 8, 20, 22) === '2 10 8', `a terrain stroke picks its edge tiles (${cellsOf(await levelRows(), 8, 20, 22)})`);
  await page.keyboard.press('Control+z');
  check(cellsOf(await levelRows(), 8, 20, 22).replace(/[ .]/g, '') === '', 'Ctrl+Z removes the whole stroke');
  await page.keyboard.press('Control+Shift+z');
  check(cellsOf(await levelRows(), 8, 20, 22) === '2 10 8', 'Ctrl+Shift+Z puts it back');

  // Rectangle (R): a 2×2 block below it joins up with it.
  await page.keyboard.press('r');
  await dragCells(21, 9, 22, 10);
  const rr = await levelRows();
  check(cellsOf(rr, 8, 20, 22) === '2 14 12' && cellsOf(rr, 9, 21, 22) === '7 13' && cellsOf(rr, 10, 21, 22) === '3 9', `the rectangle tool paints a block that joins the stroke (${cellsOf(rr, 8, 20, 22)} / ${cellsOf(rr, 9, 21, 22)} / ${cellsOf(rr, 10, 21, 22)})`);

  // Right-click erases a cell; the cells around it fix their edges.
  await page.keyboard.press('b');
  await dragCells(22, 9, 22, 9, 'right');
  const er = await levelRows();
  // (21,9) keeps ground above and below only; (22,8) and (22,10) keep only their left neighbour.
  check(cellsOf(er, 9, 21, 22) === '5' && cellsOf(er, 8, 22, 22) === '8' && cellsOf(er, 10, 22, 22) === '8', `erasing fixes the neighbours' edges (${cellsOf(er, 8, 22, 22)} / ${cellsOf(er, 9, 21, 22)} / ${cellsOf(er, 10, 22, 22)})`);
  await page.screenshot({ path: 'test-results/13-tiles.png' });

  // Alt+click picks up a tile: a decoration tile, then the terrain again.
  await page.click('.tile-palette .tile-sheet', { position: { x: 4, y: 4 } }); // tile 0
  await page.keyboard.down('Alt');
  const pick = await scenePoint(20 * 16 + 8, 8 * 16 + 8);
  await page.mouse.click(pick.x, pick.y);
  await page.keyboard.up('Alt');
  check(await page.evaluate(() => JSON.stringify(window.__editor.view.tool.brush)) === '{"kind":"terrain","terrain":"ground"}', 'Alt+click picks up the terrain under the mouse');

  // Collision: make the grass tuft (tile 16) solid, then undo.
  await page.click('.tile-modes .btn:has-text("Collision")');
  const sheet = await page.locator('.tile-palette .tile-sheet').boundingBox();
  await page.mouse.click(sheet.x + (sheet.width / 4) * 0.5, sheet.y + (sheet.height / 5) * 4.5);
  check(await page.evaluate(() => window.__editor.doc.bundle.tilesets.ground.tiles['16']?.solid) === 'solid', 'Collision mode: clicking a tile makes it solid');
  await page.keyboard.press('Control+z');
  check(await page.evaluate(() => window.__editor.doc.bundle.tilesets.ground.tiles['16']) === undefined, 'and undo puts it back');
  await page.click('.tile-modes .btn:has-text("Collision")');

  // Saved: the scene's tile rows, and the tileset file as stable JSON.
  await page.waitForFunction(() => window.__editor.doc.dirty.size === 0, null, { timeout: 5000 });
  const savedRows = JSON.parse(readFileSync(join(tempProject, 'scenes/level1.json'), 'utf8')).layers.find((l) => l.id === 'level').tiles.rows;
  check(cellsOf(savedRows, 8, 20, 22) === '2 14 8', `painted tiles are saved in the scene file (${cellsOf(savedRows, 8, 20, 22)})`);
  const tsRaw = readFileSync(join(tempProject, 'tilesets/ground.json'), 'utf8');
  check(tsRaw === readFileSync('examples/platformer/tilesets/ground.json', 'utf8'), 'the tileset file is back to how it was after the undo');

  // Paint a wall in front of the hero while the game runs: it blocks him at once.
  await play();
  await page.click('#split');
  await page.waitForTimeout(300);
  const tag = await page.evaluate(() => (window.__game.world.__tilesTag = 'same-game'));
  const heroCell = await page.evaluate(() => {
    const h = window.__game.world.getInstance('hero1');
    return { c: Math.floor(h.x / 16), r: Math.floor((h.y - 1) / 16) };
  });
  const wallC = heroCell.c + 3;
  // Bring that spot into view in the (half-width) editor.
  await page.evaluate(() => {
    window.__editor.doc.setSelection(['hero1']);
    window.__editor.view.centerOnSelection();
  });
  // (Ground is still the brush from the eyedropper above; clicking it again would toggle painting off.)
  if (!(await page.evaluate(() => window.__editor.view.tool.kind === 'tiles'))) await page.click('.tile-palette .terrain-item[data-terrain="ground"]');
  await page.keyboard.press('r');
  await dragCells(wallC, heroCell.r - 1, wallC, heroCell.r);
  await page.waitForFunction(({ c, r }) => window.__game.world.tileLayer('level').tiles.at(c, r) >= 0, { c: wallC, r: heroCell.r }, { timeout: 3000 });
  await page.click('#game');
  await page.keyboard.down('ArrowRight');
  await page.waitForTimeout(1200);
  await page.keyboard.up('ArrowRight');
  const blocked = await page.evaluate(() => window.__game.world.getInstance('hero1').right);
  check(Math.abs(blocked - wallC * 16) < 0.01, `a wall painted while playing blocks the hero straight away (right edge ${blocked.toFixed(2)}, wall at ${wallC * 16})`);
  check((await page.evaluate(() => window.__game.world.__tilesTag)) === tag, 'painting tiles live did not restart the game');
  await page.screenshot({ path: 'test-results/14-tiles-live.png' });
  await stop();

  // ================================================================ engine (test scene)
  console.log('\nEngine stress test');
  await openEditor(testScene);
  await play();
  // Render a frame and read it back before the browser presents (and clears) it.
  const distinctColours = await page.evaluate(() => {
    const g = window.__game;
    g.render(1);
    const gl = g.renderer.gl;
    const d = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
    gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, d);
    const set = new Set();
    for (let i = 0; i < d.length; i += 4) set.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
    return set.size;
  });
  check(distinctColours >= 8, `canvas shows real artwork (${distinctColours} distinct colours)`);
  await page.evaluate(() => {
    const w = window.__game.world;
    for (let i = 0; i < 5000; i++) w.spawn('blob', w.rng.range(16, w.width - 16), w.rng.range(16, w.height - 16));
  });
  await page.waitForTimeout(3500);
  const s2 = await stats();
  await page.screenshot({ path: 'test-results/04-bench-5000.png' });
  check(s2.instances === 5010, `5,010 objects running (got ${s2.instances})`);
  check(s2.drawCalls <= 4, `still only ${s2.drawCalls} draw calls`);
  console.log(
    `    fps ${s2.fps}, logic ${s2.logicMs.toFixed(2)} ms, render ${s2.renderMs.toFixed(2)} ms per frame` +
      ' (software rendering here; a real GPU is much faster)',
  );
  check(s2.logicMs < 8, `logic under 8 ms per frame (${s2.logicMs.toFixed(2)} ms)`);
  await stop();

  check(errors.length === 0, `no console errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
  const saveRefused = await page.evaluate(async () => (await fetch('./__project/write', { method: 'POST', body: '[]' })).status);
  check(saveRefused === 403, 'read-only preview server refuses writes');
} catch (e) {
  failures.push(String(e?.message ?? e));
  console.error(`\n✗ ${e?.stack ?? e}`);
  for (const s of servers) if (s.log.length) console.error(`\nServer output (${s.project}):\n${s.log.join('')}`);
} finally {
  await browser?.close().catch(() => {});
  cleanup();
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
async function startServer(project, port, allowWrite) {
  const proc = spawn(
    process.execPath,
    ['../../node_modules/vite/bin/vite.js', 'preview', '--configLoader', 'runner', '--port', String(port), '--strictPort'],
    {
      cwd: 'apps/editor',
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: { ...process.env, PS_PROJECT: project, PS_ALLOW_WRITE: allowWrite ? '1' : '' },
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

function cleanup() {
  for (const { proc } of servers) {
    if (proc.exitCode !== null) continue;
    try {
      if (process.platform !== 'win32') process.kill(-proc.pid, 'SIGTERM');
      else proc.kill();
    } catch {
      proc.kill('SIGKILL');
    }
  }
  rmSync(tempProject, { recursive: true, force: true });
}
