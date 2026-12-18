// Generates the HipIDE app icon (rounded square, accent gradient, "H" glyph) as PNGs
// with no external deps. Output: assets/icon.png (512), assets/tray.png (32), assets/tray@2x.png (64)
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "assets");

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
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x + 0.5, y + 0.5, size);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const A = [0x7c, 0x5c, 0xff];
const B = [0x22, 0xd3, 0xee];
const clamp = (v) => Math.max(0, Math.min(1, v));

/** signed distance to a rounded rect centred in [0,1]² */
function sdRoundRect(px, py, half, r) {
  const qx = Math.abs(px - 0.5) - half + r;
  const qy = Math.abs(py - 0.5) - half + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
function inRect(px, py, x0, y0, x1, y1) {
  return px >= x0 && px <= x1 && py >= y0 && py <= y1;
}

function pixel(x, y, size) {
  const px = x / size;
  const py = y / size;
  const aa = 1.2 / size;
  const d = sdRoundRect(px, py, 0.46, 0.2);
  const alpha = clamp(0.5 - d / aa);
  if (alpha <= 0) return [0, 0, 0, 0];
  const t = clamp((px + py) / 2);
  let r = A[0] + (B[0] - A[0]) * t;
  let g = A[1] + (B[1] - A[1]) * t;
  let b = A[2] + (B[2] - A[2]) * t;
  // "H" glyph
  const w = 0.11;
  const glyph =
    inRect(px, py, 0.29, 0.26, 0.29 + w, 0.74) || inRect(px, py, 0.71 - w, 0.26, 0.71, 0.74) || inRect(px, py, 0.29, 0.455, 0.71, 0.455 + 0.095);
  if (glyph) {
    r = 255;
    g = 255;
    b = 255;
  }
  return [Math.round(r), Math.round(g), Math.round(b), Math.round(alpha * 255)];
}

mkdirSync(outDir, { recursive: true });
for (const [name, size] of [
  ["icon.png", 512],
  ["tray.png", 32],
  ["tray@2x.png", 64],
]) {
  writeFileSync(join(outDir, name), png(size, pixel));
}
console.log("icons written to", outDir);
