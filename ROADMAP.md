# Roadmap

cosprite is AI-first: Claude (or another agent) designs, draws and animates; the editor is where
you view, organise, review and make small, precise changes. This list is the editor-side work: the
controls and passes an agent can't give you on its own. ⭐ marks the next batch, in order.

Tick a box when it ships. Pull requests welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

## Next up

- [ ] ⭐ 1. **Sound track on the timeline:** pin a sound effect to a frame or tag (slash → attack frame 3), show waveforms, hear it while scrubbing and in playback, export it with the sprite.
- [ ] ⭐ 2. **Palette lock:** a project palette the drawing tools can't leave; off-palette pixels are flagged and can be snapped back in one click.
- [ ] ⭐ 3. **Palette swap / remap:** colour variants of a character (enemy tiers, team colours) without redrawing, previewed live.
- [ ] ⭐ 4. **Light pass:** a non-destructive lighting layer (light direction, ambient, rim) that shades along the palette ramps; change the light without touching the base pixels.
- [ ] ⭐ 5. **Always-on 1× preview:** a small floating window showing the sprite at real size, animating, while you zoom in to edit.
- [ ] ⭐ 6. **Reference layer:** a locked, see-through image to trace over, which the agent can also look at.
- [ ] ⭐ 7. **Outline tool:** inside or outside, selective outline, one click per layer or animation.
- [ ] ⭐ 8. **Checkpoints browser:** every agent turn is a snapshot, with a visual before/after and one-click restore.
- [ ] ⭐ 9. **Scene camera and keyframes:** a camera with 16:9 and 9:16 safe frames, keyframes for camera and objects (position, scale, opacity, easing).
- [ ] ⭐ 10. **Per-frame markers:** pivot/anchor per frame, hitboxes and hurtboxes, attach points (hand, weapon, muzzle) and event markers (footstep, spawn), exported as engine data.

## Timeline & animation

- [ ] Onion skin settings: how many frames before and after, tint colours, opacity.
- [ ] Playback range, ping-pong preview and a speed slider.
- [ ] Drag to resize and recolour tags on the timeline.

## Colour & palette

- [ ] Ramp editor: shadow → base → highlight ramps per material, used by the tools and the light pass.
- [ ] Replace colour across the frame, the layer or the whole animation.

## Lighting

- [ ] Normal-map and emissive layers (paint or generate), exported for Godot / Unity 2D lights.
- [ ] Shadow layer: a drop or contact shadow that follows the animation.

## Drawing tools

- [ ] Dither brush and dithered gradient fill, with a choice of patterns.
- [ ] Shade brush: steps a pixel up or down its ramp instead of painting a fixed colour.
- [ ] Magic wand (select by colour) and lasso.
- [ ] Rotate and scale a selection (pixel-clean).
- [ ] Mirror vertically (horizontal mirror exists).
- [ ] Tile mode: draw across seams with a 3×3 repeat preview.
- [ ] Pixel text tool using the project's fonts.

## Layers

- [ ] Blend modes (multiply, add, overlay) and layer groups.
- [ ] Clipping masks, so shading stays inside the base layer.
- [ ] Linked cels (one cel shared by several frames).

## Canvas

- [ ] Custom grid, sub-grid and guides.
- [ ] Pixel aspect ratio and canvas background colour.

## Scene editor

- [ ] Parallax layers.
- [ ] Tilemap painting with autotile rules from a tileset sprite.
- [ ] Collision layer.
- [ ] Scene audio track (music, ambience) and video export (MP4 / GIF, 16:9 and 9:16).

## Export

- [ ] Engine export presets: Godot SpriteFrames (.tres), Unity slice data, Aseprite / TexturePacker JSON, GameMaker strips. Run automatically on save into the engine's folder.
- [ ] Atlas packing: trim, padding, power-of-two.

## Review

- [ ] Comments pinned to a frame or a pixel area.
- [ ] Contact-sheet view of all frames, or a whole folder.

## 3D editor

- [ ] Skin-weight painting brush: paint and smooth joint weights on the mesh, alongside automatic and rigid binding.
- [ ] Normal, metallic/roughness, occlusion and emissive material maps shaded in the 3D viewport and previews, plus a PBR light pass and perspective camera view.
- [ ] glTF morph targets read as blend shapes, so shape keys authored in other tools survive import.
- [ ] Rig panel controls for springs, blend shapes and attachment switches, which are authored through rig ops or the sidecar today.
- [ ] FBX embedded textures and the remaining MTL options on OBJ import.

## 3D rigs and animation

- [ ] Motion presets, styles and acting tools in the 3D editor (they exist as rig ops and CLI commands today).
- [ ] Retargeting clips between different skeletons.
- [ ] Audio-driven lip sync for the `talk` motion (it takes text or phoneme timings today).
- [ ] Cloth and hair simulation beyond the spring rig parts.

## 3D scenes and export

- [ ] Play and bake instance rigs and clips in scene render and export (scene instances currently render in their rest pose).
- [ ] Engine-native scene export (Godot `.tscn`, Unity and Unreal scene files) beside the placement manifest.
- [ ] Honour LOD selection in the merged scene export and CLI scene render (LODs currently select only in the viewport and `scene lod`).
- [ ] `.gltf` scene export target (scene export currently accepts only a `.glb` path or a folder).

## 3D generation

- [ ] Built-in named 3D providers and cost estimates before a paid call (generic HTTP providers only today, with no estimate).
- [ ] Resume or retry a submitted generation task safely (generation has no automatic retry after submission).

## Done recently

- [x] AI generation ported from Sprite Studio: sprite sheets, video animation (Pro mode), turnarounds, per-frame AI edits, sheet and video import with background and grid-line removal, auto-align, pixel scaling and palette reduction; pluggable providers (fal, OpenAI, Gemini, Replicate); frame drag-reorder, reverse, flip, FPS; all of it in the agent CLI and an `ai-sprite-sheet` skill.

- [x] Projects with game-engine folder layouts (Godot, Unity, Unreal, GameMaker, Phaser, none).
- [x] Agent chat with image attachments, asset references, skills, connectors (MCP) and history.
- [x] Live model list and thinking effort from the Claude Code CLI.
- [x] Assets panel and previews for sprites, scenes, images, SVG, Aseprite, sounds, tracker music, video, palettes, fonts, tilemaps, sprite-sheet data, 3D and voxel models, text, data and engine files.
- [x] First-run tour.
- [x] Vector mode (shapes, pen, node editing, gradients, live booleans, SVG in/out, tracing) and a 2D rig and animation library an agent drives through JSON ops. Next: bone tool, pose mode, weight painting and a graph editor in the app ([docs/vector-and-rig.md](docs/vector-and-rig.md)).
- [x] 3D editor: GLB/GLTF/OBJ/FBX import (including sparse accessors, Draco and KTX2 when decoders are available), orbit and node transforms, primitives, vertex/face/UV editing, material and texture editing, skeleton overlay, rig parameter sliders, undo, autosave, live reload and 3D keyboard shortcuts.
- [x] 3D rigs and animation: `cosprite/rig3d@1` and `cosprite/anim3d@1` sidecars, atomic JSON rig ops (auto-rig, bind, any-chain IK, aim/limit/copy/transform constraints, springs, parameters, blend shapes, switches), clip timeline and pose keys, rig and clip analysis, motion presets, styles and acting tools, animated GLB export, and deterministic PNG, GIF, MP4, sheet, onion-skin and trail renders.
- [x] 3D scenes and export: open and edit `.scene3d.json` in the 3D tab with model instances, transforms, collision shapes, LOD levels and preview; merged GLB and engine-folder export with base-colour textures and a placement manifest.
- [x] 3D generation: in-app Generate 3D model dialog and `mesh gen` for text or a reference image, generic HTTP BYOK providers with mode-600 saved keys and a cost warning, raw download in `generated/` and `cosprite/source@1` provenance.
- [x] 3D documentation and skills: [docs/3d.md](docs/3d.md), five 3D skills with reference pages, README format and shortcut entries.
