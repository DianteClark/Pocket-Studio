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

// ---------- ground: 2 frames. 0 grass top, 1 dirt ----------
{
  const FW = 16, FH = 16;
  const s = sheet(FW, FH, 2);
  const grass = hex('#6cc24a'), grassLight = hex('#a2e06b'), grassDark = hex('#3f8f3a'),
    dirt = hex('#8a5a3b'), dirtDark = hex('#6b4329'), dirtLight = hex('#a7714b'), pebble = hex('#c59a72');
  // deterministic speckle
  const speck = (x, y, k) => ((x * 73856093) ^ (y * 19349663) ^ (k * 83492791)) >>> 0;
  for (let f = 0; f < 2; f++)
    for (let y = 0; y < FH; y++)
      for (let x = 0; x < FW; x++) {
        let c = dirt;
        const r = speck(x, y, f) % 100;
        if (r < 10) c = dirtDark; else if (r < 15) c = dirtLight; else if (r < 17) c = pebble;
        s.set(f, x, y, c);
      }
  // grass cap on frame 0 with a wavy edge
  for (let x = 0; x < FW; x++) {
    const depth = 4 + ((x * 7) % 3 === 0 ? 1 : 0);
    for (let y = 0; y < depth; y++) s.set(0, x, y, y === 0 ? grassLight : y === depth - 1 ? grassDark : grass);
  }
  writeFileSync(join(proot, 'ground.png'), png(s.w, s.h, s.buf));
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
