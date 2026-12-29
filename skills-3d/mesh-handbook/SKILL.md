---
name: mesh-handbook
description: Use for any 3D model work in cosprite: how meshes are stored as glTF 2.0 files, what the shared mesh tool checks, and the info, validate and render loop for judging scale, pivot, normals, UVs and manifold topology.
---

# The cosprite 3D mesh handbook

3D assets in a cosprite project are ordinary **glTF 2.0** files: `.glb` (binary, preferred) or
`.gltf` (JSON with an embedded `data:` buffer or a sibling `.bin`). Put models in the project's
`models/` folder for the chosen engine layout. The file is the only source of truth: the editor
and the CLI both read it, and nothing lives in a hidden asset library.

## What the tool understands

The shared mesh library supports the common glTF 2.0 subset that game assets use:

- `.glb` with JSON and BIN chunks, and `.gltf` with embedded `data:` buffers or relative `.bin`
  files next to the `.gltf`.
- Triangle primitives (`mode` 4) with `POSITION`, `NORMAL`, `TEXCOORD_0` and indices; accessors
  with byte offsets, strides, normalised integers and all standard component types. Sparse
  accessors are rejected with a clear error.
- Node hierarchies with TRS (`translation`, `rotation`, `scale`) or `matrix`, applied to world
  space before bounds, validation and rendering.
- Materials with `baseColorFactor` and standard PBR texture references. The renderer samples the
  `baseColorTexture` PNG or JPEG through `TEXCOORD_0` UVs and multiplies it by `baseColorFactor`;
  other PBR maps stay counted and reported but unshaded. When a texture is missing, unreadable or
  the primitive has no UVs, it shades with the flat base colour and prints one warning. Pass
  `--no-texture` for flat shading; `--texture` is the default.
- `extensionsRequired` is reported as an error (the tool cannot load compressed or exotic data);
  `extensionsUsed` is a warning.

Only `.glb` and `.gltf` are accepted. OBJ and vox are preview-only in the editor.

## The loop

Run from the project folder; add `--json` for structured output.

```sh
{{MESH}} info <model.glb> [--json]
{{MESH}} validate <model.glb> [--watertight] [--json]
{{MESH}} render <model.glb> .studio/tmp/<name>.png [--size 512] [--views four] [--wireframe] [--texture|--no-texture]
{{MESH}} transform <model.glb> [out.glb|out.gltf] [--scale S|x,y,z] [--rotate x,y,z] \
          [--translate x,y,z] [--pivot origin|feet|center]
```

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
