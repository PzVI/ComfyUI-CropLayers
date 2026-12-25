# ComfyUI-CropLayers — CropBoard & CropDeck

Interactive multi-layer cropping nodes for [ComfyUI](https://github.com/comfyanonymous/ComfyUI).
Draw crop frames on a live canvas preview (with rotation, aspect-ratio lock, pan and zoom),
then get every frame as a separate full-resolution IMAGE output.

| Node | Class | Input model |
|------|-------|-------------|
| **CropBoard** | `ImageCropLayers` | one image in → up to 16 crop layers out |
| **CropDeck** | `CropDeck` | native auto-growing `images` group (`image_1 … image_16`) → up to 16 crop layers out (each layer crops from its own assigned input) |

Category: `image/crop/layers`
## Screenshots

<<<<<<< Updated upstream
![CropBoard — interactive multi-layer cropper: canvas preview, per-layer frames and controls](CropBoard.jpg)

![CropDeck — multi-input deck: native auto-growing image inputs with the thumbnail panel and per-layer source assignment](CropDeck.jpg)
=======
## Screenshots

![CropBoard — interactive multi-layer cropper: canvas preview, per-layer frames and controls](CropBoard.jpg)

![CropDeck — multi-input deck: native auto-growing image inputs with the thumbnail panel and per-layer source assignment](CropDeck.jpg)

>>>>>>> Stashed changes
---



## CropBoard

Single-image, multi-layer interactive cropper.

- **Interactive canvas**: axis-aligned crop frames with 8 resize handles; drag inside a frame to move it, drag outside to pan the image under a fixed frame.
- **Per-layer properties** (each of the up-to-16 layers stores its own):
  - continuous rotation −60°…+60° (slider) plus exact 90° steps (`Rotate +90`);
  - aspect-ratio lock — 23 ratios incl. portrait variants (1:1, 4:3, 3:2, 16:9, 16:10, 5:4, 2:1, 19.5:9, 21:9, 32:9, 1.85:1, 2.39:1 …);
  - image pan and zoom (wheel over the canvas zooms around the cursor).
- **Buttons**: `Refresh Image` (re-pull the source), `Reset Layer`, `Add Layer`, layer selector popup, `Delete Layer`.
- The preview shows the rotated image exactly as it will be cropped — what you see is what you get; areas outside the rotated image are black.
- **State persistence**: all geometry lives in a hidden carrier widget (`crop_state_json`) + a backup in node properties, so it survives workflow save/load and reaches the API prompt.

### Outputs
`Layer 1 … Layer 16` (IMAGE). With `fixed_outputs = True` (default) unused slots carry a minimal zero placeholder `[1,1,1,3]`; set it to `False` to output only the layers you created.

## CropDeck

Multi-input sibling of CropBoard — for batch work with many images at once
(e.g. aligning a series of shots and cropping matching frames from each).

- **Native auto-growing inputs**: the `images` group (`image_1 … image_16`) is declared with ComfyUI's V3 node API (`io.Autogrow` — the same mechanism as core `TextEncodeQwenImage21`), so the frontend manages the slot column itself: slots materialize and grow on demand, connections restore reliably, and the layout never needs custom fixing.
- **Thumbnail panel** (between the inputs and the canvas): vertical, scrollable list
  (drag the scrollbar or use the mouse wheel). **Click a thumbnail to assign that image to the ACTIVE layer**; the active assignment is highlighted in yellow.
- Each layer crops from **its own assigned source image** at full resolution; per-layer rotation / AR lock / pan / zoom work exactly like CropBoard. Sources may have different sizes — every frame is clamped into its own image's view space.
- `Refresh Image` re-pulls only the active layer's source.
- Thumbnails resolve from Load-Image-style widgets (works before the first queue run) and from executed-output caches.
- Same state schema as CropBoard plus a per-layer `src` (0-based image number, resolved by slot name — robust against lazy slot materialization); unassigned layers fall back to the first connected input.

## Shared widgets (both nodes)

| Widget | Default | Meaning |
|--------|---------|---------|
| `crop_state_json` | hidden | geometry carrier (do not edit manually) |
| `aspect_ratio` | `Free` | node-level AR fallback for layers without their own lock |
| `batch_mode` | `first` | `first` = crop only frame 0 of a batch, `all` = process the whole batch |
| `interpolation` | `bilinear` | `nearest` / `bilinear` / `bicubic` / `area` (grid_sample) |
| `output_max_side` | `0` | cap the longest crop side in pixels (0 = off) |
| `round_to_multiple` | `0` | round crop size to a multiple of N px (0 = off) |
| `fixed_outputs` | `True` | pad unused output slots with zero placeholders |

## Installation

```bash
cd ComfyUI/custom_nodes
git clone https://github.com/PzVI/ComfyUI-CropLayers
```

Restart ComfyUI. No dependencies beyond stock ComfyUI (torch + torchvision).

**Requirements**: a current ComfyUI — CropDeck declares its input group with the native V3 node API (`io.Autogrow`), which needs a recent frontend. CropBoard (`ImageCropLayers`) works on any version.

## Usage notes

- Rotation convention: positive angle = clockwise on screen; the backend applies exact `rot90` steps first, then the continuous rotation around the view center — identical to the preview math.
- Crops are sampled with `F.grid_sample` at full source resolution; outside-the-image areas are zeros (black).
- Saved workflows reference the class names `ImageCropLayers` / `CropDeck`; renaming the folder does not affect them.
- Workflows saved before the autogrow migration load normally: flat `image_N` links are restored onto the native input group.

## License

- **Code** (`__init__.py`, `image_crop_layers.js`) — [MIT](LICENSE): free to use, modify and distribute; the copyright notice must be preserved.
- **Screenshots & images** (`CropBoard.jpg`, `CropDeck.jpg`) — [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/): **non-commercial use only**, with attribution (credit «PzVI / ComfyUI-CropLayers» with a link to this repository). Commercial use of the images requires separate permission from the author.
