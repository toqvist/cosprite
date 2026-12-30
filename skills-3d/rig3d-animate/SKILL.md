---
name: rig3d-animate
description: Use when animating a rigged cosprite 3D glTF model: write clips in its anim3d.json sidecar (idle, walk, wave, hips and limbs keyed on joint channels), loop cleanly, check with analyze and contact-sheet or GIF/MP4 renders, and compare frames against the editor.
---

# Animate a rigged 3D model

Clips live in `<model>.anim3d.json` (`cosprite/anim3d@1`) next to the model, written with ops
through `{{RIG3D}} apply <model.glb> ops.json`. If the model has no rig yet, run the
`rig3d-build` skill first. Ops are atomic: a bad op changes no file.

```sh
{{RIG3D}} info    <model.glb> [--json]
{{RIG3D}} analyze <model.glb> --rig <model>.rig3d.json --anim <model>.anim3d.json --clip walk
{{RIG3D}} render  <model.glb> .studio/tmp/walk.png --rig <model>.rig3d.json --anim <model>.anim3d.json \
                  --clip walk --sheets --size 64
{{RIG3D}} render  <model.glb> .studio/tmp/f12.png --rig <model>.rig3d.json --anim <model>.anim3d.json \
                  --clip walk --frame 12 --size 128 --views right
{{RIG3D}} render  <model.glb> .studio/tmp/walk.gif --rig <model>.rig3d.json --anim <model>.anim3d.json \
                  --clip walk --fps 24 --size 128
{{RIG3D}} render  <model.glb> .studio/tmp/walk.mp4 --rig <model>.rig3d.json --anim <model>.anim3d.json \
                  --clip walk --from 0 --to 23 --fps 24 --size 256
{{RIG3D}} render  <model.glb> .studio/tmp/walk/ --rig <model>.rig3d.json --anim <model>.anim3d.json \
                  --clip walk --size 128
{{RIG3D}} render  <model.glb> .studio/tmp/onion.png --rig <model>.rig3d.json --anim <model>.anim3d.json \
                  --clip walk --frame 12 --onion --before 3 --after 2 --every 2 --size 128
{{RIG3D}} render  <model.glb> .studio/tmp/trails.png --rig <model>.rig3d.json --anim <model>.anim3d.json \
                  --clip walk --trails --from 0 --to 24 --every 2 --joints hand_l,hand_r,foot_l,foot_r --size 128
{{RIG3D}} export  <model.glb> <out.glb> --rig <model>.rig3d.json --anim <model>.anim3d.json \
                  [--clip ID]... [--json]
```


Animated renders sample the shared pose evaluator frame by frame:

- `.gif` writes an animated GIF with gifenc and needs no ffmpeg; transparent backgrounds stay
  transparent when `--background transparent` (the default).
- `.mp4` writes H.264 through ffmpeg. Without ffmpeg on PATH it fails with the same clear
  message as 2D rig renders; use `.gif` or a PNG folder instead.
- A folder (`out/` or an output path with no extension) writes `frame_0000.png`,
  `frame_0001.png`, ... PNG frames.

Defaults cover the whole active clip (`--clip ID`, else the first clip): `--from 0` and `--to`
the clip length, or length minus one for a looping clip so the duplicated last frame is omitted.
Pass `--from`/`--to` for a shorter range, `--fps` for playback speed (defaults to the clip or
anim fps), `--view front|right|back|left` (default `front`), `--size`, `--background`,
`--wireframe` and `--texture`/`--no-texture`. All animated frames share one camera framing, so the
model does not jump in scale or centre as it moves.

## Onion skin and trails

- `--onion` ghosts frames around `--frame`: `--before N` and `--after N` choose how many
  neighbouring frames to fade in, and `--every N` is the frame step between ghosts (default 2).
- `--trails` draws motion paths across a frame range: `--from A` and `--to B` bound the range,
  `--every N` samples every Nth frame, and `--joints id1,id2` picks joints to trace (default:
  arm/leg tips and head, or the skeleton's leaf joints when no roles are assigned).
- Both modes compose into contact sheets: add `--views four` (or a comma list) for one panel per
  view, `--columns C` to set the grid width, or `--sheets` for a contact sheet of onion skins per
  frame (`--ghost-every N` sets the ghost step) or progressive trails per sampled frame.

## Channels

A track target is `joint:<id>.<channel>`:

- `rx`, `ry`, `rz` — rotation in degrees about the joint's local X/Y/Z, added to its bind
  rotation (order: X, then Y, then Z).
- `tx`, `ty`, `tz` — translation offset from the bind position, in model units.
- `sx`, `sy`, `sz` — scale multiplier (1 = bind scale).

Keys are `{ "f": frame, "v": value }` with an optional `ease` (`in`, `out`, `inOut`, `snap`,
`anticipate`, `overshoot`, `back`, or a 4-number cubic-bezier array) or `interp`
(`auto`, `linear`, `step`, `hold`).

## Build a clip

Start with the beat and timing at 24 fps (12 frames = half a second), then key extremes before
breakdowns. A two-frame breath on the spine and arms is enough for an idle:

```json
[
  { "op": "addClip", "id": "idle", "length": 48, "loop": true },
  { "op": "setKey", "clip": "idle", "target": "joint:spine.rx",
    "keys": [{ "f": 0, "v": 0, "ease": "inOut" }, { "f": 24, "v": 3, "ease": "inOut" }, { "f": 48, "v": 0 }] },
  { "op": "setKey", "clip": "idle", "target": "joint:upperarm_l.rz",
    "keys": [{ "f": 0, "v": 0, "ease": "inOut" }, { "f": 24, "v": 4, "ease": "inOut" }, { "f": 48, "v": 0 }] }
]
```

A looping clip must have the same value on the first and last frame, and matching velocity into
and out of the seam. Key frame 0 and frame `length` equal, and match the neighbouring spacing so
`analyze` reports no `loop-seam`.

## Motion presets, styles and acting tools

Run `{{RIG3D}} ops` to list the ops, motions, styles and eases. The `motion`, `style`,
`inbetween`, `overlap` and `settle` ops write ordinary tracks, so a clip can be hand-keyed,
built from a preset, or both and then rendered/analyzed like any other clip.

```json
[
  { "op": "motion", "clip": "walk", "type": "walk", "length": 24 },
  { "op": "motion", "clip": "idle", "type": "idle", "style": "limited-tv", "length": 48 },
  { "op": "style", "clip": "walk", "style": "snappy" }
]
```

- `motion` takes `type`, optional `clip` id (defaults to the type), `mode` (`replace` default,
  `add` to sum onto an existing clip, `new` to replace it), optional `style`, and `length`,
  `loop`, `fps` plus preset options (for example `side: "l"|"r"` for wave/point, and
  `text` for talk). `addClip` is not needed: the motion creates its clip if missing.
- Motions: `idle`, `breathe`, `blink`, `talk`, `walk`, `wave`, `nod`, `headTurn`, `shrug`,
  `jump`, `take`, `point`. Most joints come from `skeleton.roles`; missing optional roles are
  skipped, so a rig without face roles still runs all body motions (`headTurn` falls back to
  `joint:head.ry`). `wave` and `point` require an arm chain; `walk` uses the foot controls
  (`foot_ctrl_l`/`foot_ctrl_r`) when the rig supplies them and otherwise swings the leg joints.
  The same inputs and seed produce identical keys and clips.
- Face-driven motions need `skeleton.roles.face`: `blink` requires `blink`, and `talk` requires
  `mouth`. Targets are any anim3d channel (`param:<id>`, `shape:<node>.<name>`,
  `switch:<id>.active`, or a joint channel):

```json
{
  "roles": {
    "face": {
      "blink": { "target": "param:blink", "open": 0, "closed": 1, "half": 0.5 },
      "mouth": { "target": "shape:Head.mouth", "visemes": { "rest": 0, "A": 1, "MBP": 0 } },
      "brows": "param:brows",
      "turn": "param:head_turn"
    }
  }
}
```

  `brows` and `turn` are optional; `half` is optional. Parameter and shape targets must exist on
  the rig and model, and `blink`/`talk` values are clamped to the channel's range (0–1 for
  shapes and parameters with those limits, or the switch variant names). `blink` uses a seeded
  random schedule (`seed`, `doubleChance`); `talk` converts `text` into viseme keys and adds head
  accents and optional brow beats.
- `style` applies one of the five presets in place: `limited-tv` (on twos, held poses that pop
  over 2–3 frames, body motion ×0.55, face acting kept), `full` (on ones, full body, arm overlap),
  `snappy` (fast transitions with small overshoot into holds, body ×1.05), `rubber-hose` (body
  ×1.35 and a bounce modifier on the hips) and `anime-limited` (on threes, body ×0.75, sharp
  snapped holds). Styles set `clip.style`, and stepped presets set `clip.step` (2 or 3) which
  the evaluator and `sampleClip` quantize to; `bake` removes `step` after sampling. Control
  translations and face/param/shape tracks keep their full amplitude.
- `inbetween` keys channels from `from` to `to` between `f0` and `f1`, using `spacing` (an ease
  name or bezier, default `inOut`). Add `breakdown: { at, favor, offsets }` for an overshooting
  or favored middle key.
- `overlap` copies each rotation channel (`rx`, `ry`, `rz`) from the first joint of a `chain`
  down the following joints, lagging by `delay` frames per link and decaying by `decay`; pass
  `amount` to scale it. It works on existing clip tracks and leaves a chain with no source
  track alone.
- `settle` adds follow-through after the last key (or `at`) of `target`: it overshoots by
  `overshoot` (default 0.15), then bounces with `bounces` (default 2) over `frames` (default 8)
  and ends on the original value, extending the clip if needed.

## Walk and leg IK

- `autoRig` creates leg IK targeting the control joints `foot_ctrl_l`/`foot_ctrl_r`. Move those
  controls (`joint:foot_ctrl_l.tz`, `.ty`) with keys to keep feet planted while the hips bob on
  `joint:hips.ty` and the thighs swing. `render --sheets` shows the whole cycle at once.
- To bake IK-resolved motion into plain joint keys, run `bake` on the clip after keying controls:
  `{ "op": "bake", "clip": "walk", "every": 1 }`. Note that `bake` samples each track's own keys;
  set the IK targets in pose mode or via a clip and compare frame renders.

## Export an animated GLB

`export` bakes the chosen clips (all clips when `--clip` is omitted; repeat `--clip ID` to pick
several) through the shared evaluator, including IK, limits, constraints and springs, into glTF 2.0 `animations`:
translation, rotation and scale channels for every joint, sampled at each integer frame. It keeps
the mesh, skin, materials, textures and node structure, and uses each clip's own `fps` (otherwise
the anim3d `fps`) and `length`; looping clips sample their wrapped endpoints and non-looping clips
clamp at the end. Timestamps and bytes are deterministic.

```sh
{{RIG3D}} export body.glb build/body.walk.glb --clip walk
{{RIG3D}} export body.glb build/body.animated.glb --clip idle --clip walk --json
```

The editor's 3D export dialog offers the same "Download animated GLB" action when a rig and at
least one clip are loaded, with a clip picker. A model without a rig or clips stays a static model:
`export` reports that a static export keeps the rest pose and exits 1, so the rig's rest pose is
always available by exporting the original model unchanged.

## Verify

- `analyze` reports skeleton errors, unweighted vertices, weight sums, `pops` (sudden jumps),
  `root-motion` drift, foot-contact slide, `loop-seam` (pose and velocity mismatch between the
  first and last frame), `twinning` (left and right limbs moving in exact sync) and `ik-reach`
  (an IK solver cannot reach its target on one or more frames). Treat errors and `loop-seam` as
  blockers.
- Render a contact sheet (`--sheets`) for each clip and **look at the PNG**, render key frames
  (`--frame N`) at the four views, and check arcs with `--onion` and `--trails`. For motion,
  render the clip to `.gif` or `.mp4` and check the loop; use a PNG folder when you need every
  frame for inspection. The editor's 3D viewport uses the same evaluator, so the frame you render
  at frame N shows the same pose the editor shows when scrubbing to N.
- Keep preview images and animations in `.studio/tmp/`.
