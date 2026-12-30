// Node-only optional decoder preparation for compressed glTF geometry (Draco) and KTX2/Basis textures.
// The optional decoder packages are loaded lazily: a missing one yields null so loaders raise a
// clear actionable error instead of crashing at import time.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let dracoModulePromise = null;
let basisDecoderPromise = null;

function loadDracoDecoder() {
  if (!dracoModulePromise) {
    dracoModulePromise = (async () => {
      try {
        const draco3d = require('draco3d');
        if (typeof draco3d?.createDecoderModule !== 'function') return null;
        return await draco3d.createDecoderModule({});
      } catch {
        return null;
      }
    })();
  }
  return dracoModulePromise;
}

function threeBasisDir() {
  const entry = require.resolve('three');
  const root = path.dirname(path.dirname(entry));
  return path.join(root, 'examples', 'jsm', 'libs', 'basis');
}

function loadBasisTranscoder() {
  if (!basisDecoderPromise) {
    basisDecoderPromise = (async () => {
      try {
        const dir = threeBasisDir();
        const jsPath = path.join(dir, 'basis_transcoder.js');
        const wasmPath = path.join(dir, 'basis_transcoder.wasm');
        if (!fs.existsSync(jsPath) || !fs.existsSync(wasmPath)) return null;
        const code = fs.readFileSync(jsPath, 'utf8');
        const mod = { exports: {} };
        new Function('module', 'exports', 'require', '__dirname', '__filename', code)(mod, mod.exports, require, dir, jsPath);
        const factory = mod.exports;
        if (typeof factory !== 'function') return null;
        const basis = await factory({ wasmBinary: fs.readFileSync(wasmPath) });
        if (typeof basis?.initializeBasis === 'function') basis.initializeBasis();
        return basis;
      } catch {
        return null;
      }
    })();
  }
  return basisDecoderPromise;
}

function makeBasisDecoder(basis) {
  const format = (basis.transcoder_texture_format?.cTFRGBA32?.value ?? 13);
  return ({ bytes }) => {
    const ktx2 = new basis.KTX2File(new Uint8Array(bytes));
    try {
      if (!ktx2.isValid()) throw new Error('invalid or unsupported KTX2 file');
      const width = ktx2.getWidth();
      const height = ktx2.getHeight();
      if (!width || !height || !ktx2.getLevels()) throw new Error('KTX2 image has no dimensions');
      if (!ktx2.startTranscoding()) throw new Error('KTX2 startTranscoding failed');
      const size = ktx2.getImageTranscodedSizeInBytes(0, 0, 0, format);
      const dst = new Uint8Array(size);
      const ok = ktx2.transcodeImage(dst, 0, 0, 0, format, 0, -1, -1);
      if (!ok) throw new Error('KTX2 transcodeImage failed');
      if (dst.length < width * height * 4) throw new Error('KTX2 transcoded image is too small');
      return { width, height, rgba: dst.subarray(0, width * height * 4) };
    } finally {
      try { ktx2.close(); } catch {}
      try { ktx2.delete(); } catch {}
    }
  };
}

/**
 * Resolve optional decoders for a load. Caller-supplied `dracoDecoder` / `ktx2Decoder` win;
 * otherwise the optional draco3d package and three's bundled Basis transcoder are tried.
 * Unavailable decoders stay null so the loader can raise an actionable error.
 */
export async function prepareNodeDecoders(opts = {}) {
  const dracoDecoder = opts.dracoDecoder ?? opts.decoders?.draco ?? (await loadDracoDecoder());
  let ktx2Decoder = opts.ktx2Decoder ?? opts.decoders?.ktx2 ?? null;
  if (!ktx2Decoder) {
    const basis = await loadBasisTranscoder();
    if (basis) ktx2Decoder = makeBasisDecoder(basis);
  }
  return { dracoDecoder, ktx2Decoder };
}
