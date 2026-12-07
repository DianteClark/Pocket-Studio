// Generates the Top-down and Blank starter projects (scenes, objects, events).
// The Platformer starter is hand-maintained in examples/platformer.
// Run: node scripts/gen-example-projects.mjs   (art: npm run gen:example-art)
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples');
const sort = (v) => (Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])])) : v);
const write = (project, path, data) => {
  const full = join(root, project, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, JSON.stringify(sort(data), null, 2) + '\n');
};
const sprite = (id, name, image, w, h, anims, def, behaviors = [], origin = [0, 0], extra = {}) => ({
  id, kind: 'sprite', name, image, frameWidth: w, frameHeight: h, originX: origin[0], originY: origin[1],
  animations: anims, defaultAnimation: def, behaviors, ...extra,
});
const still = (frame) => ({ frames: [frame], fps: 0, loop: false });
const layer = (id, name, instances, parallax = 1) => ({ id, name, parallaxX: parallax, parallaxY: parallax, visible: true, instances });

// =====================================================================
// Top-down
// =====================================================================
{
  const P = 'topdown';
  const W = 30, H = 20, T = 16;
  write(P, 'project.json', { formatVersion: 4, name: 'Top-down Starter', resolution: { width: 320, height: 180 }, startScene: 'world', pixelArt: true, backgroundColor: '#0e0e16', globals: { Gems: 0, Total: 0 } });
  write(P, 'objects/explorer.json', sprite('explorer', 'Explorer', 'art/explorer.png', 16, 16,
    { idle: { frames: [0, 1], fps: 2, loop: true }, walk: { frames: [2, 0, 3, 0], fps: 10, loop: true } }, 'idle', [
      { type: 'eightDirection', props: { speed: 80, walkAnimation: 'walk', idleAnimation: 'idle' } },
      { type: 'stayInScene', props: {} },
      { type: 'cameraFollow', props: { smoothing: 8, offsetX: 0, offsetY: 0 } },
    ], [0.5, 0.5]));
  write(P, 'objects/grass.json', sprite('grass', 'Grass', 'art/floor.png', 16, 16, { grass: still(0) }, 'grass'));
  write(P, 'objects/path.json', sprite('path', 'Path', 'art/floor.png', 16, 16, { path: still(1) }, 'path'));
  write(P, 'objects/wall.json', sprite('wall', 'Wall', 'art/wall.png', 16, 16, { wall: still(0) }, 'wall', [{ type: 'solid', props: { oneWay: false } }]));
  write(P, 'objects/gem.json', sprite('gem', 'Gem', 'art/gem.png', 12, 12, { sparkle: { frames: [0, 1, 2, 3], fps: 6, loop: true } }, 'sparkle', [], [0.5, 0.5]));
  write(P, 'objects/gemText.json', { id: 'gemText', kind: 'text', name: 'GemText', text: 'Gems: 0', width: 180, height: 13, fontSize: 8, color: '#ffffff', shadow: '#1b1b2e', align: 'left', originX: 0, originY: 0, behaviors: [] });

  const ground = [];
  const walls = [];
  const isPath = (x, y) => y === 10 || x === 15 || (y === 4 && x > 4 && x < 12);
  const isWall = (x, y) =>
    x === 0 || y === 0 || x === W - 1 || y === H - 1 || // border
    (x >= 5 && x <= 11 && (y === 6 || y === 14) && x !== 8) || // a little house
    ((x === 5 || x === 11) && y > 6 && y < 14) ||
    (x >= 19 && x <= 25 && y === 5) || (x === 22 && y >= 13 && y <= 17) || (y === 15 && x >= 19 && x <= 22);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      ground.push({ id: `f${x}-${y}`, object: isPath(x, y) ? 'path' : 'grass', x: x * T, y: y * T });
      if (isWall(x, y) && !(isPath(x, y) && x !== 0 && y !== 0 && x !== W - 1 && y !== H - 1)) walls.push({ id: `w${x}-${y}`, object: 'wall', x: x * T, y: y * T });
    }
  const gems = [[8, 10], [3, 3], [26, 3], [8, 9.5], [24, 16], [17, 17], [27, 10], [2, 17]]
    .filter(([x, y], i, all) => all.findIndex(([a, b]) => a === x && b === y) === i)
    .map(([x, y], i) => ({ id: `gem${i + 1}`, object: 'gem', x: x * T + 8, y: Math.round(y * T) + 8 }));
  write(P, 'scenes/world.json', {
    id: 'world', name: 'World', width: W * T, height: H * T, backgroundColor: '#2d4a2a', eventSheet: 'world-events',
    layers: [
      layer('ground', 'Ground', ground),
      layer('walls', 'Walls', walls),
      layer('items', 'Items', gems),
      layer('player', 'Player', [{ id: 'explorer1', object: 'explorer', x: 15 * T + 8, y: 10 * T + 8 }]),
      layer('hud', 'HUD', [{ id: 'label', object: 'gemText', x: 8, y: 6 }], 0),
    ],
  });
  const text = '"Gems: " + Gems + " / " + Total';
  write(P, 'events/world-events.json', { id: 'world-events', name: 'World events', events: [
    { kind: 'comment', id: 'intro', text: 'Find every gem. Arrow keys or WASD to walk.' },
    { kind: 'event', id: 'start', children: [], conditions: [{ id: 'start-c', type: 'system.onStart', params: {} }], actions: [
      { id: 'start-a1', type: 'system.setGlobal', params: { variable: 'Gems', value: 0 } },
      { id: 'start-a2', type: 'system.setGlobal', params: { variable: 'Total', value: 'Gem.Count' } },
      { id: 'start-a3', type: 'text.setText', object: 'gemText', params: { text } },
    ] },
    { kind: 'event', id: 'pickup', conditions: [{ id: 'pickup-c', type: 'object.onCollision', object: 'explorer', params: { other: 'gem' } }], actions: [
      { id: 'pickup-a1', type: 'object.destroy', object: 'gem', params: {} },
      { id: 'pickup-a2', type: 'system.addGlobal', params: { variable: 'Gems', value: 1 } },
      { id: 'pickup-a3', type: 'text.setText', object: 'gemText', params: { text } },
    ], children: [
      { kind: 'event', id: 'done', children: [], conditions: [{ id: 'done-c', type: 'system.compareGlobal', params: { variable: 'Gems', comparison: '>=', value: 'Total' } }],
        actions: [{ id: 'done-a', type: 'text.setText', object: 'gemText', params: { text: '"All gems found!"' } }] },
    ] },
  ] });
}

// =====================================================================
// Blank (placeholder boxes): playable immediately, no art needed
// =====================================================================
{
  const P = 'blank';
  write(P, 'project.json', { formatVersion: 4, name: 'My Game', resolution: { width: 320, height: 180 }, startScene: 'main', pixelArt: true, backgroundColor: '#0e0e16', globals: {} });
  write(P, 'objects/player.json', { id: 'player', kind: 'box', name: 'Player', width: 12, height: 16, color: '#6c8cff', originX: 0.5, originY: 1, behaviors: [
    { type: 'platformer', props: {} },
    { type: 'stayInScene', props: {} },
    { type: 'cameraFollow', props: { smoothing: 8, offsetX: 0, offsetY: -16 } },
  ] });
  write(P, 'objects/block.json', { id: 'block', kind: 'box', name: 'Block', width: 16, height: 16, color: '#4a4a66', originX: 0, originY: 0, behaviors: [{ type: 'solid', props: { oneWay: false } }] });
  const blocks = [];
  for (let c = 0; c < 40; c++) blocks.push({ id: `b${c}`, object: 'block', x: c * 16, y: 160 });
  for (const [c, r] of [[10, 9], [11, 9], [12, 9], [18, 8], [19, 8], [26, 9], [26, 8], [26, 7]]) blocks.push({ id: `b${c}-${r}`, object: 'block', x: c * 16, y: r * 16 });
  write(P, 'scenes/main.json', { id: 'main', name: 'Main', width: 640, height: 180, backgroundColor: '#1b1b2e', eventSheet: 'main-events', layers: [
    layer('main', 'Main', [...blocks, { id: 'player1', object: 'player', x: 40, y: 160 }]),
  ] });
  write(P, 'events/main-events.json', { id: 'main-events', name: 'Main events', events: [
    { kind: 'comment', id: 'hello', text: 'Your game’s rules go here. Click + Event to add one.' },
  ] });
}

console.log('Wrote examples/topdown and examples/blank');
