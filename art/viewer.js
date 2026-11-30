// Deep-zoom viewer: OpenSeadragon with a quiet, custom set of controls.
//
// With a mouse, the painting follows the cursor: once zoomed in, the cursor's
// position on screen maps to the same position on the painting, so moving the
// mouse is all it takes to look around. Scroll or click zooms. Touch keeps the
// usual drag and pinch.
import { cmPerImagePixel, decodeView, encodeView, scaleBar } from "./lib/view.js?v=8b8d175375";

const root = document.documentElement;
root.classList.remove("no-js");

const work = JSON.parse(document.getElementById("work-data").textContent);
const stage = document.getElementById("stage");
const preview = document.querySelector(".preview");
const status = document.getElementById("status");
const scaleBarEl = document.querySelector(".scale-bar");
const scaleText = document.querySelector(".scale-text");
const label = document.querySelector(".label");
const map = document.querySelector(".map");
const mapFrame = document.querySelector(".map-frame");
const hint = document.querySelector(".hint");

const { width, height, tileSize, overlap, format } = work.tiles;

// Layout values read once (and again on resize): reading them inside the
// motion loop would force a style recalculation on every frame.
let cachedInsets = null;
let mapSize = null;
const mmPerImagePixel = cmPerImagePixel(work) * 10;
const finePointer = matchMedia("(hover: hover) and (pointer: fine)").matches;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

const viewer = OpenSeadragon({
  element: stage,
  tileSources: createTileSource(),
  crossOriginPolicy: "Anonymous",
  showNavigationControl: false,
  viewportMargins: insets(),
  preserveImageSizeOnResize: true,
  visibilityRatio: 0.6,
  constrainDuringPan: true,
  minZoomImageRatio: 0.8,
  maxZoomPixelRatio: 1.5,
  animationTime: reduceMotion ? 0.05 : 0.65,
  springStiffness: 6.5,
  blendTime: reduceMotion ? 0 : 0.25,
  // Each cached tile is a 4 MB texture; a screen needs about 20, so keep video memory modest.
  maxImageCacheCount: finePointer ? 96 : 32,
  tileRetryMax: 2,
  // The mouse is handled below; OpenSeadragon keeps touch and pen.
  gestureSettingsMouse: { scrollToZoom: false, clickToZoom: false, dblClickToZoom: false, dragToPan: false, flickEnabled: false },
  // Touch and pen are handled below too, so they share the same motion and edges.
  gestureSettingsTouch: { dragToPan: false, pinchToZoom: false, flickEnabled: false, clickToZoom: false, dblClickToZoom: false, dblClickDragToZoom: false, pinchRotate: false },
  gestureSettingsPen: { dragToPan: false, pinchToZoom: false, flickEnabled: false, clickToZoom: false, dblClickToZoom: false, dblClickDragToZoom: false, pinchRotate: false },
});

/**
 * The Deep Zoom pyramid, with tiles decoded off the main thread before they
 * reach the renderer. By default a new tile is decoded synchronously the first
 * time it is drawn, and a 1024 px JPEG can take long enough to drop frames
 * mid-pan; image.decode() does that work in the background instead.
 */
function createTileSource() {
  const source = new OpenSeadragon.DziTileSource({
    width,
    height,
    tileSize,
    tileOverlap: overlap,
    tilesUrl: `${tileBase()}/${work.tileVersion}/${work.slug}_files/`,
    fileFormat: format,
  });
  source.downloadTileStart = (job) => {
    const image = new Image();
    image.decoding = "async";
    if (typeof job.crossOriginPolicy === "string") image.crossOrigin = job.crossOriginPolicy;
    job.userData.image = image;
    image.src = job.src;
    image.decode().then(
      () => {
        if (!job.userData.aborted) job.finish(image, null, "image");
      },
      () => {
        if (!job.userData.aborted) job.fail("Tile could not be loaded.", null);
      },
    );
  };
  source.downloadTileAbort = (job) => {
    job.userData.aborted = true;
    if (job.userData.image) job.userData.image.src = "";
  };
  return source;
}

// ?debug exposes the viewer, and the motion loop's cost per frame, for measuring.
const debug = new URLSearchParams(location.search).has("debug");
if (debug) {
  window.artViewer = viewer;
  window.artMotionCost = [];
}

// Rotate and flip are OpenSeadragon defaults that don't belong in a gallery.
viewer.addHandler("canvas-key", (event) => {
  if (event.originalEvent.code === "KeyR" || event.originalEvent.code === "KeyF") {
    event.preventDefaultAction = true;
  }
});

// A shared link opens at its spot; the cursor only takes over once the visitor zooms.
let followCursor = true;

viewer.addOnceHandler("open", () => {
  const restored = decodeView(location.hash);
  if (restored) {
    // The preview shows the whole painting, which no longer matches the view.
    applyView(restored, true);
    preview.remove();
    followCursor = false;
  }
  const image = viewer.world.getItemAt(0);
  const onLoaded = () => viewer.addOnceHandler("update-viewport", retirePreview);
  if (typeof image.whenFullyLoaded === "function") image.whenFullyLoaded(onLoaded);
  else image.addOnceHandler("fully-loaded-change", onLoaded);
  setTimeout(retirePreview, 10000);
  update();
});

viewer.addHandler("open-failed", () => showStatus("This painting could not be loaded."));
viewer.addHandler("animation-start", () => {
  if (viewer.world.getItemCount()) retirePreview();
});
viewer.addHandler("update-viewport", update);
viewer.addHandler("animation-finish", scheduleRemember);

let failedTiles = 0;
viewer.addHandler("tile-load-failed", () => {
  failedTiles += 1;
  if (failedTiles === 6) showStatus("Some detail could not be loaded. Check your connection.");
});

window.addEventListener("hashchange", () => {
  const view = decodeView(location.hash);
  if (view) applyView(view, false);
});

window.addEventListener("resize", () => {
  cachedInsets = null;
  mapSize = null;
  viewer.viewport.setMargins(insets());
  // At the whole-painting view (for example after rotating a phone), fit it again.
  if (viewer.world.getItemCount() && !zoomedIn()) {
    stopMotion();
    viewer.viewport.goHome(true);
  }
});

function tileBase() {
  const local = /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+)$/.test(location.hostname);
  const configured = document.querySelector('meta[name="art-tiles"]')?.content.trim();
  // On a development machine tiles come from the local build; ?tiles=live uses the real host.
  const forceLive = new URLSearchParams(location.search).get("tiles") === "live";
  if ((local && !forceLive) || !configured) return `${location.origin}/art-tiles/public`;
  return configured.replace(/\/$/, "");
}

function insets() {
  return cachedInsets ?? (cachedInsets = readInsets());
}

function readInsets() {
  const style = getComputedStyle(root);
  const px = (name) => parseFloat(style.getPropertyValue(name)) || 0;
  const safe = safeArea();
  return {
    top: px("--inset-top") + safe.top,
    right: px("--inset-right") + safe.right,
    bottom: px("--inset-bottom") + safe.bottom,
    left: px("--inset-left") + safe.left,
  };
}

/** The notch and home-indicator areas, in pixels (env() can only be read via an element). */
function safeArea() {
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:fixed;visibility:hidden;pointer-events:none;" +
    "padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)";
  document.body.append(probe);
  const style = getComputedStyle(probe);
  const area = {
    top: parseFloat(style.paddingTop) || 0,
    right: parseFloat(style.paddingRight) || 0,
    bottom: parseFloat(style.paddingBottom) || 0,
    left: parseFloat(style.paddingLeft) || 0,
  };
  probe.remove();
  return area;
}

function retirePreview() {
  if (!preview.isConnected || preview.classList.contains("is-done")) return;
  preview.classList.add("is-done");
  setTimeout(() => preview.remove(), 800);
}

function showStatus(text) {
  status.textContent = text;
  status.hidden = false;
}

// ------------------------------------------------------------ motion
//
// One loop drives zoom and pan together on critically damped springs, so the
// view gathers speed, glides, and settles without overshoot. Zoom runs in log
// space so each step feels the same size, and while it changes, the point
// under the cursor stays under the cursor.

// Cursor steering: speed is a smooth gradient across the screen. It is zero
// at the centre and rises continuously toward the edges, gently at first
// and more steeply further out, so there are no zone boundaries to feel.
/** A tiny calm spot at the centre, so a resting hand never drifts (share of the half-screen). */
const STILL = 0.05;
/** Where full speed is reached, as a share of the half-screen. */
const FULL = 0.97;
/** Shape of the gradient: higher is gentler near the centre. */
const CURVE = 1.8;
/** Past this distance the cursor shows its direction chevron. */
const SHOW_DIRECTION = 0.18;
/** Glide speed at the edge, in screen pixels per second, at the whole-painting zoom. */
const TOP_SPEED = 1300;
/** How quickly the glide gathers or loses speed (seconds to reach about two thirds). */
const EASE_TIME = 0.22;
/** How quickly the view eases back when it overhangs the painting's edge (seconds). */
const EDGE_EASE = 0.16;
/** How long a touch flick takes to lose about two thirds of its speed (seconds); close to iOS. */
const FLING_TAU = 0.45;

const motion = {
  frame: 0, last: 0, lz: 0, vlz: 0, tlz: 0, x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0, anchor: null,
  dx: 0, dy: 0, // current glide velocity from the cursor zones, in screen px/s
  fx: 0, fy: 0, // momentum from a touch flick, in screen px/s
};

let pointer = null; // last mouse position inside the stage, in CSS pixels
// After a zoom, gliding waits until the cursor deliberately moves away from
// where the zoom happened, so zooming near an edge stays a clean zoom.
let glideHold = null;
const GLIDE_RELEASE_PX = 28;

function targetZoom() {
  return motion.frame ? Math.exp(motion.tlz) : viewer.viewport.getZoom();
}

/** True when the view is, or is heading, closer than the whole painting. */
function zoomedIn() {
  return targetZoom() > viewer.viewport.getHomeZoom() * 1.01;
}

/** True when the view on screen right now is closer than the whole painting. */
function zoomedInNow() {
  return viewer.viewport.getZoom(true) > viewer.viewport.getHomeZoom() * 1.01;
}

/**
 * Screen geometry at zoom z, in viewport units: how far the screen reaches
 * from the view's centre in each direction, and the size of one pixel.
 * OpenSeadragon's centre sits in the middle of the inset area, not the screen.
 */
function geometry(z) {
  const viewport = viewer.viewport;
  const size = viewport.getContainerSize();
  const m = insets();
  const innerW = size.x - m.left - m.right;
  const innerH = size.y - m.top - m.bottom;
  const unit = (viewport.getBounds(true).width / innerW) * (viewport.getZoom(true) / z);
  return {
    unit,
    size,
    centrePx: { x: m.left + innerW / 2, y: m.top + innerH / 2 },
    left: (m.left + innerW / 2) * unit,
    right: (m.right + innerW / 2) * unit,
    top: (m.top + innerH / 2) * unit,
    bottom: (m.bottom + innerH / 2) * unit,
  };
}

/** Keep the screen filled with painting; centre it on any axis where it fits. */
function clampCentre(x, y, z) {
  const g = geometry(z);
  const image = viewer.world.getItemAt(0).getBounds();
  const home = viewer.viewport.getHomeBounds().getCenter();
  const axis = (value, start, length, before, after, rest) =>
    before + after >= length ? rest : Math.min(start + length - after, Math.max(start + before, value));
  return {
    x: axis(x, image.x, image.width, g.left, g.right, home.x),
    y: axis(y, image.y, image.height, g.top, g.bottom, home.y),
  };
}

/**
 * Where the view should rest relative to the painting's edges, on each axis:
 * where the painting is larger than the screen, no wall may show beside it;
 * where it is smaller, it rests centred, a rule that is relaxed while zooming
 * (fillOnly) so the point under the cursor never moves.
 * The motion loop eases toward this softly, so changes in rule never jump.
 */
function holdOnPainting(x, y, g, fillOnly = false) {
  const image = viewer.world.getItemAt(0).getBounds();
  const home = viewer.viewport.getHomeBounds().getCenter();
  const axis = (value, start, length, before, after, rest) => {
    const a = start + before;
    const b = start + length - after;
    // Smaller than the screen on this axis: free while zooming, otherwise centred.
    if (a > b) return fillOnly ? value : rest;
    return Math.min(b, Math.max(a, value));
  };
  return {
    x: axis(x, image.x, image.width, g.left, g.right, home.x),
    y: axis(y, image.y, image.height, g.top, g.bottom, home.y),
  };
}

/** The centre that shows fraction (u, v) of the painting at the same fraction of the screen. */
function targetFor(u, v) {
  const z = targetZoom();
  const g = geometry(z);
  const image = viewer.world.getItemAt(0).getBounds();
  const axis = (start, length, before, after, t) =>
    before + after >= length ? start + length / 2 : start + before + t * (length - before - after);
  return {
    x: axis(image.x, image.width, g.left, g.right, u),
    y: axis(image.y, image.height, g.top, g.bottom, v),
  };
}

function startMotion() {
  if (motion.frame) return;
  // The placeholder shows the resting view; it must not sit over a moving one.
  retirePreview();
  const viewport = viewer.viewport;
  const centre = viewport.getCenter(true);
  const zoom = viewport.getZoom(true);
  Object.assign(motion, {
    x: centre.x, y: centre.y, vx: 0, vy: 0, tx: centre.x, ty: centre.y,
    lz: Math.log(zoom), vlz: 0, tlz: Math.log(zoom), anchor: null, last: performance.now(),
  });
  // Take over from any animation OpenSeadragon has in flight.
  viewport.zoomTo(zoom, null, true);
  viewport.panTo(centre, true);
  motion.frame = requestAnimationFrame(stepMotion);
}

function stopMotion() {
  cancelAnimationFrame(motion.frame);
  motion.frame = 0;
  motion.anchor = null;
  motion.fx = 0;
  motion.fy = 0;
}

function panTarget({ x, y }) {
  startMotion();
  motion.anchor = null;
  motion.tx = x;
  motion.ty = y;
}

function stepMotion(now) {
  if (debug) {
    const started = performance.now();
    stepMotionFrame(now);
    window.artMotionCost.push(performance.now() - started);
    return;
  }
  stepMotionFrame(now);
}

function stepMotionFrame(now) {
  const viewport = viewer.viewport;
  const dt = Math.min(0.034, (now - motion.last) / 1000);
  motion.last = now;
  const spring = (position, velocity, target, omega) => {
    const v = velocity + (omega * omega * (target - position) - 2 * omega * velocity) * dt;
    return [position + v * dt, v];
  };

  [motion.lz, motion.vlz] = spring(motion.lz, motion.vlz, motion.tlz, reduceMotion ? 60 : 12);
  const zoom = Math.exp(motion.lz);
  // Deeper in, glide a little longer so long moves stay readable.
  const depth = Math.log2(Math.max(1, zoom / viewport.getHomeZoom()));
  const omega = reduceMotion ? 60 : 11 / (1 + 0.1 * depth);

  const zoomSettled = Math.abs(motion.tlz - motion.lz) < 1e-4 && Math.abs(motion.vlz) < 1e-3;

  // Cursor zones: ease the glide velocity toward what the cursor asks for.
  const wanted = zoneVelocity(depth);
  const blend = 1 - Math.exp(-dt / (reduceMotion ? 0.01 : EASE_TIME));
  motion.dx += (wanted.x - motion.dx) * blend;
  motion.dy += (wanted.y - motion.dy) * blend;
  const asking = wanted.x !== 0 || wanted.y !== 0;
  // Let a fading glide run all the way down instead of cutting it off.
  if (!asking && Math.hypot(motion.dx, motion.dy) < 0.5) {
    motion.dx = 0;
    motion.dy = 0;
  }
  const drifting = motion.dx !== 0 || motion.dy !== 0;
  const g = geometry(zoom); // once per frame
  if (drifting) {
    if (motion.anchor) {
      motion.anchor.sx -= motion.dx * dt;
      motion.anchor.ex -= motion.dx * dt;
      motion.anchor.sy -= motion.dy * dt;
      motion.anchor.ey -= motion.dy * dt;
    } else {
      motion.tx += motion.dx * dt * g.unit;
      motion.ty += motion.dy * dt * g.unit;
      motion.x = motion.tx;
      motion.y = motion.ty;
      motion.vx = 0;
      motion.vy = 0;
    }
  }
  // Momentum from a touch flick: glides on and slows like a phone scroll view.
  const flinging = motion.fx !== 0 || motion.fy !== 0;
  if (flinging) {
    if (motion.anchor) {
      motion.anchor.sx -= motion.fx * dt;
      motion.anchor.ex -= motion.fx * dt;
      motion.anchor.sy -= motion.fy * dt;
      motion.anchor.ey -= motion.fy * dt;
    } else {
      motion.tx += motion.fx * dt * g.unit;
      motion.ty += motion.fy * dt * g.unit;
      motion.x = motion.tx;
      motion.y = motion.ty;
      motion.vx = 0;
      motion.vy = 0;
    }
    const decay = Math.exp(-dt / (reduceMotion ? 0.01 : FLING_TAU));
    motion.fx *= decay;
    motion.fy *= decay;
    if (Math.hypot(motion.fx, motion.fy) < 3) {
      motion.fx = 0;
      motion.fy = 0;
    }
  }
  if (motion.anchor) {
    // The cursor's offset from the centre blends from where the zoom began to
    // where it must end (kept on the painting) as the zoom progresses, so the
    // first frame starts exactly where the view is.
    const a = motion.anchor;
    const span = a.lz1 - a.lz0;
    const f = Math.abs(span) < 1e-9 ? 1 : Math.min(1, Math.max(0, (motion.lz - a.lz0) / span));
    motion.x = a.x - (a.sx + (a.ex - a.sx) * f) * g.unit;
    motion.y = a.y - (a.sy + (a.ey - a.sy) * f) * g.unit;
    motion.vx = 0;
    motion.vy = 0;
    if (zoomSettled) {
      motion.tx = motion.x;
      motion.ty = motion.y;
      motion.anchor = null;
    }
  } else {
    [motion.x, motion.vx] = spring(motion.x, motion.vx, motion.tx, omega);
    [motion.y, motion.vy] = spring(motion.y, motion.vy, motion.ty, omega);
  }

  // Soft edges: each frame, ease part of the way back onto the painting
  // rather than snapping. A zoom keeps the point under the cursor exactly in
  // place, the painting may overhang for a moment, then it settles.
  const held = holdOnPainting(motion.x, motion.y, g, Boolean(motion.anchor));
  const pull = 1 - Math.exp(-dt / (reduceMotion ? 0.01 : EDGE_EASE));
  const cx = (held.x - motion.x) * pull;
  const cy = (held.y - motion.y) * pull;
  if (cx !== 0 || cy !== 0) {
    if (motion.anchor) {
      const a = motion.anchor;
      a.sx -= cx / g.unit;
      a.ex -= cx / g.unit;
      a.sy -= cy / g.unit;
      a.ey -= cy / g.unit;
    }
    motion.x += cx;
    motion.y += cy;
    motion.tx += cx;
    motion.ty += cy;
    // A glide pushing into an edge stops there; a flick dies quickly against it.
    if (cx * motion.dx < 0) motion.dx = 0;
    if (cy * motion.dy < 0) motion.dy = 0;
    if (cx * motion.fx < 0) motion.fx *= Math.exp(-dt / 0.05);
    if (cy * motion.fy < 0) motion.fy *= Math.exp(-dt / 0.05);
  }
  const onPainting = Math.hypot(held.x - motion.x, held.y - motion.y) < g.unit * 0.1;

  viewport.zoomTo(zoom, null, true);
  viewport.panTo(new OpenSeadragon.Point(motion.x, motion.y), true);

  // Stop once what is left is under a tenth of a screen pixel.
  const pixel = g.unit;
  const panSettled =
    Math.hypot(motion.tx - motion.x, motion.ty - motion.y) < pixel * 0.1 &&
    Math.hypot(motion.vx, motion.vy) * 0.016 < pixel * 0.1;
  if (zoomSettled && panSettled && onPainting && !motion.anchor && !drifting && !flinging && !wantsDrift()) {
    viewport.zoomTo(Math.exp(motion.tlz), null, true);
    viewport.panTo(new OpenSeadragon.Point(motion.tx, motion.ty), true);
    motion.frame = 0;
    scheduleRemember();
    return;
  }
  motion.frame = requestAnimationFrame(stepMotion);
}

function goHome() {
  stopMotion();
  viewer.viewport.goHome();
}

/** Zoom by a factor; with a cursor position, the point under it stays put. */
function zoomAt(factor, at) {
  const viewport = viewer.viewport;
  const home = viewport.getHomeZoom();
  let zoom = Math.min(viewport.getMaxZoom(), Math.max(home, targetZoom() * factor));
  // Close to the whole painting, land on it exactly, on the same smooth spring.
  if (zoom <= home * 1.01) zoom = home;
  followCursor = true;
  dismissHint();
  startMotion();
  motion.tlz = Math.log(zoom);
  const g = geometry(zoom);
  if (at) {
    glideHold = { x: at.x, y: at.y };
    const point = viewport.pointFromPixel(new OpenSeadragon.Point(at.x, at.y), true);
    const now = geometry(Math.exp(motion.lz));
    const ox = at.x - g.centrePx.x;
    const oy = at.y - g.centrePx.y;
    // The point under the cursor stays exactly put; the painting's edges dock
    // against the screen's edges frame by frame (holdOnPainting) only once
    // they reach them. Zooming all the way out blends to the centred view.
    const end = zoom === home ? viewport.getHomeBounds().getCenter() : { x: point.x - ox * g.unit, y: point.y - oy * g.unit };
    motion.anchor = {
      x: point.x,
      y: point.y,
      sx: (point.x - motion.x) / now.unit, // offsets (screen px) now…
      sy: (point.y - motion.y) / now.unit,
      ex: (point.x - end.x) / g.unit, // …and at the end
      ey: (point.y - end.y) / g.unit,
      lz0: motion.lz,
      lz1: Math.log(zoom),
    };
  } else {
    motion.anchor = null;
    const end = clampCentre(motion.tx, motion.ty, zoom);
    motion.tx = end.x;
    motion.ty = end.y;
  }
}

/** Where the cursor sits relative to the screen's centre, -1 to 1 on each axis. */
function zoneOffset() {
  if (!pointer) return null;
  const size = viewer.viewport.getContainerSize();
  return { x: (pointer.x - size.x / 2) / (size.x / 2), y: (pointer.y - size.y / 2) / (size.y / 2) };
}

/** Glide velocity the cursor asks for, in screen px/s; zero in the still zone. */
function zoneVelocity(depth) {
  const offset = zoneOffset();
  if (!offset || glideHold || !followCursor || !zoomedIn() || mapDragging) return { x: 0, y: 0 };
  const r = Math.hypot(offset.x, offset.y);
  if (r <= STILL) return { x: 0, y: 0 };
  const t = Math.min(1, (r - STILL) / (FULL - STILL));
  const eased = t ** CURVE;
  // Deeper in there is more painting to cross, so the top speed rises gently.
  const speed = TOP_SPEED * (1 + 0.14 * depth) * eased;
  const size = viewer.viewport.getContainerSize();
  // Direction in screen space (the offset is per-axis normalised, so undo that).
  const dirX = offset.x * size.x;
  const dirY = offset.y * size.y;
  const length = Math.hypot(dirX, dirY) || 1;
  return { x: (dirX / length) * speed, y: (dirY / length) * speed };
}

function wantsDrift() {
  const offset = zoneOffset();
  return Boolean(offset && !glideHold && followCursor && zoomedIn() && Math.hypot(offset.x, offset.y) > STILL);
}

/** Show which way the view will glide, as a chevron inside the ring cursor. */
const DIRECTIONS = ["e", "se", "s", "sw", "w", "nw", "n", "ne"];
function updateZoneCursor() {
  const offset = zoneOffset();
  let direction = "";
  if (offset && !glideHold && followCursor && zoomedIn() && Math.hypot(offset.x, offset.y) > SHOW_DIRECTION) {
    const size = viewer.viewport.getContainerSize();
    const angle = Math.atan2(offset.y * size.y, offset.x * size.x);
    direction = DIRECTIONS[(Math.round(angle / (Math.PI / 4)) + 8) % 8];
  }
  if (root.dataset.glide !== direction) root.dataset.glide = direction;
}

function stagePoint(event) {
  const rect = stage.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

stage.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "mouse") return;
  pointer = stagePoint(event);
  if (glideHold && Math.hypot(pointer.x - glideHold.x, pointer.y - glideHold.y) > GLIDE_RELEASE_PX) glideHold = null;
  showCursor();
  updateZoneCursor();
  if (wantsDrift()) startMotion();
});

stage.addEventListener("pointerleave", (event) => {
  if (event.pointerType === "mouse") {
    pointer = null;
    updateZoneCursor();
  }
});

stage.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
    // Trackpad pinch arrives as a ctrl+wheel with small deltas.
    const speed = event.ctrlKey ? 0.012 : 0.0022;
    const delta = Math.max(-120, Math.min(120, event.deltaY * unit));
    pointer = stagePoint(event);
    showCursor();
    zoomAt(Math.exp(-delta * speed), pointer);
  },
  { passive: false },
);

viewer.addHandler("canvas-click", (event) => {
  if (event.pointerType !== "mouse" || !event.quick) return;
  event.preventDefaultAction = true;
  const at = { x: event.position.x, y: event.position.y };
  const atMax = targetZoom() >= viewer.viewport.getMaxZoom() * 0.98;
  if (event.originalEvent.shiftKey || event.originalEvent.altKey) zoomAt(1 / 2.2, at);
  else zoomAt(atMax ? 1 / 2.2 : 2.2, at);
});

// ------------------------------------------------------------------- touch
//
// The painting sticks to the finger: drags move it 1:1 with no lag, pinches
// zoom about the point between the fingers. Past an edge or a zoom limit it
// resists like a rubber band and springs back on release; a flick carries on
// with momentum and slows naturally. A double tap zooms in where tapped.

const fingers = new Map(); // pointerId -> position in the stage, CSS px
let gesture = null;
let gestureFrame = 0;
let tap = null; // the current touch, while it could still be a tap
let lastTap = null; // the previous tap, for double taps

const isTouch = (event) => event.pointerType === "touch" || event.pointerType === "pen";

/** Midpoint of the first two fingers, and the distance between them. */
function fingerCentre() {
  const points = [...fingers.values()];
  const a = points[0];
  const b = points[Math.min(1, points.length - 1)];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
}

/** iOS-style rubber band: the further past the edge, the stronger the resistance. */
function rubber(overshoot, size) {
  if (overshoot === 0) return 0;
  const pulled = (1 - 1 / ((Math.abs(overshoot) * 0.55) / size + 1)) * size;
  return Math.sign(overshoot) * pulled;
}

/** Start (or restart, when a finger is added or lifted) from the view as it is now. */
function beginGesture() {
  stopMotion();
  retirePreview();
  const viewport = viewer.viewport;
  const centre = fingerCentre();
  gesture = {
    start: centre,
    zoom: viewport.getZoom(true),
    point: viewport.pointFromPixel(new OpenSeadragon.Point(centre.x, centre.y), true),
    samples: [],
    last: centre,
  };
}

function applyGesture() {
  gestureFrame = 0;
  if (!gesture || !fingers.size) return;
  const viewport = viewer.viewport;
  const home = viewport.getHomeZoom();
  const max = viewport.getMaxZoom();
  const centre = fingerCentre();
  gesture.last = centre;
  const pinching = fingers.size > 1 && gesture.start.distance > 0;
  let zoom = gesture.zoom * (pinching ? centre.distance / gesture.start.distance : 1);
  if (zoom < home) zoom = home * (zoom / home) ** 0.35; // resist past the limits
  if (zoom > max) zoom = max * (zoom / max) ** 0.35;
  const g = geometry(zoom);
  // Keep the point that was under the fingers under the fingers.
  let x = gesture.point.x - (centre.x - g.centrePx.x) * g.unit;
  let y = gesture.point.y - (centre.y - g.centrePx.y) * g.unit;
  const held = holdOnPainting(x, y, g);
  x = held.x + rubber(x - held.x, g.size.x * g.unit);
  y = held.y + rubber(y - held.y, g.size.y * g.unit);
  viewport.zoomTo(zoom, null, true);
  viewport.panTo(new OpenSeadragon.Point(x, y), true);
  const now = performance.now();
  gesture.samples.push({ t: now, x, y, unit: g.unit });
  while (gesture.samples.length > 2 && now - gesture.samples[0].t > 100) gesture.samples.shift();
}

function endGesture() {
  const samples = gesture ? gesture.samples : [];
  const at = gesture ? gesture.last : null;
  gesture = null;
  startMotion();
  const viewport = viewer.viewport;
  const zoom = viewport.getZoom(true);
  // Spring back inside the zoom limits, about the last point between the fingers.
  if (zoom < viewport.getHomeZoom() * 0.999) zoomAt(viewport.getHomeZoom() / zoom, at);
  else if (zoom > viewport.getMaxZoom() * 1.001) zoomAt(viewport.getMaxZoom() / zoom, at);
  // Carry on with the finger's speed if it was still moving when lifted.
  if (samples.length >= 2) {
    const first = samples[0];
    const last = samples[samples.length - 1];
    const seconds = (last.t - first.t) / 1000;
    if (seconds > 0.008 && performance.now() - last.t < 80) {
      const cap = 9000;
      motion.fx = Math.max(-cap, Math.min(cap, (last.x - first.x) / seconds / last.unit));
      motion.fy = Math.max(-cap, Math.min(cap, (last.y - first.y) / seconds / last.unit));
    }
  }
  scheduleRemember();
}

stage.addEventListener(
  "pointerdown",
  (event) => {
    if (!isTouch(event)) return;
    const point = stagePoint(event);
    fingers.set(event.pointerId, point);
    tap = fingers.size === 1 ? { t: performance.now(), x: point.x, y: point.y, moved: false } : null;
    beginGesture();
  },
  { capture: true },
);

stage.addEventListener(
  "pointermove",
  (event) => {
    if (!fingers.has(event.pointerId)) return;
    const point = stagePoint(event);
    fingers.set(event.pointerId, point);
    if (tap && Math.hypot(point.x - tap.x, point.y - tap.y) > 10) tap.moved = true;
    // One update per frame, however fast the touch screen reports.
    if (!gestureFrame) gestureFrame = requestAnimationFrame(applyGesture);
  },
  { capture: true },
);

function liftFinger(event) {
  if (!fingers.has(event.pointerId)) return;
  if (gestureFrame) {
    cancelAnimationFrame(gestureFrame);
    applyGesture(); // use the finger's final position
  }
  fingers.delete(event.pointerId);
  if (fingers.size) {
    beginGesture(); // carry on with the remaining finger
    return;
  }
  endGesture();
  const wasTap = event.type === "pointerup" && tap && !tap.moved && performance.now() - tap.t < 300;
  if (wasTap) {
    const now = performance.now();
    if (lastTap && now - lastTap.t < 320 && Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) < 40) {
      const atMax = targetZoom() >= viewer.viewport.getMaxZoom() * 0.98;
      zoomAt(atMax ? 1 / 2.5 : 2.5, { x: tap.x, y: tap.y });
      lastTap = null;
    } else {
      lastTap = { t: now, x: tap.x, y: tap.y };
    }
  }
  tap = null;
}

stage.addEventListener("pointerup", liftFinger, { capture: true });
stage.addEventListener("pointercancel", liftFinger, { capture: true });

// ------------------------------------------------------------- preview panel

let mapDragging = false;

function updateMap() {
  const viewport = viewer.viewport;
  const show = zoomedInNow();
  map.classList.toggle("is-shown", show);
  if (!show) return;
  const image = viewer.world.getItemAt(0).getBounds(true);
  const view = viewport.getBounds(true);
  const left = Math.max(0, (view.x - image.x) / image.width);
  const top = Math.max(0, (view.y - image.y) / image.height);
  const right = Math.min(1, (view.x + view.width - image.x) / image.width);
  const bottom = Math.min(1, (view.y + view.height - image.y) / image.height);
  mapSize ??= { w: map.clientWidth, h: map.clientHeight };
  // Moved with a transform so the browser only recomposites, never re-lays out.
  mapFrame.style.transform = `translate(${(left * mapSize.w).toFixed(2)}px, ${(top * mapSize.h).toFixed(2)}px)`;
  mapFrame.style.width = `${(Math.max(0, right - left) * mapSize.w).toFixed(2)}px`;
  mapFrame.style.height = `${(Math.max(0, bottom - top) * mapSize.h).toFixed(2)}px`;
}

function panToMap(event) {
  const rect = map.getBoundingClientRect();
  // A small margin inside the panel reaches the painting's edges easily.
  const edge = 0.06;
  const fraction = (value) => Math.min(1, Math.max(0, (value - edge) / (1 - 2 * edge)));
  const u = fraction((event.clientX - rect.left) / rect.width);
  const v = fraction((event.clientY - rect.top) / rect.height);
  // Hand the view over to the panel until the cursor returns to the painting.
  followCursor = false;
  const target = targetFor(u, v);
  if (mapDragging && event.type === "pointermove") {
    stopMotion();
    viewer.viewport.panTo(new OpenSeadragon.Point(target.x, target.y), true);
  } else {
    panTarget(target);
  }
  viewer.viewport.applyConstraints();
}

map.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "mouse") return;
  event.preventDefault();
  mapDragging = true;
  map.setPointerCapture(event.pointerId);
  panToMap(event);
});
// With a mouse the panel needs no click: hovering over it moves the view there.
map.addEventListener("pointermove", (event) => {
  if (mapDragging || event.pointerType === "mouse") panToMap(event);
});
map.addEventListener("pointerup", () => {
  mapDragging = false;
});
map.addEventListener("pointercancel", () => {
  mapDragging = false;
});
// Back on the painting, the cursor leads again.
stage.addEventListener("pointerenter", (event) => {
  if (event.pointerType === "mouse" && !mapDragging && zoomedIn()) followCursor = true;
});

// ------------------------------------------------------------- shareable views

function currentView() {
  const viewport = viewer.viewport;
  const centre = viewport.viewportToImageCoordinates(viewport.getCenter(true));
  return {
    x: centre.x / width,
    y: centre.y / height,
    zoom: viewport.viewportToImageZoom(viewport.getZoom(true)),
  };
}

function applyView({ x, y, zoom }, immediately) {
  stopMotion();
  const viewport = viewer.viewport;
  viewport.zoomTo(viewport.imageToViewportZoom(zoom), null, immediately);
  viewport.panTo(viewport.imageToViewportCoordinates(x * width, y * height), immediately);
  viewport.applyConstraints(immediately);
}

// Following the cursor ends many small animations; Safari limits how often
// the address can change, so settle first.
let rememberTimer = 0;
function scheduleRemember() {
  clearTimeout(rememberTimer);
  rememberTimer = setTimeout(rememberView, 500);
}

function rememberView() {
  const base = location.pathname + location.search;
  const url = zoomedInNow() ? base + encodeView(currentView()) : base;
  if (url !== base + location.hash) history.replaceState(history.state, "", url);
}

// ------------------------------------------------------------------- controls

let lastScale = "";
function update() {
  const viewport = viewer.viewport;
  const imageZoom = viewport.viewportToImageZoom(viewport.getZoom(true));
  const bar = scaleBar(mmPerImagePixel / imageZoom, 96);
  scaleBarEl.style.width = `${bar.px.toFixed(1)}px`;
  if (bar.label !== lastScale) {
    scaleText.textContent = bar.label;
    lastScale = bar.label;
  }
  const atMax = targetZoom() >= viewport.getMaxZoom() * 0.98;
  const zoomedNow = zoomedInNow();
  root.classList.toggle("is-zoomed", zoomedNow);
  // Any zoom, by wheel, pinch or double tap, means the hint has done its job.
  if (zoomedNow) dismissHint();
  root.classList.toggle("is-at-max", atMax);
  updateMap();
  updateZoneCursor();
}


// Keys work even before the canvas has focus.
document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === "Shift") root.classList.add("is-shift");
  if (event.key === "Escape" && label.open) {
    label.open = false;
    return;
  }
  if (document.activeElement !== document.body) return;
  const viewport = viewer.viewport;
  const step = 0.12;
  const bounds = viewport.getBounds();
  const pan = (dx, dy) => {
    followCursor = false;
    stopMotion();
    viewport.panBy(new OpenSeadragon.Point(dx * bounds.width, dy * bounds.height));
  };
  const actions = {
    "+": () => zoomAt(1.8),
    "=": () => zoomAt(1.8),
    "-": () => zoomAt(1 / 1.8),
    _: () => zoomAt(1 / 1.8),
    ArrowLeft: () => pan(-step, 0),
    ArrowRight: () => pan(step, 0),
    ArrowUp: () => pan(0, -step),
    ArrowDown: () => pan(0, step),
  };
  const action = actions[event.key];
  if (!action) return;
  event.preventDefault();
  action();
  viewport.applyConstraints();
});
document.addEventListener("keyup", (event) => {
  if (event.key === "Shift") root.classList.remove("is-shift");
});

// ------------------------------------------------------------------- hint

let hintShown = false;
try {
  hintShown = localStorage.getItem("art-hint-seen") === "1";
} catch {}
if (!hintShown && hint) {
  hint.querySelector(".hint-text").textContent = finePointer ? "Scroll to zoom, move toward an edge to travel" : "Pinch to zoom, drag to explore";
  hint.hidden = false;
  setTimeout(dismissHint, 7000);
}

function dismissHint() {
  if (!hint || hint.hidden || hint.classList.contains("is-done")) return;
  hint.classList.add("is-done");
  try {
    localStorage.setItem("art-hint-seen", "1");
  } catch {}
}

// ------------------------------------------------------- resting cursor
//
// The cursor fades away when the mouse rests, and returns the moment it moves.
// It stays while the painting is gliding, since the cursor is steering.

const CURSOR_REST_MS = 1500;
let cursorTimer = 0;

function showCursor() {
  root.classList.remove("is-cursor-hidden");
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(hideCursor, CURSOR_REST_MS);
}

function hideCursor() {
  if (motion.dx !== 0 || motion.dy !== 0 || wantsDrift() || mapDragging) {
    cursorTimer = setTimeout(hideCursor, 400);
    return;
  }
  root.classList.add("is-cursor-hidden");
}

// ------------------------------------------------- chrome that steps aside

const IDLE_MS = 3200;
const LOOKING_MS = 700;
let idleTimer = 0;

function wake() {
  root.classList.remove("is-idle");
  clearTimeout(idleTimer);
  idleTimer = setTimeout(rest, IDLE_MS);
}

function rest() {
  const busy = label.open || mapDragging || document.querySelector(".bar:hover, .map:hover") || document.activeElement?.closest(".bar");
  if (busy) {
    idleTimer = setTimeout(rest, IDLE_MS);
    return;
  }
  root.classList.add("is-idle");
}

/** Moving the mouse across a zoomed painting is looking, not reaching for controls. */
function onPointerMove(event) {
  if (event.pointerType === "mouse" && zoomedIn() && stage.contains(event.target)) {
    const nearChrome = event.clientY < 110 || event.clientY > innerHeight - 150;
    if (!nearChrome) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(rest, LOOKING_MS);
      return;
    }
  }
  wake();
}

window.addEventListener("pointermove", onPointerMove, { passive: true });
for (const type of ["pointerdown", "keydown", "focusin"]) {
  window.addEventListener(type, wake, { passive: true });
}
wake();
