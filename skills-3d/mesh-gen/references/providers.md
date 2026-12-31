# 3D generation providers reference

cosprite connects to 3D generation through **generic HTTP JSON providers** only. There are no
built-in 3D model providers: the user connects any asynchronous text-to-3D or image-to-3D API by
giving its base URL, default model, key and a request/poll mapping (in Providers → 3D model
provider, or with `mesh providers add`). cosprite does not know the provider's prices and has no
cost estimate: every generation is billed at that provider's own rates. Treat one `gen` call as
one paid action.

## Files and keys

- Providers are stored in `~/.cosprite/providers.json` (or under `$COSPRITE_HOME`, falling back to
  `$STUDIO_HOME`, when set), written with mode `600`.
- An API key is looked up in the provider's named environment variable first, then in the saved
  settings file. The CLI and API never return the key; they return only `configured`, `source`
  (`"settings"` or the environment variable name) and `hint` (the last four characters).
- Keys never appear in a project file, a source sidecar, a report or a generated model. The signed
  result URL is downloaded without sending the provider key and is not written to provenance.
- Provider ids must match `[a-z0-9][a-z0-9_-]{0,31}`. `openai`, `gemini`, `codex` and `replicate`
  are reserved. A provider needs a base URL (`http://` or `https://`) and a default model or
  endpoint id.

## Provider commands

```sh
{{MESH}} providers
{{MESH}} providers --json
{{MESH}} providers add <id> --name NAME --base-url URL --model MODEL \
  [--key K] [--env VAR] [--mapping JSON|@file]
{{MESH}} providers set <id> [--key K] [--model M]
{{MESH}} providers remove <id>
```

`providers add` creates the provider or updates it when it exists. `providers set` changes only
the key and/or model. `--mapping` accepts inline JSON or `@path/to/mapping.json`; without it the
default mapping below is used. Every `providers` subcommand prints the current list:

```sh
{{MESH}} providers
```

When nothing is connected:

```text
no 3D model provider connected (add one with: mesh providers add <id> --name NAME --base-url URL --model MODEL)
default 3D model provider: none
```

After adding a provider with no key yet:

```sh
{{MESH}} providers add demo --name "Demo 3D" --base-url https://api.example.test \
  --model demo-model --env DEMO_3D_KEY --mapping @providers-mapping.json
```

```text
· demo     (Demo 3D) no key (set DEMO_3D_KEY or: mesh providers set demo --key …)
    model demo-model · https://api.example.test
default 3D model provider: none
```

After saving a key, the provider becomes ready and is selected as the default when it is the
first ready provider:

```sh
{{MESH}} providers set demo --key "$DEMO_3D_API_KEY"
```

```text
✓ demo     (Demo 3D) key from settings (…1234)
    model demo-model · https://api.example.test
default 3D model provider: demo
```

`providers --json` returns the provider configuration (never the key) and the config file path for
scripts. The shape, with the mapping shortened:

```json
{
  "providers": [
    {
      "id": "demo",
      "name": "Demo 3D",
      "blurb": "Generic 3D provider. Each generation is billed at this provider's own prices; cosprite does not know or estimate the cost.",
      "env": ["DEMO_3D_KEY"],
      "configured": true,
      "source": "settings",
      "hint": "…1234",
      "model": "demo-model",
      "baseUrl": "https://api.example.test",
      "mapping": { "taskIdPath": "job.id", "text": { "path": "/v1/generate" }, "poll": { "path": "/v1/jobs/{{taskId}}" } }
    }
  ],
  "defaults": { "model": "demo" },
  "configFile": "…/providers.json"
}
```

## Mapping reference

A mapping is a JSON object with at least one of `text` and `image`. Each request spec has a `path`
(URL template, relative to the base URL or an absolute `http(s)` URL), an optional JSON `body`
template, and an optional per-kind `poll` override. Shared fields:

| Field | Default | Meaning |
| --- | --- | --- |
| `taskIdPath` | `id` | JSON path in the create response holding the task id. Dot and bracket segments are supported (`job.id`, `data[0].id`). |
| `text` | `{ path: "/text-to-3d", body: { prompt: "{{prompt}}", model: "{{model}}" } }` | Request for prompt-only generation. |
| `image` | `{ path: "/image-to-3d", body: { image_url: "{{image_data_url}}", model: "{{model}}" } }` | Request when `--ref` is passed. |
| `poll.path` | `/tasks/{{taskId}}` | Poll URL template. May use `{{taskId}}` and `{{model}}`. |
| `poll.statusPath` | `status` | JSON path of the status string. |
| `poll.success` | `["succeeded"]` | Status strings (case-insensitive) that mean success. |
| `poll.failure` | `["failed"]` | Status strings that mean failure. |
| `poll.resultPath` | `result.url` | JSON path of the GLB URL (relative URLs resolve against the base URL). |
| `poll.errorPath` | `error` → `message` → `detail` | Optional JSON path of an error message for failed tasks. |
| `poll.progressPath` | none | Optional JSON path of a numeric progress value (0–100 shown in status lines). |
| `auth.header` | `Authorization` | Header name that carries the key. |
| `auth.prefix` | `"Bearer "` | Prefix before the key; set to `""` if the header takes the bare key. |

A per-kind `poll` object (`mapping.text.poll` or `mapping.image.poll`) overrides shared `poll`
fields for that kind.

### Template variables

Request bodies and paths may contain `{{variable}}`:

- `{{prompt}}`, `{{model}}`, `{{faceLimit}}`, `{{texture}}`, `{{pbr}}`
- `{{image_data_url}}`, `{{image_base64}}`, `{{image_mime}}`, `{{image_name}}` (when `--ref` is
  given)
- `{{taskId}}` (poll path only)

A value that is a whole placeholder (`"prompt": "{{prompt}}"`) is omitted from the body when it
is missing or empty. In a string alongside other text, a missing value becomes an empty string.
Path placeholders are URL-encoded.

### Example mapping

```json
{
  "auth": { "header": "X-API-Key", "prefix": "" },
  "taskIdPath": "job.id",
  "text": {
    "path": "/v1/generate",
    "body": { "prompt": "{{prompt}}", "model": "{{model}}", "texture": "{{texture}}", "pbr": "{{pbr}}", "face_limit": "{{faceLimit}}" }
  },
  "image": {
    "path": "/v1/generate-from-image",
    "body": { "image": "{{image_data_url}}", "prompt": "{{prompt}}", "model": "{{model}}" }
  },
  "poll": {
    "path": "/v1/jobs/{{taskId}}",
    "statusPath": "state",
    "success": ["done"],
    "failure": ["failed"],
    "resultPath": "output.glb",
    "errorPath": "error.message",
    "progressPath": "percent"
  }
}
```

If a create response has no task id but already contains a model URL at `poll.resultPath`, the
pipeline downloads it directly (the sidecar records `taskId: "direct"`). Otherwise it polls,
starting at 2 seconds and growing ×1.5 per poll up to 5 seconds, with a 5-minute timeout. A
successful result URL is downloaded with no auth header and must be a valid GLB (magic `glTF`,
version 2, declared length no larger than the response).

To use a service that ships a low-poly or fast mode, connect it as a generic provider with its
model/endpoint id, or pass `--model` / `--face-limit N` when its mapping exposes a face-count or
model option. cosprite itself has no built-in low-poly mode and no built-in provider presets.

## Generation (`gen`)

```sh
{{MESH}} gen "<prompt>" [out.glb] [--provider ID] [--model MODEL]
          [--ref image.png] [--texture|--no-texture] [--face-limit N]
          [--name NAME] [--project DIR] [--json]
```

- One prompt or `--ref` is required. Prompt limit is 1024 characters. `--ref` takes a project
  file (PNG, JPEG or WebP; up to 20 MB); it goes to the provider's image request (with a data URL
  or base64 through the mapping variables) and its path is recorded as `ref` in the sidecar.
- `--provider` chooses a connected provider; otherwise the configured default ready provider is
  used, else the first ready provider. `--model` overrides the provider's default model for this
  call. Without a configured provider, `gen` exits 1:
  `error: no 3D model provider is configured. Add one in cosprite under Providers → 3D model provider.`
  A provider without a key fails with
  `error: Demo 3D has no API key. Add one in cosprite under Providers → 3D model provider, or set DEMO_3D_KEY.`
- `--no-texture` asks for geometry without textures (`texture=false`, `pbr=false` in the mapping
  variables); `--texture` keeps textures, the default. `--face-limit N` must be a positive integer and is sent as `face_limit` in the
  request params and sidecar; the mapping decides how to expose it.
- Output defaults to `<models folder for the engine>/<slug>.glb` in the project, where slug comes
  from `--name`, else the prompt, else the reference filename. An explicit out path must end in
  `.glb` (or a stem gets `.glb`). Existing files are never overwritten: the pipeline adds `-2`,
  `-3`, etc. via `unique`.
- `--project DIR` sets the project root (default: current directory). Run from the project folder
  or pass `--project`.
- The raw download is saved first under `generated/<slug>-<YYYYMMDDHHMM>.glb` (UTC stamp) so a
  paid result is kept even if validation later fails, then copied to the output path.

### Running one generation

```sh
{{MESH}} gen "a wooden crate" models/gen-crate.glb --provider demo --face-limit 4000
```

```text
  … asking Demo 3D (demo-model)
  … saved models/gen-crate.glb
wrote models/gen-crate.glb (+ models/gen-crate.source.json)
  demo demo-model: 12 triangles, 2.0 kB, raw generated/a-wooden-crate-202612301551.glb
  validation ok (0 warning(s))
```

Status lines go to stderr; the summary goes to stdout. With `--json` the result object is printed
instead: `path`, `source`, `raw`, `provider`, `model`, `size`, `triangles`, `bounds` and
`checks: { ok, errors, warnings }`.

### Provenance sidecar

`<name>.source.json` next to the model uses format `cosprite/source@1` (the `stats` object is
abridged here; it also carries bounds, size, pivotOffset and unit):

```json
{
  "format": "cosprite/source@1",
  "kind": "model",
  "provider": "demo",
  "model": "demo-model",
  "prompt": "a wooden crate",
  "taskId": "job-42",
  "raw": "generated/a-wooden-crate-202612301551.glb",
  "createdAt": "2026-12-30T15:51:28.780Z",
  "params": { "texture": true, "pbr": true, "face_limit": 4000 },
  "checks": {
    "ok": true,
    "errors": [],
    "warnings": [],
    "stats": { "nodes": 1, "meshes": 1, "primitives": 1, "vertices": 24, "triangles": 12, "materials": 1, "textures": 1, "images": 1 }
  }
}
```

When `--ref` is used, `ref` replaces `prompt` (or appears beside it when a prompt was also
supplied). The sidecar contains no key and no signed URL.

## Reference inputs, approval cards and palette-bound output

Reference quality decides what the generator can produce. These rules apply to every 3D
generation task:

- **Detailed models need true-resolution turnaround views.** Supply front, right, back and left
  views at **at least 512 px per view** (512×512 or 1024×1024 per view are good), with true,
  distinct left and right views (not mirrored copies) and a plain solid background. Match the
  reference detail to the generator's quality setting.
- **Never upscale small pixel art for a detailed generation.** A 64×64 four-view turnaround
  enlarged 16× becomes 16 px blocks and a 16 px outline; a detailed generator bakes those blocks
  into faceted geometry and a mottled bake. Use a low-poly provider/mode for genuinely low-poly
  designs, or redraw the turnaround at true resolution (at least 512 px per view).
- **Paid-generation approval cards must show the actual upload and quality settings.** Before
  asking the user to approve a paid generation, the card shows the exact reference images that
  will be sent (not a thumbnail of a different image), plus provider, model, geometry/texture
  quality, texture alignment, face/triangle limit, texture and PBR flags, and cost when the
  provider publishes it. `gen` writes the reference path and request params to `<name>.source.json`
  so the card and sidecar agree.
- **Generated bakes are temporary for palette-bound art.** A provider's 2K JPEG bake is a colour
  guide, not a shipping texture. After geometry cleanup, re-bake with `{{MESH}} palette <in>
  [out.glb] --palette <palette file|colors>` (small PNG swatch atlas, nearest sampler) and keep
  the palette PNG in the project. Do not ship JPEG encoding or linear filtering for flat-colour
  art.
- **Run the quality gate before and after cleanup.** Use `{{MESH}} quality <model.glb> --palette
  <palette> --watertight --json` (or `validate --quality --palette ... --watertight --json`)
  before cleanup to record counts and after cleanup/palette baking to prove zero errors. Quote
  the before/after `stats.quality` counts in your report (`connectedParts` must be 1; UV overlap
  pairs, off-palette pixels, JPEG textures and non-nearest samplers must be 0). Render the result
  with `{{MESH}} render` and look at the four views before finishing.

## Failure policy

- A task that was accepted may already have been billed. If task creation, polling, the download
  or the GLB check fails after submission, the error says the provider task was already submitted
  and names the task id: report it to the user instead of calling `gen` again blindly.
- `checks.errors` in provenance lists mesh validation errors. Report them with the model path so
  the user can decide whether to repair, adjust scale/orientation with `{{MESH}} transform`, or pay
  for another generation. Do not re-run generation on your own.
- Check the result before finishing: `{{MESH}} validate <out>` and
  `{{MESH}} render <out> .studio/tmp/<name>.png`, then read the PNG.
