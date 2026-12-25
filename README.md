# ComfyUI-CropLayers — CropDeck & ToneDeck

Interactive multi-layer cropping and tone-adjustment nodes for [ComfyUI](https://github.com/comfyanonymous/ComfyUI).
Draw crop frames on a live canvas preview (with rotation, aspect-ratio lock, pan and zoom),
or shape per-layer tone curves — then get every layer as a separate full-resolution IMAGE output.

| Node | Class | Input model |
|------|-------|-------------|
| **CropDeck** | `CropDeck` | native auto-growing `images` group (`image_1 … image_16`) → up to 16 crop layers out (each layer crops from its own input slot) |
| **ToneDeck** | `ToneDeck` | native auto-growing `images` group (`image_1 … image_16`) → per-layer curves editor; each output is the tone-adjusted image from its own input |

Category: `image/crop/layers`

## Screenshots

![CropDeck — multi-input deck: native auto-growing image inputs with the thumbnail panel and per-layer crop frames](CropDeck.jpg)

![ToneDeck — multi-input curves deck: Brightness/RGB/R/G/B curve editor with a live adjusted-image preview background](ToneDeck.jpg)

---

## CropDeck

Multi-input deck — for batch work with many images at once
(e.g. aligning a series of shots and cropping matching frames from each).

- **Native auto-growing inputs**: the `images` group (`image_1 … image_16`) is declared with ComfyUI's V3 node API (`io.Autogrow` — the same mechanism as core `TextEncodeQwenImage21`), so the frontend manages the slot column itself: slots materialize and grow on demand, connections restore reliably, and the layout never needs custom fixing.
- **Positional slots**: input `image_N` ↔ layer N ↔ output `Layer N`. Connecting an image creates its layer; disconnecting keeps the slot (empty placeholder output, geometry preserved).
- **Thumbnail panel** (between the inputs and the canvas): vertical, scrollable list
  (drag the scrollbar or use the mouse wheel). **Click a thumbnail to switch editing to that layer**; the active one is highlighted in yellow.
- Each layer crops from **its own input's image** at full resolution; per-layer rotation / AR lock / pan / zoom are stored per layer. Sources may have different sizes — every frame is clamped into its own image's view space.
- `Refresh Image` re-pulls only the active layer's source.
- Thumbnails resolve from Load-Image-style widgets (works before the first queue run) and from executed-output caches.
- **State persistence**: geometry lives in a hidden carrier widget (`crop_state_json`) + a backup in node properties, so it survives workflow save/load and reaches the API prompt. No manual add/delete buttons — slots are positional.

## ToneDeck

Multi-input tone/curves deck — the same positional slot model as CropDeck, but instead of
crop frames the canvas is a **curves editor**:

- **Five curve channels per layer**: `Brightness`, `RGB` (composite), `Red`, `Green`, `Blue`
  — switch with the button row under `Refresh Image` / `Reset Layer`.
- **Editing**: click on the plot to add a control point, drag to move it, double-click or
  Alt+click to remove it. `Reset Curve` resets the active channel; `Reset Layer` resets all
  five curves of the active layer. Curves are monotone cubic (Fritsch–Carlson), sampled to a
  256-entry LUT; the final correction composes as `channel ∘ RGB ∘ Brightness`.
- **Live preview**: the plot background is the actual source image with the curves applied
  (recomputed on every change) — what you see is what the output will be.
- **State persistence**: per-layer curves live in a hidden carrier widget (`tone_state_json`,
  schema v4) + a backup in node properties; survives workflow save/load and reaches the API prompt.
- Outputs: `Layer 1 … Layer 16` (IMAGE) — the tone-adjusted images, positionally matched to the
  inputs; unused slots carry zero placeholders (`fixed_outputs`, same as CropDeck). Category: `image/color`.

## Shared widgets (CropDeck)

| Widget | Default | Meaning |
|--------|---------|---------|
| `crop_state_json` | hidden | geometry carrier (do not edit manually) |
| `aspect_ratio` | `Free` | node-level AR fallback for layers without their own lock |
| `batch_mode` | `first` | `first` = crop only frame 0 of a batch, `all` = process the whole batch |
| `interpolation` | `bilinear` | `nearest` / `bilinear` / `bicubic` / `area` (grid_sample) |
| `output_max_side` | `0` | cap the longest crop side in pixels (0 = off) |
| `round_to_multiple` | `0` | round crop size to a multiple of N px (0 = off) |
| `fixed_outputs` | `True` | pad unused output slots with zero placeholders |

ToneDeck has its own minimal set: hidden `tone_state_json` + `batch_mode` + `fixed_outputs`.

## Installation

```bash
cd ComfyUI/custom_nodes
git clone https://github.com/PzVI/ComfyUI-CropLayers
```

Restart ComfyUI. No dependencies beyond stock ComfyUI (torch + torchvision).

**Requirements**: a current ComfyUI — CropDeck and ToneDeck declare their input groups with the native V3 node API (`io.Autogrow`), which needs a recent frontend.

## Usage notes

- Rotation convention: positive angle = clockwise on screen; the backend applies exact `rot90` steps first, then the continuous rotation around the view center — identical to the preview math.
- Crops are sampled with `F.grid_sample` at full source resolution; outside-the-image areas are zeros (black).
- Saved workflows reference the class names `CropDeck` / `ToneDeck`; renaming the folder does not affect them.
- Workflows saved before the autogrow migration load normally: flat `image_N` links are restored onto the native input group.

## License

- **Code** (`__init__.py`, `image_crop_layers.js`) — [MIT](LICENSE): free to use, modify and distribute; the copyright notice must be preserved.
- **Screenshots & images** (`CropDeck.jpg`, `ToneDeck.jpg`) — [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/): **non-commercial use only**, with attribution (credit «PzVI / ComfyUI-CropLayers» with a link to this repository). Commercial use of the images requires separate permission from the author.
