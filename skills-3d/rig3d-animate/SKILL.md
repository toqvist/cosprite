---
name: rig3d-animate
description: Use when animating a rigged cosprite 3D glTF model: write clips in its anim3d.json sidecar (keyed joint channels plus params, shapes and switches), use motion presets, styles and acting tools (inbetween, overlap, settle, bake), check twinning, IK reach, foot contact and loop seams with analyze, render contact sheets, GIF/MP4/frame sequences, onion skins and trails, and export animated GLB.
---

# Animate a rigged 3D model

Clips live in `<model>.anim3d.json` (`cosprite/anim3d@1`) next to the model, written with ops
through `{{RIG3D}} apply <model.glb> ops.json`. If the model has no rig yet, run the
`rig3d-build` skill first. Ops are atomic: a bad op changes no file.

Full channel, interpolation, motion/style, acting, analysis, render and export reference:
[`references/animation-and-render.md`](references/animation-and-render.md).

```sh
{{RIG3D}} info    <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] [--json]
{{RIG3D}} ops                                         # list ops, motions, styles and eases
{{RIG3D}} analyze <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] [--clip ID] [--ground Y] [--json]
{{RIG3D}} render  <model.glb|gltf> .studio/tmp/still.png --clip walk --frame 12 --views right --size 128
{{RIG3D}} render  <model.glb|gltf> .studio/tmp/clip.png --clip walk --sheets --size 64
{{RIG3D}} render  <model.glb|gltf> .studio/tmp/walk.gif --clip walk --fps 24 --size 128
{{RIG3D}} render  <model.glb|gltf> .studio/tmp/walk.mp4 --clip walk --from 0 --to 23 --size 256
{{RIG3D}} render  <model.glb|gltf> .studio/tmp/frames/ --clip walk --size 128
{{RIG3D}} render  <model.glb|gltf> .studio/tmp/onion.png --clip walk --frame 12 --onion --before 3 --after 2 --every 2
{{RIG3D}} render  <model.glb|gltf> .studio/tmp/trails.png --clip walk --frame 23 --trails --joints hand_l,hand_r,foot_l,foot_r
{{RIG3D}} export  <model.glb|gltf> build/<out>.glb [--clip ID]... [--json]
```

`--rig` and `--anim` default to `<stem>.rig3d.json` and `<stem>.anim3d.json` beside the model.
`render` requires a rig and uses the first clip when `--clip` is omitted. Previews go in
`.studio/tmp/`.

## Channels and keys

Track targets are `joint:<id>.<channel>`, `param:<id>`, `shape:<node>.<name>` and
`switch:<id>.active`:

- `rx`, `ry`, `rz` — Euler degree offsets from bind, applied X then Y then Z.
- `tx`, `ty`, `tz` — translation offsets from bind, in model units.
- `sx`, `sy`, `sz` — scale multipliers (1 = bind scale).
- `param:<id>` clamps to the parameter range; `shape:<node>.<name>` clamps 0..1; switches take
  variant names (stepped) or numeric variant indices.

Keys are `{ "f": frame, "v": value }` with optional `interp`
(`auto` default monotone Hermite, `linear`, `step`/`hold`, `bezier`) and `ease` (`linear`, `in`,
`out`, `inOut`, `slowIn`, `slowOut`, `snap`, `anticipate`, `overshoot`, `back`, or a 4-number
cubic-bezier). Naming `ease` selects bezier. Tracks also accept `modifiers` (stepped, delay,
cycle, noise, wiggle, sine, scale, clamp) and `base`. Full tables are in
`references/animation-and-render.md`.

## Build a clip

Start with the beat and timing at 24 fps (12 frames = half a second), then key extremes before
breakdowns. A looping clip must match the first and last poses and the velocity into and out of
the seam (key frame 0 and frame `length` equal, with matching neighbour spacing), so `analyze`
reports no `loop-seam`.

```json
[
  { "op": "addClip", "id": "idle", "length": 48, "loop": true },
  { "op": "setKey", "clip": "idle", "target": "joint:spine.rx",
    "keys": [{ "f": 0, "v": 0, "ease": "inOut" }, { "f": 24, "v": 3, "ease": "inOut" }, { "f": 48, "v": 0 }] },
  { "op": "setKey", "clip": "idle", "target": "joint:upperarm_l.rz",
    "keys": [{ "f": 0, "v": 0, "ease": "inOut" }, { "f": 24, "v": 4, "ease": "inOut" }, { "f": 48, "v": 0 }] }
]
```

## Motion presets, styles and acting tools

Run `{{RIG3D}} ops` to list ops, motions, styles and eases. Presets and acting ops write ordinary
keys, so a clip can be hand-keyed, built from a preset, or both and then rendered/analyzed like
any other clip.

```json
[
  { "op": "motion", "clip": "walk", "type": "walk", "length": 24 },
  { "op": "motion", "clip": "idle", "type": "idle", "style": "limited-tv", "length": 48 },
  { "op": "style", "clip": "walk", "style": "snappy" }
]
```

- **`motion`**: `type`, optional `clip` (defaults to type), `mode` (`replace` default, `add` to
  sum onto existing tracks, `new` to replace the clip), optional `style`, and `length`, `loop`,
  `fps` plus preset options. It creates the clip if missing, so `addClip` is not needed first.
  Motions: `idle`, `breathe`, `blink`, `talk`, `walk`, `wave`, `nod`, `headTurn`, `shrug`,
  `jump`, `take`, `point`. Most joints come from `skeleton.roles`; `wave` and `point` require an
  arm chain, and `walk` uses `foot_ctrl_l/r` when the rig supplies them, else swings the leg
  joints. `blink` and `talk` need `roles.face` (`blink` entries and `mouth.visemes`; optional
  `brows`/`turn` channels). `talk` extends its length to fit the text plus 6 frames.
- **`style`**: applies `limited-tv`, `full`, `snappy`, `rubber-hose` or `anime-limited` in place
  (sets `clip.style`, and `clip.step` 2 or 3 for stepped presets). Presets reshape numeric body
  keys and face channels keep full amplitude; see the reference for each preset's timing.
- **`inbetween`**: keys `from` → `to` poses between `f0` and `f1`, with `spacing` and optional
  `breakdown: { at, favor, offsets }`.
- **`overlap`**: repeats the first joint's `rx`/`ry`/`rz` curve down a `chain`, lagged by
  `delay` frames per link and decayed by `decay`; `amount` scales it.
- **`settle`**: adds overshoot, `bounces` and `frames` of follow-through after the stop key of
  `target`, then lands on the original value; extends the clip if needed.
- **`bake`**: flattens modifiers and clip-level `step` into linear keys (or step keys for
  switches), optionally limited to `targets`. It does not bake IK into joint tracks: IK,
  constraints, parameters and springs are resolved by the evaluator at sample time and baked into
  joint TRS by `export`.

Detailed options and defaults for every motion, style and acting op are in
`references/animation-and-render.md`.

## Walk and leg IK

- `autoRig` creates leg IK targeting `foot_ctrl_l`/`foot_ctrl_r`. Key those controls
  (`joint:foot_ctrl_l.tz`, `.ty`) to plant feet while hips bob on `joint:hips.ty` and thighs
  swing. `render --sheets` shows the cycle at once.
- IK chains can be any length (two-joint analytic, longer iterative); aim/limit/copy/transform
  constraints run after IK and springs simulate secondary lag. Use `analyze --ground Y` when the
  ground plane is not the lowest leg-tip height.

## Verify with `analyze`

`analyze` exits 1 on rig/anim errors and reports rig parts, skin weights, `ik-reach` (solver
missed target), `pop` (one-frame spike), `root-drift` (looping root motion), `foot-slide`
(planted foot sliding), `loop-seam` (pose/velocity mismatch) and `twinning` (left/right limbs in
synchronous or mirrored lockstep). Fix errors and regressions before rendering. Treat
`loop-seam` and `ik-reach` on a walk as blockers; offset one side or change its amplitude for
twinning.

## Render frames, sheets, GIF/MP4, onion and trails

- **Stills:** `.png` with `--frame N` (default 0). Pass `--views right` or `--views four` for a
  single view or the 2×2 four-view sheet (`--views` picks views for stills; `--view` selects the
  single view for video/frame sequences and onion/trails panels).
- **Contact sheet:** `--sheets` writes one cell per clip frame (looping clips omit the duplicate
  last frame) with `--every N` and `--columns C`. `--turntable N` writes an N-view spin sheet.
- **Animation:** `.gif` (gifenc, no ffmpeg), `.mp4` (ffmpeg on PATH), or a folder/trailing slash
  writing `frame_0000.png`, `frame_0001.png`, ... Defaults cover the whole clip (`0..length-1` for
  looping clips, `0..length` otherwise) at the clip/anim fps; use `--from`, `--to`, `--fps`,
  `--view`, `--size`, `--background`, `--wireframe`, `--texture`/`--no-texture`. All frames share
  one camera framing so the model does not jump in scale or centre.
- **Onion skins:** `--onion` ghosts frames around `--frame`: `--before N` (3), `--after N` (0),
  `--ghost-every N` (2) spacing (`--every` also sets it on a single still), wrapping loop clips. Add `--sheets` for an onion panel per
  sampled frame, and `--views`/`--columns` for layout.
- **Trails:** `--trails` draws joint paths over a `--from`/`--to` range sampled every `--every`
  frames; `--joints id1,id2` selects joints (default arm/leg tips and head). Add `--sheets` for
  progressive trails per sampled frame and `--views`/`--columns` for layout. `--onion` and
  `--trails` cannot be combined.

Look at the rendered PNG/GIF/MP4 with your read tools. Keep previews in `.studio/tmp/`.

## Export an animated GLB

`export` bakes selected clips (all clips when `--clip` is omitted; repeat `--clip ID` for
several) through the shared evaluator — IK, any-chain IK, constraints, parameter drivers, blend
shapes, switches, clip stepping, modifiers and springs included — into glTF 2.0 `animations`.
Each clip becomes one animation named from `clip.name` or `clip.id`, sampled at each integer
frame from 0 through `length` inclusive (looping clips keep both endpoint frames), with LINEAR
translation, rotation and scale channels for every joint node. The mesh, skin, materials, textures
and node tree are preserved in one GLB; previous glTF animations in the source are replaced.
Timestamps and bytes are deterministic. The source model, rig and anim sidecars are unchanged.

```sh
{{RIG3D}} export body.glb build/body.walk.glb --clip walk
{{RIG3D}} export body.glb build/body.animated.glb --clip idle --clip walk --json
```

A model without a rig or clips cannot export animations: `export` exits 1 with an error naming
the missing rig ("... needs a rig and at least one clip") or the missing clips ("a static export
keeps the rest pose, add clips with the rig3d-animate skill"). The editor's 3D export dialog offers the same
"Download animated GLB" action with a clip picker when a rig and clips are loaded.
