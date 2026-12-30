// Node-side rasterising: SVG -> PNG (resvg), and frame sequences (SVG or raw RGBA) -> PNG
// frames, animated GIF (gifenc) or MP4 (ffmpeg).
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { PNG } from 'pngjs';

let Resvg = null;
async function resvg() {
  if (Resvg) return Resvg;
  try { ({ Resvg } = await import('@resvg/resvg-js')); }
  catch { throw new Error('PNG rendering needs @resvg/resvg-js (an optional dependency). Run npm install in the cosprite folder.'); }
  return Resvg;
}

/** Rasterise an SVG string to PNG bytes. fitWidth scales the output to that width. */
export async function svgToPng(svg, opts = {}) {
  const R = await resvg();
  const r = new R(svg, { fitTo: opts.width ? { mode: 'width', value: opts.width } : { mode: 'original' }, font: { loadSystemFonts: true }, background: opts.background });
  return r.render().asPng();
}

export async function svgToRGBA(svg, opts = {}) {
  const png = await svgToPng(svg, opts);
  const img = PNG.sync.read(Buffer.from(png));
  return { width: img.width, height: img.height, data: img.data };
}

const NO_FFMPEG_MP4 = 'MP4 needs ffmpeg on PATH; render a .gif or a PNG folder (out/) instead';

export function hasFfmpeg() {
  try { return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0; } catch { return false; }
}

function pngFromRgba({ width, height, data }) {
  if (!(width > 0) || !(height > 0) || !data || data.length !== width * height * 4) {
    throw new Error('frame must carry width * height * 4 RGBA bytes');
  }
  const bytes = data instanceof Uint8Array ? data : Uint8Array.from(data);
  const png = new PNG({ width, height });
  png.data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return PNG.sync.write(png);
}

/** Encode one raw RGBA frame ({ width, height, data }) as PNG bytes. */
export function encodeRgbaPng(frame) { return pngFromRgba(frame); }

function gifBytes(data) {
  const bytes = data instanceof Uint8Array ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : Uint8Array.from(data);
  // gifenc addresses pixels through the whole backing buffer, ignoring byteOffset and length.
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
}

async function writeGif(out, count, frameAt, { fps = 24, transparent = false } = {}) {
  // gifenc's Node entry is CommonJS (default export), while browsers/Vite see its named ESM exports.
  const mod = await import('gifenc');
  const { GIFEncoder, quantize, applyPalette } = mod.GIFEncoder ? mod : (mod.default || {});
  const gif = GIFEncoder();
  const format = transparent ? 'rgba4444' : 'rgb565';
  const delay = Math.round(1000 / fps);
  for (let i = 0; i < count; i++) {
    const { width, height, data } = await frameAt(i);
    const raw = gifBytes(data);
    const palette = quantize(raw, 256, transparent ? { format, oneBitAlpha: true } : { format });
    const index = applyPalette(raw, palette, format);
    const transparentIndex = transparent ? palette.findIndex((p) => p.length >= 4 && p[3] === 0) : -1;
    gif.writeFrame(index, width, height, {
      palette, delay,
      ...(transparentIndex >= 0 ? { transparent: true, transparentIndex, dispose: 2 } : {}),
    });
  }
  gif.finish();
  fs.writeFileSync(out, Buffer.from(gif.bytes()));
  return out;
}

async function writeMp4(out, count, framePngAt, { fps = 24, crf = 18 } = {}) {
  if (!hasFfmpeg()) throw new Error(NO_FFMPEG_MP4);
  const args = ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', String(crf), '-preset', 'medium', '-movflags', '+faststart', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', out];
  const ff = spawn('ffmpeg', args, { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((resolve, reject) => { ff.on('error', reject); ff.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error('ffmpeg exited with ' + code)))); });
  for (let i = 0; i < count; i++) {
    const png = await framePngAt(i);
    if (!ff.stdin.write(Buffer.from(png))) await new Promise((r) => ff.stdin.once('drain', r));
  }
  ff.stdin.end();
  return done;
}

/**
 * Encode frames to a video. frameAt(i) returns an SVG string. Formats by extension: .mp4 (H.264
 * via ffmpeg), .gif (gifenc, no ffmpeg needed), or a folder ending in / for a PNG sequence.
 */
export async function encodeFrames(out, count, frameAt, opts = {}) {
  const fps = opts.fps || 24;
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  if (out.endsWith('/')) {
    fs.mkdirSync(out, { recursive: true });
    for (let i = 0; i < count; i++) fs.writeFileSync(path.join(out, `frame_${String(i).padStart(4, '0')}.png`), await svgToPng(frameAt(i), opts));
    return out;
  }
  if (out.toLowerCase().endsWith('.gif')) {
    return writeGif(out, count, (i) => svgToRGBA(frameAt(i), opts), { fps });
  }
  return writeMp4(out, count, (i) => svgToPng(frameAt(i), opts), { fps, crf: opts.crf });
}

/**
 * Encode raw RGBA frames (`frameAt(i)` -> { width, height, data }) as a PNG folder (ending in /
 * or opts.folder), an animated GIF via gifenc, or an MP4 via ffmpeg. Returns the written path.
 */
export async function encodeRgbaFrames(out, count, frameAt, opts = {}) {
  const fps = opts.fps || 24;
  const folder = opts.folder === true || out.endsWith('/') || out.endsWith(path.sep) || (fs.existsSync(out) && fs.statSync(out).isDirectory());
  if (folder) {
    fs.mkdirSync(out, { recursive: true });
    for (let i = 0; i < count; i++) {
      const frame = await frameAt(i);
      fs.writeFileSync(path.join(out, `frame_${String(i).padStart(4, '0')}.png`), encodeRgbaPng(frame));
    }
    return out;
  }
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  if (out.toLowerCase().endsWith('.gif')) {
    return writeGif(out, count, frameAt, { fps, transparent: !!opts.transparent });
  }
  if (out.toLowerCase().endsWith('.mp4')) {
    return writeMp4(out, count, async (i) => encodeRgbaPng(await frameAt(i)), { fps, crf: opts.crf });
  }
  throw new Error('unknown frame sequence output (use .gif, .mp4 or a PNG folder)');
}

/** Read a raster image as RGBA. PNG natively; other formats through ffmpeg when available. */
export function readImageRGBA(file) {
  if (/\.png$/i.test(file)) { const img = PNG.sync.read(fs.readFileSync(file)); return { width: img.width, height: img.height, data: img.data }; }
  if (!hasFfmpeg()) throw new Error('only PNG can be read without ffmpeg; convert the image to PNG first');
  const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-f', 'image2pipe', '-c:v', 'png', '-frames:v', '1', '-'], { maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error('could not decode ' + file);
  const img = PNG.sync.read(r.stdout);
  return { width: img.width, height: img.height, data: img.data };
}
