// Node-only file helpers for the mesh library and CLI.
import fs from 'node:fs';
import path from 'node:path';
import { MeshError } from './gltf.js';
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

/** Load a `.glb` or `.gltf` file, resolving external buffers relative to its folder. */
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
  });
  model.file = file;
  model.format = kind;
  return model;
}

/** Write a model or glTF document; returns the written path. */
export function writeMeshToFile(file, input, { format = meshKind(file) || 'glb', bin = null } = {}) {
  const abs = path.resolve(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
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
