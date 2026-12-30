---
name: mesh-handbook
description: Use for any 3D model work in cosprite: how meshes are stored as glTF 2.0 files, what the shared mesh tool checks, and the info, validate and render loop for judging scale, pivot, normals, UVs and manifold topology.
---

# The cosprite 3D mesh handbook

3D assets in a cosprite project are ordinary **glTF 2.0** files: `.glb` (binary, preferred) or
`.gltf` (JSON with an embedded `data:` buffer or a sibling `.bin`). You can also import `.obj`
(with an optional sibling `.mtl` and base-colour texture) and `.fbx` (7.0+ binary or ASCII); the
mesh CLI and the 3D editor convert them to the same internal model, and saving edits or running
`transform` writes GLB. Put models in the project's `models/` folder for the chosen engine layout.
The file is the only source of truth: the editor and the CLI both read it, and nothing lives in
a hidden asset library.

## What the tool understands

The shared mesh library supports the common glTF 2.0 subset that game assets use:

- `.glb` with JSON and BIN chunks, and `.gltf` with embedded `data:` buffers or relative `.bin`
  files next to the `.gltf`. `.obj` (with optional `.mtl`/texture resources next to it) and
  `.fbx` (7.0+, binary or ASCII) import into the same model; FBX keeps flat base colours and
  geometry, normals and UVs.
- Triangle primitives (`mode` 4) with `POSITION`, `NORMAL`, `TEXCOORD_0` and indices; accessors
  with byte offsets, strides, normalised integers and all standard component types. Sparse
  accessors (base values plus sparse index/value overrides) decode directly.
- Node hierarchies with TRS (`translation`, `rotation`, `scale`) or `matrix`, applied to world
  space before bounds, validation and rendering.
- Materials with `baseColorFactor` and standard PBR texture references. The renderer samples the
  `baseColorTexture` PNG or JPEG through `TEXCOORD_0` UVs and multiplies it by `baseColorFactor`;
  other PBR maps stay counted and reported but unshaded. When a texture is missing, unreadable or
  the primitive has no UVs, it shades with the flat base colour and prints one warning. Pass
  `--no-texture` for flat shading; `--texture` is the default.
- `KHR_draco_mesh_compression` geometry decodes when a Draco decoder is available. In Node the
  CLI loads the optional `draco3d` package automatically; the editor uses three's DRACO decoder.
  `KHR_texture_basisu` images decode when a Basis transcoder is available (three's bundled
  transcoder is used in Node and the editor); uncompressed KTX2 RGBA containers decode with
  `ktx-parse`. When a required decoder is missing the tool reports a `decoder-unavailable` error
  naming the extension and how to enable it (install `draco3d`, or pass `dracoDecoder` /
  `ktx2Decoder` to the loader).
- `extensionsRequired` not unlocked by a decoder is reported as an error; `extensionsUsed` that
  was not decoded is a warning. Unknown extensions stay visible in `info` and `validate`.

`.glb`, `.gltf`, `.obj` and `.fbx` are accepted by the mesh CLI and open in the 3D editor tab.
Voxel `.vox` models are preview-only in the editor.

## The loop

Run from the project folder; add `--json` for structured output.

```sh
{{MESH}} info <model.glb|gltf|obj|fbx> [--json]
{{MESH}} validate <model.glb|gltf|obj|fbx> [--watertight] [--json]
{{MESH}} render <model.glb|gltf|obj|fbx> .studio/tmp/<name>.png [--size 512] [--views four] [--wireframe] [--texture|--no-texture]
{{MESH}} transform <model.glb|gltf|obj|fbx> [out.glb|out.gltf] [--scale S|x,y,z] [--rotate x,y,z] \
          [--translate x,y,z] [--pivot origin|feet|center]
```
For an OBJ or FBX input, `transform` without an output path writes `<stem>.glb` next to it;
converted models are always saved as GLB so the result is a portable glTF 2.0 asset.

1. **`info`** prints bounds, size, pivot offset, triangle and vertex counts, nodes, materials,
   textures and extensions. Check the size makes sense for the engine (metres is the default
   convention; a 1.8 m character should not come out 180 units tall).
2. **`validate`** returns structured errors and warnings. Treat errors as blockers; read warnings
   and fix real ones:
   - **scale**: bounds must be finite and non-zero; the unit hint tells you whether the model is
     plausible in metres.
   - **pivot**: the bottom centre of the bounds should sit at the origin (within 1% of the
     largest dimension). Report the offset and fix it in the authoring tool rather than nudging
     the scene.
   - **normals**: every primitive needs unit-length `NORMAL` values. Missing or zero-length
     normals make lighting wrong and are errors.
   - **UVs**: missing `TEXCOORD_0` warns, and errors when a material is textured; UVs outside
     0..1 warn because they stretch or tile unexpectedly.
   - **manifold**: edges shared by more than two triangles are errors; boundary edges warn (and
     error with `--watertight` when the asset must be a closed solid); zero-area triangles and
     repeated indices are errors. Vertices are welded by position for edge checks, so normal and
     UV seams do not look like holes.
3. **`render`** writes a deterministic PNG. Default is a four-view sheet arranged in two columns:
   top-left **front** (camera at +Z looking -Z), top-right **right** (+X looking -X),
   bottom-left **back** (-Z looking +Z), bottom-right **left** (-X looking +X). glTF is +Y up.
   `--turntable N` writes an N-frame contact sheet around the vertical axis. `--wireframe`
   overlays triangle edges. `--background #rrggbb` fills a solid background; the default is
   transparent. Base colour textures (PNG or JPEG, sampled through `TEXCOORD_0`) render by
   default; `--no-texture` shades with flat material colours, matching the untextured output.
   A missing image, missing UVs or a decode failure falls back to the flat base colour with one
   `warning:` on stderr; renders still succeed.

Always **look at the PNG with your Read tool** before finishing: check the silhouette from every
side, that the model stands on its pivot at the bottom, that the front faces the expected way
(a character's face is on the front view), and that there are no flipped or missing faces.

## Fixing problems

Do not hand-edit binary `.glb` chunks or patch geometry in the editor without a reason. Prefer
the authoring source or re-export from it with the right scale, origin and normals. Small
transforms go through `mesh.mjs transform` (scale, rotate in degrees, translate, and pivot
`origin|feet|center`); it rewrites the glTF and turns root `matrix` nodes into TRS. The
`info` and `validate` checks are the acceptance gate for any mesh you import or generate.

Keep preview renders in `.studio/tmp/` so they do not clutter the user's asset browser. Render
again after every change and report the validation result with the path you wrote.
