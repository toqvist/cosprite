# Neon Rooftop (sample project)

A purple ninja drops from a ledge in the rain and duels a demon knight on a neon rooftop.
Every asset here was cut out of the 16:9 cut of that pixel-art short, so you can open, play,
remix or ask Claude to extend any piece of it.

The film itself is in `video/neon-rooftop-16x9.mp4` (1920x1080, with sound). cosprite shows it
in a small corner player when this sample opens, until you dismiss it.

## What's inside

| Folder | What |
|---|---|
| `characters/ninja/` | `ninja.sprite.json`: 15 animation tags (perch, leap, dive-strike, land-skid, run, wall-run, flip, land, combo, ready, vanish, coil, dash, follow-through, sheathe), plus a still pose; `ninja-tpose.sprite.json`: a 64x64 T-pose turnaround with `front`, `right`, `back` and `left` views for 3D reference |
| `characters/demon-knight/` | `demon-knight.sprite.json`: 11 tags (idle, block, charge, swipe-wave, look-up, hurt, raise, cleave, recover, struck, dissolve), plus a still pose |
| `props/` | The greatsword left stuck in the roof |
| `effects/` | Clash burst, skid dust, fire wave, wall blast, wall-run dust, slash combo, smoke vanish, ground slam, reappear sparks, dash slash, ember dissolve, lightning, and seamless rain (far, near, splashes) |
| `backgrounds/` | Parallax layers: sky, far city, mid city with neon, rain haze, near buildings, wet roof, foreground rail. Each layer's `meta.parallax` is the scroll factor used in the film |
| `scenes/` | `01-rooftop-duel` and `02-ledge-opening` (320x180, 16:9), plus galleries of every ninja move, knight move and effect (640x360) |
| `models/` | 3D demo of the rooftop: `ninja.glb`, the rooftop pieces (`roof.glb`, `railing.glb`, `building-near.glb`, `tower*.glb`, `sky.glb`, `greatsword.glb`), the `neon-rooftop-3d.scene3d.json` prefab and `neon-rooftop-3d.glb`; plus the ledge-opening 3D scene: `ledge-opening-3d.scene3d.json` and `ledge-opening-3d.glb`, built from the 14 new `ledge-*.glb` low-poly models and the three existing `tower*.glb` models |
| `audio/` | Music, rain ambience and 7 sound effects |
| `fonts/` | `rooftop-3x5`: an original 3x5 pixel font as BMFont (`.fnt` + `.png`) and `.bdf` |
| `palettes/` | The film's palette (`.gpl`, `.hex`) and the ninja's own |
| `video/` | `neon-rooftop-16x9.mp4`: the 16:9 film every asset here was cut from |
| `data/` | `fight-cues.json` (when each sound plays), `choreography.json` (frame ranges of every move), `fighters.csv`, `moves.csv` |

## Notes

- Open `models/neon-rooftop-3d.glb` from Assets to orbit the whole 3D rooftop in the 3D tab, or open `models/ninja.glb` on its own. `models/neon-rooftop-3d.scene3d.json` is the editable scene of model instances that exports the merged GLB.
- Sprites run at 25 fps (40 ms frames; held poses are merged into longer frames). Character pivots sit on the pelvis.
- Characters face right; flip them to face left. The ninja's `ninja-tpose.sprite.json` turnaround has four 64x64 frames tagged `front`, `right`, `back` and `left`, all sharing the baseline at y=59 and the pelvis pivot; it is drawn in the same palette as the ninja sprite and leaves out the held katana so the base is clean for 3D reference.
- The characters, backgrounds and effects were drawn in code; the sound and music were generated with ElevenLabs.
- The 3D ninja (`models/ninja.glb`) was generated in Tripo H3.5 Multiview from the four T-pose turnaround views (`ninja-tpose.sprite.json`) with a baked 2K texture, then cleaned for the sample: the detached shard was deleted, the 28 hole-patch faces were repaired, the 2K JPEG was replaced with a flat 12-colour palette PNG (nearest filtering, non-overlapping UV cells) that projects each triangle onto its facing turnaround view so the pixel-art patterns stay crisp, and one light decimation pass kept 5,500 triangles with the height matched to 2.35 m, front +Z, pivot on the ground, T-pose and a watertight single connected mesh; the other 3D rooftop pieces were built in code.
- The `ledge-opening-3d` scene is the static 3D counterpart of `scenes/02-ledge-opening.scene.json`: 21 instances over 17 models (14 new `ledge-*.glb` models plus the three reused `tower*.glb` files), laid out at 16 px/m on the 320x180 frame (20 m x 11.25 m view) with one global scale and a locked 39-colour flat palette. It follows the Path A low-resolution 3D plate style (one 320x180 flat-shaded render snapped to the palette with a 1 px outline). `ledge-ninja.glb` carries a small embedded 32x32 palette texture mapped from frame 0 of the 2D ninja sprite, which adds its hair, visor, sash and outline details to the low-poly ninja; the other new models use flat palette materials only.
- Licensed with the app (MIT).
