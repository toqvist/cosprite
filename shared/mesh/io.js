// Node-only file helpers for the mesh library and CLI.
import fs from 'node:fs';
import path from 'node:path';
import { MeshError, serializeGLB, stringifyGLTF } from './gltf.js';
import { loadMesh, writeMesh } from './model.js';

/** `'glb'`, `'gltf'` or null from a file extension. */
export function meshKind(file) {
  const ext = path.extname(String(file)).toLowerCase();
  if (ext === '.glb') return 'glb';
  if (ext === '.gltf') return 'gltf';
  return null;
}

/** Resolve a relative URI inside baseDir, refusing absolute paths and escapes. */
export function resolveRelative(baseDir, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) throw new MeshError('bad-path', `bad path: ${String(rel)}`);
  if (path.isAbsolute(rel) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rel)) throw new MeshError('bad-path', `expected a relative path: ${rel}`);
  const base = path.resolve(baseDir);
  const abs = path.resolve(base, rel);
  if (abs !== base && !abs.startsWith(base + path.sep)) throw new MeshError('bad-path', `path escapes the model folder: ${rel}`);
  return abs;
}

/** Load a `.glb` or `.gltf` file, resolving external buffers and images relative to its folder. */
export function loadMeshFromFile(file) {
  const kind = meshKind(file);
  if (!kind) throw new MeshError('unsupported-format', `only .glb and .gltf files are supported (got ${path.basename(String(file))})`);
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (e) { throw new MeshError('not-found', `cannot read ${file}: ${e.message}`); }
  const dir = path.dirname(path.resolve(file));
  const model = loadMesh(kind === 'glb' ? bytes : bytes.toString('utf8'), {
    readUri: (uri) => {
      const abs = resolveRelative(dir, uri);
      if (!fs.existsSync(abs)) throw new MeshError('missing-buffer', `buffer file not found: ${uri}`);
      return fs.readFileSync(abs);
    },
    readImage: (uri) => {
      let rel = uri;
      try { rel = decodeURIComponent(uri); } catch {}
      const abs = resolveRelative(dir, rel);
      if (!fs.existsSync(abs)) throw new MeshError('missing-image', `image file not found: ${uri}`);
      return fs.readFileSync(abs);
    },
  });
  model.file = file;
  model.format = kind;
  return model;
}

/**
 * Write an editable glTF document as `.glb` or `.gltf`. `buffers` are the resolved buffer bytes
 * (from a loaded model); `bin` is an optional GLB BIN chunk. External `.gltf` buffers are copied
 * beside the output when the output folder differs, and a buffer without a URI gets a sibling
 * `.bin`, so the written file always loads on its own.
 */
export function writeMeshDocument(file, doc, { format = meshKind(file), bin = null, buffers = null } = {}) {
  const abs = path.resolve(file);
  const dir = path.dirname(abs);
  fs.mkdirSync(dir, { recursive: true });
  const outDoc = JSON.parse(JSON.stringify(doc));
  const resolved = buffers || [];
  if (format === 'glb') {
    if ((outDoc.buffers || []).length > 1) throw new MeshError('multi-buffer', 'GLB output supports a single buffer');
    let chunk = bin;
    if (outDoc.buffers?.length === 1) {
      if (!chunk) chunk = resolved[0];
      if (!chunk) throw new MeshError('missing-buffer', 'cannot write GLB: buffer bytes are missing');
      delete outDoc.buffers[0].uri;
    }
    fs.writeFileSync(abs, serializeGLB(outDoc, chunk || null));
    return abs;
  }
  if (format !== 'gltf') throw new MeshError('bad-format', `unknown mesh format "${format}" (use glb or gltf)`);
  const stem = path.basename(abs).replace(/\.gltf$/i, '');
  (outDoc.buffers || []).forEach((b, i) => {
    if (!b.uri) {
      const bytes = resolved[i] || (outDoc.buffers.length === 1 ? bin : null);
      if (!bytes) throw new MeshError('missing-buffer', `buffer ${i} has no data to write`);
      const name = outDoc.buffers.length === 1 ? `${stem}.bin` : `${stem}.${i}.bin`;
      fs.writeFileSync(path.join(dir, name), bytes);
      b.uri = name;
    } else if (!b.uri.startsWith('data:')) {
      const bytes = resolved[i];
      if (!bytes) return;
      const target = resolveRelative(dir, decodeURIComponent(b.uri));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
    }
  });
  fs.writeFileSync(abs, stringifyGLTF(outDoc));
  return abs;
}

/** Classify a render output path: 'png' still/sheet, 'gif', 'mp4' or 'frames' (PNG folder). */
export function renderOutputKind(out) {
  if (!out) return 'png';
  const raw = String(out);
  const trimmed = raw.replace(/[\\/]+$/, '');
  if (trimmed !== raw) return 'frames';
  try { if (fs.existsSync(raw) && fs.statSync(raw).isDirectory()) return 'frames'; } catch {}
  const ext = path.extname(trimmed).toLowerCase();
  if (ext === '.gif') return 'gif';
  if (ext === '.mp4') return 'mp4';
  if (ext === '.png') return 'png';
  return ext ? 'png' : 'frames';
}

/**
 * Write rendered frames to a PNG folder, animated GIF (gifenc) or MP4 (ffmpeg).
 * `frameAt(i)` returns raw RGBA frames ({ width, height, data }).
 */
export async function writeFrameSequence(out, count, frameAt, opts = {}) {
  const { encodeRgbaFrames } = await import('../../server/raster.mjs');
  return encodeRgbaFrames(out, count, frameAt, opts);
}

/**
 * Write a model, glTF document or mesh-edit result (`{ doc, bin, buffers }`); returns the written
 * path. Buffers are written alongside .gltf files when present.
 */
export function writeMeshToFile(file, input, { format = meshKind(file) || 'glb', bin = null, buffers = null } = {}) {
  const abs = path.resolve(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const model = input && input.json && input.primitives ? input : null;
  const edit = input && input.doc && !model && !input.asset ? input : null;
  const doc = edit ? edit.doc : input;
  const nextBin = bin ?? edit?.bin ?? model?.bin ?? null;
  const nextBuffers = buffers ?? edit?.buffers ?? model?.buffers ?? null;
  if (edit || nextBuffers) {
    writeMeshDocument(abs, doc, { format, bin: nextBin, buffers: nextBuffers });
    return abs;
  }
  const data = writeMesh(input, { format, bin });
  if (format === 'gltf') {
    fs.writeFileSync(abs, data);
    if (bin) {
      const external = (input?.json || input)?.buffers?.[0]?.uri;
      if (external && !external.startsWith('data:')) fs.writeFileSync(resolveRelative(path.dirname(abs), external), bin);
    }
  } else {
    fs.writeFileSync(abs, data);
  }
  return abs;
}
