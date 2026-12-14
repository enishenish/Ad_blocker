import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const lengthBuffer = Buffer.alloc(4);
  lengthBuffer.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBuffer, data]);
  const crcBuffer = Buffer.alloc(4);
  crcBuffer.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lengthBuffer, typeBuffer, data, crcBuffer]);
}

function encodeRgbaPng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter type 0
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function pointInShield(nx, ny) {
  // Normalized coordinates in [0, 1] x [0, 1]
  if (ny < 0.1 || ny > 0.92) {
    return false;
  }
  if (ny <= 0.48) {
    const halfWidth = 0.36;
    return Math.abs(nx - 0.5) <= halfWidth;
  }
  const t = (ny - 0.48) / (0.92 - 0.48);
  const halfWidth = 0.36 * (1 - t * t * 0.96);
  return Math.abs(nx - 0.5) <= halfWidth;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq === 0) {
    return Math.hypot(px - ax, py - ay);
  }
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq));
  return Math.hypot(px - (ax + t * abx), py - (ay + t * aby));
}

function sampleShieldPixel(nx, ny) {
  if (!pointInShield(nx, ny)) {
    return [0, 0, 0, 0];
  }

  // White checkmark inside the emerald shield
  const d1 = distToSegment(nx, ny, 0.34, 0.51, 0.46, 0.63);
  const d2 = distToSegment(nx, ny, 0.46, 0.63, 0.67, 0.37);
  if (Math.min(d1, d2) <= 0.055) {
    return [255, 255, 255, 255];
  }

  // Subtle top-to-bottom emerald gradient (#10b981 -> #047857)
  const gFactor = Math.max(0, Math.min(1, (ny - 0.1) / 0.82));
  const r = Math.round(16 * (1 - gFactor) + 4 * gFactor);
  const g = Math.round(185 * (1 - gFactor) + 120 * gFactor);
  const b = Math.round(129 * (1 - gFactor) + 87 * gFactor);
  return [r, g, b, 255];
}

function renderShieldRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const subSamples = [0.25, 0.75];

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let opaqueCount = 0;

      for (const sy of subSamples) {
        for (const sx of subSamples) {
          const [sr, sg, sb, sa] = sampleShieldPixel((x + sx) / size, (y + sy) / size);
          if (sa > 0) {
            rSum += sr;
            gSum += sg;
            bSum += sb;
            opaqueCount += 1;
          }
          aSum += sa;
        }
      }

      const idx = (y * size + x) * 4;
      if (opaqueCount === 0) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      } else {
        rgba[idx] = Math.round(rSum / opaqueCount);
        rgba[idx + 1] = Math.round(gSum / opaqueCount);
        rgba[idx + 2] = Math.round(bSum / opaqueCount);
        rgba[idx + 3] = Math.round(aSum / 4);
      }
    }
  }
  return rgba;
}

export function generateIcons(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const size of [16, 48, 128]) {
    const rgba = renderShieldRgba(size);
    const png = encodeRgbaPng(size, size, rgba);
    fs.writeFileSync(path.join(outDir, `icon${size}.png`), png);
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const defaultOutDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../public/icons',
  );
  generateIcons(defaultOutDir);
  console.log(`Generated icons in ${defaultOutDir}`);
}
