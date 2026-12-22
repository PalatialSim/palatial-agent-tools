# Worked requests

Complete `palatial_create_asset` arguments for each source. Copy the shape,
replace the content, and leave out anything the user did not ask for.

## Let Palatial choose

Use `palatial_create_asset` with `mode: auto` when the user provides evidence
and wants the server to choose the generation method and settings. A free preview from text:

```json
{
  "source": "text",
  "mode": "auto",
  "description": "A rigid plastic storage bin, 600 by 400 by 320 mm, no lid or moving parts, for warehouse picking simulation.",
  "engine": ["isaac_sim"],
  "quality": "speed",
  "dryRun": true
}
```

The result contains `selection` with `mode`, optional `effort`, effective
`settings` and the reason. It creates no asset and consumes no tokens.
To create directly from a photo, call the same tool with a stable ID:

```json
{
  "source": "image",
  "mode": "auto",
  "name": "Handheld scanner",
  "description": "A rigid handheld barcode scanner, roughly 180 mm long. The trigger does not need to move.",
  "image_path": "./references/scanner.jpg",
  "engine": ["isaac_sim"],
  "quality": "balanced",
  "request_id": "97aa90d4-8b58-40c3-a0d0-142c30563f39"
}
```

`source_urls` can replace or accompany local files with HTTPS photo or CAD/3D
URLs. These requests use the existing unified `POST /external/assets/create`
with `mode: auto`; local arguments become repeated `files` fields and
`source_urls` becomes `urls`. The compatibility tool `palatial_create_auto`
continues to accept `file_paths` and reaches this same API. Sources are limited
to 20 MiB each and 64 MiB total. The server validates the selected route's input
limits. For CAD use `source: cad`, `mesh_path: "./models/assembly.step"` and a
description of the intended use; the server chooses the CAD route and required settings.
Supply the actual `source_up_axis` for STEP/IGES and OBJ/STL/PLY/FBX, plus
`meters_per_unit` for OBJ/STL/PLY/FBX; missing source-frame metadata returns
`CAD_SOURCE_FRAME_REQUIRED` with a remedy before any asset creation or charge.

```json
{
  "source": "cad",
  "mode": "auto",
  "description": "Preserve this assembly for Isaac Sim.",
  "mesh_path": "./models/assembly.step",
  "source_up_axis": "z",
  "engine": ["isaac_sim"],
  "dryRun": true
}
```

The STEP example assumes the source is Z-up; confirm that value from the file.
GLB/glTF use their normative Y-up/meters frame and USD keeps its authored frame.
Set `source` and `mode: auto`; omit `effort`, `parameters`, video, named views,
shape guides, file-purpose overrides and legacy build fields for automatic creation.
The submit result retains `selection` and includes `asset_id`, `request_id`,
and `receipt_file`. Preserve the ID and exact inputs after a timeout: an
identical replay returns the same asset; changed inputs conflict. Poll
`palatial_get_asset` to check progress. Selection failures are typed errors with
`remedy` or `hint` corrections, not successful choices of a fallback mode.

## Text

The user describes the object and nothing else exists yet.

```json
{
  "source": "text",
  "name": "Storage bin",
  "description": "A rigid plastic storage bin, 600 by 400 by 320 mm, textured polypropylene, no lid, no moving parts. For warehouse picking simulation.",
  "engine": [
    "isaac_sim"
  ],
  "mode": "diffusion",
  "parameters": {
    "structure": "single_object"
  }
}
```

`parameters.structure: single_object` is there because the bin is one solid object.
Without it the default splits the result into parts.

## One image

A single photo or render of the object.

```json
{
  "source": "image",
  "name": "Handheld scanner",
  "description": "A handheld barcode scanner roughly 180 mm long with a pistol grip, rigid, trigger does not need to move.",
  "engine": [
    "isaac_sim"
  ],
  "image_path": "./references/scanner.jpg",
  "mode": "diffusion"
}
```

No `units` and no `up_direction`: image requests reject both. The size lives in
the description.

## Several angles, diffusion

Named views of one object. Two is enough, four is the maximum here.

```json
{
  "source": "image",
  "name": "Office chair",
  "description": "A five-castor office chair, about 1.1 m tall, fabric seat, with a swivelling seat and castors that roll.",
  "engine": [
    "isaac_sim",
    "mujoco"
  ],
  "views": {
    "front": "./references/chair-front.jpg",
    "back": "./references/chair-back.jpg",
    "left": "./references/chair-left.jpg"
  },
  "mode": "diffusion",
  "parameters": {
    "structure": "articulated_parts"
  }
}
```

## Many photos, parametric

A phone walkaround of one object. Parametric Low takes up to 50 photos.

```json
{
  "source": "image",
  "name": "Tool cabinet",
  "description": "A steel tool cabinet about 900 mm tall with three drawers that open and close on rails.",
  "engine": [
    "isaac_sim"
  ],
  "image_paths": [
    "./references/cabinet-01.jpg",
    "./references/cabinet-02.jpg",
    "./references/cabinet-03.jpg",
    "./references/cabinet-04.jpg"
  ],
  "mode": "parametric",
  "effort": "low",
  "parameters": {
    "articulation": true
  }
}
```

For Mad Max, use `mode: parametric` with `effort: mad_max` and remove
`parameters`: research decides the build settings. Use one engine and keep inputs
within the server-owned combined budget, counting every photo, video, reference mesh and generated specification.

## CAD

A mesh the user already has, plus a reference image so textures have something
to follow.

```json
{
  "source": "cad",
  "name": "Parallel gripper",
  "description": "A two-finger parallel gripper. The fingers travel along the rail; the body is fixed.",
  "engine": [
    "isaac_sim"
  ],
  "mesh_path": "./cad/gripper.step",
  "image_path": "./references/gripper.png",
  "datasheet_path": "./cad/gripper-spec.pdf",
  "up_direction": "z",
  "create_articulation": true,
  "apply_textures": true
}
```

STEP and IGES require an up axis, but their conversion carries canonical scale,
so this request intentionally omits `units`. Direct mesh formats such as OBJ,
GLB, GLTF, STL, PLY, and FBX require both `units` and `up_direction`. USD-family
files use authored stage metadata and reject both fields.

## Photos and a 3D file together

The user has photos of a chair and a rough GLB scan of it. Say what the scan is
for. Here it guides a Mad Max build; `exact_geometry` would build from the scan
as-is instead, and `unused` would build from the photos alone.

```json
{
  "source": "files",
  "name": "Dining chair",
  "description": "A solid oak dining chair, 45 cm wide and 90 cm tall.",
  "mode": "mad_max",
  "engine": [
    "isaac_sim"
  ],
  "files": [
    { "path": "./chair-scan.glb", "purpose": "shape_reference" },
    { "path": "./chair-front.jpg" },
    { "path": "./chair-side.jpg" }
  ]
}
```

Without a `purpose` on the GLB this request is refused with
`BUILD_INPUT_PURPOSE_REQUIRED`, which lists what the scan may be used for.

## A CAD model that is already correct

The user supplied a mesh they are happy with and only wants it simulation-ready.

```json
{
  "source": "cad",
  "name": "Conveyor roller",
  "description": "A powered conveyor roller already modelled to spec. Keep the geometry and the appearance exactly as supplied; the roller spins on its axle.",
  "engine": [
    "isaac_sim"
  ],
  "mesh_path": "./cad/roller.usdc",
  "create_articulation": true,
  "physics_validation_only": true
}
```

`physics_validation_only` skips appearance and parts regeneration and runs
collision, physics and validation on what was supplied. Do not add
`apply_textures` or `regenerate_parts` here: both contradict it and the request
is rejected. USD-family files carry their own units and up axis, so neither is
given.

The USD file carries its authored material and texture references. A GLB with
embedded textures can also preserve its appearance if the API confirms a bound
texture inside the uploaded bytes. Other direct mesh formats cannot prove
external texture sidecars from one uploaded file. With no reference image,
they can instead stay untextured.

## A rigid object for Newton

```json
{
  "source": "text",
  "name": "Rigid storage bin",
  "description": "A rigid open polypropylene bin, 20 cm wide, 15 cm deep and 12 cm tall, no moving parts.",
  "engine": ["newton"],
  "mode": "parametric",
  "effort": "low",
  "parameters": {
    "articulation": false,
    "collision_quality": "auto",
    "newton_solver": "mujoco"
  }
}
```

The MCP omits the collision override for auto, using the API's current medium
choice on Low. A rigid object needs no body_type. Mad Max chooses proxies itself.

## A soft body

```json
{
  "source": "text",
  "name": "Orange square towel",
  "description": "An orange cotton terry towel, 30 by 30 cm. The whole object is deformable cloth: build it as a soft body, not a rigid one.",
  "engine": ["isaac_sim"],
  "mode": "mad_max"
}
```

Only Mad Max builds soft and mixed bodies, and it takes no `parameters`: the
description carries the physics. For a mixed body, say which parts are rigid
and which deform.

## A hard polygon budget

Only when the user gives a number. Strict mode takes exactly one target.

```json
{
  "source": "text",
  "name": "Pallet",
  "description": "A standard EUR wooden pallet, 1200 by 800 by 144 mm, rigid.",
  "engine": [
    "isaac_sim"
  ],
  "mode": "diffusion",
  "parameters": {
    "structure": "single_object",
    "decimation_mode": "strict",
    "decimation_target_faces": 20000
  }
}
```

## After it is built

```
palatial_get_asset            { "asset_id": "..." }
palatial_download_asset       { "asset_id": "...", "output_dir": "./assets/pallet" }
```

Download only once the status is `READY`, and into a directory the user named.
The tool writes the ZIP plus a receipt holding the SHA-256 and byte count, and
refuses to overwrite anything already there.

## Mad Max using your own photos

```json
{
  "source": "image",
  "name": "Tool cabinet Mad Max",
  "description": "Match this three-drawer steel tool cabinet, 900 mm tall. Its drawers open on rails.",
  "mode": "parametric",
  "effort": "mad_max",
  "engine": ["isaac_sim"],
  "image_path": "./references/cabinet.jpg",
  "product_research": "specs_only"
}
```

## Parametric Low sized by Product Research

When you know which product it is but not its real size, ask Low to research
its specifications first. It builds to the dimensions research finds and keeps
your Low `parameters` (except `face_budget` and `collision_quality: x_high`).
Research takes one engine and reads at most 15 photos, and `specs_only` needs
at least one. Send `mode: parametric`; the legacy `shape_model` does not
research at Low.

```json
{
  "source": "image",
  "name": "Office chair",
  "description": "A mesh-back office chair with a five-star base. Exact model unknown; its real size is not known.",
  "mode": "parametric",
  "effort": "low",
  "engine": ["isaac_sim"],
  "image_path": "./references/chair.jpg",
  "product_research": "specs_only",
  "parameters": { "articulation": true, "collision_quality": "high" }
}
```

## Product video

```json
{
  "source": "image",
  "name": "Desk lamp from video",
  "description": "A desk lamp with a weighted base, hinged two-part arm and tilting cone shade. Match the movement shown in the video.",
  "mode": "parametric",
  "effort": "low",
  "engine": ["mujoco"],
  "video_path": "./references/lamp.mp4",
  "product_research": "specs_only"
}
```

Video research settles the build settings, so parameters is omitted. The same
rule applies when mode is diffusion or effort is mad_max.
