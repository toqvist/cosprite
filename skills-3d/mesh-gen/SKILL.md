---
name: mesh-gen
description: Use when the user asks to generate a 3D model from a prompt or a reference image with their own Tripo or fal Hyper3D key (including low-poly Hyper3D Low Poly): how to set the key, run one paid generation with the mesh CLI, and check the saved GLB and its provenance.
---

# Generating 3D models (BYOK Tripo or fal Hyper3D)

cosprite can generate a 3D model with the user's own Tripo or fal.ai Hyper3D account and save it
into the project as a glTF binary GLB plus a provenance sidecar. The user pays for every
generation with that provider's credits: Tripo's default H3.5 model costs about 30–40 credits per
call before options (`texture=false` and `pbr=false` is the cheaper tier); fal Hyper3D Low Poly
costs $0.20 per generation ($0.40 for standard Hyper3D Rodin). Treat each call as a paid action.

For low-poly 3D work, use fal Hyper3D Low Poly: `--provider fal --mode low-poly`.

## The keys

- The user adds each key once, either in the app (Providers → 3D model providers) or with
  `{{MESH}} providers set tripo --key …` or `{{MESH}} providers set fal --key …`. Keys are stored
  in the user's own `~/.cosprite/providers.json` (mode 600), or the user can set `TRIPO_API_KEY`
  for Tripo and `FAL_KEY` (or `FAL_API_KEY`) for fal in the environment. Each provider has its own
  key and can be used independently.
- Never ask the user to paste a key into chat, never write a key into a project file, a skill, a
  source sidecar or a report, and never echo it in output. The CLI only prints the last four
  characters as a hint.
- `{{MESH}} providers` lists whether each provider is ready, its default model, and its modes.
  `{{MESH}} providers set fal --mode low-poly` picks the low-poly mode as the saved default;
  `--model` overrides the provider's model or endpoint id.

## One generation per request

Run **one** generation only when the user asked for a model. Do not retry a failed task blindly:
a task that was accepted may already have been billed. If the CLI says the task was already
submitted, report the task id and error to the user instead of submitting again.

```sh
{{MESH}} providers
{{MESH}} gen "a low-poly wooden treasure chest with iron hinges" models/treasure-chest.glb --provider fal --mode low-poly
{{MESH}} gen "a treasure chest" --ref models/concept.png --provider fal --mode low-poly --face-limit 4000
{{MESH}} gen "a treasure chest" models/chest.glb --provider tripo --model v3.5-20261108 --no-texture
```

- `--provider tripo|fal` chooses the provider. Without it, the configured default for 3D is used
  (or the first ready provider, with Tripo first when both are ready).
- `--mode standard|low-poly` chooses the fal Hyper3D mode: `standard` is Hyper3D Rodin
  (`fal-ai/hyper3d/rodin/v2.5`), `low-poly` is Hyper3D Low Poly (`hyper3d/lowpoly/text-to-3d` or
  `hyper3d/lowpoly/image-to-3d`). Tripo has no modes. `--model` overrides the model id (Tripo) or
  endpoint id (fal) for the chosen mode.
- `--ref <image>` sends a project image (PNG, JPEG or WebP, max 20 MB) to image-to-model; without
  it the prompt goes to text-to-model. fal low-poly also accepts an optional prompt with a
  reference image.
- `--no-texture` asks for geometry without textures: Tripo turns off both texture and PBR (Tripo
  forces texture back on when PBR is on); fal Hyper3D sends material `None`.
- `--face-limit N` asks for a lower polycount suitable for a game engine. On fal this is supported
  in low-poly mode only (`face_count`, 200–10,000 faces).
- Output goes to the project's models folder for its engine layout unless an out path is given.
  An existing file is never overwritten: a second run gets `-2` in its name.
- The raw download is kept in `generated/` so the paid result is never lost.

## Check the result before finishing

The CLI saves `<name>.glb` and `<name>.source.json` (format `cosprite/source@1`) next to it. The
sidecar records the prompt or reference, provider, model, mode (for fal), task id, raw download
path, request options and the validation checks; it contains no key and no signed URL.

1. Read the JSON summary: triangle count, bounds and any validation errors.
2. Render the four-view preview and look at the PNG with your Read tool:
   ```sh
   {{MESH}} validate models/<name>.glb
   {{MESH}} render models/<name>.glb .studio/tmp/<name>.png --size 512
   ```
3. Fix scale, pivot or orientation with `{{MESH}} transform` only when asked or when validation
   says the model is off; re-run `validate` and `render` afterwards. If the mesh has validation
   errors, report them with the model path so the user can decide whether to re-generate (another
   paid call) or repair it.
