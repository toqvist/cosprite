// Browser loading for the 3D tab: reads .glb/.gltf/.obj/.fbx through the file API, resolves
// external .bin/MTL/texture resources relative to the model, and builds the shared normalised
// model for the viewport and validation checks. OBJ and FBX import to GLB for saving. The
// viewport object itself is built on demand so three.js stays a lazy chunk.
import { api, bytesToBase64 } from '../lib/api';
import { GL, MM } from './lib';
import type { Bounds, GltfDoc, MeshModel } from './lib';

export type ModelSourceFormat = 'glb' | 'gltf' | 'obj' | 'fbx';

export interface LoadedModelFile {
  path: string;
  /** Output format used when saving edits: imported OBJ/FBX become .glb. */
  format: 'glb' | 'gltf';
  sourceFormat: ModelSourceFormat;
  savePath: string | null;
  doc: GltfDoc;
  model: MeshModel;
  bin: Uint8Array | null;
  buffers: Uint8Array[];
  /** External image bytes resolved from relative URIs (embedded GLB images live in `buffers`). */
  images: Record<string, Uint8Array>;
  /** The file's own text: base64 GLB bytes, or the .gltf JSON text. Used to spot external edits. */
  savedText: string;
}

export function modelFormat(path: string): ModelSourceFormat | null {
  const p = String(path || '').toLowerCase();
  if (p.endsWith('.glb')) return 'glb';
  if (p.endsWith('.gltf')) return 'gltf';
  if (p.endsWith('.obj')) return 'obj';
  if (p.endsWith('.fbx')) return 'fbx';
  return null;
}

/** Output container used when saving an opened model; OBJ/FBX are written as .glb. */
export function editableFormat(source: ModelSourceFormat): 'glb' | 'gltf' {
  return source === 'gltf' ? 'gltf' : 'glb';
}

/** Path an opened model's edits are saved to. Imported OBJ/FBX save beside the source as .glb. */
export function savePathFor(path: string, source: ModelSourceFormat): string | null {
  if (source === 'obj' || source === 'fbx') return path.replace(/\.(obj|fbx)$/i, '.glb');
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

async function fetchObjResources(path: string, text: string, parseMTL: (text: string) => Record<string, any>) {
  const mtlTexts: Record<string, string> = {};
  const imageBytes: Record<string, Uint8Array> = {};
  const seen = new Set<string>();
  for (const match of text.matchAll(/^\s*mtllib\s+(.+)$/gm)) {
    for (const name of new Set([match[1].trim(), ...match[1].trim().split(/\s+/)].filter(Boolean))) {
      if (seen.has(name)) continue;
      seen.add(name);
      let mtlText: string;
      let mtlPath: string;
      try {
        mtlPath = resolveRelPath(path, name);
        mtlText = await api.read(mtlPath);
      } catch { continue; }
      mtlTexts[name] = mtlText;
      const base = name.split('/').pop();
      if (base) mtlTexts[base] = mtlText;
      const mtlDir = mtlPath.split('/').slice(0, -1).join('/');
      for (const mat of Object.values(parseMTL(mtlText))) {
        if (!mat?.mapUri || imageBytes[mat.mapUri]) continue;
        for (const candidate of [mat.mapUri, String(mat.mapUri).split(/\s+/).pop()]) {
          try {
            const basePath = mtlDir ? `${mtlDir}/dummy` : path;
            imageBytes[mat.mapUri] = await fetchBytes(resolveRelPath(basePath, candidate));
            break;
          } catch {}
        }
      }
    }
  }
  return { mtlTexts, imageBytes };
}

async function prepareBrowserDraco(doc: GltfDoc, buffers: Uint8Array[]): Promise<((context: any) => any) | null> {
  const primitives: { prim: any; ext: any }[] = [];
  for (const mesh of doc.meshes || []) {
    for (const prim of mesh.primitives || []) {
      const ext = prim.extensions?.KHR_draco_mesh_compression;
      if (ext) primitives.push({ prim, ext });
    }
  }
  if (!primitives.length) return null;
  const { DRACOLoader } = await import('three/examples/jsm/loaders/DRACOLoader.js');
  const loader = new DRACOLoader();
  const decoded = new Map<number, { attributes: Record<string, Float32Array>; indices?: Uint32Array }>();
  try {
    for (const { ext } of primitives) {
      const bv = doc.bufferViews?.[ext.bufferView];
      if (!bv) throw new Error(`Draco bufferView ${ext.bufferView} is missing`);
      const buffer = buffers[bv.buffer];
      if (!buffer) throw new Error(`buffer ${bv.buffer} for Draco data is missing`);
      const start = bv.byteOffset || 0;
      const raw = buffer.slice(start, start + (bv.byteLength || 0));
      const copy = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
      const attributeIDs = ext.attributes || {};
      const attributeTypes: Record<string, string> = {};
      for (const key of Object.keys(attributeIDs)) attributeTypes[key] = 'Float32Array';
      // decodeGeometry exists at runtime but is missing from the bundled DRACOLoader type declarations.
      const geometry: any = await (loader as any).decodeGeometry(copy, { attributeIDs, attributeTypes, useUniqueIDs: true, vertexColorSpace: '' });
      const attributes: Record<string, Float32Array> = {};
      for (const key of Object.keys(attributeIDs)) {
        const attr = geometry.attributes?.[key] ?? geometry.getAttribute?.(key);
        if (!attr) throw new Error(`decoded primitive is missing attribute ${key}`);
        const out = new Float32Array(attr.count * attr.itemSize);
        for (let i = 0; i < attr.count; i++) {
          for (let c = 0; c < attr.itemSize; c++) {
            out[i * attr.itemSize + c] = c === 0 ? attr.getX(i) : c === 1 ? attr.getY(i) : c === 2 ? attr.getZ(i) : attr.getW(i);
          }
        }
        attributes[key] = out;
      }
      const index = geometry.index ?? geometry.getIndex?.();
      let indices: Uint32Array | undefined;
      if (index) {
        indices = new Uint32Array(index.count);
        for (let i = 0; i < index.count; i++) indices[i] = index.getX(i);
      }
      decoded.set(ext.bufferView, { attributes, indices });
    }
  } catch (e: any) {
    throw new Error(`Draco decoding failed: ${e?.message || e}. Check that the Draco decoder files are available.`);
  } finally {
    loader.dispose();
  }
  return (context: any) => {
    const hit = decoded.get(context.bufferView);
    if (!hit) throw new Error(`Draco primitive bufferView ${context.bufferView} was not decoded`);
    return hit;
  };
}

async function prepareBrowserKtx2(doc: GltfDoc, buffers: Uint8Array[], images: Record<string, Uint8Array>): Promise<((context: any) => any) | null> {
  // KTX2Loader transcodes in a web worker; headless callers fall through to the shared decoder's message.
  if (typeof Worker === 'undefined') return null;
  let resolved: any[];
  try {
    resolved = GL.resolveImages(doc, buffers, { images });
  } catch {
    return null;
  }
  const needed = resolved.filter((img) => img.ktx2 && img.missingDecoder && img.bytes);
  if (!needed.length) return null;
  let KTX2Loader: any;
  try {
    ({ KTX2Loader } = await import('three/examples/jsm/loaders/KTX2Loader.js'));
  } catch {
    return null;
  }
  const loader = new KTX2Loader();
  // Request the uncompressed RGBA fallback so decoded pixels work with the software-independent store.
  loader.workerConfig = {
    astcSupported: false, astcHDRSupported: false, etc1Supported: false, etc2Supported: false,
    dxtSupported: false, bptcSupported: false, pvrtcSupported: false,
  };
  const decoded = new Map<number, { width: number; height: number; rgba: Uint8Array }>();
  const errors = new Map<number, string>();
  try {
    for (const img of needed) {
      try {
        const bytes = img.bytes instanceof Uint8Array ? img.bytes : new Uint8Array(img.bytes);
        const copy = bytes.slice().buffer;
        const texture: any = await new Promise((resolve, reject) => loader.parse(copy, resolve, reject));
        const width = Number(texture?.image?.width ?? img.width);
        const height = Number(texture?.image?.height ?? img.height);
        const data = texture?.mipmaps?.[0]?.data ?? texture?.image?.data;
        if (!(width > 0) || !(height > 0) || !data) throw new Error('decoder returned no pixels');
        const rgba = data instanceof Uint8Array ? data : new Uint8Array(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength ?? data.length);
        if (rgba.length < width * height * 4) throw new Error('decoded RGBA is too small');
        decoded.set(img.index, { width, height, rgba: rgba.slice(0, width * height * 4) });
        texture.dispose?.();
      } catch (e: any) {
        errors.set(img.index, String(e?.message || e));
      }
    }
  } finally {
    try { loader.dispose(); } catch {}
  }
  return ({ imageIndex }: any) => {
    const hit = decoded.get(imageIndex);
    if (hit) return hit;
    const err = errors.get(imageIndex);
    if (err) throw new Error(`Basis transcoder failed: ${err}`);
    throw new Error(`KTX2 image ${imageIndex} was not decoded`);
  };
}

/** Read a model from the project and parse it into the shared normalised model. */
export async function loadModelFile(path: string, preloaded?: Uint8Array): Promise<LoadedModelFile> {
  const sourceFormat = modelFormat(path);
  if (!sourceFormat) throw new Error(`only .glb, .gltf, .obj and .fbx models open in the 3D tab (got ${path.split('/').pop()})`);
  if (sourceFormat === 'obj' || sourceFormat === 'fbx') {
    const IM: any = await import('../../shared/mesh/import.js');
    let json: GltfDoc; let bin: Uint8Array;
    if (sourceFormat === 'obj') {
      const text = preloaded ? new TextDecoder().decode(preloaded) : await api.read(path);
      const { mtlTexts, imageBytes } = await fetchObjResources(path, text, IM.parseMTL);
      ({ json, bin } = IM.importOBJ(text, { mtlTexts, imageBytes }));
    } else {
      const bytes = preloaded || await fetchBytes(path);
      ({ json, bin } = IM.importFBX(bytes));
    }
    const model = MM.loadMesh(json, { buffers: [bin] }) as MeshModel;
    (model as any).bin = bin;
    (model as any).buffers = [bin];
    const savedText = bytesToBase64(MM.serializeMesh(json, { format: 'glb', bin }) as Uint8Array);
    return {
      path, format: 'glb', sourceFormat, savePath: savePathFor(path, sourceFormat), doc: json, model,
      bin, buffers: [bin], images: {}, savedText,
    };
  }
  if (sourceFormat === 'glb') {
    const bytes = preloaded || await fetchBytes(path);
    const savedText = bytesToBase64(bytes);
    const parsed = GL.parseMesh(bytes);
    const doc = parsed.json as GltfDoc;
    // GLBs can reference sibling images by relative URI instead of embedding them.
    const { images, errors } = await fetchExternalImages(path, doc);
    const buffers = GL.resolveBuffers(doc, { bin: parsed.bin }) as Uint8Array[];
    const dracoDecoder = await prepareBrowserDraco(doc, buffers);
    const ktx2Decoder = await prepareBrowserKtx2(doc, buffers, images);
    const model = MM.loadMesh(bytes, {
      images, ...(dracoDecoder ? { dracoDecoder } : {}), ...(ktx2Decoder ? { ktx2Decoder } : {}),
    }) as MeshModel;
    applyImageErrors(model, images, errors);
    return { path, format: 'glb', sourceFormat, savePath: null, doc, model, bin: model.bin, buffers: model.buffers, images, savedText };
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
  const buffers = GL.resolveBuffers(doc, { buffers: external }) as Uint8Array[];
  const dracoDecoder = await prepareBrowserDraco(doc, buffers);
  const ktx2Decoder = await prepareBrowserKtx2(doc, buffers, images);
  const model = MM.loadMesh(doc, {
    buffers: external, images, ...(dracoDecoder ? { dracoDecoder } : {}), ...(ktx2Decoder ? { ktx2Decoder } : {}),
  }) as MeshModel;
  applyImageErrors(model, images, errors);
  return { path, format: 'gltf', sourceFormat, savePath: null, doc, model, bin: model.bin, buffers: model.buffers, images, savedText: text };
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
      let tex: any;
      if (image.rgba) {
        if (!(image.width > 0) || !(image.height > 0)) throw new Error('image has zero size');
        const data = image.rgba instanceof Uint8Array ? image.rgba : new Uint8Array(image.rgba);
        if (data.length < image.width * image.height * 4) throw new Error('image pixel data is truncated');
        tex = new THREE.DataTexture(data, image.width, image.height, THREE.RGBAFormat, THREE.UnsignedByteType);
        tex.needsUpdate = true;
      } else {
        if (!image.bytes || !image.bytes.length) throw new Error('image not found');
        const mime = String(image.mimeType || '').toLowerCase();
        if (mime !== 'image/png' && mime !== 'image/jpeg') throw new Error('unsupported image type');
        const bitmap = await decode(image);
        if (!bitmap) throw new Error('could not decode image');
        if (cache.closed) { bitmap.close?.(); return {}; }
        cache.bitmaps.set(image, bitmap);
        tex = new THREE.Texture(bitmap);
      }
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
