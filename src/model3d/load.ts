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
  /** External image bytes resolved from relative URIs (embedded GLB images live in `buffers`). */
  images: Record<string, Uint8Array>;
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
  return MM.resolveModelUri(basePath, uri) as string;
}

export async function fetchBytes(path: string): Promise<Uint8Array> {
  const res = await fetch(api.fileUrl(path, Date.now()));
  if (!res.ok) {
    let msg = res.statusText;
    try { const j = await res.json(); if (j?.error) msg = j.error; } catch {}
    throw new Error(msg || `Could not read ${path}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

/** Fetch a project image for a texture slot: PNG or JPEG bytes plus their media type. */
export async function readTextureImage(path: string): Promise<{ bytes: Uint8Array; mimeType: string }> {
  let bytes: Uint8Array;
  try { bytes = await fetchBytes(path); }
  catch (e) { throw new Error(`Could not read image ${path}: ${(e as Error).message}`); }
  const mimeType = GL.sniffImageMime(bytes) as string | null;
  if (mimeType !== 'image/png' && mimeType !== 'image/jpeg') {
    throw new Error(`Only PNG and JPEG images can be used as textures (got ${path.split('/').pop() || path})`);
  }
  return { bytes, mimeType };
}

/** Fetch sibling image files referenced by relative URIs; missing or escaping paths stay unloaded. */
async function fetchExternalImages(path: string, doc: GltfDoc): Promise<{ images: Record<string, Uint8Array>; errors: Record<string, string> }> {
  const images: Record<string, Uint8Array> = {};
  const errors: Record<string, string> = {};
  for (const def of doc.images || []) {
    const uri = def?.uri;
    if (!uri || String(uri).startsWith('data:')) continue;
    let target: string;
    try { target = resolveRelPath(path, String(uri)); }
    catch { errors[uri] = 'bad path'; continue; }
    try { images[uri] = await fetchBytes(target); }
    catch { errors[uri] = 'image not found'; }
  }
  return { images, errors };
}

/** Read a model from the project and parse it into the shared normalised model. */
export async function loadModelFile(path: string, preloaded?: Uint8Array): Promise<LoadedModelFile> {
  const format = modelFormat(path);
  if (!format) throw new Error(`only .glb and .gltf models open in the 3D tab (got ${path.split('/').pop()})`);
  if (format === 'glb') {
    const bytes = preloaded || await fetchBytes(path);
    const savedText = bytesToBase64(bytes);
    const doc = GL.parseMesh(bytes).json as GltfDoc;
    // GLBs can reference sibling images by relative URI instead of embedding them.
    const { images, errors } = await fetchExternalImages(path, doc);
    const model = MM.loadMesh(bytes, { images }) as MeshModel;
    applyImageErrors(model, images, errors);
    return { path, format, doc, model, bin: model.bin, buffers: model.buffers, images, savedText };
  }
  const text = preloaded ? new TextDecoder().decode(preloaded) : await api.read(path);
  const doc = GL.parseMesh(text).json as GltfDoc;
  const external: Record<string, Uint8Array> = {};
  for (const def of doc.buffers || []) {
    const uri = def?.uri;
    if (!uri || String(uri).startsWith('data:')) continue;
    external[uri] = await fetchBytes(resolveRelPath(path, String(uri)));
  }
  const { images, errors } = await fetchExternalImages(path, doc);
  const model = MM.loadMesh(doc, { buffers: external, images }) as MeshModel;
  applyImageErrors(model, images, errors);
  return { path, format, doc, model, bin: model.bin, buffers: model.buffers, images, savedText: text };
}

/** Replace the generic missing-image error with why an external image failed to load. */
function applyImageErrors(model: MeshModel, images: Record<string, Uint8Array>, errors: Record<string, string>) {
  for (const image of model.images || []) {
    if (!image || !image.error || !image.uri || images[image.uri]) continue;
    if (errors[image.uri]) image.error = errors[image.uri];
  }
}

export interface TextureCache {
  textures: Map<any, any>;
  bitmaps: Map<any, any>;
  errors: Map<any, string>;
  pending: Map<any, Promise<{ texture?: any; error?: string }>>;
  closed: boolean;
  dispose(): void;
}

/** Per-open cache of decoded bitmaps and three.js textures, keyed by resolved image object. */
export function createTextureCache(): TextureCache {
  const cache: TextureCache = {
    textures: new Map(),
    bitmaps: new Map(),
    errors: new Map(),
    pending: new Map(),
    closed: false,
    dispose() {
      cache.closed = true;
      for (const tex of cache.textures.values()) tex.dispose?.();
      for (const bitmap of cache.bitmaps.values()) bitmap?.close?.();
      cache.textures.clear();
      cache.bitmaps.clear();
      cache.errors.clear();
      cache.pending.clear();
    },
  };
  return cache;
}

export type DecodeImage = (image: any) => Promise<any>;

export interface BuildSceneOptions {
  wireframe?: boolean;
  textures?: boolean;
  textureCache?: TextureCache;
  onWarning?: (message: string) => void;
  decodeImage?: DecodeImage;
}

async function defaultDecodeImage(image: any): Promise<any> {
  if (typeof createImageBitmap !== 'function') throw new Error('could not decode image');
  const mime = String(image.mimeType || 'image/png');
  return await createImageBitmap(new Blob([image.bytes as BlobPart], { type: mime }));
}

function threeWrap(THREE: any, mode: number): number {
  if (mode === 33071) return THREE.ClampToEdgeWrapping;
  if (mode === 33648) return THREE.MirroredRepeatWrapping;
  return THREE.RepeatWrapping;
}

async function loadTexture(THREE: any, ref: any, cache: TextureCache, decode: DecodeImage): Promise<{ texture?: any; error?: string }> {
  const image = ref?.image;
  if (!image || typeof image !== 'object') return { error: 'image not found' };
  if (cache.textures.has(image)) return { texture: cache.textures.get(image) };
  const cachedError = cache.errors.get(image);
  if (cachedError) return { error: cachedError };
  if (cache.pending.has(image)) return await cache.pending.get(image)!;
  const pending = (async (): Promise<{ texture?: any; error?: string }> => {
    try {
      if (cache.closed) return {};
      if (image.error) throw new Error(String(image.error));
      if (!image.bytes || !image.bytes.length) throw new Error('image not found');
      const mime = String(image.mimeType || '').toLowerCase();
      if (mime !== 'image/png' && mime !== 'image/jpeg') throw new Error('unsupported image type');
      const bitmap = await decode(image);
      if (!bitmap) throw new Error('could not decode image');
      if (cache.closed) { bitmap.close?.(); return {}; }
      cache.bitmaps.set(image, bitmap);
      const tex = new THREE.Texture(bitmap);
      tex.flipY = false;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = threeWrap(THREE, ref.wrapS);
      tex.wrapT = threeWrap(THREE, ref.wrapT);
      // Linear filtering without mipmaps matches the software renderer's bilinear sampling.
      tex.minFilter = THREE.LinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = false;
      tex.needsUpdate = true;
      cache.textures.set(image, tex);
      return { texture: tex };
    } catch (e: any) {
      const error = String(e?.message || 'could not decode image');
      cache.errors.set(image, error);
      return { error };
    }
  })();
  cache.pending.set(image, pending);
  try { return await pending; } finally { cache.pending.delete(image); }
}

/**
 * Build the three.js object for a normalised model: one mesh per primitive, with world-space
 * positions from the shared loader. Imported dynamically so three.js only loads for the 3D tab.
 */
export async function buildTHREEScene(model: MeshModel, opts: BuildSceneOptions = {}): Promise<{ object: any; bounds: Bounds | null }> {
  const THREE: any = await import('three');
  const texturesOn = opts.textures !== false;
  const cache = opts.textureCache || createTextureCache();
  const decode = opts.decodeImage || defaultDecodeImage;
  const warned = new Set<string>();
  const warn = (message: string) => {
    if (warned.has(message)) return;
    warned.add(message);
    opts.onWarning?.(message);
  };
  const group = new THREE.Group();
  group.name = 'model';
  const primitives = model.primitives || [];
  for (let index = 0; index < primitives.length; index++) {
    const prim = primitives[index];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(prim.positions), 3));
    if (prim.normals) geo.setAttribute('normal', new THREE.BufferAttribute(Float32Array.from(prim.normals), 3));
    if (prim.uvs) geo.setAttribute('uv', new THREE.BufferAttribute(Float32Array.from(prim.uvs), 2));
    geo.setIndex(new THREE.BufferAttribute(Uint32Array.from(prim.indices), 1));
    if (!prim.normals) geo.computeVertexNormals();
    const materialDef = prim.material;
    const f = materialDef?.baseColorFactor || [1, 1, 1, 1];
    const alpha = Number.isFinite(Number(f[3])) ? Number(f[3]) : 1;
    const alphaMode = materialDef?.alphaMode || 'OPAQUE';
    let map: any = null;
    const ref = materialDef?.baseColorTexture;
    if (texturesOn && ref) {
      const image = ref.image;
      const label = image?.uri || (image?.index != null ? `image ${image.index}` : 'missing image');
      if ((ref.texCoord ?? 0) !== 0) {
        warn(`texture ${ref.index} (${label}): uses TEXCOORD_${ref.texCoord}; using base colour`);
      } else if (!prim.uvs) {
        warn(`primitive ${prim.index ?? index} has no TEXCOORD_0; using base colour`);
      } else {
        const loaded = await loadTexture(THREE, ref, cache, decode);
        if (loaded.texture) map = loaded.texture;
        else if (loaded.error) warn(`texture ${ref.index} (${label}): ${loaded.error}; using base colour`);
      }
    }
    const mat = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setRGB(Number(f[0] ?? 1), Number(f[1] ?? 1), Number(f[2] ?? 1)),
      metalness: 0,
      roughness: 0.82,
      map,
      transparent: alphaMode === 'BLEND' || alpha < 1,
      opacity: alpha,
      alphaTest: alphaMode === 'MASK' ? (materialDef?.alphaCutoff ?? 0.5) : 0,
      side: materialDef?.doubleSided ? THREE.DoubleSide : THREE.FrontSide,
      wireframe: !!opts.wireframe,
      flatShading: !prim.normals,
    });
    mat.name = materialDef?.name || 'material';
    const mesh = new THREE.Mesh(geo, mat);
    mesh.userData = { nodeIndex: prim.nodeIndex, primitiveIndex: prim.primitiveIndex, nodeName: prim.nodeName };
    group.add(mesh);
  }
  return { object: group, bounds: model.bounds };
}
