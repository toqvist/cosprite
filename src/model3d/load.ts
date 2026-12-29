// Browser loading for the 3D tab: reads .glb/.gltf through the file API, resolves external .bin
// buffers relative to the model, and builds the shared normalised model for the viewport and
// validation checks. The viewport object itself is built on demand so three.js stays a lazy chunk.
import { api, bytesToBase64 } from '../lib/api';
import { GL, MM } from './lib';
import type { Bounds, GltfDoc, MeshModel } from './lib';

export interface LoadedModelFile {
  path: string;
  format: 'glb' | 'gltf';
  doc: GltfDoc;
  model: MeshModel;
  bin: Uint8Array | null;
  buffers: Uint8Array[];
  /** The file's own text: base64 GLB bytes, or the .gltf JSON text. Used to spot external edits. */
  savedText: string;
}

export function modelFormat(path: string): 'glb' | 'gltf' | null {
  const p = String(path || '').toLowerCase();
  if (p.endsWith('.glb')) return 'glb';
  if (p.endsWith('.gltf')) return 'gltf';
  return null;
}

/** Resolve a relative glTF buffer URI against the model path, refusing paths outside the project. */
export function resolveRelPath(basePath: string, uri: string): string {
  if (typeof uri !== 'string' || !uri) throw new Error('empty relative path');
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(uri)) throw new Error(`not a relative path: ${uri}`);
  let decoded = uri;
  try { decoded = decodeURIComponent(uri); } catch {}
  const parts = basePath.split('/').slice(0, -1);
  for (const seg of decoded.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) throw new Error(`path escapes the project: ${uri}`);
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join('/');
}

async function fetchBytes(path: string): Promise<Uint8Array> {
  const res = await fetch(api.fileUrl(path, Date.now()));
  if (!res.ok) {
    let msg = res.statusText;
    try { const j = await res.json(); if (j?.error) msg = j.error; } catch {}
    throw new Error(msg || `Could not read ${path}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

/** Read a model from the project and parse it into the shared normalised model. */
export async function loadModelFile(path: string): Promise<LoadedModelFile> {
  const format = modelFormat(path);
  if (!format) throw new Error(`only .glb and .gltf models open in the 3D tab (got ${path.split('/').pop()})`);
  if (format === 'glb') {
    const bytes = await fetchBytes(path);
    const savedText = bytesToBase64(bytes);
    const model = MM.loadMesh(bytes) as MeshModel;
    return { path, format, doc: model.json as GltfDoc, model, bin: model.bin, buffers: model.buffers, savedText };
  }
  const text = await api.read(path);
  const doc = GL.parseMesh(text).json as GltfDoc;
  const external: Record<string, Uint8Array> = {};
  for (const def of doc.buffers || []) {
    const uri = def?.uri;
    if (!uri || String(uri).startsWith('data:')) continue;
    external[uri] = await fetchBytes(resolveRelPath(path, String(uri)));
  }
  const model = MM.loadMesh(doc, { buffers: external }) as MeshModel;
  return { path, format, doc, model, bin: model.bin, buffers: model.buffers, savedText: text };
}

/**
 * Build the three.js object for a normalised model: one mesh per primitive, with world-space
 * positions from the shared loader. Imported dynamically so three.js only loads for the 3D tab.
 */
export async function buildTHREEScene(model: MeshModel, opts: { wireframe?: boolean } = {}): Promise<{ object: any; bounds: Bounds | null }> {
  const THREE: any = await import('three');
  const group = new THREE.Group();
  group.name = 'model';
  for (const prim of model.primitives || []) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(prim.positions), 3));
    if (prim.normals) geo.setAttribute('normal', new THREE.BufferAttribute(Float32Array.from(prim.normals), 3));
    if (prim.uvs) geo.setAttribute('uv', new THREE.BufferAttribute(Float32Array.from(prim.uvs), 2));
    geo.setIndex(new THREE.BufferAttribute(Uint32Array.from(prim.indices), 1));
    if (!prim.normals) geo.computeVertexNormals();
    const f = prim.material?.baseColorFactor || [1, 1, 1, 1];
    const alpha = Number.isFinite(Number(f[3])) ? Number(f[3]) : 1;
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setRGB(Number(f[0] ?? 1), Number(f[1] ?? 1), Number(f[2] ?? 1)),
      metalness: 0,
      roughness: 0.82,
      transparent: alpha < 1,
      opacity: alpha,
      side: prim.material?.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
      wireframe: !!opts.wireframe,
      flatShading: !prim.normals,
    });
    mat.name = prim.material?.name || 'material';
    const mesh = new THREE.Mesh(geo, mat);
    mesh.userData = { nodeIndex: prim.nodeIndex, primitiveIndex: prim.primitiveIndex, nodeName: prim.nodeName };
    group.add(mesh);
  }
  return { object: group, bounds: model.bounds };
}
