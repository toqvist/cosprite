---
name: rig3d-animate
description: Use when animating a rigged cosprite 3D glTF model: write clips in its anim3d.json sidecar (idle, walk, wave, hips and limbs keyed on joint channels), loop cleanly, check with analyze and contact-sheet renders, and compare frames against the editor.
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
```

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

## Walk and leg IK

- `autoRig` creates leg IK targeting the control joints `foot_ctrl_l`/`foot_ctrl_r`. Move those
  controls (`joint:foot_ctrl_l.tz`, `.ty`) with keys to keep feet planted while the hips bob on
  `joint:hips.ty` and the thighs swing. `render --sheets` shows the whole cycle at once.
- To bake IK-resolved motion into plain joint keys, run `bake` on the clip after keying controls:
  `{ "op": "bake", "clip": "walk", "every": 1 }`. Note that `bake` samples each track's own keys;
  set the IK targets in pose mode or via a clip and compare frame renders.

## Verify

- `analyze` reports skeleton errors, unweighted vertices, weight sums, `pops` (sudden jumps),
  `root-motion` drift, foot-contact slide and `loop-seam` (pose and velocity mismatch between the
  first and last frame). Treat errors and `loop-seam` as blockers.
- Render a contact sheet (`--sheets`) for each clip and **look at the PNG**, and render key
  frames (`--frame N`) at the four views. The editor's 3D viewport uses the same evaluator, so
  the frame you render at frame N shows the same pose the editor shows when scrubbing to N.
- Keep preview images in `.studio/tmp/`.
