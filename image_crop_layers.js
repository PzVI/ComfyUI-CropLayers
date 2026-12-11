/**
 * CropBoard (+ CropDeck) — interactive multi-layer crop UI for ComfyUI 0.47.x  (v2)
 * Display names: CropBoard / CropDeck; class kept as ImageCropLayers | Category: image/crop/layers
 *
 * v2 (simplified interaction model):
 *  - The IMAGE is rotated inside the canvas for alignment (angle slider + Rotate+90,
 *    global for all layers). Every crop frame is AXIS-ALIGNED: it only moves/scales.
 *  - State lives in the hidden carrier widget `crop_state_json` (compact JSON v2)
 *    + backup in node.properties; committed ONLY on mouse-up / control finalization.
 *  - Drag math is DELTA-BASED: mousedown records clientX/Y + the fit scale used for
 *    drawing; mousemove converts screen deltas via live ds.scale — no absolute
 *    coordinate-space mixing (this was the "frame sticks to cursor / flies away" bug).
 *  - Preview URLs are resolved from: executed-event cache (module-level imgCache),
 *    source-node widgets (Load Image filename -> /view), imgs/images outputs.
 *    The old build kept imgCache inside setup() scope -> previews never loaded.
 *  - v3: litegraph (frontend 1.59.x) binds POINTER events only and calls
 *    preventDefault() on pointerdown/pointerup, which suppresses the compatibility
 *    mouseup in Chrome -> the old window "mouseup" listener never fired and drags
 *    stuck to the cursor. beginDrag now listens to pointermove/pointerup/pointercancel
 *    (plus legacy mouse events), ends on ev.buttons==0 as a final safety net, uses
 *    the node.onMouseUp hook, and a module-level single-active-drag guard prevents
 *    listener stacking. A right gutter reserves space for the 16 output-slot labels
 *    so they no longer overlap the canvas.
 *  - v4: slider drag is anchored at the grab angle and jumps to the click point
 *    (the old code re-added the FULL grab delta to the LIVE angle on every event
 *    -> runaway acceleration into the extremes); "Reset Layer" button (frame + image
 *    rotation) added at the
 *    node bottom; popups open upward when there is no room below and use compact
 *    rows so all 10 AR ratios / 16 layers are visible.
 *  - v5: rotation (angle + rot90) and AR mode became PER-LAYER properties; the
 *    preview shows the ACTIVE layer's rotation; "Reset Layer" resets only the
 *    active layer (frame, tilt, AR). State schema v3; v2 saves migrate on load.
 */
import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";

const NODE_NAME = "ImageCropLayers";
const PAD = 6, BTN_H = 24, CANVAS_H = 230, MIN_W = 460, MAX_LAYERS = 16;
const GUTTER = 80;    // right strip reserved for output-slot labels (Layer N)
const DECK_NAME = "CropDeck";
const GAP = 12, DECK_THUMB_X = 84, THUMB_W = 180, ROW_H = 74, DECK_MIN_W = 700;   // CropDeck: uniform column gap / thumbnail block x & width / row height / min node width
const AR_COLS = 6, AR_BH = 18, AR_GAP = 4;   // AR ratio button grid (columns of stacked pairs)
const AR_GROUPS = [   // columns of [landscape, portrait] pairs; 1:1 sits under Free
    [["Free", "1:1"], ["4:3", "3:4"], ["3:2", "2:3"], ["16:9", "9:16"], ["16:10", "10:16"], ["5:4", "4:5"]],
    [["2:1", "1:2"], ["19.5:9", "9:19.5"], ["21:9", "9:21"], ["32:9", "9:32"], ["1.85:1", "1:1.85"], ["2.39:1", "1:2.39"]],
];

// ---- module-level caches (shared by every node instance) ----
const imgCache = new Map();     // source node id -> /view URL (filled by "executed")
const imgElCache = new Map();   // url -> loaded HTMLImageElement
const imgPending = new Set();   // urls currently loading
const cropNodes = [];           // live ImageCropLayers nodes (max 64)
let rafPending = null;

function titleH() { try { return LiteGraph.NODE_TITLE_HEIGHT || 30; } catch (_) { return 30; } }
function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }
function r2(v) { return Math.round(v * 100) / 100; }
function st(node) { return node.crop.state; }
function activeLayer(node) {
    const s = st(node);
    if (!s.layers.length) return null;
    return s.layers[clamp(s.active | 0, 0, s.layers.length - 1)];
}
function viewDimsOf(el, r) {
    if (!el || !el.naturalWidth) return null;
    const rr = ((Number(r) | 0) & 3);
    return (rr % 2) ? { w: el.naturalHeight, h: el.naturalWidth }   // odd r swaps W/H
                    : { w: el.naturalWidth,  h: el.naturalHeight };
}
function viewDims(node) {
    const c = node.crop;
    const el = c && c.preview && c.preview.el;
    if (!el || !el.naturalWidth) return null;
    const act = activeLayer(node);            // rotation is per-layer now (v5)
    return viewDimsOf(el, act ? act.r : 0);
}

// ---------------------------------------------------------------- state (de)serialization
function serializeState(node) {
    const s = st(node);
    const act = activeLayer(node);
    return JSON.stringify({
        v: 3, active: s.active | 0,
        img: { a: r2(act ? (Number(act.a) || 0) : 0), r: (act ? Number(act.r) || 0 : 0) | 0 },  // mirror of active layer (legacy readers)
        layers: s.layers.map((L) => ({ n: L.n, x: r2(L.x), y: r2(L.y), w: r2(L.w), h: r2(L.h),
                                       a: r2(Number(L.a) || 0), r: (Number(L.r) | 0), ar: String(L.ar || "Free"),
                                       px: r2(Number(L.px) || 0), py: r2(Number(L.py) || 0),
                                   z: r2(Number(L.z) || 1),
                                   src: (L.src === undefined || L.src === null) ? -1 : (Number(L.src) | 0) })),
    });
}

function commitState(node) {
    const c = node.crop;
    if (!c) return;
    const json = serializeState(node);
    c.json = json;
    try { if (c.wState) c.wState.value = json; } catch (_) {}
    try {
        node.properties = node.properties || {};
        node.properties.image_crop_layers_state = json;   // backup channel
    } catch (_) {}
    requestRedraw(node, true);
}

function ensureLoaded(node) {
    const c = node.crop;
    if (!c || c.loaded) return;
    c.loaded = true;
    let raw = "";
    try { raw = c.wState ? String(c.wState.value || "") : ""; } catch (_) {}
    if (!raw) { try { raw = String((node.properties || {}).image_crop_layers_state || ""); } catch (_) {} }
    let d = null;
    if (raw) { try { d = JSON.parse(raw); } catch (_) { d = null; } }
    const s = { v: 3, active: 0, layers: [] };
    if (d && Array.isArray(d.layers)) {
        // legacy global rotation (v1/v2 saves) — fallback for layers lacking their own
        let ga = 0, gr = 0;
        if (d.img && typeof d.img === "object") {
            ga = Number(d.img.a) || 0;
            gr = (Number(d.img.r) || 0);
        } else if (d.layers.length && d.layers[0] && typeof d.layers[0] === "object") {
            ga = Number(d.layers[0].a) || 0;   // v1: values lived on layer[0] only
            gr = (Number(d.layers[0].r) || 0);
        }
        s.active = clamp(Number(d.active) || 0, 0, Math.max(0, d.layers.length - 1));
        s.layers = d.layers.slice(0, MAX_LAYERS).map((L, i) => {
            const hasOwn = L && typeof L === "object" && (L.a !== undefined || L.r !== undefined);
            let a = hasOwn ? Number(L.a) || 0 : ga;
            let r = hasOwn ? Number(L.r) || 0 : gr;
            let ar = String((L && L.ar) || "Free");
            if (ar !== "Free" && ratioVal(ar) === null) ar = "Free";
            return {
                n: String((L && (L.n || L.name)) || ("Layer " + (i + 1))).slice(0, 32),
                x: Number(L && L.x) || 0, y: Number(L && L.y) || 0,
                w: Number(L && L.w) || 0, h: Number(L && L.h) || 0,
                a: clamp(a, -60, 60), r: (((r | 0) % 4) + 4) % 4, ar,
                px: Number(L && L.px) || 0, py: Number(L && L.py) || 0,
                z: clamp(Number(L && L.z) || 1, 0.02, 25),
                src: (L && L.src !== undefined && L.src !== null) ? clamp(Number(L.src) | 0, -1, MAX_LAYERS - 1) : -1,
            };
        });
    }
    c.state = s;
}

// ---------------------------------------------------------------- image source resolution
function sourceNodeForInput(node, idx) {
    try {
        if (!(node.inputs && node.inputs[idx]) || !node.graph) return null;
        const g = node.graph;
        let link = null;
        // new frontend API returns the link OBJECT (has origin_id); no deprecation noise
        try { if (node.getInputLink) link = node.getInputLink(idx) || null; } catch (_) {}
        if (!link) {
            // legacy frontends: slot.link id + graph-level maps
            const inp = node.inputs[idx];
            let lid = null;
            try { lid = inp.link; } catch (_) {}
            if (lid == null) return null;
            try { if (g.getLink) link = g.getLink(lid); } catch (_) {}
            if (!link && g._links) link = g._links[lid];
            if (!link && g.links) link = g.links[lid];
        }
        if (!link) return null;
        const oid = link.origin_id != null ? link.origin_id : (link.originId != null ? link.originId : null);
        return oid != null ? g.getNodeById(oid) : null;
    } catch (_) { return null; }
}
function findImageSourceNode(node) {
    // deck nodes under native autogrow: index 0 is the "images" anchor, not an image
    try { if (node.crop && node.crop.deck) { for (const sl of deckImageSlots(node)) { if (slotIsConnected(node, sl.i)) return sourceNodeForInput(node, sl.i); } return null; } } catch (_) {}
    return sourceNodeForInput(node, 0);
}
function deckInputUrl(node, i) { try { return nodeImageUrl(sourceNodeForInput(node, i | 0)); } catch (_) { return null; } }

const srcGen = new Map();   // source node id -> cache-bust generation (bumped by Refresh Image)
function withGen(url, src) {
    try {
        if (typeof url !== "string" || url.charAt(0) !== "/") return url;   // server URLs only (skip blob:/data:)
        const g = srcGen.get(String(src.id)) || 0;
        if (!g || url.indexOf("_g=") >= 0) return url;
        return url + (url.indexOf("?") >= 0 ? "&" : "?") + "_g=" + g;
    } catch (_) { return url; }
}
function nodeImageUrl(src) {
    if (!src) return null;
    try { const u = imgCache.get(String(src.id)); if (u) return withGen(u, src); } catch (_) {}
    // Load Image & friends: a widget holding a filename -> /view URL (works pre-queue)
    try {
        for (const w of (src.widgets || [])) {
            const v = w && w.value;
            if (typeof v === "string" && /\.(png|jpe?g|webp|bmp|gif|tiff?|avif)$/i.test(v.trim()))
                return withGen("/view?filename=" + encodeURIComponent(v.trim()) + "&subfolder=&type=input", src);
        }
    } catch (_) {}
    try { const im = src.imgs && src.imgs[0]; if (im) { if (typeof im === "string") return withGen(im, src); if (im.src) return withGen(im.src, src); } } catch (_) {}
    try { const im = src.images && src.images[0]; if (im) { if (typeof im === "string") return withGen(im, src); if (im.src) return withGen(im.src, src); } } catch (_) {}
    return null;
}

function loadImg(url) {
    if (imgElCache.has(url) || imgPending.has(url)) return;
    imgPending.add(url);
    const im = new Image();
    im.onload = () => {
        imgPending.delete(url);
        if (!im.naturalWidth) return;
        imgElCache.set(url, im);
        for (const n of cropNodes.slice()) {
            try { if (n.graph) refreshAnyPreview(n, true); } catch (_) {}
        }
    };
    im.onerror = () => { imgPending.delete(url); console.warn("[ImageCropLayers] image load failed:", url); };
    im.src = url;
}
function bumpAndReload(src) {
    try { imgCache.delete(String(src.id)); } catch (_) {}   // forget URL cached by "executed"
    const key = String(src.id);
    srcGen.set(key, (srcGen.get(key) || 0) + 1);
    const url = nodeImageUrl(src);           // resolves with the NEW cache-bust generation
    if (!url) return null;
    loadImg(url);                            // onload -> refreshAnyPreview(force) for every crop node
    return url;
}
function refreshImageNode(node) {
    const src = findImageSourceNode(node);
    if (!src) return flashHint(node, "No image source node");
    if (!bumpAndReload(src)) flashHint(node, "No image in source node");
}
// CropDeck: Refresh Image re-pulls ONLY the active layer's assigned source
function refreshDeckImage(node) {
    const act = activeLayer(node);
    const srcIdx = (act && Number(act.src) >= 0) ? (act.src | 0) : -1;
    if (srcIdx < 0) return flashHint(node, "Assign an image first — click a thumbnail");
    const src = sourceNodeForInput(node, srcIdx);
    if (!src) return flashHint(node, "No source node for image " + (srcIdx + 1));
    if (!bumpAndReload(src)) flashHint(node, "No image in source node");
}
function pickAR(node, name) {
    const act = activeLayer(node);
    if (!act) return;
    act.ar = String(name);
    const rv = ratioVal(String(name));
    if (rv) { const vd = viewDims(node); if (vd) fitBoxToRatio(act, rv, vd); }
    try { if (node.crop && node.crop.wRatio) node.crop.wRatio.value = act.ar; } catch (_) {}
    commitState(node);
}

function refreshPreview(node, force) {
    const c = node.crop;
    if (!c) return;
    const src = findImageSourceNode(node);
    const url = nodeImageUrl(src);
    if (url) {
        const el = imgElCache.get(url);
        if (el && el.naturalWidth > 0) {
            c.preview = { url, el };
            clampAllBoxes(node);
            if (!c.state.layers.length) addDefaultLayer(node);
            rebuildView(node, force);
            requestRedraw(node, true);
            return;
        }
        loadImg(url);                    // onload will refreshPreview again
    }
    if (!url || !imgPending.has(url)) { c.preview = null; c.viewCv = null; c.viewKey = ""; }
    requestRedraw(node, true);
}

// ---------------------------------------------------------------- layer ops
function clampBox(L, vd) {
    L.w = clamp(L.w, 1, vd.w); L.h = clamp(L.h, 1, vd.h);
    L.x = clamp(L.x, 0, vd.w - L.w); L.y = clamp(L.y, 0, vd.h - L.h);
}
function clampAllBoxes(node) {
    const c = node.crop;
    const el = c && c.preview && c.preview.el;
    if (!el || !el.naturalWidth) return;
    if (c.deck) {
        // layers may use DIFFERENT source images: only the active layer's box lives
        // in the current preview's view space — clamping others would corrupt their geometry
        const act = activeLayer(node);
        if (act) { const vd = viewDimsOf(el, act.r); if (vd) clampBox(act, vd); }
        return;
    }
    for (const L of st(node).layers) {
        const vd = viewDimsOf(el, L.r);      // each layer clamps in ITS OWN view space
        if (vd) clampBox(L, vd);
    }
}
function fitBoxToRatio(L, rv, vd) {
    // shrink-to-fit: keep the center, reduce one dimension so w/h === rv exactly
    let w = L.w, h = L.h;
    if (w / h < rv) h = w / rv;      // target wider than current -> reduce height
    else w = h * rv;                 // target narrower -> reduce width
    w = Math.max(1, Math.min(w, vd.w)); h = Math.max(1, Math.min(h, vd.h));
    const cx = L.x + L.w / 2, cy = L.y + L.h / 2;
    L.w = w; L.h = h;
    L.x = clamp(cx - w / 2, 0, vd.w - w);
    L.y = clamp(cy - h / 2, 0, vd.h - h);
}
function addDefaultLayer(node, srcIdx) {
    const vd = viewDims(node);
    if (!vd) return;
    const s = st(node);
    s.layers.push({ n: "Layer " + (s.layers.length + 1), x: 0, y: 0, w: vd.w, h: vd.h, a: 0, r: 0, ar: "Free", px: 0, py: 0, z: 1, src: (srcIdx == null ? -1 : srcIdx | 0) });
    s.active = s.layers.length - 1;
    commitState(node);
}
function addLayer(node) {
    const c = node.crop, s = st(node);
    if (s.layers.length >= MAX_LAYERS) return flashHint(node, "Max " + MAX_LAYERS + " layers");
    const vd = viewDims(node);
    if (!vd) return flashHint(node, c && c.deck ? "Assign an image first — click a thumbnail" : "No image loaded yet");
    const w = vd.w * 0.6, h = vd.h * 0.6;
    s.layers.push({ n: "Layer " + (s.layers.length + 1), x: (vd.w - w) / 2, y: (vd.h - h) / 2, w, h, a: 0, r: 0, ar: "Free", px: 0, py: 0, z: 1,
                    src: (c && c.deck) ? firstConnectedInput(node) : -1 });
    s.active = s.layers.length - 1;
    syncOutputSlots(node);   // reveal the new "Layer N" output slot
    if (c && c.deck) syncDeckInputs(node);
    rebuildView(node, false);
    commitState(node);
}
function deleteLayer(node) {
    const s = st(node);
    if (s.layers.length <= 1) return flashHint(node, "At least one layer");
    const idx = clamp(s.active | 0, 0, s.layers.length - 1);
    s.layers.splice(idx, 1);
    s.active = clamp(s.active, 0, s.layers.length - 1);
    try { if (node.outputs && node.outputs.length > idx) node.removeOutput(idx); } catch (_) {}   // drop the matching slot; its links detach
    commitState(node);
    // CropDeck: the new active layer may use a DIFFERENT source image -> re-resolve the preview
    if (node.crop && node.crop.deck) deckRefreshPreview(node, true); else rebuildView(node, false);
}
function rotatePlus90(node) {
    const act = activeLayer(node);
    if (!act) return flashHint(node, "No layer");
    act.r = ((((act.r | 0) + 1) % 4) + 4) % 4;
    clampAllBoxes(node);
    rebuildView(node, true);
    commitState(node);
}
function resetLayer(node) {
    const act = activeLayer(node);
    if (!act) return flashHint(node, "No layer");
    const vd = viewDims(node);
    if (!vd) return flashHint(node, "No image loaded yet");
    act.x = 0; act.y = 0; act.w = vd.w; act.h = vd.h;   // full-frame reset
    act.a = 0; act.r = 0; act.ar = "Free"; act.px = 0; act.py = 0; act.z = 1;   // ACTIVE layer only — others untouched
    rebuildView(node, true);
    commitState(node);
    requestRedraw(node, true);
}

// ---------------------------------------------------------------- rotated view canvas
function rebuildView(node, force) {
    const c = node.crop;
    if (!c || !c.preview || !c.preview.el) { c.viewCv = null; return; }
    const vd = viewDims(node);
    if (!vd) { c.viewCv = null; return; }
    const s = st(node);
    const act = activeLayer(node);
    const ra = clamp((act && Number(act.a)) || 0, -60, 60), rr = ((act && Number(act.r)) | 0) & 3;
    const zz = clamp((act && Number(act.z)) || 1, 0.02, 25);
    const key = c.preview.url + "|" + vd.w + "x" + vd.h + "|" + rr + "|" + r2(ra) + "|" + r2(zz);
    if (!force && c.viewKey === key && c.viewCv) return;
    // canvas must cover the ROTATED image's bounding box, otherwise tilted corners
    // get clipped at the view-rect edge (preview showed cuts the crop output didn't)
    const el = c.preview.el;
    const th = (rr * 90 + ra) * Math.PI / 180;
    const w0 = el.naturalWidth * zz, h0 = el.naturalHeight * zz;   // zoomed image size
    const BW = Math.max(vd.w, Math.ceil(Math.abs(w0 * Math.cos(th)) + Math.abs(h0 * Math.sin(th))));
    const BH = Math.max(vd.h, Math.ceil(Math.abs(w0 * Math.sin(th)) + Math.abs(h0 * Math.cos(th))));
    let cv = c.viewCv;
    if (!cv || cv.width !== BW || cv.height !== BH) {
        cv = document.createElement("canvas");
        cv.width = BW; cv.height = BH;
    }
    const g = cv.getContext("2d");
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = "#000";
    g.fillRect(0, 0, BW, BH);
    g.save();
    g.translate(BW / 2, BH / 2);
    g.rotate(th);   // CW on screen (y-down)
    g.drawImage(el, -w0 / 2, -h0 / 2, w0, h0);
    g.restore();
    c.viewCv = cv; c.viewKey = key;
}
function scheduleViewRebuild(node) {
    if (rafPending != null) return;
    rafPending = requestAnimationFrame(() => {
        rafPending = null;
        try { rebuildView(node); requestRedraw(node, true); } catch (_) {}
    });
}

// ---------------------------------------------------------------- redraw / hint
function requestRedraw(node, force) {
    try {
        const c = node.crop;
        const now = Date.now();
        if (!force && c && now - (c.ui.lastDraw || 0) < 30) return;
        if (c) c.ui.lastDraw = now;
        app.canvas.setDirty(true, true);
    } catch (_) {}
}
function flashHint(node, text) {
    const c = node.crop;
    if (!c) return;
    c.ui.hint = { text: String(text), until: Date.now() + 2500 };
    requestRedraw(node, true);
}

// ---------------------------------------------------------------- layout (single source of truth for draw + hit-test)
function layoutOf(node) {
    if (node.crop && node.crop.deck) return deckLayoutOf(node);
    const W = Math.max((node.size && node.size[0]) || MIN_W, 320);
    const cw = Math.max(W - GUTTER, 200);   // content width, left of the slot-label gutter
    const refY = titleH() + 4;                       // top row: Refresh Image | Reset Layer | rot label
    const y0 = refY + BTN_H + 4;                     // layer row: Add | selector | Delete
    const area = { x: PAD, y: y0 + BTN_H + 6, w: Math.max(cw - 2 * PAD, 120), h: CANVAS_H };
    const ctrlY = area.y + area.h + 4;
    const arY = ctrlY + BTN_H + 4;                   // AR ratio button grid (2 compact rows)
    const H = arY + 4 * AR_BH + 3 * AR_GAP + 8;
    const trackX = PAD, trackW = Math.max(60, cw - 2 * PAD - 215);
    return { W, cw, offX: 0, refY, y0, area, ctrlY, arY, H, trackX, trackW };
}
// CropDeck: top edge aligned with the first input/output slot level ("image 1" / "Layer 1")
function deckTopY(node) {
    try {
        let p = null;
        if (node.getInputPos) p = node.getInputPos(0);
        if ((!p || !node.pos) && node.getOutputPos) p = node.getOutputPos(0);
        if (p && node.pos) return Math.max(Number(p[1]) - Number(node.pos[1]) - 6, 2);
    } catch (_) {}
    return titleH() + 4;
}
// CropDeck layout: [input gutter | thumbnail block | content (buttons + canvas)]
function deckLayoutOf(node) {
    const W = Math.max((node.size && node.size[0]) || DECK_MIN_W, 320);
    const offX = DECK_THUMB_X + THUMB_W + GAP - PAD;  // content origin: uniform GAP after the thumbnail block (content left edge = offX+PAD)
    const cw = Math.max(W - offX - GUTTER, 200);      // content width
    const refY = deckTopY(node);                      // thumbnail + content start at the first slot's level
    const y0 = refY + BTN_H + 4;
    const area = { x: offX + PAD, y: y0 + BTN_H + 6, w: Math.max(cw - 2 * PAD, 120), h: CANVAS_H };
    const ctrlY = area.y + area.h + 4;
    const arY = ctrlY + BTN_H + 4;
    // static-16: the always-present 16-slot input column must fit inside the node box
    let slotH = 23; try { slotH = Number(LiteGraph.NODE_SLOT_HEIGHT) || 23; } catch (_) {}
    const colH = refY + (MAX_LAYERS - 1) * slotH + slotH * 0.5 + 12;
    const H = Math.max(arY + 4 * AR_BH + 3 * AR_GAP + 8, colH);
    const trackX = offX + PAD, trackW = Math.max(60, cw - 2 * PAD - 215);
    return { W, cw, offX, refY, y0, area, ctrlY, arY, H, trackX, trackW };
}
function fitOf(node, L) {
    const vd = viewDims(node);
    if (!vd) return null;
    const s = Math.min(L.area.w / vd.w, L.area.h / vd.h);
    return { s, ox: (L.area.w - vd.w * s) / 2, oy: (L.area.h - vd.h * s) / 2, vd };
}

// ---------------------------------------------------------------- frame geometry (axis-aligned)
function handlePositions(L) {   // 0=TL 1=T 2=TR 3=R 4=BR 5=B 6=BL 7=L
    return [[L.x, L.y], [L.x + L.w / 2, L.y], [L.x + L.w, L.y], [L.x + L.w, L.y + L.h / 2],
            [L.x + L.w, L.y + L.h], [L.x + L.w / 2, L.y + L.h], [L.x, L.y + L.h], [L.x, L.y + L.h / 2]];
}
function pointInFrame(L, vp) {
    return vp[0] >= L.x && vp[0] <= L.x + L.w && vp[1] >= L.y && vp[1] <= L.y + L.h;
}
function applyResize(o, hd, dvx, dvy, rv, vd) {
    const MIN = 8;
    let x = o.x, y = o.y, w = o.w, h = o.h;
    const left = (hd === 0 || hd === 6 || hd === 7), right = (hd === 2 || hd === 3 || hd === 4);
    const top = (hd === 0 || hd === 1 || hd === 2), bottom = (hd === 4 || hd === 5 || hd === 6);
    if (left) { const nx = clamp(o.x + dvx, 0, o.x + o.w - MIN); w = o.w + (o.x - nx); x = nx; }
    else if (right) { w = clamp(o.w + dvx, MIN, vd.w - o.x); }
    if (top) { const ny = clamp(o.y + dvy, 0, o.y + o.h - MIN); h = o.h + (o.y - ny); y = ny; }
    else if (bottom) { h = clamp(o.h + dvy, MIN, vd.h - o.y); }
    if (rv) {   // enforce w/h = rv, anchored per handle kind
        if (left || right) {                       // keep vertical center
            const cy0 = o.y + o.h / 2;
            h = w / rv; if (h > vd.h) { h = vd.h; w = h * rv; }
            y = clamp(cy0 - h / 2, 0, vd.h - h);
        } else {                                   // horizontal-only handle: keep horizontal center
            const cx0 = o.x + o.w / 2;
            w = h * rv; if (w > vd.w) { w = vd.w; h = w / rv; }
            x = clamp(cx0 - w / 2, 0, vd.w - w);
        }
        if ((left || right) && (top || bottom)) {  // corner: anchor opposite corner
            const ax = left ? o.x + o.w : o.x;
            const ay = top ? o.y + o.h : o.y;
            let ww = w, hh = w / rv;
            if (hh > vd.h) { hh = vd.h; ww = hh * rv; }
            if (ww > vd.w) { ww = vd.w; hh = ww / rv; }
            w = ww; h = hh;
            x = left ? ax - w : ax; y = top ? ay - h : ay;
        }
    }
    w = clamp(w, MIN, vd.w); h = clamp(h, MIN, vd.h);
    x = clamp(x, 0, vd.w - w); y = clamp(y, 0, vd.h - h);
    return { x, y, w, h };
}

// ---------------------------------------------------------------- drawing
function drawBtn(ctx, x, y, w, h, label, active) {
    ctx.fillStyle = active ? "#3a3a4a" : "#26262e";
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = "#555"; ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    ctx.fillStyle = "#ddd";
    ctx.font = "12px sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(label, x + w / 2, y + h / 2 + 0.5);
}
function drawNodeUI(node, ctx, c) {
    if (!c || !c.state) return;
    const L = layoutOf(node);
    const s = c.state;
    const zones = [];
    c.ui.zones = zones;
    if (c.deck) drawDeckExtras(node, ctx, c, zones);   // input labels + thumbnail block (pushes its own zones)
    const W = L.W;

        // ---- top row: Refresh Image | Reset Layer | rot label
    const refW = Math.max(Math.floor((L.cw - 2 * PAD) / 2), 80);   // half of the canvas width
    drawBtn(ctx, L.offX + PAD, L.refY, refW, BTN_H, "Refresh Image");
    zones.push({ id: "refresh", x: L.offX + PAD, y: L.refY, w: refW, h: BTN_H });
    const rstX = L.offX + PAD + refW + 8;
    const rstW = Math.max(L.offX + L.cw - PAD - rstX, 60);   // from the center to the right edge of the canvas
    drawBtn(ctx, rstX, L.refY, rstW, BTN_H, "Reset Layer");
    zones.push({ id: "reset", x: rstX, y: L.refY, w: rstW, h: BTN_H });
    // ---- row 2: Add Layer | layer selector | Delete Layer (proportional to node width)
    const act = activeLayer(node);
    const awR = L.cw - 2 * PAD;
    const gapR = 8;
    const baseW = [90, 140, 110];
    const sumW = baseW[0] + baseW[1] + baseW[2];
    const wR = baseW.map((b) => Math.floor((awR - 2 * gapR) * b / sumW));
    wR[2] = awR - 2 * gapR - wR[0] - wR[1];               // exact fill to the right edge
    const xR = [L.offX + PAD, L.offX + PAD + wR[0] + gapR, L.offX + PAD + wR[0] + wR[1] + 2 * gapR];
    drawBtn(ctx, xR[0], L.y0, wR[0], BTN_H, "Add Layer");
    zones.push({ id: "addl", x: xR[0], y: L.y0, w: wR[0], h: BTN_H });
    drawBtn(ctx, xR[1], L.y0, wR[1], BTN_H, ((act && act.n) || "\u2014") + " \u25BE");
    zones.push({ id: "lsel", x: xR[1], y: L.y0, w: wR[1], h: BTN_H });
    drawBtn(ctx, xR[2], L.y0, wR[2], BTN_H, "Delete Layer");
    zones.push({ id: "delete", x: xR[2], y: L.y0, w: wR[2], h: BTN_H });

    // ---- canvas area with preview + axis-aligned frames
    ctx.fillStyle = "#101014";
    ctx.fillRect(L.area.x, L.area.y, L.area.w, L.area.h);
    ctx.strokeStyle = "#444";
    ctx.strokeRect(L.area.x + 0.5, L.area.y + 0.5, L.area.w - 1, L.area.h - 1);
    zones.push({ id: "canvas", x: L.area.x, y: L.area.y, w: L.area.w, h: L.area.h });

    const fit = fitOf(node, L);
    if (c.viewCv && fit) {
        // clip to the area; this layer's image pan moves the picture under a fixed frame
        ctx.save();
        ctx.beginPath();
        ctx.rect(L.area.x, L.area.y, L.area.w, L.area.h);
        ctx.clip();
        const panX = ((act && Number(act.px)) || 0) * fit.s;
        const panY = ((act && Number(act.py)) || 0) * fit.s;
        // viewCv covers the rotated bounding box: align its center with the view
        // center (+ image pan), so tilted corners stay visible while panning
        const vcx = L.area.x + fit.ox + fit.vd.w * fit.s / 2 + panX;
        const vcy = L.area.y + fit.oy + fit.vd.h * fit.s / 2 + panY;
        ctx.drawImage(c.viewCv, vcx - c.viewCv.width * fit.s / 2, vcy - c.viewCv.height * fit.s / 2,
                      c.viewCv.width * fit.s, c.viewCv.height * fit.s);
        ctx.restore();
    } else {
        ctx.fillStyle = "#777";
        ctx.font = "12px sans-serif";
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(c.deck ? "No image — click a thumbnail to assign it" : "No image — connect an IMAGE input", L.area.x + L.area.w / 2, L.area.y + L.area.h / 2);
    }

    if (fit) {
        const toScreen = (p) => [L.area.x + fit.ox + p[0] * fit.s, L.area.y + fit.oy + p[1] * fit.s];
        // v6.5: inactive-layer outlines removed entirely — their geometry lives in each
        // source's own view space, so projecting them through the current image's fit was
        // misleading (and before the clip fix it escaped the node bounds). Only the active
        // layer's frame/dim/handles are drawn on the canvas now.
        // active layer: dim outside + yellow frame + 8 handles + label
        if (act) {
            const a = toScreen([act.x, act.y]), b = toScreen([act.x + act.w, act.y + act.h]);
            ctx.save();
            ctx.beginPath();
            ctx.rect(L.area.x, L.area.y, L.area.w, L.area.h);
            ctx.rect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
            ctx.fillStyle = "rgba(0,0,0,0.45)";
            ctx.fill("evenodd");
            ctx.restore();
            ctx.strokeStyle = "#ffd24a"; ctx.lineWidth = 1.5;
            ctx.strokeRect(a[0], a[1], b[0] - a[0], b[1] - a[1]);
            ctx.fillStyle = "#ffd24a"; ctx.strokeStyle = "#000"; ctx.lineWidth = 1;
            for (const hp of handlePositions(act)) {
                const sp = toScreen(hp);
                ctx.fillRect(sp[0] - 3.5, sp[1] - 3.5, 7, 7);
                ctx.strokeRect(sp[0] - 3.5, sp[1] - 3.5, 7, 7);
            }
            const label = Math.round(act.w) + "x" + Math.round(act.h) + " @ " + Math.round(act.x) + "," + Math.round(act.y);
            ctx.font = "11px sans-serif";
            ctx.textAlign = "left"; ctx.textBaseline = "top";
            let lx = clamp(a[0], L.area.x + 2, L.area.x + L.area.w - 110);
            let ly = b[1] + 4;
            if (ly > L.area.y + L.area.h - 14) ly = a[1] - 15;
            ctx.fillStyle = "#ffd24a";
            ctx.fillText(label, lx, ly);
        }
    }

    // ---- hint
    if (c.ui.hint && Date.now() < c.ui.hint.until) {
        ctx.fillStyle = "#ffe08a";
        ctx.font = "12px sans-serif";
        ctx.textAlign = "center"; ctx.textBaseline = "bottom";
        ctx.fillText(c.ui.hint.text, L.area.x + L.area.w / 2, L.area.y + L.area.h - 6);
    }

    // ---- controls row: angle slider + Angle text + Rotate +90
    const midY = L.ctrlY + BTN_H / 2;
    ctx.strokeStyle = "#555"; ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(L.trackX, midY); ctx.lineTo(L.trackX + L.trackW, midY);
    ctx.stroke();
    const aa = clamp((act && Number(act.a)) || 0, -60, 60);
    const rrA = ((act && Number(act.r)) | 0) & 3;
    const knobX = L.trackX + ((clamp(aa, -60, 60) + 60) / 120) * L.trackW;
    ctx.fillStyle = "#ffd24a";
    ctx.beginPath(); ctx.arc(knobX, midY, 6, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#000"; ctx.lineWidth = 1; ctx.stroke();
    zones.push({ id: "slider", x: L.trackX - 8, y: L.ctrlY, w: L.trackW + 16, h: BTN_H, data: { trackW: L.trackW, trackX: L.trackX } });
    ctx.fillStyle = "#ddd"; ctx.font = "12px sans-serif";
    ctx.textAlign = "left"; ctx.textBaseline = "middle";
    ctx.fillText("Angle: " + Math.round(aa) + "°", L.trackX + L.trackW + 12, midY);
    const rotW = 90;
    drawBtn(ctx, L.offX + L.cw - PAD - rotW, L.ctrlY, rotW, BTN_H, "Rotate +90");
    zones.push({ id: "rotate", x: L.offX + L.cw - PAD - rotW, y: L.ctrlY, w: rotW, h: BTN_H });

        // ---- AR ratio buttons: [landscape / portrait] pairs stacked in columns (2 groups)
    const arVal = (act && act.ar) || "Free";
    const aw = L.cw - 2 * PAD;
    const colW = Math.floor((aw - (AR_COLS - 1) * AR_GAP) / AR_COLS);
    for (let gi = 0; gi < AR_GROUPS.length; gi++) {
        const grp = AR_GROUPS[gi];
        for (let ci = 0; ci < grp.length; ci++) {
            for (let ri = 0; ri < grp[ci].length; ri++) {
                const rName = grp[ci][ri];
                const bx = L.offX + PAD + ci * (colW + AR_GAP);
                const by = L.arY + (gi * 2 + ri) * (AR_BH + AR_GAP);
                const on = rName === arVal;
                ctx.fillStyle = on ? "#ffd24a" : "#26262e";
                ctx.fillRect(bx, by, colW, AR_BH);
                ctx.strokeStyle = on ? "#ffd24a" : "#555";
                ctx.strokeRect(bx + 0.5, by + 0.5, colW - 1, AR_BH - 1);
                ctx.fillStyle = on ? "#111" : "#ddd";
                ctx.font = "10px sans-serif";
                ctx.textAlign = "center"; ctx.textBaseline = "middle";
                ctx.fillText(rName, bx + colW / 2, by + AR_BH / 2 + 0.5);
                zones.push({ id: "arb", x: bx, y: by, w: colW, h: AR_BH, data: rName });
            }
        }
    }

    // ---- output slot labels: "Layer N", words justified across a fixed-width block
    //      that is left-aligned in the gutter (built-in litegraph labels are silenced)
    if (!(node.flags && node.flags.collapsed)) {
        const lx0 = L.W - GUTTER + 6;
        ctx.font = "12px sans-serif"; ctx.textBaseline = "middle";
        // justified block only as wide as the longest label — no big gaps between words
        let lwW = 40;
        try { lwW = Math.ceil(ctx.measureText("Layer 16").width) + 2; } catch (_) {}
        (node.outputs || []).forEach((o, i) => {
            let sy = null;
            try { const p = node.getOutputPos(i); if (p && node.pos) sy = p[1] - node.pos[1]; } catch (_) {}
            if (sy == null) return;
            ctx.fillStyle = "#bbb";
            ctx.textAlign = "left";
            ctx.fillText("Layer", lx0, sy + 1);
            ctx.textAlign = "right";
            ctx.fillText(String(i + 1), lx0 + lwW, sy + 1);
        });
    }

    // ---- popups (topmost zones; hit-tested first)
    const ROW = 18;
    const menu = (mx, anchorY, mw, items, zid, dir) => {
        // dir=+1: below the anchor; dir=-1: above it. All items stay inside the node.
        const space = dir > 0 ? (L.H - anchorY - 4) : (anchorY - 4);
        const vis = Math.min(items.length, Math.max(1, Math.floor(space / ROW)));
        const my = dir > 0 ? anchorY : anchorY - vis * ROW - 2;
        ctx.fillStyle = "#202028"; ctx.strokeStyle = "#666";
        ctx.fillRect(mx, my, mw, vis * ROW + 4);
        ctx.strokeRect(mx + 0.5, my + 0.5, mw - 1, vis * ROW + 3);
        for (let i = 0; i < vis; i++) {
            const it = items[i];
            ctx.fillStyle = it.active ? "#ffd24a" : "#ddd";
            ctx.font = "11px sans-serif";
            ctx.textAlign = "left"; ctx.textBaseline = "middle";
            ctx.fillText(it.label, mx + 8, my + 9 + i * ROW);
            zones.push({ id: zid, x: mx, y: my + i * ROW, w: mw, h: ROW, data: it.data });
        }
    };
    if (c.ui.lselOpen) {
        menu(xR[1], L.y0 + BTN_H + 2, 160,
             s.layers.map((Ly, i) => ({ label: Ly.n, data: i, active: i === (s.active | 0) })), "lseli", 1);
    }
}

// ---------------------------------------------------------------- mouse (pointer-event drag with triple end-drag safety)
function dsScale() { try { return app.canvas.ds.scale || 1; } catch (_) { return 1; } }
function inZ(z, p) { return p[0] >= z.x && p[0] <= z.x + z.w && p[1] >= z.y && p[1] <= z.y + z.h; }

let activeDrag = null;   // { node, cleanup } — only one drag may be alive at a time

function beginDrag(node, d, onMove) {
    if (activeDrag) { try { activeDrag.cleanup(); } catch (_) {} }
    let done = false;
    function finish() {
        if (done) return;
        done = true;
        window.removeEventListener("pointermove", onWinMove, true);
        window.removeEventListener("pointerup", onWinUp, true);
        window.removeEventListener("pointercancel", onWinUp, true);
        window.removeEventListener("mousemove", onWinMove, true);
        window.removeEventListener("mouseup", onWinUp, true);
        window.removeEventListener("blur", onWinUp);
        if (activeDrag && activeDrag.cleanup === finish) activeDrag = null;
        try { commitState(node); } catch (_) {}
        requestRedraw(node, true);
    }
    function onWinMove(ev) {
        try {
            // final safety net: if the button is no longer pressed the drag is over,
            // even when pointerup/mouseup got swallowed by preventDefault elsewhere
            if (typeof ev.buttons === "number" && (ev.buttons & 1) === 0) { finish(); return; }
            onMove(ev);
            requestRedraw(node, true);
        } catch (_) {}
    }
    function onWinUp() { finish(); }
    // litegraph 1.59.x binds POINTER events only and preventDefaults pointerdown/up,
    // which suppresses compatibility mouseup in Chrome -> listen to both families.
    window.addEventListener("pointermove", onWinMove, true);
    window.addEventListener("pointerup", onWinUp, true);
    window.addEventListener("pointercancel", onWinUp, true);
    window.addEventListener("mousemove", onWinMove, true);
    window.addEventListener("mouseup", onWinUp, true);
    window.addEventListener("blur", onWinUp);
    activeDrag = { node: node, cleanup: finish };
}

function attachMouse(node) {
    node.onMouseDown = function (e, localPos, canvas) {
        try {
            const c = node.crop;
            if (!c || !c.state || !localPos) return false;
            const p = [localPos[0], localPos[1]];
            const zones = c.ui.zones || [];

            // popups first (topmost); any click outside an item just closes them
            if (c.ui.lselOpen) {
                for (let i = zones.length - 1; i >= 0; i--) {
                    const z = zones[i];
                    if (z.id === "lseli" && inZ(z, p)) {
                        c.state.active = z.data | 0; commitState(node);
                        // CropDeck: the preview must follow the new layer's OWN source image
                        if (c.deck) deckRefreshPreview(node, true); else rebuildView(node, false);
                        c.ui.lselOpen = false;
                        requestRedraw(node, true);
                        return true;
                    }
                }
                c.ui.lselOpen = false;
                requestRedraw(node, true);
                return true;
            }

            for (let i = zones.length - 1; i >= 0; i--) {
                const z = zones[i];
                if (!inZ(z, p)) continue;
                if (z.id === "delete") { deleteLayer(node); return true; }
                if (z.id === "addl") { addLayer(node); return true; }
                if (z.id === "lsel") { c.ui.lselOpen = true; requestRedraw(node, true); return true; }
                if (z.id === "rotate") { rotatePlus90(node); return true; }
                if (z.id === "reset") { resetLayer(node); return true; }
                if (z.id === "refresh") { if (node.crop && node.crop.deck) refreshDeckImage(node); else refreshImageNode(node); return true; }
                if (z.id === "thumb") {   // CropDeck: assign this input's image to the ACTIVE layer
                    const actS = activeLayer(node);
                    if (!actS) return true;
                    actS.src = z.data | 0;
                    commitState(node);
                    deckRefreshPreview(node, true);
                    requestRedraw(node, true);
                    return true;
                }
                if (z.id === "thumbsb") {   // CropDeck: drag the thumbnail scrollbar
                    const d = { sy: Number(node.crop.ui.thumbScroll) || 0, cy: e.clientY };
                    const tw = Math.max(1, Number(z.data.trackH) - Number(z.data.thumbH));
                    const ms = Number(z.data.maxScroll) || 0;
                    beginDrag(node, d, (ev) => {
                        node.crop.ui.thumbScroll = clamp(d.sy + ((ev.clientY - d.cy) / (dsScale() * tw)) * ms, 0, ms);
                        requestRedraw(node, true);
                    });
                    return true;
                }
                if (z.id === "arb") { pickAR(node, String(z.data)); return true; }
                if (z.id === "slider") {
                    const actS = activeLayer(node);
                    if (!actS) return true;
                    const tw = Math.max(1, Number(z.data.trackW) || 150);
                    const tx = Number(z.data.trackX) || 0;
                    // jump the knob to the click point first ("knob stays under cursor"),
                    // then follow with pixel-exact deltas anchored at the GRAB angle a0.
                    // The old code re-added the full grab delta to the LIVE angle on
                    // every event -> runaway acceleration into the extremes.
                    const a0 = Math.round(clamp(((p[0] - tx) / tw) * 120 - 60, -60, 60));
                    if (a0 !== actS.a) { actS.a = a0; scheduleViewRebuild(node); }
                    const d = { cx: e.clientX };
                    beginDrag(node, d, (ev) => {
                        const dPx = (ev.clientX - d.cx) / dsScale();
                        const na = Math.round(clamp(a0 + (dPx / tw) * 120, -60, 60));
                        if (na !== actS.a) { actS.a = na; scheduleViewRebuild(node); }
                    });
                    requestRedraw(node, true);
                    return true;
                }
                if (z.id === "canvas") {
                    const L = layoutOf(node);
                    const fit = fitOf(node, L);
                    if (!fit) { flashHint(node, "No image loaded yet"); return true; }
                    const s = c.state;
                    const act = activeLayer(node);
                    const vp = [(p[0] - L.area.x - fit.ox) / fit.s, (p[1] - L.area.y - fit.oy) / fit.s];
                    // handle hit-test in node-local pixels (zoom-independent feel)
                    if (act) {
                        const hs = handlePositions(act);
                        for (let hi = 0; hi < hs.length; hi++) {
                            const sp = [L.area.x + fit.ox + hs[hi][0] * fit.s, L.area.y + fit.oy + hs[hi][1] * fit.s];
                            if (Math.abs(p[0] - sp[0]) <= 7 && Math.abs(p[1] - sp[1]) <= 7) {
                                const o = { x: act.x, y: act.y, w: act.w, h: act.h };
                                const d = { cx: e.clientX, cy: e.clientY, s: fit.s };
                                beginDrag(node, d, (ev) => {
                                    const vd = viewDims(node);
                                    if (!vd) return;
                                    const dvx = (ev.clientX - d.cx) / (dsScale() * d.s);
                                    const dvy = (ev.clientY - d.cy) / (dsScale() * d.s);
                                    let rv = null;
                                    rv = ratioVal(act && act.ar);
                                    const nr = applyResize(o, hi, dvx, dvy, rv, vd);
                                    act.x = nr.x; act.y = nr.y; act.w = nr.w; act.h = nr.h;
                                });
                                return true;
                            }
                        }
                    }
                    if (act && pointInFrame(act, vp)) {
                        const o = { x: act.x, y: act.y };
                        const d = { cx: e.clientX, cy: e.clientY, s: fit.s };
                        beginDrag(node, d, (ev) => {
                            const vd = viewDims(node);
                            if (!vd) return;
                            const dvx = (ev.clientX - d.cx) / (dsScale() * d.s);
                            const dvy = (ev.clientY - d.cy) / (dsScale() * d.s);
                            act.x = clamp(o.x + dvx, 0, vd.w - act.w);
                            act.y = clamp(o.y + dvy, 0, vd.h - act.h);
                        });
                        return true;
                    }
                    // outside the frame: pan this layer's IMAGE inside the view (per-layer offset)
                    if (act) {
                        const o = { px: Number(act.px) || 0, py: Number(act.py) || 0 };
                        const d = { cx: e.clientX, cy: e.clientY, s: fit.s };
                        beginDrag(node, d, (ev) => {
                            act.px = o.px + (ev.clientX - d.cx) / (dsScale() * d.s);
                            act.py = o.py + (ev.clientY - d.cy) / (dsScale() * d.s);
                        });
                    }
                    return true;   // consume canvas clicks (no accidental node dragging)
                }
            }
            return false;          // outside our UI -> litegraph drags the node normally
        } catch (err) { console.warn("[ImageCropLayers] mousedown:", err); return false; }
    };
    // litegraph calls node.onMouseUp on pointer-up over the node — extra end-drag signal
    node.onMouseUp = function () {
        try { if (activeDrag && activeDrag.node === node) activeDrag.cleanup(); } catch (_) {}
    };
}
function ratioVal(name) {
    const n = String(name == null ? "" : name);
    if (!n || n === "Free") return null;
    const m = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(n);
    if (!m) return null;
    const a = parseFloat(m[1]), b = parseFloat(m[2]);
    return (a > 0 && b > 0) ? a / b : null;
}

// ---------------------------------------------------------------- CropDeck: dynamic inputs + thumbnails
function firstConnectedInput(node) {
    // returns SRC semantics (0-based image number, n-1), NOT an array index
    try {
        for (const sl of deckImageSlots(node)) {
            if (slotIsConnected(node, sl.i)) return sl.n - 1;
        }
    } catch (_) {}
    return -1;
}
// version banner: proves which build of this file the browser actually runs
// (custom-node JS is cached aggressively — a stale bundle shows NO banner)
try { if (!window.__cropLayersBanner) { window.__cropLayersBanner = 1; console.log("[ImageCropLayers] autogrow-native (v6.5 no-inactive-frames) loaded"); } } catch (_) {}

function deckImageSlots(node) {
    // real image inputs under native autogrow are named "images.image_N"; the legacy
    // flat schema used "image_N". Widget slots (widget:true) and the group anchor
    // ("images") are NOT image slots — never treat their indices as sources.
    const out = [];
    try {
        (node.inputs || []).forEach((o, i) => {
            if (!o || o.widget) return;
            const nm = String(o.name || "");
            const m = /^images\.image_(\d+)$/.exec(nm) || /^image_(\d+)$/.exec(nm);
            if (m) out.push({ i: i, n: parseInt(m[1], 10) });
        });
        out.sort((a, b) => a.n - b.n);
    } catch (_) {}
    return out;
}
function deckIdxForSrc(node, srcN) {
    const sl = deckImageSlots(node).find(x => x.n - 1 === (srcN | 0));
    return sl ? sl.i : -1;
}
function slotIsConnected(node, idx) {
    // new frontend API (takes a slot INDEX); legacy .link getter kept as fallback
    try { if (node.isInputConnected) return !!node.isInputConnected(idx); } catch (_) {}
    try { const o = node.inputs && node.inputs[idx]; return !!(o && o.link != null); } catch (_) { return false; }
}
function syncDeckInputs(node) {
    // NATIVE AUTOGROW (V3 schema): the frontend owns the image slot column
    // ("images.image_N" + "images" anchor) AND creates an input slot per widget.
    // Hidden widgets' slots all pin to [10,10] via _arrangeWidgetInputSlots (they
    // read widget.y, which is 0 when hidden) -> they stacked on each other: the old
    // "inputs 1/2/3 overlap". Fix: prune widget slots, never rename anything, clear
    // only dragged pos on real slots.
    try {
        for (let i = (node.inputs || []).length - 1; i >= 0; i--) {
            const o = node.inputs[i];
            if (o && o.widget) { try { node.inputs.splice(i, 1); } catch (_) {} }
        }
        for (const inp of (node.inputs || [])) {
            try { if (inp && !inp.widget && inp.pos) inp.pos = void 0; } catch (_) {}
        }
    } catch (_) {}
}
function ensureThumbsLoaded(node) {
    try {
        for (const sl of deckImageSlots(node)) {
            const url = deckInputUrl(node, sl.i);
            if (url && !imgElCache.has(url) && !imgPending.has(url)) loadImg(url);
        }
    } catch (_) {}
}
function deckRefreshPreview(node, force) {
    const c = node.crop;
    if (!c) return;
    ensureThumbsLoaded(node);
    const s = st(node);
    // auto-assign: layers without a source take the first connected input
    let changed = false;
    const fc = firstConnectedInput(node);
    for (const L of s.layers) { if (!(Number(L.src) >= 0) && fc >= 0) { L.src = fc; changed = true; } }
    if (changed) commitState(node);
    // bootstrap: no layers yet -> create Layer 1 from the first connected input's image
    if (!s.layers.length && fc >= 0) {
        const urlF = deckInputUrl(node, deckIdxForSrc(node, fc));
        const elF = urlF ? imgElCache.get(urlF) : null;
        if (elF && elF.naturalWidth > 0) {
            c.preview = { url: urlF, el: elF };
            addDefaultLayer(node, fc);
            rebuildView(node, true);
            requestRedraw(node, true);
            return;
        }
    }
    const act = activeLayer(node);
    const srcIdx = (act && Number(act.src) >= 0) ? (act.src | 0) : -1;
    const url = srcIdx >= 0 ? deckInputUrl(node, deckIdxForSrc(node, srcIdx)) : null;
    if (url) {
        const el = imgElCache.get(url);
        if (el && el.naturalWidth > 0) {
            c.preview = { url, el };
            // clamp ONLY the active layer: other layers' boxes live in their OWN image's space
            const actL = activeLayer(node);
            if (actL) { const vdA = viewDimsOf(el, actL.r); if (vdA) clampBox(actL, vdA); }
            if (!s.layers.length) addDefaultLayer(node, srcIdx);
            rebuildView(node, force);
            requestRedraw(node, true);
            return;
        }
        loadImg(url);                    // onload will refreshAnyPreview again
    }
    if (!url || !imgPending.has(url)) { c.preview = null; c.viewCv = null; c.viewKey = ""; }
    requestRedraw(node, true);
}
function refreshAnyPreview(node, force) {
    try { if (node.crop && node.crop.deck) deckRefreshPreview(node, force); else refreshPreview(node, force); } catch (_) {}
}
// per-frame (throttled 2s) slot audit: catches anomalies that only exist at DRAW time —
// stale boundingRect geometry, duplicate/missing concrete slots, overlapping positions.
// The sync-time check cannot see these because it runs before the next arrange().
function checkDeckSlots(node) {
    try {
        const c = node.crop; if (!c) return;
        const now = Date.now();
        if (c._lastSlotChk && now - c._lastSlotChk < 2000) return;
        c._lastSlotChk = now;
        // structural-change guard: this audit runs in onDrawForeground, i.e. BEFORE the
        // frame's _setConcreteSlots/arrange rebuild — right after an input was added the
        // concrete arrays and boundingRects are one frame stale. Auditing then produces
        // false alarms (concreteIn mismatch etc.), so skip until the structure settles.
        let conn = 0;
        for (let i = 0; i < (node.inputs || []).length; i++) { if (slotIsConnected(node, i)) conn++; }
        const sig = (node.inputs || []).length + ":" + (node.outputs || []).length + ":" + conn;
        if (c._slotSig !== sig) { c._slotSig = sig; return; }
        const rep = { inputs: [], outputs: [] };
        let bad = false, fixedPos = false;
        try {
            const ci = node._concreteInputs, co = node._concreteOutputs;
            if (ci && (node.inputs || []).length && ci.length !== node.inputs.length) rep.concreteIn = [ci.length, node.inputs.length];
            if (co && (node.outputs || []).length && co.length !== node.outputs.length) rep.concreteOut = [co.length, node.outputs.length];
        } catch (_) {}
        const chk = (arr, posFn, key) => {
            const seen = new Set(); let prevY = null;
            for (let i = 0; i < arr.length; i++) {
                const o = arr[i]; if (!o) continue;
                let p = null, br = null, op = null;
                try { p = posFn(i); } catch (_) {}
                try { if (o.pos) op = [Math.round(o.pos[0]), Math.round(o.pos[1])]; } catch (_) {}
                try { if (o.boundingRect && node.pos) br = [Math.round(o.boundingRect[0] + o.boundingRect[2] * 0.5 - node.pos[0]), Math.round(o.boundingRect[1] + o.boundingRect[3] * 0.5 - node.pos[1])]; } catch (_) {}
                const y = p && node.pos ? Math.round(p[1] - node.pos[1]) : null;
                const dup = seen.has(o); seen.add(o);
                const idxOk = arr.indexOf(o) === i;
                const ov = prevY != null && y != null && Math.abs(y - prevY) < 4;
                const stale = br && y != null && Math.abs(br[1] - y) > 2;
                // ACTIVE REPAIR: a custom pos (slot dragged in the new frontend, or a
                // leftover from an old build) pins the slot to an absolute offset AND
                // makes litegraph's count-based layout skip it — so the next slot lands
                // exactly on top of it. Clear it here; sync-time clearing alone misses
                // mid-session drags (no connection change -> no sync).
                if (op && !o.widget) { try { o.pos = void 0; fixedPos = true; } catch (_) {} }
                const wdg = !!o.widget;
                // A converted-widget input slot on CropDeck is never intentional (all
                // widgets are internal state) and it pins itself to a widget row while
                // being renamed image_N by sync -> overlaps the first real slots.
                if (dup || !idxOk || ov || stale || wdg) bad = true;
                rep[key].push({ i, name: o.name, y, br, pos: op, widget: wdg, dup, idxOk, ov, stale });
                prevY = y;
            }
        };
        try { for (let i = (node.inputs || []).length - 1; i >= 0; i--) { const o = node.inputs[i]; if (o && o.widget) node.inputs.splice(i, 1); } } catch (_) {}
        chk(node.inputs || [], (i) => node.getInputPos(i), "inputs");
        chk(node.outputs || [], (i) => node.getOutputPos(i), "outputs");
        rep.nIn = (node.inputs || []).length; rep.nOut = (node.outputs || []).length;
        if (fixedPos) console.warn("[CropDeck] cleared custom slot pos (was pinning/stacking slots):", rep);
        if (bad) console.warn("[CropDeck] slot anomaly:", rep);
    } catch (_) {}
}
function drawDeckExtras(node, ctx, c, zones) {
    checkDeckSlots(node);
    // ---- left gutter: "image N" input labels (built-in litegraph labels are silenced)
    if (!(node.flags && node.flags.collapsed)) {
        ctx.font = "12px sans-serif"; ctx.textBaseline = "middle"; ctx.textAlign = "left";
        (node.inputs || []).forEach((inp, i) => {
            let sy = null;
            try { const p = node.getInputPos(i); if (p && node.pos) sy = p[1] - node.pos[1]; } catch (_) {}
            if (sy == null) return;
            ctx.fillStyle = slotIsConnected(node, i) ? "#ddd" : "#777";
            /* v6.1: native frontend draws slot names — custom gutter label removed */
        });
    }
    // ---- thumbnail block between the inputs and the content: vertical scrollable list;
    //      clicking a thumbnail assigns that input's image to the ACTIVE layer
    const L = deckLayoutOf(node);
    // thumbnail block: from the top button row down to the AR-grid bottom edge
    const tbBottom = Math.max(L.arY + 4 * AR_BH + 3 * AR_GAP, L.H - 8);   // fill the node when the 16-slot column makes it taller
    const tr = { x: DECK_THUMB_X, y: L.refY, w: THUMB_W, h: Math.max(tbBottom - L.refY, 60) };
    ctx.fillStyle = "#101014";
    ctx.fillRect(tr.x, tr.y, tr.w, tr.h);
    ctx.strokeStyle = "#444";
    ctx.strokeRect(tr.x + 0.5, tr.y + 0.5, tr.w - 1, tr.h - 1);
    const tza = { id: "thumbarea", x: tr.x, y: tr.y, w: tr.w, h: tr.h, data: 0 };
    zones.push(tza);
    ctx.save();
    ctx.beginPath(); ctx.rect(tr.x + 2, tr.y + 2, tr.w - 4, tr.h - 4); ctx.clip();
    const act = activeLayer(node);
    const scroll = Math.max(0, Number(c.ui.thumbScroll) || 0);
    let yCur = tr.y + 4 - scroll;
    let totalH = 0;
    // static-16: the node always carries every image_N slot, but the thumbnail list
    // only shows rows that matter — connected inputs (+ inputs a layer references);
    // a single placeholder row keeps the block usable when nothing is connected.
    const sNow = st(node);
    const slots = deckImageSlots(node);
    const rows = [];
    for (const sl of slots) {
        let used = false;
        used = slotIsConnected(node, sl.i);
        if (!used) for (const Ly of sNow.layers) { if (Number(Ly.src) >= 0 && (Ly.src | 0) === (sl.n - 1)) { used = true; break; } }
        if (used) rows.push(sl);
    }
    if (!rows.length && slots.length) rows.push(slots[0]);
    rows.forEach((sl) => {
        const i = sl.i; const srcN = sl.n - 1;
        const inp = node.inputs[i];
        totalH += ROW_H + 4;
        const ry = yCur;
        if (ry + ROW_H > tr.y + 2 && ry < tr.y + tr.h - 2) {
            const on = act && (act.src | 0) === srcN;
            ctx.fillStyle = on ? "#3a3a4a" : "#1c1c22";
            ctx.fillRect(tr.x + 6, ry, tr.w - 12, ROW_H);
            ctx.strokeStyle = on ? "#ffd24a" : "#444";
            ctx.strokeRect(tr.x + 6.5, ry + 0.5, tr.w - 13, ROW_H - 1);
            const url = deckInputUrl(node, i);
            const el = url ? imgElCache.get(url) : null;
            if (el && el.naturalWidth > 0) {
                const iw = tr.w - 20, ih = ROW_H - 8;
                const sc = Math.min(iw / el.naturalWidth, ih / el.naturalHeight);
                const dw = el.naturalWidth * sc, dh = el.naturalHeight * sc;
                ctx.drawImage(el, tr.x + 10 + (iw - dw) / 2, ry + 4 + (ih - dh) / 2, dw, dh);
            } else {
                ctx.fillStyle = "#666"; ctx.font = "10px sans-serif";
                ctx.textAlign = "center"; ctx.textBaseline = "middle";
                ctx.fillText(url ? "loading…" : (slotIsConnected(node, i) ? "no preview yet" : "not connected"),
                             tr.x + tr.w / 2, ry + ROW_H / 2);
            }
            zones.push({ id: "thumb", x: tr.x + 6, y: ry, w: tr.w - 12, h: ROW_H, data: srcN });
        }
        yCur += ROW_H + 4;
    });
    // ---- scrollbar on the right side: DRAG it with the mouse (wheel over the block also scrolls)
    const maxScroll = Math.max(0, totalH - (tr.h - 8));
    if (maxScroll > 0) {
        const sbX = tr.x + tr.w - 7, sbW = 4;
        const trackTop = tr.y + 3, trackH = tr.h - 6;
        ctx.fillStyle = "#1a1a20";
        ctx.fillRect(sbX, trackTop, sbW, trackH);
        const thumbH = Math.max(24, trackH * trackH / totalH);
        const frac = clamp(scroll / maxScroll, 0, 1);
        const thumbY = trackTop + frac * (trackH - thumbH);
        ctx.fillStyle = "#777";
        ctx.fillRect(sbX, thumbY, sbW, thumbH);
        zones.push({ id: "thumbsb", x: sbX - 3, y: thumbY - 5, w: sbW + 6, h: thumbH + 10,
                     data: { trackH: trackH, thumbH: thumbH, maxScroll: maxScroll } });
    }
    ctx.restore();
    if (scroll > maxScroll) c.ui.thumbScroll = maxScroll;   // content shrank (inputs removed)
    tza.data = maxScroll;
}

// ---------------------------------------------------------------- node init
function hideOutputLabels(node) {
    // litegraph draws output names right-aligned next to the slot dots; we draw our
    // own justified "Layer N" labels in the gutter, so silence the built-in text
    for (const o of (node.outputs || [])) {
        try { Object.defineProperty(o, "renderingLabel", { get: () => "", configurable: true }); } catch (_) {}
    }
}
function syncOutputSlots(node) {
    // output slots follow the layer count: "Layer N" appears with each added layer.
    // removeOutput() disconnects that slot's links and fixes origin_slot indices;
    // links on remaining slots travel with their slot objects, so their content
    // stays consistent (slot k always renders layers[k]).
    const s = st(node);
    const target = clamp(s.layers.length | 0, 1, MAX_LAYERS);
    try {
        while ((node.outputs || []).length < target) node.addOutput("Layer " + (node.outputs.length + 1), "IMAGE");
        while (node.outputs.length > target) node.removeOutput(node.outputs.length - 1);
        node.outputs.forEach((o, i) => { const nm = "Layer " + (i + 1); if (o.name !== nm) o.name = nm; });
    } catch (_) {}
    hideOutputLabels(node);   // newly created slots need the built-in label silenced too
}
function initCropNode(node) {
    if (node.crop) return;
    const c = node.crop = {
        state: { v: 3, active: 0, layers: [] },
        ui: { zones: [], lselOpen: false, hint: null, lastDraw: 0 },
        preview: null, viewCv: null, viewKey: "", loaded: false, json: "",
    };
    for (const w of (node.widgets || [])) {
        const n = w.name;
        if (n === "crop_state_json") { c.wState = w; w.hidden = true; }
        else if (n === "aspect_ratio") { c.wRatio = w; w.hidden = true; }
        else if (["batch_mode", "interpolation", "output_max_side", "round_to_multiple", "fixed_outputs"].indexOf(n) >= 0) { w.hidden = true; }
    }
    ensureLoaded(node);
    syncOutputSlots(node);
    const L = layoutOf(node);
    node.size = [Math.max((node.size && node.size[0]) || MIN_W, MIN_W), Math.max((node.size && node.size[1]) || 0, L.H)];
    attachMouse(node);
    cropNodes.push(node);
    while (cropNodes.length > 64) cropNodes.shift();
}
function initDeckNode(node) {
    if (node.crop) return;
    initCropNode(node);              // shared state/widgets/mouse (transient MIN_W sizing)
    const c = node.crop;
    if (!c) return;
    c.deck = true;
    c.ui.thumbScroll = 0;
    syncDeckInputs(node);            // static-16: normalize the 16 declared input slots (no add/remove)
    const L = deckLayoutOf(node);
    node.size = [DECK_MIN_W, L.H];   // exact minimums (litegraph's own size is inflated by the 16 declared inputs)
}

// ---------------------------------------------------------------- registration
app.registerExtension({
    name: "ImageCropLayers",
    async beforeRegisterNodeDef(nodeType, nodeData) {
        const isDeck = nodeData.name === DECK_NAME;
        if (!isDeck && nodeData.name !== NODE_NAME) return;

        const origCreated = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const r = origCreated ? origCreated.apply(this, arguments) : undefined;
            try { if (isDeck) initDeckNode(this); else initCropNode(this); } catch (err) { console.error("[ImageCropLayers] init:", err); }
            return r;
        };

        // litegraph clamps resize drags to computeSize() — report our real minimums
        // so the node can't be shrunk below the custom UI (AR buttons used to spill out)
        const origCS = nodeType.prototype.computeSize;
        nodeType.prototype.computeSize = function () {
            const r = origCS ? origCS.apply(this, arguments) : [0, 0];
            try {
                if (this.crop) {
                    const L = layoutOf(this);
                    // CropDeck declares 16 inputs -> litegraph's own size is inflated; use exact minimums
                    if (this.crop.deck) return [DECK_MIN_W, L.H];
                    return [Math.max(Number(r && r[0]) || 0, MIN_W), Math.max(Number(r && r[1]) || 0, L.H)];
                }
            } catch (_) {}
            return r;
        };
        // safety net for programmatic setSize: re-apply the minimums
        const origRS = nodeType.prototype.onResize;
        nodeType.prototype.onResize = function () {
            const r = origRS ? origRS.apply(this, arguments) : undefined;
            try {
                if (this.crop) {
                    const L = layoutOf(this);
                    const w = Math.max(Number(this.size && this.size[0]) || 0, this.crop.deck ? DECK_MIN_W : MIN_W);
                    const h = Math.max(Number(this.size && this.size[1]) || 0, L.H);
                    if (w !== Number(this.size && this.size[0]) || h !== Number(this.size && this.size[1])) this.setSize([w, h]);
                }
            } catch (_) {}
            return r;
        };

        const origFG = nodeType.prototype.onDrawForeground;
        nodeType.prototype.onDrawForeground = function (ctx, canvas) {
            const r = origFG ? origFG.apply(this, arguments) : undefined;
            try { drawNodeUI(this, ctx, this.crop); } catch (err) { console.error("[ImageCropLayers] draw:", err); }
            return r;
        };

        const origConn = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function () {
            const r = origConn ? origConn.apply(this, arguments) : undefined;
            try {
                if (this.crop) {
                    if (this.crop.deck) syncDeckInputs(this);   // static-16: normalize only — no structural churn
                    refreshAnyPreview(this, false);
                    requestRedraw(this, true);
                }
            } catch (_) {}
            return r;
        };

        const origConf = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const rr = origConf ? origConf.apply(this, arguments) : undefined;
            try {
                if (this.crop) {
                    // saved workflows may carry the old narrow width: re-apply minimums
                    try {
                        this.size[0] = Math.max(Number(this.size && this.size[0]) || 0, this.crop.deck ? DECK_MIN_W : MIN_W);
                        this.size[1] = Math.max(Number(this.size && this.size[1]) || 0, layoutOf(this).H);
                    } catch (_) {}
                    this.crop.loaded = false;
                    ensureLoaded(this);
                    syncOutputSlots(this);   // slot count follows the saved layer count
                    if (this.crop.deck) syncDeckInputs(this);
                    clampAllBoxes(this);
                    refreshAnyPreview(this, true);
                    requestRedraw(this, true);
                }
            } catch (_) {}
            return rr;
        };
    },

    async setup() {
        // wheel over a node's canvas area = per-layer image zoom around the cursor
        try {
            window.addEventListener("wheel", (ev) => {
                try {
                    const cv = app && app.canvas;
                    if (!cv || !cv.graph_mouse) return;
                    const gm = cv.graph_mouse;
                    for (const node of cropNodes.slice()) {
                        const c = node.crop;
                        if (!c || !c.state || !node.pos) continue;
                        const lx = gm[0] - node.pos[0], ly = gm[1] - node.pos[1];
                        // CropDeck: wheel over the thumbnail block SCROLLS it (instead of zooming)
                        const tza = (c.ui.zones || []).find((z) => z.id === "thumbarea");
                        if (tza && lx >= tza.x && lx <= tza.x + tza.w && ly >= tza.y && ly <= tza.y + tza.h) {
                            const dyT = ev.deltaY * (ev.deltaMode === 1 ? 33 : ev.deltaMode === 2 ? 400 : 1);
                            c.ui.thumbScroll = clamp((Number(c.ui.thumbScroll) || 0) + dyT * 0.5, 0, Number(tza.data) || 0);
                            requestRedraw(node, true);
                            ev.preventDefault();
                            ev.stopPropagation();
                            break;
                        }
                        const zone = (c.ui.zones || []).find((z) => z.id === "canvas");
                        if (!zone || lx < zone.x || lx > zone.x + zone.w || ly < zone.y || ly > zone.y + zone.h) continue;
                        const act = activeLayer(node);
                        const fit = fitOf(node, layoutOf(node));
                        if (!act || !fit) break;
                        const z1 = clamp(Number(act.z) || 1, 0.02, 25);
                        const dyPix = ev.deltaY * (ev.deltaMode === 1 ? 33 : ev.deltaMode === 2 ? 400 : 1);
                        const z2 = clamp(z1 * Math.exp(-dyPix * 0.001), 0.02, 25);
                        if (z2 === z1) break;
                        // keep the point under the cursor fixed: pan' = P - V - k*(P - V - pan)
                        const vx = (lx - zone.x - fit.ox) / fit.s, vy = (ly - zone.y - fit.oy) / fit.s;
                        const Vx = fit.vd.w / 2, Vy = fit.vd.h / 2, kk = z2 / z1;
                        act.px = vx - Vx - kk * (vx - Vx - (Number(act.px) || 0));
                        act.py = vy - Vy - kk * (vy - Vy - (Number(act.py) || 0));
                        act.z = z2;
                        scheduleViewRebuild(node);
                        commitState(node);
                        requestRedraw(node, true);
                        ev.preventDefault();
                        ev.stopPropagation();
                        break;
                    }
                } catch (_) {}
            }, { capture: true, passive: false });
        } catch (_) {}
        // module-level cache: remember every node's IMAGE output URL after execution
        try {
            api.addEventListener("executed", (ev) => {
                try {
                    const d = ev && ev.detail;
                    if (d && d.data) {
                        for (const nid of Object.keys(d.data)) {
                            const outs = d.data[nid] && d.data[nid].outputs;
                            if (!outs) continue;
                            for (const k of Object.keys(outs)) {
                                const v = Array.isArray(outs[k]) ? outs[k][0] : outs[k];
                                if (v && typeof v === "object" && v.filename) {
                                    imgCache.set(String(nid),
                                        "/view?filename=" + encodeURIComponent(v.filename) +
                                        "&subfolder=" + encodeURIComponent(v.subfolder || "") +
                                        "&type=" + encodeURIComponent(v.type || "temp"));
                                }
                            }
                        }
                    }
                } catch (_) {}
                for (const n of cropNodes.slice()) {
                    try { if (n.graph) refreshAnyPreview(n, true); } catch (_) {}
                }
            });
        } catch (_) {}
    },
});
