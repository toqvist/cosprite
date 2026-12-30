// glTF vendor extensions handled by the mesh pipeline: Draco mesh compression and KTX2/Basis textures.
import { MeshError } from './gltf.js';
import { DRACO_EXT, KTX2_EXT, DRACO_MISSING_MESSAGE, ktx2MissingMessage } from './extension-constants.js';

export { DRACO_EXT, KTX2_EXT, DRACO_MISSING_MESSAGE, ktx2MissingMessage };

function attributeComponents(type) {
  return { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }[type] || 0;
}

function requireArray(value, length, label, primitiveIndex) {
  if (value == null) throw new MeshError('bad-draco', `primitive ${primitiveIndex} Draco data is missing ${label}`);
  const isTyped = ArrayBuffer.isView(value);
  const len = value.length;
  if (typeof len !== 'number') throw new MeshError('bad-draco', `primitive ${primitiveIndex} Draco ${label} is not an array`);
  if (Number.isInteger(length) && len < length) {
    throw new MeshError('bad-draco', `primitive ${primitiveIndex} Draco ${label} has ${len} values, expected ${length}`);
  }
  return isTyped ? value : Float64Array.from(value);
}

/**
 * Decode a primitive's `KHR_draco_mesh_compression` payload into flat attribute arrays and indices.
 * Accepts a draco3d decoder module, an object with `decode(...)`, or a function, so tests and the
 * browser can supply a different decoder build. Returns null when the primitive is not compressed.
 */
export function decodeDracoPrimitive(json, buffers, primitive, primitiveIndex, dracoDecoder) {
  const ext = primitive.extensions?.[DRACO_EXT];
  if (!ext) return null;
  if (!dracoDecoder) throw new MeshError('decoder-unavailable', DRACO_MISSING_MESSAGE);
  const bv = (json.bufferViews || [])[ext.bufferView];
  if (!bv || !Number.isInteger(bv.buffer)) {
    throw new MeshError('bad-draco', `primitive ${primitiveIndex} references missing Draco bufferView ${ext.bufferView}`);
  }
  const bytes = buffers[bv.buffer];
  if (!bytes) throw new MeshError('bad-buffer', `Draco bufferView ${ext.bufferView} references missing buffer ${bv.buffer}`);
  const start = bv.byteOffset || 0;
  const end = start + (bv.byteLength || 0);
  if (start < 0 || end > bytes.byteLength) throw new MeshError('bad-draco', `primitive ${primitiveIndex} Draco bufferView is out of range`);
  const compressed = bytes.subarray(start, end);
  const context = { bytes: compressed, bufferView: ext.bufferView, extension: ext, primitive, primitiveIndex, json, buffers };

  let raw;
  try {
    if (typeof dracoDecoder === 'function') raw = dracoDecoder(context);
    else if (typeof dracoDecoder.decode === 'function') raw = dracoDecoder.decode(context);
    else if (typeof dracoDecoder.Decoder === 'function') raw = decodeWithDracoModule(dracoDecoder, compressed, ext, primitiveIndex);
    else if (typeof dracoDecoder.createDecoderModule === 'function') {
      throw new MeshError('decoder-unavailable', 'draco3d decoder module is not initialized yet; await prepareDecoders() or pass the initialized module');
    } else {
      throw new MeshError('decoder-unavailable', DRACO_MISSING_MESSAGE);
    }
  } catch (e) {
    if (e instanceof MeshError) throw e;
    throw new MeshError('bad-draco', `Draco decode failed for primitive ${primitiveIndex}: ${e?.message || e}`);
  }
  if (!raw || typeof raw !== 'object') throw new MeshError('bad-draco', `Draco decoder returned no geometry for primitive ${primitiveIndex}`);
  if (raw instanceof Promise || typeof raw.then === 'function') {
    throw new MeshError('decoder-unavailable', 'Draco decoder returned a Promise; initialize the decoder with prepareDecoders() before loading the mesh');
  }

  const accessors = json.accessors || [];
  const attributes = {};
  for (const semantic of Object.keys(ext.attributes || {})) {
    const accessorIndex = primitive.attributes?.[semantic];
    const acc = accessors[accessorIndex];
    const comps = acc ? attributeComponents(acc.type) : 0;
    const expected = acc && comps ? (acc.count | 0) * comps : undefined;
    const value = raw.attributes?.[semantic] ?? raw[semantic];
    attributes[semantic] = requireArray(value, expected, `attribute ${semantic}`, primitiveIndex);
  }
  if (!attributes.POSITION) throw new MeshError('bad-draco', `primitive ${primitiveIndex} Draco data has no POSITION attribute`);
  let indices = null;
  if (primitive.indices != null) {
    const acc = accessors[primitive.indices];
    const expected = acc ? acc.count : undefined;
    indices = requireArray(raw.indices ?? raw.index, expected, 'indices', primitiveIndex);
  }
  return { attributes, indices };
}

function decodeWithDracoModule(module, bytes, ext, primitiveIndex) {
  const decoder = new module.Decoder();
  const buffer = new module.DecoderBuffer();
  let mesh = null;
  try {
    const data = bytes instanceof Int8Array
      ? bytes
      : new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    buffer.Init(data, data.length);
    const geometryType = decoder.GetEncodedGeometryType(buffer);
    if (geometryType !== module.TRIANGULAR_MESH) {
      throw new MeshError('bad-draco', `primitive ${primitiveIndex} Draco data is not a triangular mesh`);
    }
    mesh = new module.Mesh();
    const status = decoder.DecodeBufferToMesh(buffer, mesh);
    if (!status.ok() || mesh.ptr === 0) {
      throw new MeshError('bad-draco', `primitive ${primitiveIndex} Draco decode failed: ${status.error_msg?.() || status.error_msg || 'invalid data'}`);
    }
    const attributes = {};
    const points = mesh.num_points();
    for (const [semantic, uniqueId] of Object.entries(ext.attributes || {})) {
      const attribute = decoder.GetAttributeByUniqueId(mesh, uniqueId);
      if (!attribute || attribute.ptr === 0) {
        throw new MeshError('bad-draco', `primitive ${primitiveIndex} Draco data is missing attribute ${semantic} (id ${uniqueId})`);
      }
      const components = attribute.num_components();
      const count = points * components;
      const values = new Float32Array(count);
      const floatValues = new module.DracoFloat32Array();
      try {
        const ok = decoder.GetAttributeFloatForAllPoints(mesh, attribute, floatValues);
        if (ok && floatValues.size() === count) {
          for (let i = 0; i < count; i++) values[i] = floatValues.GetValue(i);
        } else {
          const intValues = new module.DracoInt32Array();
          try {
            const intOk = decoder.GetAttributeIntForAllPoints(mesh, attribute, intValues);
            if (!intOk || intValues.size() < count) {
              throw new MeshError('bad-draco', `primitive ${primitiveIndex} Draco attribute ${semantic} could not be read`);
            }
            for (let i = 0; i < count; i++) values[i] = intValues.GetValue(i);
          } finally {
            try { module.destroy(intValues); } catch {}
          }
        }
      } finally {
        try { module.destroy(floatValues); } catch {}
      }
      attributes[semantic] = values;
    }
    const numIndices = mesh.num_faces() * 3;
    const ptr = module._malloc(numIndices * 4);
    let indices;
    try {
      decoder.GetTrianglesUInt32Array(mesh, numIndices * 4, ptr);
      indices = new Uint32Array(module.HEAPU32.buffer, ptr, numIndices).slice();
    } finally {
      module._free(ptr);
    }
    return { attributes, indices };
  } finally {
    try { if (mesh) module.destroy(mesh); } catch {}
    try { module.destroy(decoder); } catch {}
    try { module.destroy(buffer); } catch {}
  }
}
