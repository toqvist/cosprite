// Node-only file helpers for the mesh library and CLI.
import fs from 'node:fs';
import path from 'node:path';
import { MeshError, serializeGLB, stringifyGLTF } from './gltf.js';
import { loadMesh, writeMesh } from './model.js';
import { importOBJ, importFBX, parseMTL } from './import.js';
import { prepareNodeDecoders } from './decoders-node.js';
import { DRACO_EXT, KTX2_EXT } from './extension-constants.js';

/** Editable glTF container kind from a path: `'glb'`, `'gltf'` or null. */
export function meshKind(file) {
  const ext = path.extname(String(file)).toLowerCase();
  if (ext === '.glb') return 'glb';
  if (ext === '.gltf') return 'gltf';
  return null;
}

export function sourceKind(file) {
  const ext = path.extname(String(file)).toLowerCase();
  if (ext === '.glb') return 'glb';
  if (ext === '.gltf') return 'gltf';
  if (ext === '.obj') return 'obj';
  if (ext === '.fbx') return 'fbx';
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

function objResources(dir, text) {
  const mtlTexts = {};
  const imageBytes = {};
  const seen = new Set();
  for (const match of String(text).matchAll(/^\s*mtllib\s+(.+)$/gm)) {
    for (const name of new Set([match[1].trim(), ...match[1].trim().split(/\s+/)])) {
      if (!name || seen.has(name)) continue;
      seen.add(name);
      let abs;
      try { abs = resolveRelative(dir, name); } catch { continue; }
      if (!fs.existsSync(abs)) continue;
      const mtlText = fs.readFileSync(abs, 'utf8');
      mtlTexts[name] = mtlText;
      const baseName = name.split('/').pop();
      if (baseName) mtlTexts[baseName] = mtlText;
      const mtlDir = path.dirname(abs);
      for (const mat of Object.values(parseMTL(mtlText))) {
        if (!mat.mapUri) continue;
        const candidates = [mat.mapUri, mat.mapUri.split(/\s+/).pop()];
        for (const candidate of candidates) {
          try {
            const imgAbs = path.isAbsolute(candidate) ? candidate : resolveRelative(dir, candidate);
            if (fs.existsSync(imgAbs)) { imageBytes[mat.mapUri] = fs.readFileSync(imgAbs); break; }
          } catch {
            try {
              const imgAbs = resolveRelative(mtlDir, candidate);
              if (fs.existsSync(imgAbs)) { imageBytes[mat.mapUri] = fs.readFileSync(imgAbs); break; }
            } catch {}
          }
        }
      }
    }
  }
  return { mtlTexts, imageBytes };
}

function finishConverted(model, bin, kind, file) {
  model.bin = bin;
  model.buffers = [bin];
  model.format = kind;
  model.file = file;
  return model;
}

/** Load a `.glb`, `.gltf`, `.obj` or `.fbx` file; glTF external URIs resolve relative to its folder. */
export function loadMeshFromFile(file, opts = {}) {
  const kind = sourceKind(file);
  if (!kind) throw new MeshError('unsupported-format', `only .glb, .gltf, .obj and .fbx files are supported (got ${path.basename(String(file))})`);
  let bytes;
  try { bytes = fs.readFileSync(file); } catch (e) { throw new MeshError('not-found', `cannot read ${file}: ${e.message}`); }
  const dir = path.dirname(path.resolve(file));
  if (kind === 'obj') {
    const text = bytes.toString('utf8');
    const { mtlTexts, imageBytes } = objResources(dir, text);
    const { json, bin } = importOBJ(text, { ...opts, mtlTexts, imageBytes });
    return finishConverted(loadMesh(json, { buffers: [bin], ...opts }), bin, 'obj', file);
  }
  if (kind === 'fbx') {
    const { json, bin } = importFBX(bytes, opts);
    return finishConverted(loadMesh(json, { buffers: [bin], ...opts }), bin, 'fbx', file);
  }
  const model = loadMesh(kind === 'glb' ? bytes : bytes.toString('utf8'), {
    ...opts,
    dracoDecoder: opts.dracoDecoder ?? opts.decoders?.draco ?? null,
    ktx2Decoder: opts.ktx2Decoder ?? opts.decoders?.ktx2 ?? null,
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
 * Load a model file, preparing the optional Draco/Basis decoders when the glTF document mentions
 * them. CLI and other async callers should use this; synchronous callers pass decoders explicitly.
 */
export async function loadMeshFromFileAsync(file, opts = {}) {
  const kind = sourceKind(file);
  let needsDecoders = false;
  if (kind === 'glb' || kind === 'gltf') {
    try {
      const raw = fs.readFileSync(file);
      const text = kind === 'glb' ? raw : raw.toString('utf8');
      needsDecoders = text.includes(DRACO_EXT) || text.includes(KTX2_EXT);
    } catch {
      // Let loadMeshFromFile produce the normal not-found error.
    }
  }
  if (!needsDecoders) return loadMeshFromFile(file, opts);
  const prepared = await prepareNodeDecoders(opts);
  return loadMeshFromFile(file, {
    ...opts,
    dracoDecoder: opts.dracoDecoder ?? opts.decoders?.draco ?? prepared.dracoDecoder,
    ktx2Decoder: opts.ktx2Decoder ?? opts.decoders?.ktx2 ?? prepared.ktx2Decoder,
  });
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
