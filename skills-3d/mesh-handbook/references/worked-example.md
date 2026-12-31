# Worked example: import, check, fix and render a mesh

This walks one model through the loop in the order an asset normally needs it. The exact numbers
come from a 1 m crate and the sample rooftop model in a test project; run the equivalent commands
on your own model in the project folder. Format details and the full check list are in
`formats.md`.

## 1. Import and inspect

The source is `models/crate.obj` with `crate.mtl` (`Kd 0.8 0.4 0.2`, `map_Kd crate.png`). Ask `info`
what was read:

```sh
{{MESH}} info models/crate.obj
```

```text
crate.obj: 12 triangles, 36 vertices, 1 nodes, 1 meshes, 1 materials, 1 textures
  bounds size 1, 1, 1  min (-0.5, 0, -0.5)  max (0.5, 1, 0.5)
  pivot offset (0, 0, 0)
  node 0 "node_0" mesh 0
  material 0 "CrateMat" textured rgba(0.8, 0.4, 0.2, 1)
```

No `pivot offset` and a size of `1, 1, 1` mean the crate sits on the ground plane, centred in X/Z,
in metres. FBX reads the same way but keeps flat colours:

```sh
{{MESH}} info models/crate.fbx
```

```text
crate.fbx: 12 triangles, 36 vertices, 1 nodes, 1 meshes, 1 materials, 0 textures
  bounds size 1, 1, 1  min (-0.5, 0, -0.5)  max (0.5, 1, 0.5)
  pivot offset (0, 0, 0)
  node 0 "Cube" mesh 0
  material 0 "Mat" untextured rgba(0.319, 0.319, 0.319, 1)
```

Check the imported scale against the engine's metre convention. A 1.8 m character should not come
out 180 units tall; the unit hint in `validate --json` (`stats.unit`) gives a sanity check.

## 2. Validate before changing anything

```sh
{{MESH}} validate models/crate.obj
```

```text
ok crate.obj: 12 triangles, 36 vertices
```

Closed solids should also pass with `--watertight`, which turns open boundary edges into errors:

```sh
{{MESH}} validate models/roof.glb --watertight
```

```text
ok roof.glb: 396 triangles, 792 vertices
```

A real problem looks like this (`models/broken.glb`, an open cube with two bad normals and one
out-of-range UV):

```sh
{{MESH}} validate models/broken.glb
```

```text
invalid broken.glb: 1 error(s), 2 warning(s)
  error invalid-normal [primitives[0]]: 2 normals are zero-length or not unit length
  warning uv-out-of-range [primitives[0]]: 1 UV coordinates lie outside 0..1
  warning boundary-edge [primitives[0]]: 4 boundary edges (open mesh or holes)
```

Exit status is 1 for errors. Fix normals in the authoring/export step; use `--watertight` to
catch holes in assets that must be closed manifolds.

## 3. Look at it from every side

```sh
{{MESH}} render models/crate.obj .studio/tmp/crate.png
```

```text
wrote .studio/tmp/crate.png (512x512)
```

That is a 2×2 sheet: front / right on top, back / left below, 256 px per panel. Check the image
with the Read tool: the textured crate should show its `map_Kd` picture on each face; the four
views verify that the silhouette and winding are right. Other views:

```sh
{{MESH}} render models/crate.obj .studio/tmp/crate-turn.png --turntable 4 --size 128
{{MESH}} render models/crate.obj .studio/tmp/crate-wire.png --size 128 --background "#223344" --wireframe --no-texture
```

```text
wrote .studio/tmp/crate-turn.png (512x128)
wrote .studio/tmp/crate-wire.png (256x256)
```

Use `--wireframe` to inspect topology and `--no-texture` to judge the lighting and normals without
the albedo hiding them. If a texture cannot be found, validation warns and the render falls back:

```sh
{{MESH}} validate models/panel-missing-tex.glb
{{MESH}} render models/panel-missing-tex.glb .studio/tmp/panel-missing.png --size 128
```

```text
ok panel-missing-tex.glb: 12 triangles, 24 vertices
  warning unresolved-image [images[0]]: image 0 (missing.png): image not found
warning: texture 0 (missing.png): image not found; using base colour
wrote .studio/tmp/panel-missing.png (256x256)
```

## 4. Fix scale, axis or pivot

Suppose the imported model needs to be twice as big and must sit on its feet (bottom centre at the
origin):

```sh
{{MESH}} transform models/crate.obj models/crate-2m.glb --scale 2 --pivot feet
```

```text
wrote models/crate-2m.glb: bounds size 2, 2, 2  min (-1, 0, -1)  max (1, 2, 1)
```

`transform` without an output path converts `crate.obj` to `crate.glb` next to it:

```sh
{{MESH}} transform models/crate.obj models/crate-from-obj.glb
```

```text
wrote models/crate-from-obj.glb: bounds size 1, 1, 1  min (-0.5, 0, -0.5)  max (0.5, 1, 0.5)
```

If `info` reported a pivot offset, `--pivot feet` removes X/Z offset and lifts the bottom to Y=0.
Rotate/translate order is translate × rotate × scale × pivot shift; pass `--rotate x,y,z` in
degrees and `--translate x,y,z` in model units. Root `matrix` nodes become TRS.

## 5. Compressed and sparse glTF

Sparse accessors read transparently. Draco geometry needs the optional decoder, which the Node CLI
loads automatically when available:

```sh
{{MESH}} info models/crate-draco.glb
```

```text
crate-draco.glb: 12 triangles, 24 vertices, 1 nodes, 1 meshes, 0 materials, 0 textures
  bounds size 1, 1, 1  min (-0.5, 0, -0.5)  max (0.5, 1, 0.5)
  pivot offset (0, 0, 0)
  extensions required: KHR_draco_mesh_compression
  extensions used: KHR_draco_mesh_compression
  extensions decoded: KHR_draco_mesh_compression
  node 0 "Cube" mesh 0
```

If `draco3d` is not installed the load fails with `decoder-unavailable` and the message names the
package to install. `KHR_texture_basisu`/KTX2 uses three's bundled Basis transcoder in Node and the
editor; uncompressed RGBA KTX2 works through `ktx-parse` even without a transcoder.

## 6. Palette-bound art: quality gate before and after cleanup

Generated provider bakes are temporary for palette-bound art. Before touching a generated model,
record the baseline with the quality gate and a palette:

```sh
{{MESH}} quality models/generated.glb --palette scenes/palette.hex --watertight --json
```

The JSON includes `stats.quality` with the counts to compare later: `connectedParts`,
`uvOverlapPairs`, `offPalettePixels`, `jpegTextures` and `nonNearestSamplers`. Errors such as
`multiple-components`, `uv-overlap`, `off-palette-texture`, `texture-encoding` and
`texture-filter` fail the command (exit 1). Clean geometry repairs loose parts and overlapping UV
pairs first; then replace the provider's JPEG/linear bake with a palette atlas:

```sh
{{MESH}} palette models/generated.glb models/generated-palette.glb --palette scenes/palette.hex
{{MESH}} quality models/generated-palette.glb --palette scenes/palette.hex --watertight --json
{{MESH}} render models/generated-palette.glb .studio/tmp/generated-palette.png --size 512
```

`mesh palette` projects faces onto the four views, quantizes each face to the sprite palette,
writes a small PNG swatch atlas, remaps UVs to swatches and sets the sampler to nearest with
clamp-to-edge. The after-check should report `ok: true` with `connectedParts: 1`, zero overlap
pairs, zero off-palette pixels and no JPEG or non-nearest sampler errors. Look at the written
four-view PNG before finishing and report both the before and after counts.

## 7. Finish the loop

After every change, run `validate` and `render` again and look at the PNG:

```sh
{{MESH}} validate models/crate-2m.glb
{{MESH}} render models/crate-2m.glb .studio/tmp/crate-2m.png --size 256
```

```text
ok crate-2m.glb: 12 triangles, 36 vertices
wrote .studio/tmp/crate-2m.png (256x256)
```

Report the validation result and the preview path. Keep previews in `.studio/tmp/` so they do not
clutter the asset browser. If you are generating a model, follow `mesh-gen` and its
`references/providers.md` for true-resolution reference rules and approval-card requirements;
the same `info` / `validate` / `quality` / `palette` / `render` loop checks the result.
