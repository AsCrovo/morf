#!/usr/bin/env node
/**
 * Generates the Tauri 2 icon set (`apps/desktop/src-tauri/icons/`) from the
 * existing Morf artwork in `apps/desktop/build/`.
 *
 * - `icon.png` (512x512) is copied from `apps/desktop/build/icon.png`.
 * - `32x32.png`, `128x128.png` and `128x128@2x.png` (256x256) are extracted
 *   verbatim from the multi-size `apps/desktop/build/icon.ico` (all RGBA8 PNG
 *   entries), so the artwork matches the original pixel-for-pixel.
 * - `icon.ico` is copied from `apps/desktop/build/icon.ico` (7 sizes, RGBA32).
 *
 * No external dependencies are required. Every written PNG is verified to be
 * 8-bit RGBA (color type 6) with the exact expected dimensions.
 */
const fs = require('node:fs');
const path = require('node:path');

const PNG_SIGNATURE = '89504e470d0a1a0a';

const root = path.resolve(__dirname, '..');
const sourcePng = path.join(root, 'apps/desktop/build/icon.png');
const sourceIco = path.join(root, 'apps/desktop/build/icon.ico');
const outDir = path.join(root, 'apps/desktop/src-tauri/icons');
fs.mkdirSync(outDir, { recursive: true });

function assertPng(buffer, expectedWidth, expectedHeight, label) {
  if (buffer.subarray(0, 8).toString('hex') !== PNG_SIGNATURE) {
    throw new Error(`${label} is not a PNG`);
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const bitDepth = buffer[24];
  const colorType = buffer[25];
  if (width !== expectedWidth || height !== expectedHeight) {
    throw new Error(`${label}: expected ${expectedWidth}x${expectedHeight}, got ${width}x${height}`);
  }
  if (bitDepth !== 8 || colorType !== 6) {
    throw new Error(`${label}: expected 8-bit RGBA (bit 8, color type 6), got bit ${bitDepth}, type ${colorType}`);
  }
  console.log(`ok ${label}: ${width}x${height} RGBA8 (${buffer.length} bytes)`);
}

const png = fs.readFileSync(sourcePng);
assertPng(png, 512, 512, 'build/icon.png');
fs.writeFileSync(path.join(outDir, 'icon.png'), png);

const ico = fs.readFileSync(sourceIco);
if (ico.readUInt16LE(0) !== 0 || ico.readUInt16LE(2) !== 1) {
  throw new Error('build/icon.ico is not a valid ICO file');
}
const count = ico.readUInt16LE(4);
const wanted = new Map([
  [32, '32x32.png'],
  [128, '128x128.png'],
  [256, '128x128@2x.png'],
]);
const written = new Set();
for (let i = 0; i < count; i += 1) {
  const offset = 6 + i * 16;
  const width = ico[offset] === 0 ? 256 : ico[offset];
  const height = ico[offset + 1] === 0 ? 256 : ico[offset + 1];
  const size = ico.readUInt32LE(offset + 8);
  const dataOffset = ico.readUInt32LE(offset + 12);
  const data = ico.subarray(dataOffset, dataOffset + size);
  if (wanted.has(width) && width === height) {
    assertPng(data, width, height, `icons/${wanted.get(width)}`);
    fs.writeFileSync(path.join(outDir, wanted.get(width)), data);
    written.add(width);
  }
}
for (const size of wanted.keys()) {
  if (!written.has(size)) throw new Error(`icon.ico is missing a ${size}x${size} PNG entry`);
}
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico);
console.log(`ok icons/icon.ico: ${count} entries (${ico.length} bytes)`);
