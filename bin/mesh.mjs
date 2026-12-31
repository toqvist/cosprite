#!/usr/bin/env node
// CLI for agents (and humans) to inspect, validate and render glTF 2.0 meshes, plus OBJ and FBX import.
import fs from 'node:fs';
import path from 'node:path';
import { loadMeshFromFileAsync, writeMeshDocument } from '../shared/mesh/io.js';
import { transformMesh } from '../shared/mesh/model.js';
import { validateMesh } from '../shared/mesh/validate.js';
import { renderFourView, renderTurntable, VIEW_ORDER } from '../shared/mesh/render.js';
import { paletteModel, loadPaletteSource } from '../shared/mesh/palette.js';

const [cmd, ...rest] = process.argv.slice(2);
const flags = {}; const pos = [];
for (let i = 0; i < rest.length; i++) {
  if (rest[i].startsWith('--')) { const k = rest[i].slice(2); const v = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true; flags[k] = v; }
  else pos.push(rest[i]);
}
const die = (m, code = 1) => { console.error(m); process.exit(code); };
const r = (v, d = 4) => Number(Number(v).toFixed(d));
const vec = (v, d = 4) => v ? v.map((x) => r(x, d)).join(', ') : '—';

const help = `mesh <command>
  info     <file> [--json]                 bounds, triangles, nodes, materials, textures, extensions
  validate <file> [--watertight] [--quality] [--palette FILE|COLORS] [--json]
                                           scale, pivot, normals, UVs, manifold checks; --quality adds
                                           connected parts, UV overlap, PNG/nearest and palette checks
  quality  <file> [--watertight] [--palette FILE|COLORS] [--json]
                                           validation plus the quality gate for palette-bound art;
                                           exit 1 on errors (--palette implies palette purity)
  palette  <in> [out.glb] --palette FILE|COLORS [--size S] [--cell N] [--json]
                                           project faces onto front/right/back/left views, quantize
                                           to the palette and write a small PNG palette atlas with
                                           nearest sampling; out defaults to <stem>.palette.glb
  render   <file> [out.png] [--views four|front,right,back,left] [--turntable N] [--columns C]
           [--size S] [--background transparent|#rrggbb] [--wireframe] [--texture|--no-texture]
           Four views default to <stem>.four-view.png (2 columns: front, right / back, left).
           --turntable N writes an N-frame contact sheet (default <stem>.turntable.png, 4 columns).
           Base colour textures render by default; --no-texture shades with flat material colours.
  transform <in> [out] [--scale S|x,y,z] [--rotate rx,ry,rz] [--translate x,y,z]
            [--pivot origin|feet|center]      out defaults to in for glTF, or <stem>.glb for OBJ/FBX;
                                              output format follows the output extension

3D generation (BYOK; each call is billed at the provider's own prices; cosprite does not estimate cost)
  providers                                              list connected 3D model providers, keys and default model
  providers set <id> [--key K] [--model M]               save a key and/or model (never echoed)
  providers add <id> --name NAME --base-url URL --model MODEL
            [--key K] [--env VAR] [--mapping JSON|@file] connect a generic HTTP 3D provider
  providers remove <id>                                  remove a 3D provider
  gen <prompt> [out.glb] [--provider ID] [--model M]
            [--ref image.png] [--texture|--no-texture] [--face-limit N] [--json]
            Providers are generic HTTP JSON APIs connected with providers add. The mapping defines
            the text/image request, polling and result paths (or use the /text-to-3d and
            /image-to-3d defaults). Writes the GLB plus <name>.source.json provenance under the
            project's models folder (or out.glb), keeping the raw download in generated/. One paid
            generation per request.
  help

Mesh files: glTF 2.0 .glb/.gltf (including sparse accessors, and KHR_draco_mesh_compression /
KHR_texture_basisu when the optional decoders are available), plus .obj and .fbx, which are
converted to glTF in memory. transform writes .glb for imported OBJ/FBX. Render previews to
.studio/tmp/ so they stay out of the asset browser. The four views look along -Z (front),
-X (right), +Z (back) and +X (left).

Skills and references: mesh-handbook (references/formats.md, references/worked-example.md)
for formats, validation and the worked mesh loop; mesh-gen (references/providers.md) for
provider mappings, keys and generation.`;

if (!cmd || cmd === 'help' || flags.help) { console.log(help); process.exit(0); }

if (cmd === 'info') {
  const file = pos[0] || die(help);
  let model;
  try { model = await loadMeshFromFileAsync(file); } catch (e) { die(`error: ${e.message}`); }
  const b = model.bounds;
  const info = {
    file,
    format: model.format,
    stats: model.stats,
    bounds: b,
    nodes: model.nodes.map((n) => ({ index: n.index, name: n.name, parent: n.parent, path: n.path, mesh: n.mesh })),
    materials: model.materials.map((m) => ({ index: m.index, name: m.name, textured: m.textured, baseColorFactor: m.baseColorFactor, textureIndices: m.textureIndices })),
    textures: model.textures.length,
    images: model.images.length,
    extensionsRequired: model.extensionsRequired,
    extensionsUsed: model.extensionsUsed,
    extensionsDecoded: model.extensionsDecoded || [],
  };
  if (flags.json) { console.log(JSON.stringify(info, null, 2)); process.exit(0); }
  const s = model.stats;
  console.log(`${path.basename(file)}: ${s.triangles} triangles, ${s.vertices} vertices, ${s.nodes} nodes, ${s.meshes} meshes, ${s.materials} materials, ${s.textures} textures`);
  if (b) {
    console.log(`  bounds size ${vec(b.size)}  min (${vec(b.min)})  max (${vec(b.max)})`);
    console.log(`  pivot offset (${r(b.center[0])}, ${r(b.min[1])}, ${r(b.center[2])})`);
  } else console.log('  bounds: none');
  if (model.extensionsRequired.length) console.log(`  extensions required: ${model.extensionsRequired.join(', ')}`);
  if (model.extensionsUsed.length) console.log(`  extensions used: ${model.extensionsUsed.join(', ')}`);
  if (model.extensionsDecoded?.length) console.log(`  extensions decoded: ${model.extensionsDecoded.join(', ')}`);
  for (const n of model.nodes) {
    console.log(`  node ${n.index} "${n.name}"${n.path.length > 1 ? ` path ${n.path.join('/')}` : ''}${n.mesh != null ? ` mesh ${n.mesh}` : ''}`);
  }
  for (const m of model.materials) {
    console.log(`  material ${m.index} "${m.name}"${m.textured ? ' textured' : ' untextured'} rgba(${m.baseColorFactor.map((v) => r(v, 3)).join(', ')})`);
  }
} else if (cmd === 'validate' || cmd === 'quality') {
  const file = pos[0] || die(help);
  const quality = cmd === 'quality' || !!flags.quality || flags.palette != null;
  let palette = null;
  if (flags.palette != null) {
    if (flags.palette === true) die('error: --palette needs a file, a PNG or comma-separated hex colours');
    try { palette = loadPaletteSource(String(flags.palette)); }
    catch (e) { die(`error: ${e.message}`); }
  }
  let model;
  try { model = await loadMeshFromFileAsync(file); } catch (e) {
    const out = { ok: false, errors: [{ code: e.code || 'load-error', path: 'file', message: e.message }], warnings: [], stats: null };
    if (flags.json) console.log(JSON.stringify(out, null, 2));
    else console.log(`error ${out.errors[0].code}: ${e.message}`);
    process.exit(1);
  }
  const result = validateMesh(model, { watertight: !!flags.watertight, quality, palette });
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (result.ok) console.log(`ok ${path.basename(file)}: ${result.stats.triangles} triangles, ${result.stats.vertices} vertices`);
    else console.log(`invalid ${path.basename(file)}: ${result.errors.length} error(s), ${result.warnings.length} warning(s)`);
    for (const e of result.errors) console.log(`  error ${e.code} [${e.path}]: ${e.message}`);
    for (const w of result.warnings) console.log(`  warning ${w.code} [${w.path}]: ${w.message}`);
    const q = result.stats?.quality;
    if (q) {
      const parts = [];
      if (q.connectedParts != null) parts.push(`${q.connectedParts} connected part${q.connectedParts === 1 ? '' : 's'}`);
      if (q.uvOverlapPairs != null) parts.push(`${q.uvOverlapPairs} UV overlap pair${q.uvOverlapPairs === 1 ? '' : 's'}`);
      if (q.offPalettePixels != null) parts.push(`${q.offPalettePixels} off-palette pixels`);
      if (q.jpegTextures != null) parts.push(`${q.jpegTextures} JPEG texture${q.jpegTextures === 1 ? '' : 's'}`);
      if (q.nonNearestSamplers != null) parts.push(`${q.nonNearestSamplers} non-nearest sampler${q.nonNearestSamplers === 1 ? '' : 's'}`);
      if (parts.length) console.log(`  quality: ${parts.join(', ')}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
} else if (cmd === 'render') {
  const file = pos[0] || die(help);
  let model;
  try { model = await loadMeshFromFileAsync(file); } catch (e) { die(`error: ${e.message}`); }
  const size = flags.size != null && flags.size !== true ? Number(flags.size) : 256;
  if (!Number.isInteger(size) || size < 16 || size > 2048) die('error: --size must be an integer between 16 and 2048');
  const background = flags.background && flags.background !== true ? String(flags.background) : 'transparent';
  const wireframe = !!flags.wireframe;
  const textures = !flags['no-texture'];
  const onWarning = (message) => console.error('warning: ' + message);
  const stem = path.basename(file).replace(/\.(glb|gltf|obj|fbx)$/i, '');
  const dir = path.dirname(path.resolve(file));
  try {
    if (flags.turntable != null) {
      const frames = flags.turntable === true ? 8 : Number(flags.turntable);
      if (!Number.isInteger(frames) || frames < 1 || frames > 64) die('error: --turntable must be an integer between 1 and 64');
      const columns = flags.columns != null && flags.columns !== true ? Number(flags.columns) : 4;
      const cols = Math.max(1, Math.min(frames, Number.isInteger(columns) && columns > 0 ? columns : 4));
      const rows = Math.ceil(frames / cols);
      const out = pos[1] || path.join(dir, `${stem}.turntable.png`);
      const png = renderTurntable(model, { frames, size, background, wireframe, columns: cols, textures, onWarning });
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, png);
      console.log(`wrote ${out} (${cols * size}x${rows * size})`);
    } else {
      const raw = flags.views == null || flags.views === true || flags.views === 'four' ? VIEW_ORDER : String(flags.views).split(',').map((v) => v.trim());
      for (const v of raw) if (!VIEW_ORDER.includes(v)) die(`error: unknown view "${v}" (use four or ${VIEW_ORDER.join(', ')})`);
      if (!raw.length) die('error: no views given');
      const cols = raw.length <= 1 ? 1 : 2;
      const rows = Math.ceil(raw.length / cols);
      const out = pos[1] || path.join(dir, `${stem}.four-view.png`);
      const png = renderFourView(model, { size, background, wireframe, views: raw, textures, onWarning });
      fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
      fs.writeFileSync(out, png);
      console.log(`wrote ${out} (${cols * size}x${rows * size})`);
    }
  } catch (e) {
    die(`error: ${e.message}`);
  }
} else if (cmd === 'transform') {
  const file = pos[0] || die(help);
  const out = pos[1] || (/\.(glb|gltf)$/i.test(file) ? file : file.replace(/\.(obj|fbx)$/i, '.glb'));
  if (!/\.(glb|gltf)$/i.test(out)) die('error: output must be .glb or .gltf');
  const vecFlag = (name) => {
    const v = flags[name];
    if (v == null || v === true) return undefined;
    const parts = String(v).split(',').map((s) => Number(s.trim()));
    if (parts.length === 1 && Number.isFinite(parts[0])) return parts[0];
    if (parts.length === 3 && parts.every(Number.isFinite)) return parts;
    return die(`error: --${name} must be a number or three numbers x,y,z`);
  };
  let model;
  try { model = await loadMeshFromFileAsync(file); } catch (e) { die(`error: ${e.message}`); }
  const pivot = flags.pivot && flags.pivot !== true ? String(flags.pivot) : 'origin';
  let doc;
  try {
    doc = transformMesh(model, { scale: vecFlag('scale'), rotate: vecFlag('rotate'), translate: vecFlag('translate'), pivot });
  } catch (e) { die(`error: ${e.message}`); }
  const format = path.extname(out).toLowerCase() === '.gltf' ? 'gltf' : 'glb';
  try {
    writeMeshDocument(out, doc, { format, bin: model.bin, buffers: model.buffers });
    const after = await loadMeshFromFileAsync(out);
    console.log(`wrote ${out}: bounds size ${vec(after.bounds?.size)}  min (${vec(after.bounds?.min)})  max (${vec(after.bounds?.max)})`);
  } catch (e) { die(`error: ${e.message}`); }
} else if (cmd === 'palette') {
  const file = pos[0] || die('palette <in> [out.glb] --palette <file|colors>');
  if (flags.palette == null || flags.palette === true) die('error: --palette is required (file, PNG or comma-separated hex colours)');
  let palette;
  try { palette = loadPaletteSource(String(flags.palette)); }
  catch (e) { die(`error: ${e.message}`); }
  const dir = path.dirname(path.resolve(file));
  const stem = path.basename(file).replace(/\.(glb|gltf|obj|fbx)$/i, '');
  const out = pos[1] || path.join(dir, `${stem}.palette.glb`);
  if (!/\.(glb|gltf)$/i.test(out)) die('error: output must be .glb or .gltf');
  const size = flags.size != null && flags.size !== true ? Number(flags.size) : 128;
  if (!Number.isInteger(size) || size < 16 || size > 2048) die('error: --size must be an integer between 16 and 2048');
  const cell = flags.cell != null && flags.cell !== true ? Number(flags.cell) : 8;
  if (!Number.isInteger(cell) || cell < 1 || cell > 64) die('error: --cell must be an integer between 1 and 64');
  let model;
  try { model = await loadMeshFromFileAsync(file); } catch (e) { die(`error: ${e.message}`); }
  let built;
  try { built = paletteModel(model, { palette, viewSize: size, cellSize: cell }); } catch (e) { die(`error: ${e.message}`); }
  const format = path.extname(out).toLowerCase() === '.gltf' ? 'gltf' : 'glb';
  try { writeMeshDocument(out, built.doc, { format, bin: built.bin, buffers: built.buffers }); } catch (e) { die(`error: ${e.message}`); }
  if (flags.json) console.log(JSON.stringify({ path: out, ...built.info }, null, 2));
  else {
    console.log(`wrote ${out}: ${built.info.triangles} triangles, ${built.info.atlas.width}x${built.info.atlas.height} PNG palette atlas (${built.info.paletteColours} colours, ${built.info.usedColours} used), nearest sampler`);
  }
} else if (cmd === 'providers') {
  const P = await import('../server/gen/providers3d.mjs');
  if (pos[0] === 'set') {
    const id = pos[1] || die('providers set <id> …');
    try {
      await P.saveModelProvider(id, {
        key: typeof flags.key === 'string' ? flags.key : undefined,
        model: typeof flags.model === 'string' ? flags.model : undefined,
      });
    } catch (e) { die(`error: ${e.message}`); }
  } else if (pos[0] === 'add') {
    const id = pos[1] || die('providers add <id> --name NAME --base-url URL --model MODEL');
    let mapping;
    if (flags.mapping !== undefined) {
      if (flags.mapping === true) die('error: --mapping needs JSON or @file');
      const raw = String(flags.mapping);
      if (raw.startsWith('@')) {
        try { mapping = fs.readFileSync(raw.slice(1), 'utf8'); }
        catch (e) { die(`error: cannot read mapping file ${raw.slice(1)}: ${e.message}`); }
      } else mapping = raw;
    }
    try {
      await P.saveModelProvider(id, {
        name: typeof flags.name === 'string' ? flags.name : undefined,
        baseUrl: typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined,
        model: typeof flags.model === 'string' ? flags.model : undefined,
        key: typeof flags.key === 'string' ? flags.key : undefined,
        env: typeof flags.env === 'string' ? flags.env : undefined,
        mapping,
      });
    } catch (e) { die(`error: ${e.message}`); }
  } else if (pos[0] === 'remove') {
    const id = pos[1] || die('providers remove <id>');
    try { await P.saveModelProvider(id, { remove: true }); } catch (e) { die(`error: ${e.message}`); }
  }
  const info = P.listModelProviders();
  if (flags.json) { console.log(JSON.stringify(info, null, 2)); process.exit(0); }
  if (!info.providers.length) console.log('no 3D model provider connected (add one with: mesh providers add <id> --name NAME --base-url URL --model MODEL)');
  for (const p of info.providers) {
    const keyState = p.configured ? `key from ${p.source} (${p.hint})`
      : p.env.length ? `no key (set ${p.env[0]} or: mesh providers set ${p.id} --key …)`
      : `no key (mesh providers set ${p.id} --key …)`;
    const label = p.name && p.name !== p.id ? `${p.id.padEnd(8)} (${p.name})` : p.id.padEnd(8);
    console.log(`${p.configured ? '✓' : '·'} ${label} ${keyState}`);
    console.log(`    model ${p.model} · ${p.baseUrl}`);
  }
  console.log(`default 3D model provider: ${info.defaults.model || 'none'}`);
} else if (cmd === 'gen') {
  const { genModel } = await import('../server/gen/pipeline3d.mjs');
  const { readMeta, ENGINES } = await import('../server/projects.mjs');
  const root = path.resolve(typeof flags.project === 'string' ? flags.project : process.cwd());
  const meta = readMeta(root);
  const ctx = { root, folders: ENGINES[meta?.engine || 'none']?.folders, onStatus: (t) => process.stderr.write(`  … ${t}\n`) };
  const rel = (p) => (p ? path.relative(root, path.resolve(p)).split(path.sep).join('/') : undefined);
  const prompt = pos[0] || (typeof flags.ref === 'string' ? '' : die('gen <prompt> [out.glb] …'));
  const out = pos[1] ? rel(pos[1]) : undefined;
  let r;
  try {
    r = await genModel(ctx, {
      prompt, out,
      ref: typeof flags.ref === 'string' ? rel(flags.ref) : undefined,
      name: typeof flags.name === 'string' ? flags.name : undefined,
      provider: typeof flags.provider === 'string' ? flags.provider : undefined,
      model: typeof flags.model === 'string' ? flags.model : undefined,
      texture: !flags['no-texture'],
      faceLimit: flags['face-limit'],
    });
  } catch (e) { die(`error: ${e.message}`); }
  if (flags.json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`wrote ${r.path} (+ ${r.source})`);
    console.log(`  ${r.provider} ${r.model}: ${r.triangles} triangles, ${(r.size / 1024).toFixed(1)} kB, raw ${r.raw}`);
    const c = r.checks;
    console.log(c.ok ? `  validation ok (${c.warnings.length} warning(s))` : `  validation reported ${c.errors.length} error(s), ${c.warnings.length} warning(s)`);
    for (const e of c.errors) console.log(`    error ${e.code} [${e.path}]: ${e.message}`);
    for (const w of c.warnings) console.log(`    warning ${w.code} [${w.path}]: ${w.message}`);
  }
} else {
  die(help);
}
