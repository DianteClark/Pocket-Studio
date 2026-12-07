// Generates the pixel-art sprite sheets used by examples/test-scene.
// Run: npm run gen:example-art
// Pure Node, no dependencies: draws pixels into a buffer and writes PNGs with zlib.
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'test-scene', 'art');
mkdirSync(root, { recursive: true });

// ---------- tiny PNG writer ----------
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- drawing helpers ----------
function sheet(frameW, frameH, frames) {
  const w = frameW * frames;
  const buf = Buffer.alloc(w * frameH * 4);
  const set = (f, x, y, [r, g, b, a = 255]) => {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= frameW || y >= frameH) return;
    const i = (y * w + f * frameW + x) * 4;
    buf[i] = r; buf[i + 1] = g; buf[i + 2] = b; buf[i + 3] = a;
  };
  const get = (f, x, y) => {
    if (x < 0 || y < 0 || x >= frameW || y >= frameH) return 0;
    return buf[(y * w + f * frameW + x) * 4 + 3];
  };
  return { w, h: frameH, buf, set, get };
}
const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

/** Add a 1px dark outline around every opaque pixel of a frame. */
function outline(s, f, fw, fh, color) {
  const pts = [];
  for (let y = 0; y < fh; y++)
    for (let x = 0; x < fw; x++) {
      if (s.get(f, x, y)) continue;
      if (s.get(f, x + 1, y) || s.get(f, x - 1, y) || s.get(f, x, y + 1) || s.get(f, x, y - 1)) pts.push([x, y]);
    }
  for (const [x, y] of pts) s.set(f, x, y, color);
}

// ---------- blob: 4-frame squash-and-stretch bounce, 16x16 ----------
{
  const FW = 16, FH = 16, N = 4;
  const s = sheet(FW, FH, N);
  const body = hex('#5fd068'), shade = hex('#3a9e4a'), light = hex('#b6f5a8'), dark = hex('#1d3b24');
  const shapes = [ [6.0, 5.0], [6.6, 4.4], [6.0, 5.0], [5.4, 5.8] ]; // [radiusX, radiusY]
  shapes.forEach(([rx, ry], f) => {
    const cx = 7.5, cy = 14.5 - ry;
    for (let y = 0; y < FH; y++)
      for (let x = 0; x < FW; x++) {
        const dx = (x - cx) / rx, dy = (y - cy) / ry;
        const d = dx * dx + dy * dy;
        if (d <= 1) s.set(f, x, y, dy > 0.35 ? shade : body);
      }
    s.set(f, cx - 2.5, cy - ry * 0.45, light);
    s.set(f, cx - 1.5, cy - ry * 0.6, light);
    // eyes
    s.set(f, cx - 1.5, cy - 0.5, dark);
    s.set(f, cx + 1.5, cy - 0.5, dark);
    s.set(f, cx - 1.5, cy + 0.5, dark);
    s.set(f, cx + 1.5, cy + 0.5, dark);
    outline(s, f, FW, FH, dark);
  });
  writeFileSync(join(root, 'blob.png'), png(s.w, s.h, s.buf));
}

// ---------- hero: 4 frames (idle 0-1, walk 2-3), 16x16 ----------
{
  const FW = 16, FH = 16, N = 4;
  const s = sheet(FW, FH, N);
  const skin = hex('#f2c59b'), hair = hex('#5a3a2a'), shirt = hex('#e04f5f'), pants = hex('#3b4a8c'), dark = hex('#20182a'), white = hex('#ffffff');
  const rect = (f, x0, y0, w, h, c) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) s.set(f, x, y, c); };
  for (let f = 0; f < N; f++) {
    const bob = f === 1 ? 1 : 0;
    // legs
    if (f === 2) { rect(f, 5, 12, 2, 3, pants); rect(f, 9, 11, 2, 3, pants); }
    else if (f === 3) { rect(f, 5, 11, 2, 3, pants); rect(f, 9, 12, 2, 3, pants); }
    else { rect(f, 5, 12, 2, 3, pants); rect(f, 9, 12, 2, 3, pants); }
    // body
    rect(f, 4, 8 + bob, 8, 4 - bob, shirt);
    // head
    rect(f, 4, 2 + bob, 8, 6, skin);
    rect(f, 4, 1 + bob, 8, 2, hair);
    rect(f, 3, 2 + bob, 1, 3, hair);
    // eyes
    s.set(f, 9, 4 + bob, white); s.set(f, 10, 4 + bob, dark);
    s.set(f, 6, 4 + bob, white); s.set(f, 7, 4 + bob, dark);
    outline(s, f, FW, FH, dark);
  }
  writeFileSync(join(root, 'hero.png'), png(s.w, s.h, s.buf));
}

console.log(`Wrote sprite sheets to ${root}`);

// =====================================================================
// Platformer starter art → examples/platformer/art
// =====================================================================
const proot = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'platformer', 'art');
mkdirSync(proot, { recursive: true });

// ---------- hero: 8 frames. 0-1 idle, 2-5 run, 6 jump, 7 fall ----------
{
  const FW = 16, FH = 16, N = 8;
  const s = sheet(FW, FH, N);
  const skin = hex('#f2c59b'), hair = hex('#5a3a2a'), shirt = hex('#e04f5f'), shirtDark = hex('#b13a4a'),
    pants = hex('#3b4a8c'), boot = hex('#2a2030'), dark = hex('#20182a'), white = hex('#ffffff');
  const rect = (f, x0, y0, w, h, c) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) s.set(f, x, y, c); };
  // [frontLeg dx, frontLeg lift, backLeg dx, backLeg lift, body bob]
  const legs = {
    0: [0, 0, 0, 0, 0], 1: [0, 0, 0, 0, 1],
    2: [2, 1, -2, 0, 0], 3: [1, 0, -1, 0, 1], 4: [-2, 0, 2, 1, 0], 5: [-1, 0, 1, 0, 1],
    6: [1, 2, -1, 1, 0], 7: [2, 0, -2, 0, 0],
  };
  for (let f = 0; f < N; f++) {
    const [fdx, flift, bdx, blift, bob] = legs[f];
    // legs (back leg darker)
    rect(f, 5 + bdx, 12 - blift, 2, 3, shirtDark === null ? pants : pants);
    rect(f, 5 + bdx, 15 - blift, 2, 1, boot);
    rect(f, 9 + fdx, 12 - flift, 2, 3, pants);
    rect(f, 9 + fdx, 15 - flift, 2, 1, boot);
    // body
    rect(f, 4, 8 + bob, 8, 4, shirt);
    rect(f, 4, 11 + bob, 8, 1, shirtDark);
    // arms: up when jumping
    if (f === 6) { rect(f, 2, 5 + bob, 2, 4, shirt); rect(f, 12, 5 + bob, 2, 4, shirt); }
    else if (f === 7) { rect(f, 2, 8 + bob, 2, 3, shirt); rect(f, 12, 7 + bob, 2, 3, shirt); }
    // head
    rect(f, 4, 2 + bob, 8, 6, skin);
    rect(f, 4, 1 + bob, 8, 2, hair);
    rect(f, 3, 2 + bob, 1, 3, hair);
    // eyes look ahead (right)
    s.set(f, 9, 4 + bob, white); s.set(f, 10, 4 + bob, dark);
    s.set(f, 6, 4 + bob, white); s.set(f, 7, 4 + bob, dark);
    outline(s, f, FW, FH, dark);
  }
  writeFileSync(join(proot, 'hero.png'), png(s.w, s.h, s.buf));
}

// ---------- ground tileset: 4 columns × 5 rows of 16×16 tiles ----------
// Tiles 0–15: the "Ground" terrain, tile number = neighbour mask
// (up 1, right 2, down 4, left 8: which sides have more ground).
// Open sides get a grass cap (top), a dark rim (sides, bottom) and rounded
// outer corners. Tiles 16–19: decorations (tuft, flowers, rock, mushroom).
{
  const T = 16, COLS = 4, ROWS = 5;
  const w = T * COLS, h = T * ROWS;
  const buf = Buffer.alloc(w * h * 4);
  const put = (tile, x, y, c, a = 255) => {
    const px = (tile % COLS) * T + x, py = Math.floor(tile / COLS) * T + y;
    const i = (py * w + px) * 4;
    buf[i] = c[0]; buf[i + 1] = c[1]; buf[i + 2] = c[2]; buf[i + 3] = a;
  };
  const clear = (tile, x, y) => put(tile, x, y, [0, 0, 0], 0);
  const grass = hex('#6cc24a'), grassLight = hex('#a2e06b'), grassDark = hex('#3f8f3a'),
    dirt = hex('#8a5a3b'), dirtDark = hex('#6b4329'), dirtLight = hex('#a7714b'), pebble = hex('#c59a72'), rim = hex('#4f3020');
  // Speckle uses scene-independent pixel coordinates so neighbouring tiles join seamlessly.
  const speck = (x, y) => ((x * 73856093) ^ (y * 19349663) ^ 83492791) >>> 0;
  for (let mask = 0; mask < 16; mask++) {
    const up = mask & 1, right = mask & 2, down = mask & 4, left = mask & 8;
    for (let y = 0; y < T; y++)
      for (let x = 0; x < T; x++) {
        const r = speck(x, y) % 100;
        let c = r < 10 ? dirtDark : r < 15 ? dirtLight : r < 17 ? pebble : dirt;
        if (!left && x === 0) c = rim;
        if (!right && x === T - 1) c = rim;
        if (!down && y === T - 1) c = rim;
        put(mask, x, y, c);
      }
    if (!up) {
      // Grass cap with a wavy lower edge; it wraps a little down open sides.
      for (let x = 0; x < T; x++) {
        const depth = 4 + ((x * 7) % 3 === 0 ? 1 : 0);
        for (let y = 0; y < depth; y++) put(mask, x, y, y === 0 ? grassLight : y === depth - 1 ? grassDark : grass);
      }
      for (let y = 4; y < 7; y++) {
        if (!left) put(mask, 0, y, grassDark);
        if (!right) put(mask, T - 1, y, grassDark);
      }
    }
    // Round the outer corners.
    const corner = (cx, cy) => { clear(mask, cx, cy); };
    if (!up && !left) corner(0, 0);
    if (!up && !right) corner(T - 1, 0);
    if (!down && !left) corner(0, T - 1);
    if (!down && !right) corner(T - 1, T - 1);
  }
  // Decorations, drawn on transparent tiles.
  const tuft = 16, flowers = 17, rock = 18, shroom = 19;
  for (const [x, y] of [[4, 15], [5, 13], [5, 14], [6, 12], [6, 15], [7, 14], [8, 11], [8, 13], [9, 14], [10, 12], [10, 15], [11, 14]]) put(tuft, x, y, grass);
  for (const [x, y] of [[5, 15], [8, 15], [11, 15], [7, 15], [9, 15]]) put(tuft, x, y, grassDark);
  for (const [x, y, c] of [[4, 11, '#ff7a90'], [11, 10, '#ffd447'], [8, 12, '#9ad0ff']]) {
    put(flowers, x, y, hex(c)); put(flowers, x - 1, y, hex(c)); put(flowers, x + 1, y, hex(c)); put(flowers, x, y - 1, hex(c)); put(flowers, x, y + 1, hex(c));
    put(flowers, x, y, hex('#fff1a8'));
    for (let yy = y + 2; yy < 16; yy++) put(flowers, x, yy, grassDark);
  }
  for (let y = 10; y < 16; y++)
    for (let x = 3; x < 13; x++) {
      const dx = (x - 7.5) / 4.6, dy = (y - 15) / 5;
      if (dx * dx + dy * dy <= 1) put(rock, x, y, y < 12 ? hex('#c9c6d6') : x < 6 ? hex('#a9a6ba') : hex('#7d7a90'));
    }
  for (let y = 9; y < 13; y++) for (let x = 4; x < 12; x++) if ((x - 7.5) ** 2 / 16 + (y - 12.5) ** 2 / 12 <= 1) put(shroom, x, y, y === 9 || (x + y) % 5 ? hex('#e04f5f') : hex('#ffffff'));
  for (let y = 13; y < 16; y++) for (let x = 6; x < 10; x++) put(shroom, x, y, hex('#f2e6d0'));
  writeFileSync(join(proot, 'ground-tiles.png'), png(w, h, buf));
}

// ---------- plank: one-way platform, 16x8 ----------
{
  const s = sheet(16, 8, 1);
  const wood = hex('#c98d4f'), woodLight = hex('#e8b273'), woodDark = hex('#8c5a2e'), nail = hex('#4a3a30');
  for (let y = 0; y < 5; y++) for (let x = 0; x < 16; x++) s.set(0, x, y, y === 0 ? woodLight : y === 4 ? woodDark : wood);
  s.set(0, 2, 2, nail); s.set(0, 13, 2, nail);
  // supports
  for (let y = 5; y < 8; y++) { s.set(0, 3, y, woodDark); s.set(0, 12, y, woodDark); }
  writeFileSync(join(proot, 'plank.png'), png(s.w, s.h, s.buf));
}

// ---------- coin: 6-frame spin, 12x12 ----------
{
  const FW = 12, FH = 12, N = 6;
  const s = sheet(FW, FH, N);
  const gold = hex('#ffd447'), goldLight = hex('#fff1a8'), goldDark = hex('#c9901c'), dark = hex('#5a3a10');
  const widths = [5, 4, 2, 0.6, 2, 4];
  widths.forEach((rx, f) => {
    const cx = 5.5, cy = 5.5, ry = 5;
    for (let y = 0; y < FH; y++)
      for (let x = 0; x < FW; x++) {
        const dx = (x - cx) / Math.max(rx, 0.6), dy = (y - cy) / ry;
        if (dx * dx + dy * dy <= 1) s.set(f, x, y, x < cx - rx * 0.3 ? goldLight : x > cx + rx * 0.4 ? goldDark : gold);
      }
    outline(s, f, FW, FH, dark);
  });
  writeFileSync(join(proot, 'coin.png'), png(s.w, s.h, s.buf));
}

// ---------- cloud: 32x16, for the parallax background ----------
{
  const s = sheet(32, 16, 1);
  const white = hex('#ffffff'), shade = hex('#d9e6f5');
  const blobs = [[8, 10, 6], [16, 7, 7], [24, 10, 6], [13, 11, 5], [20, 11, 5]];
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 32; x++)
      for (const [cx, cy, r] of blobs)
        if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) s.set(0, x, y, y > 11 ? shade : white);
  writeFileSync(join(proot, 'cloud.png'), png(s.w, s.h, s.buf));
}

console.log(`Wrote sprite sheets to ${proot}`);


// =====================================================================
// Top-down starter art → examples/topdown/art
// =====================================================================
const troot = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'topdown', 'art');
mkdirSync(troot, { recursive: true });
const speckle = (x, y, k) => ((x * 73856093) ^ (y * 19349663) ^ (k * 83492791)) >>> 0;

// ---------- floor: 2 frames. 0 grass, 1 path ----------
{
  const s = sheet(16, 16, 2);
  const g = [hex('#5aa04a'), hex('#4c8f3f'), hex('#6cb85a'), hex('#83c96d')];
  const d = [hex('#c9a46b'), hex('#b8925a'), hex('#d8b882'), hex('#a8834d')];
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const r = speckle(x, y, 7) % 100;
      s.set(0, x, y, r < 70 ? g[0] : r < 85 ? g[1] : r < 95 ? g[2] : g[3]);
      const r2 = speckle(x, y, 11) % 100;
      s.set(1, x, y, r2 < 70 ? d[0] : r2 < 85 ? d[1] : r2 < 95 ? d[2] : d[3]);
    }
  // little grass tufts
  for (const [x, y] of [[3, 4], [11, 9], [6, 13]]) { s.set(0, x, y, g[3]); s.set(0, x, y - 1, g[2]); }
  writeFileSync(join(troot, 'floor.png'), png(s.w, s.h, s.buf));
}

// ---------- wall: stone block 16x16 ----------
{
  const s = sheet(16, 16, 1);
  const base = hex('#7d7f8c'), dark = hex('#5a5b66'), light = hex('#a4a6b3'), mortar = hex('#3e3f48');
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const row = Math.floor(y / 8);
      const off = row % 2 ? 4 : 0;
      const mx = (x + off) % 8 === 0;
      const my = y % 8 === 0;
      let c = base;
      if (mx || my) c = mortar;
      else if (y % 8 === 1 || (x + off) % 8 === 1) c = light;
      else if (y % 8 === 7 || (x + off) % 8 === 7) c = dark;
      else if (speckle(x, y, 3) % 100 < 8) c = dark;
      s.set(0, x, y, c);
    }
  writeFileSync(join(troot, 'wall.png'), png(s.w, s.h, s.buf));
}

// ---------- explorer: 4 frames top-down-ish (idle 0-1, walk 2-3), 16x16 ----------
{
  const FW = 16, FH = 16, N = 4;
  const s = sheet(FW, FH, N);
  const skin = hex('#f2c59b'), hair = hex('#3a2a4a'), tunic = hex('#3f7fd0'), tunicDark = hex('#2c5ea0'), boot = hex('#4a3020'), dark = hex('#1a1426'), white = hex('#ffffff');
  const rect = (f, x0, y0, w, h, c) => { for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) s.set(f, x, y, c); };
  for (let f = 0; f < N; f++) {
    const bob = f === 1 ? 1 : 0;
    const step = f === 2 ? 1 : f === 3 ? -1 : 0;
    rect(f, 5, 13 + Math.max(0, step), 2, 2 - Math.max(0, step), boot);
    rect(f, 9, 13 + Math.max(0, -step), 2, 2 - Math.max(0, -step), boot);
    rect(f, 4, 8 + bob, 8, 5, tunic);
    rect(f, 4, 12 + bob, 8, 1, tunicDark);
    rect(f, 3, 9 + bob, 1, 3, skin);
    rect(f, 12, 9 + bob, 1, 3, skin);
    rect(f, 4, 2 + bob, 8, 6, skin);
    rect(f, 4, 1 + bob, 8, 3, hair);
    rect(f, 4, 4 + bob, 1, 2, hair);
    rect(f, 11, 4 + bob, 1, 2, hair);
    s.set(f, 6, 5 + bob, white); s.set(f, 6, 6 + bob, dark);
    s.set(f, 9, 5 + bob, white); s.set(f, 9, 6 + bob, dark);
    outline(s, f, FW, FH, dark);
  }
  writeFileSync(join(troot, 'explorer.png'), png(s.w, s.h, s.buf));
}

// ---------- gem: 4-frame sparkle, 12x12 ----------
{
  const FW = 12, FH = 12, N = 4;
  const s = sheet(FW, FH, N);
  const c1 = hex('#e04fd0'), c2 = hex('#ff9cf0'), c3 = hex('#9a2a90'), dark = hex('#3a0a36'), white = hex('#ffffff');
  for (let f = 0; f < N; f++) {
    for (let y = 1; y < 11; y++) {
      const half = y <= 4 ? y : 10 - y;
      for (let x = 6 - half; x < 6 + half; x++) s.set(f, x, y, x < 5 ? c2 : x > 6 ? c3 : c1);
    }
    outline(s, f, FW, FH, dark);
    const sp = [[4, 3], [7, 5], [5, 7], [6, 4]][f];
    s.set(f, sp[0], sp[1], white);
  }
  writeFileSync(join(troot, 'gem.png'), png(s.w, s.h, s.buf));
}

console.log(`Wrote sprite sheets to ${troot}`);
