// make-tray-icon.mjs — generate black+alpha tray template icons (16px and 32px
// @2x) with zero runtime dependencies (zlib ships with Node). Writes into the
// given output directory. Usage: node scripts/make-tray-icon.mjs <outdir>

import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function png(size, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// Soft circle on transparent background: solid black core with a feathered
// edge so it looks right in light and dark menu bars (macOS tints it).
function drawCircle(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const r = size / 2 - 0.75;
  const feather = 0.75;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const alpha = d <= r - feather ? 255 : d >= r + feather ? 0 : Math.round((1 - (d - (r - feather)) / (2 * feather)) * 255);
      const i = (y * size + x) * 4;
      rgba[i] = 0;
      rgba[i + 1] = 0;
      rgba[i + 2] = 0;
      rgba[i + 3] = alpha;
    }
  }
  return rgba;
}

const outDir = process.argv[2];
if (!outDir) {
  console.error('usage: node make-tray-icon.mjs <outdir>');
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'trayTemplate.png'), png(16, drawCircle(16)));
fs.writeFileSync(path.join(outDir, 'trayTemplate@2x.png'), png(32, drawCircle(32)));
fs.writeFileSync(path.join(outDir, 'appIcon.png'), png(512, drawAppIcon(512)));
console.log('tray icons written to ' + outDir);

// Rounded-square app-icon fallback (used when no project logo is available):
// dark blue rounded square with a lighter blue dot in the middle.
function drawAppIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = size * 0.22;
  const pad = size * 0.08;
  const cx = size / 2;
  const cy = size / 2;
  const d = size * 0.28;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      // inside rounded rect?
      let inRect = true;
      const rx = Math.min(Math.max(x, pad + radius), size - pad - radius);
      const ry = Math.min(Math.max(y, pad + radius), size - pad - radius);
      if (x < pad || x >= size - pad || y < pad || y >= size - pad) {
        inRect = false;
      } else if (x < pad + radius && y < pad + radius) {
        inRect = Math.hypot(x - (pad + radius), y - (pad + radius)) <= radius;
      } else if (x >= size - pad - radius && y < pad + radius) {
        inRect = Math.hypot(x - (size - pad - radius), y - (pad + radius)) <= radius;
      } else if (x < pad + radius && y >= size - pad - radius) {
        inRect = Math.hypot(x - (pad + radius), y - (size - pad - radius)) <= radius;
      } else if (x >= size - pad - radius && y >= size - pad - radius) {
        inRect = Math.hypot(x - (size - pad - radius), y - (size - pad - radius)) <= radius;
      }
      if (inRect) {
        // dot
        const inDot = Math.hypot(x - cx, y - cy) <= d / 2;
        if (inDot) {
          rgba[i] = 96;
          rgba[i + 1] = 165;
          rgba[i + 2] = 250;
        } else {
          rgba[i] = 29;
          rgba[i + 1] = 36;
          rgba[i + 2] = 58;
        }
        rgba[i + 3] = 255;
      } else {
        rgba[i + 3] = 0;
      }
    }
  }
  return rgba;
}