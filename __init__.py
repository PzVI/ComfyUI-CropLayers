# CropBoard — ComfyUI custom node (backend) v2
# Display name "CropBoard", class kept as ImageCropLayers for workflow compatibility.
# Category: image/crop/layers | Target: ComfyUI 0.47.x, Python >= 3.10
#
# v3 design: rotation (continuous angle + 90-deg steps) and aspect-ratio lock are
# PER-LAYER properties (state schema v3); every crop frame is AXIS-ALIGNED on its
# own rotated view. Crop = axis-aligned box taken from the layer's rotated view;
# areas outside the rotated image are black. v2 saves (global img rotation + node
# aspect_ratio widget) keep working as fallbacks for layers without own values.
import json
import math

import torch
import torch.nn.functional as F

from comfy_api.latest import io

MAX_LAYERS = 16

# ratio name -> w/h value (None = free)
ASPECT_RATIOS = {
    "Free": None, "1:1": 1.0, "4:3": 4.0 / 3.0, "3:2": 3.0 / 2.0,
    "16:9": 16.0 / 9.0, "9:16": 9.0 / 16.0, "3:4": 3.0 / 4.0,
    "2:3": 2.0 / 3.0, "21:9": 21.0 / 9.0, "5:4": 5.0 / 4.0,
    # v4: extended set (portrait variant follows its landscape twin)
    "16:10": 16.0 / 10.0, "10:16": 10.0 / 16.0, "4:5": 4.0 / 5.0,
    "2:1": 2.0, "1:2": 0.5, "19.5:9": 19.5 / 9.0, "9:19.5": 9.0 / 19.5,
    "9:21": 9.0 / 21.0, "32:9": 32.0 / 9.0, "9:32": 9.0 / 32.0,
    "1.85:1": 1.85, "1:1.85": 1.0 / 1.85, "2.39:1": 2.39, "1:2.39": 1.0 / 2.39,
}
INTERPOLATIONS = ("nearest", "bilinear", "bicubic", "area")
BATCH_MODES = ("first", "all")

# Compact state schema v3 (JS writes short keys):
#   {"v":3,"active":0,"img":{"a":..,"r":..},     <- mirror of active layer (legacy)
#    "layers":[{"n":name,"x":..,"y":..,"w":..,"h":..,"a":angle_deg,"r":rot_0..3,"ar":"16:9","px":..,"py":..}]}
# Boxes are axis-aligned pixels of the VIEW image (source after r CW 90-deg
# rotations; odd r swaps W/H). Rotation applied by the backend: exact rot90 for
# r steps, then continuous `a` degrees CW around the view center (same convention
# as the JS preview: positive angle = clockwise on screen).

def _ratio_value(name):
    return ASPECT_RATIOS.get(str(name), None)

def _f(v, default=0.0):
    try:
        return float(v)
    except (TypeError, ValueError):
        return float(default)

def _cl(v, a, b):
    return a if v < a else (b if v > b else v)

def to_rgb(image):
    """Normalize an IMAGE tensor to float [B,H,W,C(>=1)] contiguous."""
    t = image
    if not torch.is_tensor(t):
        raise ValueError("image: expected a torch tensor, got %s." % type(t).__name__)
    if t.dim() == 3:                      # [H,W,C] -> [1,H,W,C]
        t = t.unsqueeze(0)
    if t.dim() != 4:
        raise ValueError("image: expected [B,H,W,C], got shape %s." % (tuple(t.shape),))
    if t.shape[-1] == 4:                  # RGBA -> RGB
        t = t[..., :3]
    if not t.is_contiguous():
        t = t.contiguous()
    return t.float()

def view_dims(w, h, r):
    """View dimensions after r CW 90-deg rotations of a w x h source."""
    return (int(h), int(w)) if (int(r) % 4) % 2 else (int(w), int(h))

def parse_state(raw, img_w, img_h):
    """Parse crop_state_json -> (layers, active, img_a, img_r).
    Accepts v3 schema (per-layer a/r/ar), v2 (global img rotation + node widget
    as fallbacks) and legacy v1. Boxes are clamped into each layer's own view."""
    raw = (raw or "").strip()
    if not raw:
        return [], 0, 0.0, 0              # empty state -> backend full-frame fallback
    try:
        data = json.loads(raw)
    except Exception as e:
        raise ValueError("crop_state_json: invalid JSON (%s). Expected an object with a 'layers' array." % e)
    if isinstance(data, list):
        data = {"layers": data}
    if not isinstance(data, dict):
        raise ValueError("crop_state_json: expected a JSON object, got %s." % type(data).__name__)
    layers_raw = data.get("layers")
    if layers_raw is None:
        layers_raw = []
    if not isinstance(layers_raw, list):
        raise ValueError("crop_state_json: missing 'layers' array.")
    if len(layers_raw) > MAX_LAYERS:
        raise ValueError("crop_state_json: %d layers exceed MAX_LAYERS=%d." % (len(layers_raw), MAX_LAYERS))

    img = data.get("img")
    img = img if isinstance(img, dict) else {}
    img_a = _f(img.get("a", 0.0), 0.0)
    img_r = int(_f(img.get("r", 0), 0)) % 4
    if not img and layers_raw and isinstance(layers_raw[0], dict):
        # v1 migration: global rotation taken from the first layer's values
        img_a = _f(layers_raw[0].get("a", 0.0), 0.0)
        img_r = int(_f(layers_raw[0].get("r", 0), 0)) % 4

    layers = []
    for i, lr in enumerate(layers_raw):
        if not isinstance(lr, dict):
            raise ValueError("crop_state_json: layer #%d is not an object." % (i + 1))
        # v3: per-layer rotation/AR; fall back to the global values (v2 saves)
        own = "a" in lr or "r" in lr
        la = _f(lr.get("a", img_a), 0.0)
        lrr = int(_f(lr.get("r", img_r), 0)) % 4
        vw, vh = view_dims(img_w, img_h, lrr)
        w = _cl(_f(lr.get("w", vw), float(vw)), 1.0, float(vw))
        h = _cl(_f(lr.get("h", vh), float(vh)), 1.0, float(vh))
        x = _cl(_f(lr.get("x", 0.0), 0.0), 0.0, float(vw) - w)
        y = _cl(_f(lr.get("y", 0.0), 0.0), 0.0, float(vh) - h)
        name = str(lr.get("n", lr.get("name", "Layer %d" % (i + 1))))[:32]
        d = {"name": name, "x": x, "y": y, "w": w, "h": h}
        d["px"] = _f(lr.get("px", 0.0), 0.0)      # image pan inside the view (v4)
        d["py"] = _f(lr.get("py", 0.0), 0.0)
        d["z"] = _cl(_f(lr.get("z", 1.0), 1.0), 0.02, 25.0)   # per-layer image zoom (v5)
        d["src"] = int(_f(lr.get("src", -1), -1))     # CropDeck: 0-based input index; -1 = unassigned
        if own:
            d["a"] = la
            d["r"] = lrr
        if "ar" in lr and str(lr.get("ar")) in ASPECT_RATIOS:
            d["ar"] = str(lr["ar"])
        layers.append(d)
    active = int(_f(data.get("active", 0), 0))
    if active < 0 or active >= len(layers):
        active = 0
    return layers, active, img_a, img_r

def _resolve_size(x, y, w, h, vw, vh, ratio_name, max_side, round_m):
    """Apply aspect-ratio lock / max-side cap / rounding to a box; keep its
    center, clamp into the view. Returns (x, y, w, h) floats."""
    rv = _ratio_value(ratio_name)
    w = max(1.0, float(w)); h = max(1.0, float(h))
    cx = float(x) + w / 2.0; cy = float(y) + h / 2.0
    if rv:
        if w / h < rv:
            w = h * rv
        else:
            h = w / rv
    if max_side and int(max_side) > 0:
        m = max(w, h)
        if m > float(max_side):
            s = float(max_side) / m
            w *= s; h *= s
    if round_m and int(round_m) > 0:
        m = float(int(round_m))
        w = max(m, round(w / m) * m)
        h = max(m, round(h / m) * m)
    w = min(w, float(vw)); h = min(h, float(vh))
    x = _cl(cx - w / 2.0, 0.0, float(vw) - w)
    y = _cl(cy - h / 2.0, 0.0, float(vh) - h)
    return x, y, w, h

def crop_layer_tensor(t, layer, img_a, img_r, node_ratio_name="Free",
                      interpolation="bilinear", max_side=0, round_m=0):
    """Crop one axis-aligned box from the rotated view of source tensor t.
    Rotation convention (verified numerically): positive angles = clockwise on
    screen; r steps use exact torch.rot90(-k), then a continuous CW rotation by
    `img_a` degrees around the VIEW center; sampling outside -> zeros (black).
    Returns [B, h_out, w_out, C] float."""
    t = to_rgb(t).permute(0, 3, 1, 2)               # [B,C,H,W]
    # v3: per-layer rotation/AR override the global fallbacks (v2 saves)
    la = _f(layer.get("a", img_a), 0.0)
    k = int(_f(layer.get("r", img_r), 0)) % 4
    ratio_name = layer.get("ar", node_ratio_name)
    if k:
        t = torch.rot90(t, -k, dims=[2, 3])         # exact CW 90-deg steps
    B, C, Hh, Ww = t.shape
    x, y, w, h = _resolve_size(layer.get("x", 0), layer.get("y", 0),
                               layer.get("w", Ww), layer.get("h", Hh),
                               Ww, Hh, ratio_name, max_side, round_m)
    w_i = int(round(w)); h_i = int(round(h))
    dev = t.device
    lx = torch.arange(w_i, dtype=torch.float32, device=dev) + 0.5 - w_i / 2.0
    ly = torch.arange(h_i, dtype=torch.float32, device=dev) + 0.5 - h_i / 2.0
    gy, gx = torch.meshgrid(ly, lx, indexing="ij")           # [h,w] offsets from box center
    px = _f(layer.get("px", 0.0), 0.0); py = _f(layer.get("py", 0.0), 0.0)   # image pan (view px)
    bcx = x + w / 2.0 - px; bcy = y + h / 2.0 - py           # box center minus image pan
    th = math.radians(float(la)); c, s = math.cos(th), math.sin(th)
    cxI, cyI = Ww / 2.0, Hh / 2.0                            # rotation center = view center
    z = max(_f(layer.get("z", 1.0), 1.0), 1e-3)              # per-layer image zoom (v5)
    dx = ((bcx + gx) - cxI) / z; dy = ((bcy + gy) - cyI) / z # zoom around the view center
    sx = cxI + c * dx + s * dy                               # inverse CW rotation -> source coords
    sy = cyI - s * dx + c * dy
    u = sx * (2.0 / Ww) - 1.0
    v = sy * (2.0 / Hh) - 1.0
    grid = torch.stack((u, v), dim=-1)                       # [h,w,2]
    grid = grid.unsqueeze(0).expand(B, -1, -1, -1)
    out = F.grid_sample(t, grid, mode=interpolation, padding_mode="zeros", align_corners=False)
    return out.permute(0, 2, 3, 1).contiguous()              # [B,h,w,C]

class ImageCropLayers:
    """Interactive multi-layer crop with AXIS-ALIGNED frames. The image itself is
    rotated (slider + Rotate+90) for alignment; state lives in `crop_state_json`
    (compact JSON committed by the UI on mouse-up) so it survives workflow
    save/load and reaches the API prompt; the real crop runs here on FULL-RES."""

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "image": ("IMAGE",),
                "crop_state_json": ("STRING", {"default": "", "multiline": True}),
                "aspect_ratio": (list(ASPECT_RATIOS.keys()), {"default": "Free"}),
            },
            "optional": {
                "batch_mode": (list(BATCH_MODES), {"default": "first"}),
                "interpolation": (list(INTERPOLATIONS), {"default": "bilinear"}),
                "output_max_side": ("INT", {"default": 0, "min": 0, "max": 65536}),
                "round_to_multiple": ("INT", {"default": 0, "min": 0, "max": 4096}),
                "fixed_outputs": ("BOOLEAN", {"default": True}),
            },
        }

    RETURN_NAMES = tuple("Layer %d" % i for i in range(1, MAX_LAYERS + 1))
    RETURN_TYPES = ("IMAGE",) * MAX_LAYERS
    FUNCTION = "execute"
    CATEGORY = "image/crop/layers"
    DESCRIPTION = "Interactive multi-layer crop; axis-aligned frames over a rotatable image preview; black padding outside the image."

    @classmethod
    def IS_CHANGED(cls, image, crop_state_json, aspect_ratio="Free", batch_mode="first",
                   interpolation="bilinear", output_max_side=0, round_to_multiple=0, fixed_outputs=True):
        # geometry changes are committed into crop_state_json -> cache resets with it
        return "%s|%s|%s|%s|%s|%s|%s" % (id(image), crop_state_json, aspect_ratio, batch_mode,
                                      interpolation, (output_max_side, round_to_multiple), fixed_outputs)

    def execute(self, image, crop_state_json, aspect_ratio="Free", batch_mode="first",
                interpolation="bilinear", output_max_side=0, round_to_multiple=0, fixed_outputs=True):
        if image is None or (hasattr(image, "shape") and image.shape[0] == 0):
            raise ValueError("image: input is empty — connect an image source to the 'image' input.")
        if batch_mode not in BATCH_MODES:
            raise ValueError("batch_mode: expected one of %s." % (BATCH_MODES,))
        if interpolation not in INTERPOLATIONS:
            raise ValueError("interpolation: expected one of %s." % (INTERPOLATIONS,))

        img = to_rgb(image)
        if batch_mode == "first":
            img = img[:1]
        B, H, W, _ = img.shape

        layers, _active, img_a, img_r = parse_state(crop_state_json, W, H)
        results = []
        if not layers:
            # empty/never-committed state: friendly fallback = one full-frame crop
            layers = [{"name": "full", "x": 0.0, "y": 0.0, "w": float(W), "h": float(H)}]

        for lr in layers:
            if lr["w"] <= 0 or lr["h"] <= 0:
                raise ValueError("crop layer '%s': zero/negative geometry (%gx%g)." % (lr["name"], lr["w"], lr["h"]))
            results.append(crop_layer_tensor(img, lr, img_a, img_r, node_ratio_name=aspect_ratio,
                                             interpolation=interpolation,
                                             max_side=int(output_max_side), round_m=int(round_to_multiple)))

        if not fixed_outputs:
            return tuple(results)

        # fixed-maximum outputs: unused slots get a MINIMAL zero placeholder [1,1,1,3]
        while len(results) < MAX_LAYERS:
            results.append(torch.zeros(1, 1, 1, 3, device=img.device, dtype=torch.float32))
        return tuple(results[:MAX_LAYERS])

class CropDeck(io.ComfyNode):
    """Multi-input sibling of ImageCropLayers: 16 optional image inputs declared via the
    native io.Autogrow group (same mechanism as core TextEncodeQwenImage21) so the
    frontend manages the image_1..image_16 slot column itself; every crop layer draws
    its source from ONE input (assigned in the UI by clicking a thumbnail).
    Geometry/rotation/AR/pan/zoom state uses the same schema as ImageCropLayers plus
    a per-layer "src" (0-based input index). Each layer is cropped from its own image
    at full resolution; boxes are clamped into each source's own view space."""

    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="CropDeck",
            display_name="CropDeck",
            category="image/crop/layers",
            inputs=[
                io.String.Input("crop_state_json", default="", multiline=True),
                io.Combo.Input("aspect_ratio", options=list(ASPECT_RATIOS.keys()), default="Free"),
                io.Autogrow.Input(
                    "images",
                    template=io.Autogrow.TemplateNames(
                        io.Image.Input("image"),
                        names=["image_%d" % i for i in range(1, MAX_LAYERS + 1)],
                        min=0,
                    ),
                    optional=True,
                    tooltip="Reference images; each crop layer draws from one input (assigned by clicking a thumbnail).",
                ),
                io.Combo.Input("batch_mode", options=list(BATCH_MODES), default="first", optional=True),
                io.Combo.Input("interpolation", options=list(INTERPOLATIONS), default="bilinear", optional=True),
                io.Int.Input("output_max_side", default=0, min=0, max=65536, optional=True),
                io.Int.Input("round_to_multiple", default=0, min=0, max=4096, optional=True),
                io.Boolean.Input("fixed_outputs", default=True, optional=True),
            ],
            outputs=[io.Image.Output(display_name="Layer %d" % i) for i in range(1, MAX_LAYERS + 1)],
        )

    @classmethod
    def fingerprint_inputs(cls, crop_state_json="", aspect_ratio="Free", batch_mode="first",
                           interpolation="bilinear", output_max_side=0, round_to_multiple=0,
                           fixed_outputs=True, images=None):
        ids = "|".join("%s:%d" % (k, id(v)) for k, v in sorted((images or {}).items()) if v is not None)
        return "%s|%s|%s|%s|%s|%s|%s" % (crop_state_json, aspect_ratio, batch_mode,
                                      interpolation, (output_max_side, round_to_multiple), fixed_outputs, ids)

    @classmethod
    def execute(cls, crop_state_json="", aspect_ratio="Free", batch_mode="first",
                interpolation="bilinear", output_max_side=0, round_to_multiple=0, fixed_outputs=True, images=None):
        if batch_mode not in BATCH_MODES:
            raise ValueError("batch_mode: expected one of %s." % (BATCH_MODES,))
        if interpolation not in INTERPOLATIONS:
            raise ValueError("interpolation: expected one of %s." % (INTERPOLATIONS,))

        imgs = []
        for i in range(1, MAX_LAYERS + 1):
            t = (images or {}).get("image_%d" % i)
            if t is None or (hasattr(t, "shape") and t.shape[0] == 0):
                imgs.append(None)
            else:
                imgs.append(to_rgb(t))
        connected = [i for i, t in enumerate(imgs) if t is not None]
        if not connected:
            raise ValueError("CropDeck: no input image — connect at least one 'image_N' input.")

        # layer count comes from the state parsed against the first image; each layer
        # is then re-parsed in ITS OWN source's view space (source sizes may differ)
        t0 = imgs[connected[0]]
        _, H0, W0, _ = t0.shape
        layers0, _a0, _r0 = parse_state(crop_state_json, W0, H0)[0], 0.0, 0
        if not layers0:
            layers0 = [{"name": "full"}]

        results = []
        for k in range(min(len(layers0), MAX_LAYERS)):
            src = int(layers0[k].get("src", -1))
            if src < 0:
                src = connected[0]          # unassigned -> first connected input
            elif src >= len(imgs) or imgs[src] is None:
                raise ValueError("CropDeck: layer %d references image_%d which is not connected."
                                 % (k + 1, src + 1))
            img = imgs[src]
            Bk, Hk, Wk, _ = img.shape
            layers_k, _active2, img_a, img_r = parse_state(crop_state_json, Wk, Hk)
            if not layers_k:
                layers_k = [{"name": "full", "x": 0.0, "y": 0.0, "w": float(Wk), "h": float(Hk)}]
            lr = layers_k[k] if k < len(layers_k) else layers_k[-1]
            if lr["w"] <= 0 or lr["h"] <= 0:
                raise ValueError("crop layer '%s': zero/negative geometry (%gx%g)." % (lr["name"], lr["w"], lr["h"]))
            use = img[:1] if batch_mode == "first" else img
            results.append(crop_layer_tensor(use, lr, img_a, img_r, node_ratio_name=aspect_ratio,
                                             interpolation=interpolation,
                                             max_side=int(output_max_side), round_m=int(round_to_multiple)))

        if not fixed_outputs:
            return tuple(results)

        # fixed-maximum outputs: unused slots get a MINIMAL zero placeholder [1,1,1,3]
        dev = t0.device
        while len(results) < MAX_LAYERS:
            results.append(torch.zeros(1, 1, 1, 3, device=dev, dtype=torch.float32))
        return tuple(results[:MAX_LAYERS])

# ---------------------------------------------------------------- registration
NODE_CLASS_MAPPINGS = {"ImageCropLayers": ImageCropLayers, "CropDeck": CropDeck}
# display names: the class stays ImageCropLayers so saved workflows keep loading
NODE_DISPLAY_NAME_MAPPINGS = {"ImageCropLayers": "CropBoard", "CropDeck": "CropDeck"}
WEB_DIRECTORY = "."
