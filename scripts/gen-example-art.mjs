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
