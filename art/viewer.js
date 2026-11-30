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
const zoomInButton = document.getElementById("zoom-in");
const zoomOutButton = document.getElementById("zoom-out");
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
  if (local || !configured) return `${location.origin}/art-tiles/public`;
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

// ------------------------------------------------------------ the mouse

let pointer = null; // last mouse position inside the stage, in CSS pixels

function zoomedIn(useTarget = true) {
  const viewport = viewer.viewport;
  return viewport.getZoom(!useTarget) > viewport.getHomeZoom() * 1.01;
}

/**
 * Where the view should be centred so that fraction (u, v) of the painting
 * lines up with fraction (u, v) of the screen. The view never leaves the
 * painting, so the screen stays filled with it.
 */
function targetFor(u, v) {
  const viewport = viewer.viewport;
  const view = viewport.getBounds(false);
  const image = viewer.world.getItemAt(0).getBounds();
  const centre = view.getCenter();
  const axis = (start, length, viewLength, current, t) =>
    viewLength >= length ? current : start + viewLength / 2 + t * (length - viewLength);
  return new OpenSeadragon.Point(
    axis(image.x, image.width, view.width, centre.x, u),
    axis(image.y, image.height, view.height, centre.y, v),
  );
}

/** The cursor's place on screen picks the same place on the painting; a margin at
 *  the screen's edges reaches the painting's edges without precision. */
function followTarget({ x, y }) {
  const size = viewer.viewport.getContainerSize();
  const edge = 0.12;
  const fraction = (value, length) => Math.min(1, Math.max(0, (value / length - edge) / (1 - 2 * edge)));
  return targetFor(fraction(x, size.x), fraction(y, size.y));
}

function follow() {
  if (!pointer || !followCursor || !zoomedIn()) return;
  viewer.viewport.panTo(followTarget(pointer));
}

/** Zoom by a factor, keeping the spot under the cursor in view. */
function zoomAt(factor, at) {
  const viewport = viewer.viewport;
  const home = viewport.getHomeZoom();
  const target = Math.min(viewport.getMaxZoom(), Math.max(home, viewport.getZoom() * factor));
  if (target <= home * 1.01) {
    viewport.goHome();
    return;
  }
  followCursor = true;
  viewport.zoomTo(target);
  // The cursor mapping keeps the spot under the cursor in place as the zoom changes.
  if (at) viewport.panTo(followTarget(at));
  viewport.applyConstraints();
  dismissHint();
}

function stagePoint(event) {
  const rect = stage.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

stage.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "mouse") return;
  pointer = stagePoint(event);
  follow();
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
  const viewport = viewer.viewport;
  const at = { x: event.position.x, y: event.position.y };
  const atMax = viewport.getZoom() >= viewport.getMaxZoom() * 0.98;
  if (event.originalEvent.shiftKey || event.originalEvent.altKey) zoomAt(1 / 2.2, at);
  else if (atMax) viewport.goHome();
  else zoomAt(2.2, at);
});

// ------------------------------------------------------------- preview panel

let mapDragging = false;

function updateMap() {
  const viewport = viewer.viewport;
  const show = zoomedIn(false);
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
  viewer.viewport.panTo(targetFor(u, v), mapDragging && event.type === "pointermove");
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
  const url = zoomedIn(false) ? base + encodeView(currentView()) : base;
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
  const zoom = viewport.getZoom();
  const atMax = zoom >= viewport.getMaxZoom() * 0.98;
  zoomInButton.disabled = zoom >= viewport.getMaxZoom() * 0.999;
  zoomOutButton.disabled = !zoomedIn();
  fitButton.disabled = !zoomedIn();
  root.classList.toggle("is-zoomed", zoomedIn(false));
  root.classList.toggle("is-at-max", atMax);
  updateMap();
}

zoomInButton.addEventListener("click", () => zoomAt(1.8));
zoomOutButton.addEventListener("click", () => zoomAt(1 / 1.8));
fitButton.addEventListener("click", () => viewer.viewport.goHome());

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
    viewport.panBy(new OpenSeadragon.Point(dx * bounds.width, dy * bounds.height));
  };
  const actions = {
    "+": () => zoomAt(1.8),
    "=": () => zoomAt(1.8),
    "-": () => zoomAt(1 / 1.8),
    _: () => zoomAt(1 / 1.8),
    0: () => viewport.goHome(),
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
  hint.textContent = finePointer ? "Scroll or click to zoom, then move to look around" : "Pinch to zoom, drag to look around";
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
