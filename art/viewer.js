// Deep-zoom viewer: OpenSeadragon with a quiet, custom set of controls.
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

const { width, height, tileSize, overlap, format } = work.tiles;
const mmPerImagePixel = cmPerImagePixel(work) * 10;
const coarsePointer = matchMedia("(pointer: coarse)").matches;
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
  animationTime: reduceMotion ? 0.05 : 1.1,
  springStiffness: 7.5,
  zoomPerScroll: 1.25,
  zoomPerClick: 2.2,
  blendTime: reduceMotion ? 0 : 0.25,
  maxImageCacheCount: coarsePointer ? 48 : 160,
  tileRetryMax: 2,
  gestureSettingsMouse: { clickToZoom: false, dblClickToZoom: true, flickEnabled: true },
  gestureSettingsTouch: { pinchRotate: false, flickEnabled: true },
});

// Rotate and flip are OpenSeadragon defaults that don't belong in a gallery.
viewer.addHandler("canvas-key", (event) => {
  if (event.originalEvent.code === "KeyR" || event.originalEvent.code === "KeyF") {
    event.preventDefaultAction = true;
  }
});

viewer.addOnceHandler("open", () => {
  const restored = decodeView(location.hash);
  if (restored) {
    // The preview shows the whole painting, which no longer matches the view.
    applyView(restored, true);
    preview.remove();
  }
  const image = viewer.world.getItemAt(0);
  const onLoaded = () => viewer.addOnceHandler("update-viewport", retirePreview);
  if (typeof image.whenFullyLoaded === "function") image.whenFullyLoaded(onLoaded);
  else image.addOnceHandler("fully-loaded-change", onLoaded);
  setTimeout(retirePreview, 10000);
  updateScale();
});

viewer.addHandler("open-failed", () => showStatus("This painting could not be loaded."));
viewer.addHandler("animation-start", () => {
  if (viewer.world.getItemCount()) retirePreview();
});
viewer.addHandler("update-viewport", updateScale);
viewer.addHandler("animation-finish", rememberView);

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

function rememberView() {
  const viewport = viewer.viewport;
  const atHome = Math.abs(viewport.getZoom(true) / viewport.getHomeZoom() - 1) < 0.02;
  const url = atHome ? location.pathname + location.search : location.pathname + location.search + encodeView(currentView());
  if (url !== location.pathname + location.search + location.hash) history.replaceState(history.state, "", url);
}

// ------------------------------------------------------------------- controls

let lastScale = "";
function updateScale() {
  const viewport = viewer.viewport;
  const imageZoom = viewport.viewportToImageZoom(viewport.getZoom(true));
  const bar = scaleBar(mmPerImagePixel / imageZoom, 96);
  scaleBarEl.style.width = `${bar.px.toFixed(1)}px`;
  if (bar.label !== lastScale) {
    scaleText.textContent = bar.label;
    lastScale = bar.label;
  }
  const zoom = viewport.getZoom();
  zoomInButton.disabled = zoom >= viewport.getMaxZoom() * 0.999;
  zoomOutButton.disabled = zoom <= viewport.getMinZoom() * 1.001;
  fitButton.disabled = Math.abs(zoom / viewport.getHomeZoom() - 1) < 0.02 && centredAtHome();
}

function centredAtHome() {
  const viewport = viewer.viewport;
  const home = viewport.getHomeBounds().getCenter();
  const centre = viewport.getCenter();
  return Math.abs(home.x - centre.x) < 0.01 && Math.abs(home.y - centre.y) < 0.01;
}

function zoomBy(factor) {
  viewer.viewport.zoomBy(factor);
  viewer.viewport.applyConstraints();
}

zoomInButton.addEventListener("click", () => zoomBy(1.8));
zoomOutButton.addEventListener("click", () => zoomBy(1 / 1.8));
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
  if (event.key === "Escape" && label.open) {
    label.open = false;
    return;
  }
  if (document.activeElement !== document.body) return;
  const viewport = viewer.viewport;
  const step = 0.12;
  const bounds = viewport.getBounds();
  const pan = (dx, dy) => viewport.panBy(new OpenSeadragon.Point(dx * bounds.width, dy * bounds.height));
  const actions = {
    "+": () => zoomBy(1.8),
    "=": () => zoomBy(1.8),
    "-": () => zoomBy(1 / 1.8),
    _: () => zoomBy(1 / 1.8),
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

// ------------------------------------------------- chrome that steps aside

const IDLE_MS = 3200;
let idleTimer = 0;

function wake() {
  root.classList.remove("is-idle");
  clearTimeout(idleTimer);
  idleTimer = setTimeout(rest, IDLE_MS);
}

function rest() {
  const busy = label.open || document.querySelector(".bar:hover") || document.activeElement?.closest(".bar");
  if (busy) {
    idleTimer = setTimeout(rest, IDLE_MS);
    return;
  }
  root.classList.add("is-idle");
}

for (const type of ["pointermove", "pointerdown", "keydown", "wheel", "focusin"]) {
  window.addEventListener(type, wake, { passive: true });
}
wake();
