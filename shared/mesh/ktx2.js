// KTX2 image decoding: uncompressed RGBA containers decode directly; Basis Universal textures need
// an optional transcoder supplied by the caller (the Node CLI prepares one from three's bundled files).
import { read as readKtx2, VK_FORMAT_R8G8B8A8_SRGB, VK_FORMAT_R8G8B8A8_UNORM } from 'ktx-parse';
import { ktx2MissingMessage } from './extension-constants.js';

const KTX2_MAGIC = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];

export function isKtx2Bytes(bytes) {
  if (!bytes || bytes.length < KTX2_MAGIC.length) return false;
  return KTX2_MAGIC.every((b, i) => bytes[i] === b);
}

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return null;
}

function normalizeDecoded(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('decoder returned no image data');
  if (raw instanceof Promise || typeof raw.then === 'function') throw new Error('KTX2 decoder returned a Promise; initialize it before loading');
  const out = {};
  const width = Number(raw.width ?? raw.pixelWidth);
  const height = Number(raw.height ?? raw.pixelHeight);
  if (!(width > 0) || !(height > 0)) throw new Error('decoder returned invalid image dimensions');
  const rgba = toBytes(raw.rgba ?? raw.data);
  if (rgba) {
    if (rgba.length !== width * height * 4) throw new Error(`decoded RGBA has ${rgba.length} bytes, expected ${width * height * 4}`);
    out.width = width; out.height = height; out.rgba = rgba;
    return out;
  }
  const bytes = toBytes(raw.bytes ?? raw.png);
  if (bytes) {
    out.bytes = bytes;
    out.mimeType = raw.mimeType || 'image/png';
    out.width = width; out.height = height;
    return out;
  }
  throw new Error('decoder returned neither RGBA pixels nor encoded image bytes');
}

/**
 * Decode one KTX2 image. Uncompressed RGBA KTX2 decodes with ktx-parse; compressed Basis textures
 * call `transcoder({ bytes, imageIndex })` (sync) or fail with a clear unavailable-decoder message.
 */
export function decodeKtx2Image(bytes, transcoder = null, imageIndex = 0) {
  const data = toBytes(bytes);
  if (!data || !isKtx2Bytes(data)) return { error: 'not a KTX2 image', missingDecoder: false };
  let container;
  try {
    container = readKtx2(data);
  } catch (e) {
    return { error: `invalid KTX2 image: ${e?.message || e}`, missingDecoder: false };
  }
  const width = container.pixelWidth;
  const height = container.pixelHeight;
  const vkFormat = container.vkFormat;
  const rgbaFormat = vkFormat === VK_FORMAT_R8G8B8A8_SRGB || vkFormat === VK_FORMAT_R8G8B8A8_UNORM;
  if (rgbaFormat && container.supercompressionScheme === 0) {
    if (container.levels.length === 0) return { error: 'KTX2 image has no mip levels', missingDecoder: false };
    const level = container.levels[0].levelData;
    if (!level || level.length < width * height * 4) return { error: 'KTX2 level data is too small', missingDecoder: false };
    return { width, height, rgba: new Uint8Array(level.subarray(0, width * height * 4)) };
  }
  if (transcoder) {
    try {
      const fn = typeof transcoder === 'function' ? transcoder : transcoder.decode ?? transcoder.transcode;
      if (typeof fn !== 'function') throw new Error('decoder has no decode function');
      return normalizeDecoded(fn({ bytes: data, imageIndex }));
    } catch (e) {
      if (e?.missingDecoder) return { error: e.message, missingDecoder: true };
      return { error: e?.message || 'KTX2 decode failed', missingDecoder: false };
    }
  }
  if (vkFormat === 0) {
    return { error: ktx2MissingMessage('The KTX2 image uses Basis Universal compression.'), missingDecoder: true };
  }
  if (rgbaFormat) {
    return { error: ktx2MissingMessage('The KTX2 image is supercompressed.'), missingDecoder: true };
  }
  return { error: ktx2MissingMessage(`The KTX2 image uses unsupported format ${vkFormat}.`), missingDecoder: true };
}
