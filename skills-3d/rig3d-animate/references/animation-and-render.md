# 3D animation, analysis, render and export reference

Clips live in `<model>.anim3d.json` (`cosprite/anim3d@1`) next to the model and rig sidecars.
Animations are plain keys in frames; the evaluator resolves IK, constraints, parameters, shapes,
switches and springs at every sampled frame. The CLI commands are:

```sh
{{RIG3D}} render  <model.glb|gltf> [out.png|out.gif|out.mp4|out/] [--clip ID] [--frame N|--from A --to B]
                  [--fps F] [--view front|right|back|left] [--views four|front,right,back,left]
                  [--sheets [--every N] [--columns C]] [--turntable N]
                  [--onion [--before N] [--after N] [--every N] [--ghost-every N]]
                  [--trails [--from A] [--to B] [--every N] [--joints id1,id2]]
                  [--size S] [--columns C] [--background transparent|#rrggbb] [--wireframe] [--texture|--no-texture]
{{RIG3D}} analyze <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] [--clip ID] [--ground Y] [--json]
{{RIG3D}} export  <model.glb|gltf> <out.glb> [--rig rig3d.json] [--anim anim3d.json] [--clip ID]... [--json]
{{RIG3D}} apply   <model.glb|gltf> [--rig rig3d.json] [--anim anim3d.json] <ops.json|-> [--out out.glb] [--dry]
```

Default sidecars are `<stem>.rig3d.json` and `<stem>.anim3d.json` beside the model; override with
`--rig`/`--anim`. `render` needs a rig; when `--clip` is omitted it uses the first clip.

## `anim3d.json` shape and channels

```jsonc
{
  "format": "cosprite/anim3d@1",
  "fps": 24,
  "clips": [{
    "id": "walk",
    "name": "Walk",          // optional; clip lookup accepts id or name
    "length": 24,            // frames; default 24 in addClip
    "loop": true,
    "fps": 24,               // optional override of the document fps
    "step": 2,               // optional clip-level stepping (twos)
    "style": "snappy",       // recorded by the style op
    "tracks": [{
      "target": "joint:upperarm_l.rx",
      "keys": [
        { "f": 0, "v": 0, "ease": "inOut" },
        { "f": 6, "v": 40 },
        { "f": 12, "v": 0, "interp": "linear" }
      ],
      "modifiers": [{ "type": "sine", "amp": 6, "period": 0.5 }],
      "base": 0,             // fallback value when keys are empty
      "mute": true           // optional: track is skipped while editing
    }]
  }]
}
```

| target | meaning |
| --- | --- |
| `joint:<id>.rx`, `ry`, `rz` | Euler degree offsets from the joint's bind rotation, applied X then Y then Z |
| `joint:<id>.tx`, `ty`, `tz` | translation offsets from bind in scene units |
| `joint:<id>.sx`, `sy`, `sz` | scale multipliers (neutral 1) |
| `param:<id>` | rig parameter value, clamped to `min..max`; its drives feed joints, shapes and switches |
| `shape:<node>.<name>` | blend shape weight 0..1 on that mesh node |
| `switch:<id>.active` | switch variant name (string) or variant index (number); always stepped |

Keys are sorted by frame; duplicate frames keep the later entry. With no keys a track uses `base`
(or 0). `f` and `v` are required and finite.

### Interpolation and eases

- Default (`auto`, no `ease`): cubic Hermite with monotone tangents — smooth in and out, flat at
  track ends and local extremes, no overshoot.
- `interp: "linear"`: straight between keys.
- `interp: "step"` or `"hold"`: keep the key's value until the next key.
- `interp: "bezier"` with `ease`: cubic-bezier ease; naming `ease` without `interp` also selects
  bezier. String values (switches) always hold until the next key; switch tracks whose values are
  numeric are also stepped and the number is a variant index.

| `ease` | curve (x1, y1, x2, y2) | feel |
| --- | --- | --- |
| `linear` | 0, 0, 1, 1 | constant speed |
| `in` | 0.42, 0, 1, 1 | gathers speed, lands hard |
| `out` | 0, 0, 0.58, 1 | quick start, cushions in |
| `inOut` | 0.42, 0, 0.58, 1 | default soft start and stop |
| `slowIn` | 0.6, 0, 1, 1 | slow gather then go |
| `slowOut` | 0, 0, 0.4, 1 | fast leave then long cushion |
| `snap` | 0.05, 0.75, 0.15, 1 | pops almost immediately and holds (TV timing) |
| `anticipate` | 0.5, -0.35, 0.7, 1 | pulls back before moving |
| `overshoot` | 0.3, 1.45, 0.6, 1 | passes the target and returns |
| `back` | 0.6, -0.28, 0.4, 1.28 | combined anticipation and overshoot |

Any four-number cubic-bezier array is also accepted. Unknown names are rejected by `apply` and
`analyze`. `clip.step` (2 or 3) quantises sampled frames so the clip plays on twos or threes.

### Modifiers

Track `modifiers` are evaluated in order and baked into exported clips, analyzer samples, renders
and `bake`:

- Time: `{ "type": "stepped", "step": 2, "offset": 0 }`, `{ "type": "delay", "frames": 4 }`,
  `{ "type": "cycle", "mode": "loop"|"pingpong" }` (cycles the key range when f is outside it).
- Value: `{ "type": "noise", "freq": 1, "amp": 1, "octaves": 1, "seed": 0 }` (smooth 1D noise,
  `freq` cycles per second), `{ "type": "wiggle", ... }` (same generator), `{ "type": "sine", "amp": 1,
  "period": 1, "phase": 0 }` (`period` in seconds), `{ "type": "scale", "factor": 1, "offset": 0 }`,
  `{ "type": "clamp", "min": -1, "max": 1 }`.

## Animation ops

All ops go through `rig3d apply` and are applied atomically.

| op | fields | behaviour |
| --- | --- | --- |
| `addClip` | `id`, optional `name`, `length` (24), `loop` (true), `fps`, `step` | Replaces an existing clip with that id with an empty track list. |
| `removeClip` | `id` | Deletes the clip; fails on an unknown id. |
| `setKey` | `clip`, `target`, `keys: [{f, v, ease?, interp?}]`, optional `merge`, `modifiers` | Requires non-empty keys and valid target/channel. Replaces that target's track, or merges keys by frame with `merge: true`; keeps existing modifiers unless `modifiers` is given (pass `[]` to clear). Extends `clip.length` to the last key frame. |
| `motion` | `type`, `clip` (default type), `mode: "replace"\|"add"\|"new"`, optional `style`, `loop`, `length`, `fps`, plus motion options | Builds a motion clip from the rig's roles. Without an existing clip (or `mode: "new"`) it creates the clip; otherwise `replace` overwrites matching tracks and `add` adds numeric tracks (scale neutral 1) and replaces switch tracks. `style` applies immediately. |
| `style` | `clip`, `style`, optional `fps` | Applies a style preset in place (see below). |
| `inbetween` | `clip`, `from`, `to`, optional `f0` (0), `f1` (12), `spacing` (`inOut`), `breakdown` | Keys pose-to-pose motion between two `{ channel: value }` pose maps. A channel missing from `from` starts at 0; a channel missing from `to` holds its `from` value; strings get one key at each end (stepped). `breakdown: { at: 0.5, favor: 0.5, offsets: { channel: delta } }` inserts a breakdown frame at `f0 + (f1 - f0) × at` with value `a + (b - a) × favor + offset`, slowOut into it and slowIn out of it. Creates the clip (loop false) if absent and extends length to `f1`. |
| `overlap` | `clip`, `chain: [jointIds...]`, optional `delay` (2), `decay` (0.6), `amount` (1), `fps` | For each of `rx`, `ry`, `rz` that the first joint of `chain` keys, copies that motion down the rest of the chain: each later joint takes the first joint's curve delayed by `delay × index`, attenuated by `decay^(index-1) × amount`, and adds it to its own existing keys. Samples at most ~24 keys across the clip, wraps on loop clips and closes the seam; other tracks are left alone. |
| `settle` | `clip`, `target`, optional `at` (last key), `overshoot` (0.15), `frames` (8), `bounces` (2) | Follow-through on a numeric track with at least two keys: the chosen stop key overshoots by `(stop - previous) × overshoot` with `slowIn`, then bounces back with each bounce amplitude × -0.45, landing on the stop value at `stop + frames`. Extends the clip if needed; keys later than `stop + frames` are kept. No-op if the track has fewer than two keys or the stop is the first key. |
| `bake` | `clip`, optional `every` (1), `targets: [channels]` | Samples each selected track at 0, every, … and `clip.length` (always including the last frame) into linear keys (step for string switches), clearing that track's modifiers and the clip-level `step`. Tracks outside `targets` keep their keys and modifiers. |

Example animation ops (the example project's `ops-anim.json`):

```json
[
  { "op": "motion", "clip": "walk", "type": "walk", "length": 24 },
  { "op": "motion", "clip": "wave", "type": "wave", "side": "r", "length": 36 },
  { "op": "motion", "clip": "idle", "type": "idle", "style": "limited-tv", "length": 48 },
  { "op": "style", "clip": "walk", "style": "snappy" },
  { "op": "inbetween", "clip": "wave", "from": { "joint:upperarm_r.rx": 0 }, "to": { "joint:head.rx": 20 }, "f0": 0, "f1": 12, "spacing": "inOut", "breakdown": { "at": 0.6, "favor": 0.3 } },
  { "op": "overlap", "clip": "walk", "chain": ["upperarm_l", "forearm_l", "hand_l"], "delay": 2, "decay": 0.65 },
  { "op": "settle", "clip": "wave", "target": "joint:hand_r.rz", "overshoot": 0.15, "bounces": 2, "frames": 8 },
  { "op": "bake", "clip": "idle", "every": 1 }
]
```

Here `settle` adds its 8 follow-through frames to `wave` (36 → 44 frames), and `style "snappy"`
sets `step: 1` (removing any previous stepping). `rig3d apply` prints a JSON summary of what it
wrote and validates the resulting rig and anim sidecars; `--dry` prints the same summary without
writing.


## Motion presets

Motions write ordinary `joint:` tracks from `skeleton.roles` (and `roles.face` when present).
Names and options are listed by `rig3d ops`; missing roles simply skip the tracks that need them,
except where a motion throws as noted. Lengths are frames at the effective fps (default 24).

| `type` | default length / loop | roles used | options and notes |
| --- | --- | --- | --- |
| `idle` / `breathe` | `fps × (period ?? 3)` (72) / loop | hips, spine, head, arms, ground | `period` seconds, `amount` scale of breathing and sway. Subtle cycles; `breathe` is an alias for `idle`. |
| `blink` | `fps × 6` (144) / loop | `face.blink` (required: throws without it) | `seed` (11), `doubleChance` (0.2), `minGap` (1.8 s), `maxGap` (4.5 s), `length`. Writes the blink target with `open` at rest, optional `half` frame, `closed`, then reopens; numeric targets use linear keys, switch names hold. Seeded and deterministic. |
| `talk` | speech end + 6 (never shorter than the given `length`) / one-shot | `face.mouth` (required: `{ target, visemes }`) | `text` (default "Hello there"), `rate` (1), `start` (0), `accents` (true). Maps text to visemes, cycles mouth keys using `visemes` (fallback aliases, `etc`, `rest`), adds head nods and brows pulses on stressed syllables when `accents` is on. Because `length` is a minimum, asking for 36 frames of longer text produces e.g. 46. |
| `walk` | `fps` (24) / loop | foot controls or leg chains, arms, hips, spine | `stride` (0.8 × leg length), `lift` (0.22 × leg length), `bob` (0.06 × leg length), `armSwing` (24°). Foot-control joints (`foot_ctrl_l/r`) slide back on the plant and arc forward on the swing; without controls the thigh/shin FK swing instead. In place: the root joint stays put. |
| `wave` | `fps × 2.5` (60) / one-shot | arm chain on `side` (required: throws `wave needs roles.arm_l/r`), head | `side` ('r' or 'l'), `height` (118° raise), `waves` (3). Raises the upper arm, waves the forearm; a sine modifier on the hand when the hand joint exists; small head tilt. |
| `nod` | 18 / one-shot | head | `amount` (10° down swing). No-op tracks when no head role. |
| `headTurn` | 16 / one-shot | `face.turn` or head | `to` (35° on `head.ry`, or 1 on a param/shape face turn), `from` (0), `dip` (6°). Adds a counter dip on head `rx`/`rz`. |
| `shrug` | 30 / one-shot | both arm chains, spine, head | Raises upper arms and forearms on both sides (slightly smaller and 2 frames later on the right), stretches spine scale slightly and tilts head. |
| `jump` | 30 / one-shot | root, hips, spine, arms | `height` (0.8 × leg length). Anticipation crouch, airborne rise on root `ty`, landing crouch, arm swing; starts and ends on the ground. |
| `take` | 36 / one-shot | hips, spine, head, brows, arms | Surprised reaction: quick dip, snap up, brows peak, arms pop out. |
| `point` | 30 / one-shot | arm chain on `side` (required: throws `point needs roles.arm_l/r`), optional forearm | `side` ('r'), `height` (85°). Anticipation back, overshoot to pointing hold, return. |

## Style presets

```json
{ "op": "style", "clip": "walk", "style": "snappy" }
```

Styles reshape numeric keys (face channels are left at full amplitude; control-joint translation
is not scaled); string switch tracks are untouched.

| `style` | timing and body | effect |
| --- | --- | --- |
| `limited-tv` | `step: 2`, body ×0.55, holds 0.7, 3-frame transitions, `snap` ease, noise removed | Held poses on twos with 2–3 frame pops; face channels keep full amplitude so acting carries. |
| `full` | `step: 1`, body ×1, overlap on both arms (delay 2, decay 0.65) | Smooth on ones with arm overlap and follow-through. |
| `snappy` | `step: 1`, body ×1.05, holds 0.55, 4-frame transitions, `overshoot` ease | Fast transitions with small overshoot into long holds. |
| `rubber-hose` | `step: 1`, body ×1.35, sine bounce ×0.05 leg length on hips `ty` | Bigger, loose, bouncy motion on the beat. |
| `anime-limited` | `step: 3`, body ×0.75, holds 0.75, 2-frame transitions, `snap` ease | On threes with sharp accents between held poses. |

## `analyze`

```sh
{{RIG3D}} analyze models/creature.glb
```

```text
ok creature.glb: 4 joints, 1 skinned primitive(s)
  rig parts: 1 springs, 1 params, 1 shapes, 1 switches
    spring head_spring: head
    param smile: [0..1] default 0 step 0.05
    shape 0.smile: 2 vertex delta(s)
    switch eyes: active open variants open, shut
  weights: 24 vertices, 0 unweighted, 0 bad sums
  clip blink: 48f @ 24 fps loop
    loop seam: pose 0° / 0, velocity 0.01° / 0
    root motion: 0 (0, 0, 0)
  clip talk: 46f @ 24 fps
    root motion: 0 (0, 0, 0)
```

`analyze` exits 1 when the rig or anim sidecar has validation errors, and prints warnings for
everything below. On the example biped the `walk` clip reports real problems worth fixing (excerpt:
the command also lists the `wave` and `idle` clips and every warning for all three):

```text
  clip walk: 24f @ 24 fps loop, 8 pop(s)
    loop seam: pose 0° / 0, velocity 21.83° / 0.0565
    root motion: 0 (0, 0, 0)
    ik leg_l: 19/25 reached, max distance 0.9663
    ik leg_r: 11/25 reached, max distance 0.9749
    contact foot_l: 14 planted, slide 0.0609/frame
    contact foot_r: 14 planted, slide 0.0548/frame
  warning ik-reach [walk]: IK "leg_l" cannot reach its target on 6 frame(s): the limb is fully stretched (pops at the knee/elbow)
  warning pop [walk]: joint "forearm_l" jumps on 3 frame(s) (a one-frame spike); smooth the keys
  warning foot-slide [walk]: "foot_l" slides 0.061 per frame while planted near ground 0.08
  warning loop-seam [walk]: loop does not close: pose delta 0° / 0 units, velocity delta 21.83° / 0.0565 units
```

Checks and thresholds:

- **weights**: counts skinned primitives, vertices, unweighted vertices and weight sums outside
  1 ± 0.02. Warnings: `unweighted-vertex`, `weight-sum`, plus info `no-skin` when a rig has joints
  but no skinned primitive.
- **IK reach (`ik-reach`)**: evaluates every frame and warns for each solver that misses its target
  on one or more frames (limb fully stretched). `--json` includes `ik[id]: { reached, missed, frames,
  maxDistance, reach }`. Pull targets closer or check chain lengths and `bend`.
- **pops (`pop`)**: a local joint velocity above 25°/frame and more than 4 × (sum of its two
  neighbour frame velocities + 1) scores a pop; each joint reports `travelDeg`, `peakDegPerFrame`,
  `pops`. Smooth the spike keys (or ease them) rather than accepting a knee or wrist snap.
- **root motion**: for the root role joint (or first joint), JSON reports start, end, delta,
  distance and per-frame maximum; text prints distance and delta. A looping clip whose root
  drifts more than 1% of the model's largest bound warns `root-drift`; either loop in place or
  remove the return key.
- **foot contacts (`foot-slide`)**: uses `leg_l`/`leg_r` tip joints and the ground height from
  `--ground Y` (default: the lowest leg-tip world Y across the analyzed frames). A foot within
  `max(1.5% of largest bound, 0.001)` of ground counts as planted; planted pairs sliding more
  than `max(2% of largest bound, 0.001)` per frame warn `foot-slide`. Each contact reports
  `plantedFrames`, `slidePerFrame`, `maxBelowGround`.
- **loop seam (`loop-seam`)**: for looping clips, compares the first and last poses (rotation > 2°
  or position > 1% of largest bound) and velocities (rotation > 5° or position > 2%). Fix by
  matching first and last keys and tangents.
- **twinning (`twinning`)**: correlates left/right arm and leg rotations over the clip. Both sides
  must have keyed animation (including an IK target track) with at least 3° of motion, and the
  correlation (or mirrored correlation) must exceed 0.95. IKs whose foot controls are not keyed do
  not count, because both legs follow the body naturally. To clear it, offset one side's timing or
  amplitude:

```sh
{{RIG3D}} analyze models/biped.glb --clip sync
```

```text
ok biped.glb: 19 joints, 8 skinned primitive(s)
  rig parts: 0 springs, 0 params, 0 shapes, 0 switches
  weights: 11991 vertices, 0 unweighted, 0 bad sums
  clip sync: 24f @ 24 fps loop
    loop seam: pose 0° / 0, velocity 0° / 0
    root motion: 0 (0, 0, 0)
    ik leg_l: 25/25 reached, max distance 0.9201
    ik leg_r: 25/25 reached, max distance 0.9201
    contact foot_l: 25 planted, slide 0/frame
    contact foot_r: 25 planted, slide 0/frame
  warning twinning [sync]: arms move in exact sync (r=1): offset one side by a few frames or change its amplitude so the pose reads as natural
```

Use `--json` for structured fields (`bones`, `clips[id].twinning`, `contacts`, `ik`, `warnings`).

## Rendering clips and strips

Rendering is deterministic using the shared software rasterizer. Without an output path a render
writes beside the model (`<stem>.<tag>.png`, or a `.<clip>.sheet.png` / `.<tag>.onion.png` etc.
name); pass a `.studio/tmp/...` path to keep previews out of the asset browser. `--size S` is the
square cell size (default 256, range 16–2048); `--background` defaults to `transparent` or accepts
`#rrggbb`; `--wireframe` draws edges; base-colour textures render by default (`--no-texture` uses
flat material colours). Preview warnings go to stderr and fall back to base colour if a texture
cannot decode.

### Stills, four-view sheets and turntables

```sh
{{RIG3D}} render models/biped.glb .studio/tmp/walk-f12.png --clip walk --frame 12 --views right --size 128
{{RIG3D}} render models/biped.glb .studio/tmp/walk-sheet.png --clip walk --sheets --size 128
{{RIG3D}} render models/biped.glb .studio/tmp/walk-turn.png --turntable 8
```

```text
wrote .../.studio/tmp/walk-f12.png (128x128)
wrote .../.studio/tmp/walk-sheet.png (24 frames)
wrote .../.studio/tmp/walk-turn.png (1024x512)
```

- A `.png` output with no `--sheets`, `--turntable`, `--onion` or `--trails` writes one still at
  `--frame` (default 0). For stills pass `--views`: `--views four` (or omitting it) makes a 2×2
  four-view sheet, `--views right` writes one view, and `--views front,right` picks a list
  (`front`, `right`, `back`, `left`). `--view` selects the single view for video/frame sequences
  and for `--onion`/`--trails` panels; a still ignores `--view`, so use `--views` there.
- `--sheets` writes a contact sheet of the clip, one cell per frame from 0 to the last frame
  (`length - 1` for looping clips, `length` otherwise), stepping by `--every N`; `--columns C`
  defaults to 4 and `--view` defaults to `front`. Output prints `(N frames)`.
- `--turntable N` rotates around the posed model in N views (default 8, 1–64) using the clip
  pose at `--frame` (default 0), laid out in columns (`--columns`, default 4).

### GIF, MP4 and frame sequences

```sh
{{RIG3D}} render models/biped.glb .studio/tmp/walk.gif --clip walk --size 128
{{RIG3D}} render models/biped.glb .studio/tmp/walk.mp4 --clip walk --from 0 --to 11 --size 128
{{RIG3D}} render models/biped.glb .studio/tmp/walk-frames/ --clip walk --from 0 --to 2 --size 128
```

```text
wrote .../.studio/tmp/walk.gif (24 frames at 24 fps)
wrote .../.studio/tmp/walk.mp4 (12 frames at 24 fps)
wrote .../.studio/tmp/walk-frames/ (3 frames)
```

- Output extension selects the writer: `.gif` (via bundled gifenc, no ffmpeg), `.mp4` (uses
  `ffmpeg` on `PATH`), or a directory / trailing slash writing `frame_0000.png` files.
- Default range is `0..length - 1` for looping clips and `0..length` for non-looping clips; override
  with `--from` and `--to` (non-negative integers, `to >= from`). `--fps F` sets the frame rate of
  the written animation (default: clip fps, then anim fps, then 24); models are still sampled one
  frame per output frame. `--view` defaults to `front` (single-view sequence); `--views` is for
  PNG sheets and panels.
- `--sheets`, `--turntable`, `--onion` and `--trails` require PNG output and write no video.

### Onion skins

```sh
{{RIG3D}} render models/biped.glb .studio/tmp/walk-onion.png --clip walk --frame 16 --onion --before 3 --after 2 --every 2 --size 128
{{RIG3D}} render models/biped.glb .studio/tmp/walk-onion-sheet.png --clip walk --sheets --onion --every 6 --before 2 --after 2 --size 96
```

```text
wrote .../.studio/tmp/walk-onion.png
wrote .../.studio/tmp/walk-onion-sheet.png (384x96)
```

`--onion` draws faded ghost poses around the current frame (`--frame`, default 0): `--before N`
(default 3) earlier frames and `--after N` (default 0) later frames, spaced by `--ghost-every`
(default 2 for a still, or `--every` when set). Loop clips wrap around the seam; non-loop clips
include only frames inside the clip. `--sheets --onion` writes one onion panel per sampled frame
(`--every`, default 1, align with `--columns`, default 4); `--views` adds one panel per view.
Use it to judge arcs, contact poses and spacing.

### Trail overlays

```sh
{{RIG3D}} render models/biped.glb .studio/tmp/walk-trails.png --clip walk --frame 23 --trails --joints hand_l,hand_r,foot_l,foot_r --size 128
{{RIG3D}} render models/biped.glb .studio/tmp/walk-trails-sheet.png --clip walk --sheets --trails --views four --size 96
```

```text
wrote .../.studio/tmp/walk-trails.png: trails of hand_l, hand_r, foot_l, foot_r
wrote .../.studio/tmp/walk-trails-sheet.png (384x2400): trails of hand_l, hand_r, foot_l, foot_r, head
```

`--trails` draws joint paths over the posed model. Default joints are the tips of `arm_l`,
`arm_r`, `leg_l`, `leg_r`, plus the head joint; pass `--joints id1,id2` to choose others. The
trail samples clip frames from `--from` (0) to `--to` (default `clip.length`) every `--every`
(default 1), always including the last frame. For a still, the model itself is posed at `--frame`
(default 0) while the trail spans the range. With `--sheets`, each sampled frame is a cell showing
progressive trails up to that frame; columns default 4 (or one per view when `--views` has several)
and each cell has its own view. `--onion` and `--trails` cannot be combined.

## Animated GLB export

```sh
{{RIG3D}} export models/biped.glb build/biped.animated.glb
{{RIG3D}} export models/biped.glb build/biped.walk.glb --clip walk --json
```

```text
wrote .../build/biped.animated.glb (4 clip(s): walk, wave, idle, sync)
```

```json
{
  "ok": true,
  "out": "/.../build/biped.walk.glb",
  "bytes": 763948,
  "clips": [
    { "id": "walk", "name": "walk", "fps": 24, "length": 24, "loop": true,
      "frames": 25, "duration": 1, "channels": 57 }
  ]
}
```

`export` bakes the selected clips (all clips by default; repeat `--clip` to choose several) through
the same evaluator into a glTF 2.0 `.glb`:

- Each clip becomes one glTF animation named by `clip.name` or `clip.id`, sampled at the clip fps
  for frames `0..length` inclusive (25 samples for the 24-frame walk, duration 1.0 s; 47 samples
  for the 46-frame talk, duration 1.916667 s). Looping clips keep both endpoint frames so glTF
  viewers loop cleanly.
- Every joint node (including control joints) gets LINEAR translation, rotation and scale
  channels: 19 joints × 3 = 57 channels for the biped, 4 × 3 = 12 for the creature.
- IK solvers, constraints, parameter drives, blend shapes, switches, style stepping and track
  modifiers are all evaluated per frame; springs are simulated sequentially from the clip start
  (with one loop pre-roll on looping clips) so spring lag matches playback.
- The original mesh, skin, materials, textures and node tree are preserved and packed into a single
  buffer; any previous glTF `animations` in the source model are replaced by the selected clips.
  The original `.glb`, rig and anim sidecars are not modified.
- `--json` prints `{ ok, out, bytes, clips: [{ id, name, fps, length, loop, frames, duration,
  channels }] }`. Errors print `error: ...` and exit 1: no rig file, no animation clips, an unknown
  `--clip`, missing joint nodes, duplicate joint nodes, or an unsupported glTF version.

Example for a face rig with a switch and shape:

```sh
{{RIG3D}} export models/creature.glb build/creature-talk.glb --clip talk --json
```

```text
{
  "ok": true,
  "out": "/.../build/creature-talk.glb",
  "bytes": 14264,
  "clips": [
    { "id": "talk", "name": "talk", "fps": 24, "length": 46, "loop": false,
      "frames": 47, "duration": 1.916667, "channels": 12 }
  ]
}
```

Without a rig, export stops before writing:

```sh
{{RIG3D}} export models/crate.glb build/crate.glb
```

```text
error: no rig file found for crate.glb (/.../models/crate.rig3d.json); animated GLB export needs a rig and at least one clip
```

The static scene exporter (`scene3d export`) does not include rigs or clips; export an animated
model GLB separately when a scene needs moving characters.
