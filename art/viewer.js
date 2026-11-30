// Deep-zoom viewer: OpenSeadragon with a quiet, custom set of controls.
//
// With a mouse, the painting follows the cursor: once zoomed in, the cursor's
// position on screen maps to the same position on the painting, so moving the
// mouse is all it takes to look around. Scroll or click zooms. Touch keeps the
// usual drag and pinch.
import { cmPerImagePixel, decodeView, encodeView, scaleBar } from "./lib/view.js";

const root = document.documentElement;
root.classList.remove("no-js");

const work = JSON.parse(document.getElementById("work-data").textContent);
const stage = document.getElementById("stage");
const preview = document.querySelector(".preview");
const status = document.getElementById("status");
const scaleBarEl = document.querySelector(".scale-bar");
const scaleText = document.querySelector(".scale-text");
const fitButton = document.getElementById("fit");
const fullscreenButton = document.getElementById("fullscreen");
const label = document.querySelector(".label");
const map = document.querySelector(".map");
const mapFrame = document.querySelector(".map-frame");
const hint = document.querySelector(".hint");

const { width, height, tileSize, overlap, format } = work.tiles;
const mmPerImagePixel = cmPerImagePixel(work) * 10;
const finePointer = matchMedia("(hover: hover) and (pointer: fine)").matches;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

const viewer = OpenSeadragon({
  element: stage,
  tileSources: {
    Image: {
      xmlns: "http://schemas.microsoft.com/deepzoom/2008",
      Url: `${tileBase()}/${work.tileVersion}/${work.slug}_files/`,
      Format: format,
      Overlap: String(overlap),
      TileSize: String(tileSize),
      Size: { Width: String(width), Height: String(height) },
    },
  },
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
  maxImageCacheCount: finePointer ? 160 : 48,
  tileRetryMax: 2,
  // The mouse is handled below; OpenSeadragon keeps touch and pen.
  gestureSettingsMouse: { scrollToZoom: false, clickToZoom: false, dblClickToZoom: false, dragToPan: false, flickEnabled: false },
  gestureSettingsTouch: { pinchRotate: false, flickEnabled: true },
});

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

window.addEventListener("resize", () => viewer.viewport.setMargins(insets()));

function tileBase() {
  const local = /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+)$/.test(location.hostname);
  const configured = document.querySelector('meta[name="art-tiles"]')?.content.trim();
  // On a development machine tiles come from the local build; ?tiles=live uses the real host.
  const forceLive = new URLSearchParams(location.search).get("tiles") === "live";
  if ((local && !forceLive) || !configured) return `${location.origin}/art-tiles/public`;
  return configured.replace(/\/$/, "");
}

function insets() {
  const style = getComputedStyle(root);
  const px = (name) => parseFloat(style.getPropertyValue(name)) || 0;
  return {
    top: px("--inset-top"),
    right: px("--inset-right"),
    bottom: px("--inset-bottom"),
    left: px("--inset-left"),
  };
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

/** Most screen pixels of painting that one pixel of cursor movement can pan. */
const MAX_GAIN = 1.8;
/** Share of the screen at each edge that maps to the painting's edge. */
const EDGE = 0.1;

const motion = { frame: 0, last: 0, lz: 0, vlz: 0, tlz: 0, x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0, anchor: null };

let pointer = null; // last mouse position inside the stage, in CSS pixels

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
  const axis = (value, start, length, before, after) =>
    before + after >= length ? start + length / 2 : Math.min(start + length - after, Math.max(start + before, value));
  return {
    x: axis(x, image.x, image.width, g.left, g.right),
    y: axis(y, image.y, image.height, g.top, g.bottom),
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
}

function panTarget({ x, y }) {
  startMotion();
  motion.anchor = null;
  motion.tx = x;
  motion.ty = y;
}

function stepMotion(now) {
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
  if (motion.anchor) {
    const unit = geometry(zoom).unit;
    motion.x = motion.anchor.x - motion.anchor.ox * unit;
    motion.y = motion.anchor.y - motion.anchor.oy * unit;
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

  viewport.zoomTo(zoom, null, true);
  viewport.panTo(new OpenSeadragon.Point(motion.x, motion.y), true);

  // Stop once what is left is under a tenth of a screen pixel.
  const pixel = geometry(zoom).unit;
  const panSettled =
    Math.hypot(motion.tx - motion.x, motion.ty - motion.y) < pixel * 0.1 &&
    Math.hypot(motion.vx, motion.vy) * 0.016 < pixel * 0.1;
  if (zoomSettled && panSettled && !motion.anchor) {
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
  const zoom = Math.min(viewport.getMaxZoom(), Math.max(home, targetZoom() * factor));
  if (zoom <= home * 1.01) {
    goHome();
    return;
  }
  followCursor = true;
  dismissHint();
  startMotion();
  motion.tlz = Math.log(zoom);
  const g = geometry(zoom);
  if (at) {
    const point = viewport.pointFromPixel(new OpenSeadragon.Point(at.x, at.y), true);
    const ox = at.x - g.centrePx.x;
    const oy = at.y - g.centrePx.y;
    // Where the view ends up, kept inside the painting; near an edge the point slides a little.
    const end = clampCentre(point.x - ox * g.unit, point.y - oy * g.unit, zoom);
    motion.anchor = { x: point.x, y: point.y, ox: (point.x - end.x) / g.unit, oy: (point.y - end.y) / g.unit };
  } else {
    motion.anchor = null;
    const end = clampCentre(motion.tx, motion.ty, zoom);
    motion.tx = end.x;
    motion.ty = end.y;
  }
}

/**
 * Move the view with the cursor. Shallow in, a sweep across the screen crosses
 * the whole painting; deeper in, the pan is capped at MAX_GAIN screen pixels
 * per cursor pixel so it never becomes twitchy.
 */
function nudge(dx, dy) {
  const z = targetZoom();
  const g = geometry(z);
  const image = viewer.world.getItemAt(0).getBounds();
  const gain = (span, screen) => Math.min(MAX_GAIN, Math.max(0, span / g.unit / (screen * (1 - 2 * EDGE))));
  const gx = gain(image.width - g.left - g.right, g.size.x);
  const gy = gain(image.height - g.top - g.bottom, g.size.y);
  startMotion();
  if (motion.anchor) {
    motion.anchor.ox -= dx * gx;
    motion.anchor.oy -= dy * gy;
    return;
  }
  const end = clampCentre(motion.tx + dx * gx * g.unit, motion.ty + dy * gy * g.unit, z);
  motion.tx = end.x;
  motion.ty = end.y;
}

function stagePoint(event) {
  const rect = stage.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

stage.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "mouse") return;
  const next = stagePoint(event);
  if (pointer && followCursor && zoomedIn()) nudge(next.x - pointer.x, next.y - pointer.y);
  pointer = next;
});

stage.addEventListener("pointerleave", (event) => {
  if (event.pointerType === "mouse") pointer = null;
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
  else if (atMax) goHome();
  else zoomAt(2.2, at);
});

// Touch and pen go to OpenSeadragon; let go of the view when they start.
viewer.addHandler("canvas-press", (event) => {
  if (event.pointerType !== "mouse") stopMotion();
});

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
  mapFrame.style.left = `${(left * 100).toFixed(3)}%`;
  mapFrame.style.top = `${(top * 100).toFixed(3)}%`;
  mapFrame.style.width = `${(Math.max(0, right - left) * 100).toFixed(3)}%`;
  mapFrame.style.height = `${(Math.max(0, bottom - top) * 100).toFixed(3)}%`;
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
  fitButton.disabled = !zoomedIn();
  root.classList.toggle("is-zoomed", zoomedInNow());
  root.classList.toggle("is-at-max", atMax);
  updateMap();
}

fitButton.addEventListener("click", goHome);

if (document.fullscreenEnabled) {
  fullscreenButton.hidden = false;
  fullscreenButton.addEventListener("click", () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else root.requestFullscreen().catch(() => {});
  });
  document.addEventListener("fullscreenchange", () => {
    const on = Boolean(document.fullscreenElement);
    fullscreenButton.setAttribute("aria-pressed", String(on));
    fullscreenButton.setAttribute("aria-label", on ? "Exit full screen" : "Full screen");
  });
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
    0: goHome,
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
  hint.querySelector(".hint-text").textContent = finePointer ? "Scroll to zoom, move to explore" : "Pinch to zoom, drag to explore";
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
