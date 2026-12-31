---
name: mesh-handbook
description: Use for any 3D model work in cosprite: how meshes are stored as glTF 2.0 files, what the shared mesh tool checks (including the quality gate and palette-texture atlas), and the info, validate, quality, palette and render loop for judging scale, pivot, normals, UVs, manifold topology and palette-bound art.
---

# The cosprite 3D mesh handbook

3D assets in a cosprite project are ordinary **glTF 2.0** files: `.glb` (binary, preferred) or
`.gltf` (JSON with an embedded `data:` buffer or a sibling `.bin`). You can also import `.obj`
(with optional sibling `.mtl` and base-colour texture) and `.fbx` (7.0+ binary or ASCII); the
mesh CLI and the 3D editor convert them to the same internal model, and saving edits or running
`transform` writes GLB. Put models in the project's `models/` folder for the chosen engine layout.
The file is the only source of truth: the editor and the CLI both read it.

Detailed reference:

- [`references/formats.md`](references/formats.md) — file formats and glTF coverage, OBJ/FBX and
  compressed/sparse import, `info`/`validate`/`quality`/`palette`/`render`/`transform` options,
  validation and quality codes, palette workflow, renderer rules and structured outputs.
- [`references/worked-example.md`](references/worked-example.md) — an end-to-end pass over one
  model: import, inspect, validate, run the quality gate, re-bake a palette-bound texture, render
  from every side, fix scale/pivot, handle compressed glTF and keep previews tidy.

## The loop

Run from the project folder; add `--json` for structured output.

```sh
{{MESH}} info <model.glb|gltf|obj|fbx> [--json]
{{MESH}} validate <model.glb|gltf|obj|fbx> [--watertight] [--quality] [--palette <file|colors>] [--json]
{{MESH}} quality <model.glb|gltf|obj|fbx> [--watertight] [--palette <file|colors>] [--json]
{{MESH}} palette <in> [out.glb] --palette <file|colors> [--size S] [--cell N] [--json]
{{MESH}} render <model.glb|gltf|obj|fbx> .studio/tmp/<name>.png [--size 512] [--views four] \
          [--turntable N] [--background #rrggbb] [--wireframe] [--texture|--no-texture]
{{MESH}} transform <model.glb|gltf|obj|fbx> [out.glb|out.gltf] [--scale S|x,y,z] [--rotate x,y,z] \
          [--translate x,y,z] [--pivot origin|feet|center]
```

For an OBJ or FBX input, `transform` without an output path writes `<stem>.glb` next to it;
converted models are always saved as GLB so the result is a portable glTF 2.0 asset. `mesh.mjs`
also has `providers` and `gen` for 3D generation; use the `mesh-gen` skill for those.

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
   - **extensions**: required extensions that were not decoded are errors; used extensions that
     were not decoded warn. Draco geometry, KTX2/Basis textures and sparse accessors have more
     detail in `references/formats.md`.
   - **quality gate** (`mesh quality` or `validate --quality`, with `--palette` for palette-bound
     art): errors on more than one connected part, any UV overlap between triangles, JPEG
     base-colour textures, missing or linear sampler filtering, and opaque texture pixels outside
     the supplied palette. `--watertight` works with the quality gate too. Run the gate **before
     and after cleanup** and keep the before/after counts (`stats.quality` in `--json`).
   - **palette textures**: generated provider bakes are temporary for palette-bound art. Run
     `mesh palette <in> [out.glb] --palette <palette file|hex list> [--size S] [--cell N]` to
     project faces onto the four views, quantize to the sprite palette and write a small PNG
     swatch atlas with a nearest sampler. Then re-run `mesh quality --palette ... --watertight`
     and render the result.
3. **`render`** writes a deterministic PNG. Default is a four-view sheet arranged in two columns:
   top-left **front** (camera at +Z looking -Z), top-right **right** (+X looking -X),
   bottom-left **back** (-Z looking +Z), bottom-right **left** (-X looking +X). glTF is +Y up.
   `--turntable N` writes an N-frame contact sheet around the vertical axis; `--wireframe`
   overlays triangle edges; `--background #rrggbb` fills a solid background (default transparent).
   Base-colour textures (PNG or JPEG, sampled through `TEXCOORD_0`) render by default;
   `--no-texture` shades with flat material colours. A missing image, missing UVs or a decode
   failure falls back to the flat base colour with one `warning:` on stderr; renders still
   succeed.

Always **look at the PNG with your Read tool** before finishing: check the silhouette from every
side, that the model stands on its pivot at the bottom, that the front faces the expected way
(a character's face is on the front view), and that there are no flipped or missing faces.

## Palette-bound art and generation rules

- Before a **detailed** 3D generation, reference turnarounds must be true-resolution views: at
  least 512 px per view, true distinct left and right views (not mirrors or copies), and a plain
  background. Never feed small pixel art upscaled to a large size into a detailed model generator
  (a 64×64 turnaround upscaled 16× becomes 16 px blocks and a 16 px outline); redraw true-detail
  views, or use a low-poly path if the design is genuinely low-poly. See `mesh-gen`.
- Paid-generation approval cards must show the actual uploaded reference views and the provider's
  quality settings (model, geometry/texture quality, alignment, face/triangle limit, texture and
  PBR flags, and cost when known).
- Generated provider bakes are temporary for palette-bound art. Replace them with the palette
  atlas from `mesh palette` (small PNG, nearest sampler) and never ship the JPEG/smoothed bake.
- Run the quality gate before and after every cleanup or palette pass; quote the before/after
  counts in your report and leave no errors behind.

## Fixing problems

Do not hand-edit binary `.glb` chunks or patch geometry in the editor without a reason. Prefer
the authoring source or re-export from it with the right scale, origin and normals. Small
transforms go through `mesh.mjs transform` (scale, rotate in degrees, translate, and pivot
`origin|feet|center`); it rewrites the glTF and turns root `matrix` nodes into TRS. The
`info`, `validate`, `quality` and `render` checks are the acceptance gate for any mesh you import
or generate; for palette-bound art the gate is `quality --palette ... --watertight` plus a look
at the four-view render.

Keep preview renders in `.studio/tmp/` so they do not clutter the user's asset browser. Render
again after every change and report the validation result with the path you wrote.
