// The daily game. One painting a day; a ring shows a fragment of it and the
// player taps where it is. Five looks, each closer than the last: the first
// on the whole painting, the deeper ones inside the previous fragment. After
// each tap the answer is drawn and the camera dives into the fragment.
//
// Puzzles and works come inline in #daily-data; progress lives in
// localStorage. Nothing here talks to a server except the tile host.
import { cmPerImagePixel, encodeView, formatLength } from "./lib/view.js?v=8b8d175375";
import {
  DEFAULT_SCORING,
  GAME_NAME,
  LOOKS,
  dayNumber,
  formatCountdown,
  formatDuration,
  fragmentPlan,
  glyph,
  localDate,
  msUntilMidnight,
  puzzleFor,
  resolveLooks,
  scoreLook,
  shareText,
  streaks,
  tileUrl,
  timeFactor,
} from "./lib/daily.js?v=d61e8c7c27";

const root = document.documentElement;
root.classList.remove("no-js");

const data = JSON.parse(document.getElementById("daily-data").textContent);
const stage = document.getElementById("stage");
const preview = document.querySelector(".preview");
const side = document.querySelector(".side");
const dial = document.querySelector(".dial");
const timerLeft = dial.querySelector(".timer .left");
const worth = document.querySelector(".worth");
const worthNumber = worth.querySelector(".worth-number");
const loupe = document.querySelector(".loupe");
const loupeCanvas = loupe.querySelector("canvas");
const ask = document.querySelector(".ask");
const resultEl = document.querySelector(".result");
const answerMark = document.querySelector(".marks .answer");
const guessMark = document.querySelector(".marks .guess");
const markLabel = document.querySelector(".mark-label");
const markDistance = markLabel.querySelector(".mark-distance");
const markPoints = markLabel.querySelector(".mark-points");
const pips = [...document.querySelectorAll(".pips i")];
const running = document.querySelector(".running");
const announce = document.getElementById("announce");
const status = document.getElementById("status");

const finePointer = matchMedia("(hover: hover) and (pointer: fine)").matches;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
// The most a board or answer is magnified: past this the scan's own pixels show.
const MAX_MAGNIFICATION = 1.5;
// The reveal: the hairline runs from the tap to the answer, the answer lands,
// a pause to take it in, then the camera flies into the fragment.
const DRAW = reduceMotion ? 0 : 500;
const PAUSE_BEFORE_DIVE = reduceMotion ? 600 : 1100;
const DIVE = reduceMotion ? 0 : 1700;
const HOLD_AFTER_DIVE = reduceMotion ? 300 : 350;
const FLY_OUT = 1400;

// While testing: each load deals a random painting instead of today's, and
// nothing is saved. Set to false before release so everyone plays the same one.
const SHUFFLE = true;

// ------------------------------------------------------------ which puzzle

const params = new URLSearchParams(location.search);
const onDevMachine = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const todayNumber = () => dayNumber(localDate(new Date()), data.epoch);
let today = todayNumber();
const asked = Number(params.get("n"));
const shuffled = SHUFFLE && !params.has("n");
// Past puzzles can be played from a shared link; future ones only on a development machine.
const archived = !shuffled && Number.isInteger(asked) && asked >= 1 && (asked <= today || onDevMachine) && asked !== today;
const n = shuffled ? shuffleDay() : archived ? asked : Math.max(1, today);

/** A random day, never the same painting twice in a row. */
function shuffleDay() {
  let last = null;
  try {
    last = sessionStorage.getItem("art-daily-last");
  } catch {}
  const choices = data.days.map((_, i) => i + 1).filter((day) => data.days[day - 1].slug !== last);
  const pick = choices[Math.floor(Math.random() * choices.length)] ?? 1;
  try {
    sessionStorage.setItem("art-daily-last", data.days[pick - 1].slug);
  } catch {}
  return pick;
}
const puzzle = puzzleFor(data.days, n);
const work = data.works[puzzle.slug];
const looks = resolveLooks(puzzle, work.tiles);
const mmPerPixel = cmPerImagePixel(work) * 10;
const whole = { x: 0, y: 0, w: work.tiles.width, h: work.tiles.height };
const scoring = { ...DEFAULT_SCORING, ...data.scoring };

document.querySelector(".number").textContent = `${GAME_NAME} ${n}`;
document.querySelector(".work-title").textContent = work.title;
document.querySelector(".attribution").textContent = `${work.artist}, ${work.year}`;
document.title = `${GAME_NAME} ${n}`;

// ------------------------------------------------------------ saved progress

const STORE = "art-daily";
const store = shuffled ? { results: {} } : load();
const result = (store.results[n] ??= { taps: [], d: [], points: [] });
result.t ??= [];
let index = Math.min(result.points.length, LOOKS);

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE));
    if (saved && typeof saved.results === "object") return saved;
  } catch {}
  return { results: {} };
}

function save() {
  if (shuffled) return;
  try {
    localStorage.setItem(STORE, JSON.stringify(store));
  } catch {}
}

const lengthOf = (pixels) => formatLength(pixels * mmPerPixel);

// ------------------------------------------------------------ the board

let cachedInsets = null;

const viewer = OpenSeadragon({
  element: stage,
  tileSources: createTileSource(),
  crossOriginPolicy: "Anonymous",
  showNavigationControl: false,
  // Input is handled below: the board never pans or zooms by hand.
  mouseNavEnabled: false,
  viewportMargins: insets(),
  visibilityRatio: 0,
  constrainDuringPan: false,
  minZoomImageRatio: 0.01,
  maxZoomPixelRatio: 8,
  animationTime: reduceMotion ? 0.05 : 1.2,
  springStiffness: 6,
  blendTime: reduceMotion ? 0 : 0.2,
  maxImageCacheCount: finePointer ? 96 : 40,
  tileRetryMax: 2,
});

let target = null; // the rectangle (image pixels) the camera is framing
let clip = null; // inside a dive, only the board is drawn, so it is clear what to search

function setClip(rect) {
  clip = rect;
  const item = viewer.world.getItemAt(0);
  if (item) item.setClip(rect ? new OpenSeadragon.Rect(rect.x, rect.y, rect.w, rect.h) : null);
}

let flight = 0;

/**
 * Frame a rectangle of the painting in the space left beside the ring, at
 * once or in a flight of `ms`. Resolves when the camera arrives or is
 * redirected.
 */
function frame(rect, immediately = false, ms = FLY_OUT) {
  target = rect;
  flight += 1;
  if (!viewer.world.getItemCount()) return Promise.resolve();
  const bounds = viewportBounds(rect);
  if (immediately || reduceMotion || !ms) {
    viewer.viewport.fitBounds(bounds, true);
    return Promise.resolve();
  }
  return fly(bounds, ms, flight);
}

/**
 * Fly the camera as one smooth zoom about the single point that stays put,
 * so a dive visibly pours into its target instead of swinging past it.
 */
function fly(to, ms, token) {
  const viewport = viewer.viewport;
  const from = viewport.getBounds(true);
  const aspect = to.width / to.height;
  const c0 = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  const c1 = { x: to.x + to.width / 2, y: to.y + to.height / 2 };
  const w0 = from.width;
  const w1 = to.width;
  // The fixed point sits at u (in screen widths from the centre) in both views.
  const u = Math.abs(Math.log(w1 / w0)) > 0.01 ? { x: (c0.x - c1.x) / (w1 - w0), y: (c0.y - c1.y) / (w1 - w0) } : null;
  const start = performance.now();
  return new Promise((resolve) => {
    const step = (now) => {
      if (token !== flight) return resolve();
      const t = Math.min(1, (now - start) / ms);
      const e = easeInOut(t);
      const w = w0 * (w1 / w0) ** e;
      const c = u
        ? { x: c0.x + (w0 - w) * u.x, y: c0.y + (w0 - w) * u.y }
        : { x: c0.x + (c1.x - c0.x) * e, y: c0.y + (c1.y - c0.y) * e };
      viewport.fitBounds(new OpenSeadragon.Rect(c.x - w / 2, c.y - w / aspect / 2, w, w / aspect), true);
      if (t < 1) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
}

const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const easeOut = (t) => 1 - (1 - t) ** 3;

/** Run fn(progress) every frame for ms; stops early once alive() is false. */
function tween(ms, fn, alive = () => true) {
  return new Promise((resolve) => {
    if (!ms) {
      fn(1);
      return resolve();
    }
    const start = performance.now();
    const step = (now) => {
      if (!alive()) return resolve();
      const t = Math.min(1, (now - start) / ms);
      fn(t);
      if (t < 1) requestAnimationFrame(step);
      else resolve();
    };
    requestAnimationFrame(step);
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Count a number up in an element. */
function countUp(element, from, to, ms, format = String) {
  const token = (element.countToken = (element.countToken ?? 0) + 1);
  return tween(reduceMotion ? 0 : ms, (t) => {
    element.textContent = format(Math.round(from + (to - from) * easeOut(t)));
  }, () => element.countToken === token);
}

function buzz(pattern) {
  try {
    navigator.vibrate?.(pattern);
  } catch {}
}

/** The rectangle in viewport coordinates, magnified no more than the cap, widened to the screen's shape. */
function viewportBounds(rect) {
  const m = insets();
  const innerW = Math.max(1, innerWidth - m.left - m.right);
  const innerH = Math.max(1, innerHeight - m.top - m.bottom);
  let { x, y, w, h } = rect;
  const magnification = Math.min(innerW / w, innerH / h);
  if (magnification > MAX_MAGNIFICATION) {
    const grow = magnification / MAX_MAGNIFICATION;
    x -= (w * (grow - 1)) / 2;
    y -= (h * (grow - 1)) / 2;
    w *= grow;
    h *= grow;
  }
  const r = viewer.viewport.imageToViewportRectangle(x, y, w, h);
  const aspect = innerW / innerH;
  let bw = r.width;
  let bh = r.height;
  if (bw / bh > aspect) bh = bw / aspect;
  else bw = bh * aspect;
  return new OpenSeadragon.Rect(r.x + r.width / 2 - bw / 2, r.y + r.height / 2 - bh / 2, bw, bh);
}

function createTileSource() {
  const { width, height, tileSize, overlap, format } = work.tiles;
  const source = new OpenSeadragon.DziTileSource({
    width,
    height,
    tileSize,
    tileOverlap: overlap,
    tilesUrl: `${tileBase()}/${data.tileVersion}/${puzzle.slug}_files/`,
    fileFormat: format,
  });
  // Decode tiles off the main thread so the dive never stutters (as in viewer.js).
  source.downloadTileStart = (job) => {
    const image = new Image();
    image.decoding = "async";
    if (typeof job.crossOriginPolicy === "string") image.crossOrigin = job.crossOriginPolicy;
    job.userData.image = image;
    image.src = job.src;
    image.decode().then(
      () => !job.userData.aborted && job.finish(image, null, "image"),
      () => !job.userData.aborted && job.fail("Tile could not be loaded.", null),
    );
  };
  source.downloadTileAbort = (job) => {
    job.userData.aborted = true;
    if (job.userData.image) job.userData.image.src = "";
  };
  return source;
}

function tileBase() {
  const local = /^(localhost|127\.0\.0\.1|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+)$/.test(location.hostname);
  const configured = document.querySelector('meta[name="art-tiles"]')?.content.trim();
  const forceLive = params.get("tiles") === "live";
  if ((local && !forceLive) || !configured) return `${location.origin}/art-tiles/public`;
  return configured.replace(/\/$/, "");
}

/** Space kept clear around the board: the page's margins plus the ring's column or row. */
function insets() {
  if (cachedInsets) return cachedInsets;
  const style = getComputedStyle(root);
  const px = (name) => parseFloat(style.getPropertyValue(name)) || 0;
  const safe = safeArea();
  const m = {
    top: px("--inset-top") + safe.top,
    right: px("--inset-right") + safe.right,
    bottom: px("--inset-bottom") + safe.bottom,
    left: px("--inset-left") + safe.left,
  };
  const box = side.getBoundingClientRect();
  const gap = 20;
  if (box.width && box.height) {
    // Beside the board on wide screens, above it on tall ones.
    if (box.left > innerWidth / 2) m.right = Math.max(m.right, innerWidth - box.left + gap);
    else m.top = Math.max(m.top, box.bottom + gap);
  }
  return (cachedInsets = m);
}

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

function relayout() {
  cachedInsets = null;
  const m = insets();
  viewer.viewport.setMargins(m);
  preview.style.padding = `${m.top}px ${m.right}px ${m.bottom}px ${m.left}px`;
  if (target) frame(target, true);
  drawMarks();
}

// ------------------------------------------------------------ preview

// The painting's own preview stands in while the first tiles arrive.
const previewImage = preview.querySelector("img");
if (index === 0 || index >= LOOKS) {
  preview.style.setProperty("--ratio", (work.tiles.width / work.tiles.height).toFixed(4));
  previewImage.srcset = `../img/${puzzle.slug}-800.jpg 800w, ../img/${puzzle.slug}-1600.jpg 1600w, ../img/${puzzle.slug}-2400.jpg 2400w`;
  previewImage.sizes = "100vw";
  previewImage.src = `../img/${puzzle.slug}-1600.jpg`;
  const m = insets();
  preview.style.padding = `${m.top}px ${m.right}px ${m.bottom}px ${m.left}px`;
  preview.hidden = false;
}

function retirePreview() {
  if (preview.hidden || preview.classList.contains("is-done")) return;
  preview.classList.add("is-done");
  setTimeout(() => (preview.hidden = true), 800);
}

viewer.addOnceHandler("open", () => {
  setClip(clip);
  frame(target ?? whole, true);
  const image = viewer.world.getItemAt(0);
  const onLoaded = () => viewer.addOnceHandler("update-viewport", retirePreview);
  if (typeof image.whenFullyLoaded === "function") image.whenFullyLoaded(onLoaded);
  else image.addOnceHandler("fully-loaded-change", onLoaded);
  setTimeout(retirePreview, 6000);
  drawMarks();
});
viewer.addHandler("open-failed", () => showStatus("This painting could not be loaded."));
viewer.addHandler("update-viewport", drawMarks);
// OpenSeadragon notices a new window size a frame after we do, and refits on its own; frame again after it.
viewer.addHandler("after-resize", () => {
  if (target) frame(target, true);
});
viewer.addHandler("animation-start", () => {
  if (viewer.world.getItemCount()) retirePreview();
});

function showStatus(text) {
  status.textContent = text;
  status.hidden = false;
}

// ------------------------------------------------------------ the ring

let loupeToken = 0;

/** Draw a fragment into the ring straight from the tiles: a quick coarse pass, then sharp. */
async function drawLoupe(frag) {
  const token = ++loupeToken;
  loupe.classList.remove("is-ready");
  const size = Math.max(1, Math.round(loupe.clientWidth * Math.min(devicePixelRatio || 1, 3)));
  const coarse = fragmentPlan(work.tiles, frag, Math.min(160, size));
  const sharp = fragmentPlan(work.tiles, frag, Math.min(size, 1200));
  const paint = async (plan) => {
    const pieces = await Promise.all(plan.pieces.map((piece) => loadTile(plan.level, piece)));
    if (token !== loupeToken) return;
    const sheet = document.createElement("canvas");
    sheet.width = plan.width;
    sheet.height = plan.height;
    const sheetContext = sheet.getContext("2d");
    for (const [i, piece] of plan.pieces.entries()) {
      sheetContext.drawImage(pieces[i], piece.sx, piece.sy, piece.sw, piece.sh, piece.dx, piece.dy, piece.sw, piece.sh);
    }
    if (loupeCanvas.width !== size) loupeCanvas.width = loupeCanvas.height = size;
    const context = loupeCanvas.getContext("2d");
    context.imageSmoothingQuality = "high";
    context.drawImage(sheet, plan.crop.x, plan.crop.y, plan.crop.side, plan.crop.side, 0, 0, size, size);
    loupe.classList.add("is-ready");
  };
  const first = coarse.level < sharp.level ? paint(coarse).catch(() => {}) : Promise.resolve();
  try {
    await first;
    if (token === loupeToken && loupe.classList.contains("is-ready")) loupeShown(token);
    await paint(sharp);
    if (token === loupeToken) loupeShown(token);
  } catch {
    if (token === loupeToken) showStatus("Part of this painting could not be loaded. Check your connection.");
  }
}

const tileCache = new Map();

function loadTile(level, piece) {
  const url = tileUrl(tileBase(), data.tileVersion, puzzle.slug, level, piece.col, piece.row, work.tiles.format);
  if (!tileCache.has(url)) {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.decoding = "async";
    image.src = url;
    const ready = image.decode().then(() => image);
    ready.catch(() => tileCache.delete(url));
    tileCache.set(url, ready);
  }
  return tileCache.get(url);
}

/** Fetch the next look's tiles while this one is being played. */
function prefetch(look) {
  if (!look) return;
  const size = Math.round(loupe.clientWidth * Math.min(devicePixelRatio || 1, 3));
  const plan = fragmentPlan(work.tiles, look.frag, Math.min(size, 1200));
  for (const piece of plan.pieces) loadTile(plan.level, piece).catch(() => {});
}

// ------------------------------------------------------------ marks on the board

let marker = null; // the player's tap, in image pixels
let answer = null; // the fragment just revealed
let answerText = "";
let drawn = 1; // how far the hairline has run from the tap to the answer

function toScreen(x, y) {
  return viewer.viewport.imageToViewerElementCoordinates(new OpenSeadragon.Point(x, y));
}

function drawMarks() {
  if (!viewer.world.getItemCount()) return;
  if (marker) {
    const p = toScreen(marker.x, marker.y);
    for (const circle of guessMark.querySelectorAll("circle")) {
      circle.setAttribute("cx", p.x.toFixed(1));
      circle.setAttribute("cy", p.y.toFixed(1));
    }
  }
  guessMark.toggleAttribute("hidden", !marker);
  answerMark.toggleAttribute("hidden", !answer);
  markLabel.hidden = !answer || !answerText;
  if (!answer) return;
  const centre = toScreen(answer.x, answer.y);
  const radius = Math.max(5, toScreen(answer.x + answer.s / 2, answer.y).x - centre.x);
  for (const circle of answerMark.querySelectorAll("circle")) {
    circle.setAttribute("cx", centre.x.toFixed(1));
    circle.setAttribute("cy", centre.y.toFixed(1));
    circle.setAttribute("r", (circle.classList.contains("ripple") ? Math.max(radius, 16) : radius).toFixed(1));
  }
  const hair = answerMark.querySelector(".hair");
  let labelAt = { x: centre.x, y: centre.y - radius - 14 };
  if (marker) {
    const tap = toScreen(marker.x, marker.y);
    const dx = centre.x - tap.x;
    const dy = centre.y - tap.y;
    const length = Math.hypot(dx, dy);
    if (length > radius + 14 && drawn > 0) {
      // Runs out from the tap's ring towards the answer's edge.
      const ux = dx / length;
      const uy = dy / length;
      const run = (length - 13 - radius) * drawn;
      hair.setAttribute("x1", (tap.x + ux * 13).toFixed(1));
      hair.setAttribute("y1", (tap.y + uy * 13).toFixed(1));
      hair.setAttribute("x2", (tap.x + ux * (13 + run)).toFixed(1));
      hair.setAttribute("y2", (tap.y + uy * (13 + run)).toFixed(1));
      hair.removeAttribute("hidden");
      const gap = length - 13 - radius;
      const half = markLabel.offsetWidth / 2 || 40;
      // On the line when it is long enough, else just beyond the tap, away from the answer.
      labelAt = gap > half * 2 + 40
        ? { x: tap.x + ux * (13 + gap / 2), y: tap.y + uy * (13 + gap / 2) - 16 }
        : { x: tap.x - ux * (22 + half * Math.abs(ux)), y: tap.y - uy * 26 };
    } else {
      hair.setAttribute("hidden", "");
    }
  } else {
    hair.setAttribute("hidden", "");
  }
  markDistance.textContent = answerText;
  markLabel.style.translate = `${labelAt.x.toFixed(1)}px ${labelAt.y.toFixed(1)}px`;
}

// ------------------------------------------------------------ the clock
//
// Each look is timed from the moment its fragment shows and the board is in
// place, to the tap that is locked in. Time with the page hidden does not
// count. The ring around the fragment drains as the points fall.

let clockStart = 0; // performance.now() when this look's clock started, 0 before
let clockPaused = 0; // ms spent hidden since then
let hiddenAt = 0;
let placedAt = 0; // when the tap being locked in was let go
let clockToken = 0;
let boardReady = Promise.resolve();
let loupeReady = null;
let resolveLoupe = () => {};

function loupeShown(token) {
  if (token === loupeToken) resolveLoupe();
}

/** Start this look's clock once both its fragment and its board are showing. */
function armClock(look) {
  const token = ++clockToken;
  clockStart = 0;
  clockPaused = 0;
  hiddenAt = document.hidden ? performance.now() : 0;
  dial.classList.remove("is-timing", "is-stopped");
  worth.classList.remove("is-timing", "is-stopped", "is-falling");
  showWorth(0);
  Promise.all([loupeReady, boardReady]).then(() => {
    if (token !== clockToken || phase === "reveal" || phase === "done") return;
    // A reload part-way through a look carries on from when it first showed.
    const saved = result.clock?.[0] === index ? result.clock[1] : 0;
    const carried = saved ? Math.min(Math.max(0, Date.now() - saved), (scoring.grace + scoring.span) * 1000) : 0;
    clockStart = performance.now() - carried;
    if (!saved) {
      result.clock = [index, Date.now()];
      save();
    }
    dial.classList.add("is-timing");
    worth.classList.add("is-timing");
    tick(token);
  });
}

const RING = 307.9; // the timer circle's length

/** Show what this look is still worth: the ring drains and the number counts down with it. */
function showWorth(seconds) {
  const factor = timeFactor(seconds, scoring);
  const late = 1 - (factor - scoring.slowest) / (1 - scoring.slowest);
  timerLeft.style.strokeDashoffset = (late * RING).toFixed(1);
  const value = String(Math.round(100 * factor));
  if (worthNumber.textContent !== value) {
    worthNumber.textContent = value;
    worth.classList.toggle("is-falling", factor < 1);
    if (factor < 1 && !reduceMotion) restart(worthNumber, "is-tick");
  }
}

function tick(token) {
  if (token !== clockToken) return;
  showWorth(secondsTaken());
  requestAnimationFrame(() => tick(token));
}

/** Seconds this look has taken up to `at`. */
function secondsTaken(at = performance.now()) {
  if (!clockStart) return 0;
  const hidden = clockPaused + (hiddenAt ? at - hiddenAt : 0);
  return Math.max(0, (at - clockStart - hidden) / 1000);
}

/** Freeze the ring and the number at what the tap kept. */
function stopClock(seconds) {
  clockToken += 1;
  showWorth(seconds);
  dial.classList.add("is-stopped");
  worth.classList.add("is-stopped");
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    hiddenAt = performance.now();
  } else {
    if (hiddenAt) clockPaused += performance.now() - hiddenAt;
    hiddenAt = 0;
  }
});

// ------------------------------------------------------------ playing

let phase = "loading"; // place → lock → reveal → … → done
let lockTimer = 0;
let revealToken = 0;
let answerToken = 0;
let pressing = false;

function placeAt(event) {
  const rect = stage.getBoundingClientRect();
  const point = viewer.viewport.viewerElementToImageCoordinates(new OpenSeadragon.Point(event.clientX - rect.left, event.clientY - rect.top));
  marker = { x: point.x, y: point.y };
  drawMarks();
}

stage.addEventListener("pointerdown", (event) => {
  if (!event.isPrimary || event.button > 0) return;
  if (phase === "reveal") {
    skipReveal();
    return;
  }
  if (phase !== "place" && phase !== "lock") return;
  event.preventDefault();
  try {
    stage.setPointerCapture(event.pointerId);
  } catch {}
  pressing = true;
  cancelLock();
  placeAt(event);
  restart(guessMark, "is-placed");
});

/** Replay a CSS animation tied to a class. */
function restart(element, name) {
  element.classList.remove(name);
  void element.getBoundingClientRect();
  element.classList.add(name);
}

stage.addEventListener("pointermove", (event) => {
  if (pressing) placeAt(event);
});

stage.addEventListener("pointerup", (event) => {
  if (!pressing) return;
  pressing = false;
  placeAt(event);
  placedAt = performance.now();
  startLock(event.pointerType === "mouse" ? 450 : 750);
});

stage.addEventListener("pointercancel", () => {
  pressing = false;
  cancelLock();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && phase === "lock") {
    clearTimeout(lockTimer);
    commit();
  } else if ((event.key === "Enter" || event.key === " ") && phase === "reveal" && event.target === document.body) {
    event.preventDefault();
    skipReveal();
  }
});

/** The ring around the tap closes; touching again before it does moves the tap. */
function startLock(ms) {
  phase = "lock";
  const lock = guessMark.querySelector(".lock");
  lock.style.setProperty("--lock-ms", `${reduceMotion ? 0 : ms}ms`);
  guessMark.classList.remove("is-locking");
  void lock.getBoundingClientRect();
  guessMark.classList.add("is-locking");
  lockTimer = setTimeout(commit, reduceMotion ? 150 : ms);
}

function cancelLock() {
  clearTimeout(lockTimer);
  guessMark.classList.remove("is-locking");
  if (phase === "lock") phase = "place";
}

function commit() {
  if (phase !== "lock" || !marker) return;
  phase = "reveal";
  guessMark.classList.remove("is-locking");
  guessMark.classList.add("is-locked");
  buzz(10);
  const look = looks[index];
  const seconds = secondsTaken(placedAt || performance.now());
  stopClock(seconds);
  const { distance, points } = scoreLook(marker, look, scoring, seconds);
  if (result.onDay === undefined) result.onDay = !archived && !shuffled && n === todayNumber();
  result.taps.push([Math.round(marker.x), Math.round(marker.y)]);
  result.d.push(Math.round(distance));
  result.points.push(points);
  result.t.push(Math.round(seconds * 10) / 10);
  delete result.clock;
  save();
  hideAsk();
  answerToken += 1;
  answer = look.frag;
  answerText = lengthOf(Math.round(distance));
  markPoints.textContent = "";
  announce.textContent = `${answerText} away. ${points} points.`;
  answerMark.classList.remove("is-landed", "is-bullseye");
  markLabel.classList.remove("is-shown");
  answerMark.classList.add("is-shown");
  reveal(look, distance, points);
}

async function reveal(look, distance, points) {
  const token = ++revealToken;
  const alive = () => token === revealToken;
  const last = index === LOOKS - 1;
  // A tap inside the answer has no line to draw.
  const inside = distance < look.frag.s / 2;
  drawn = 0;
  drawMarks();
  await tween(inside ? 0 : DRAW, (t) => {
    drawn = easeOut(t);
    drawMarks();
  }, alive);
  if (!alive()) return;
  land(points);
  await wait(PAUSE_BEFORE_DIVE);
  if (!alive()) return;
  root.classList.add("is-diving");
  await frame(rectOf(look.frag), false, DIVE);
  if (!alive()) return;
  await wait(last ? HOLD_AFTER_DIVE * 3 : HOLD_AFTER_DIVE);
  if (!alive()) return;
  if (last) finish();
  else nextLook();
}

/** The answer lands: its ring snaps in, the ring beside the board answers, the points count up. */
function land(points) {
  const bullseye = points >= 90;
  answerMark.classList.toggle("is-bullseye", bullseye);
  restart(answerMark, "is-landed");
  restart(loupe, "is-found");
  markLabel.classList.add("is-shown");
  markLabel.classList.toggle("is-bullseye", bullseye);
  countUp(markPoints, 0, points, 650, (v) => `+${v}`);
  buzz(bullseye ? [12, 70, 18] : 6);
  tally(true);
}

function skipReveal() {
  revealToken += 1;
  if (index === LOOKS - 1) finish();
  else nextLook(true);
}

function rectOf(frag) {
  return { x: frag.x - frag.s / 2, y: frag.y - frag.s / 2, w: frag.s, h: frag.s };
}

function nextLook(quick = false) {
  index += 1;
  startLook(quick);
}

function startLook(immediately = false) {
  const look = looks[index];
  marker = null;
  guessMark.classList.remove("is-locked", "is-placed", "is-locking");
  root.classList.remove("is-diving");
  fadeAnswer();
  drawMarks();
  const onWhole = look.board.w === whole.w && look.board.h === whole.h;
  setClip(onWhole ? null : look.board);
  placedAt = 0;
  loupeReady = new Promise((resolve) => (resolveLoupe = resolve));
  boardReady = frame(look.board, immediately);
  drawLoupe(look.frag);
  armClock(look);
  prefetch(looks[index + 1]);
  tally();
  phase = "place";
}

/** The last answer's ring fades out rather than vanishing. */
function fadeAnswer() {
  if (!answer) return;
  const token = ++answerToken;
  answerMark.classList.remove("is-shown");
  markLabel.classList.remove("is-shown");
  setTimeout(() => {
    if (token !== answerToken) return;
    answer = null;
    answerMark.classList.remove("is-landed", "is-bullseye");
    drawMarks();
  }, 450);
}

let shownTotal = 0;

function tally(animate = false) {
  for (const [i, pip] of pips.entries()) {
    const points = result.points[i];
    const done = points !== undefined;
    if (animate && done && !pip.classList.contains("is-done")) restart(pip, "is-new");
    pip.style.setProperty("--p", done ? (points / 100).toFixed(2) : 0);
    pip.classList.toggle("is-done", done);
    pip.classList.toggle("is-current", i === index && phase !== "done" && !done);
  }
  const total = result.points.reduce((sum, p) => sum + p, 0);
  if (!result.points.length) running.textContent = "";
  else if (animate && total !== shownTotal) countUp(running, shownTotal, total, 650);
  else if (!animate) {
    running.countToken = (running.countToken ?? 0) + 1;
    running.textContent = String(total);
  }
  shownTotal = total;
}

// ------------------------------------------------------------ the end

function finish(animated = true) {
  revealToken += 1;
  answerToken += 1;
  phase = "done";
  index = LOOKS;
  const deepest = looks[LOOKS - 1].frag;
  marker = null;
  // Where the dive ended, marked on the whole painting.
  answer = { x: deepest.x, y: deepest.y, s: deepest.s };
  answerText = "";
  answerMark.classList.remove("is-bullseye");
  answerMark.classList.add("is-shown", "is-landed");
  root.classList.remove("is-diving");
  root.classList.add("is-finished");
  setClip(null);
  loupeToken += 1;
  showResult(animated);
  relayout();
  frame(whole, !animated, 2400);
  tally();
}

function showResult(animated) {
  const total = result.points.reduce((sum, p) => sum + p, 0);
  const totalEl = resultEl.querySelector(".total-number");
  if (animated) countUp(totalEl, 0, total, 1300);
  else totalEl.textContent = String(total);
  const rings = resultEl.querySelector(".result-rings");
  rings.replaceChildren(
    ...result.points.map((points, i) => {
      const ring = document.createElement("span");
      ring.textContent = glyph(points);
      ring.style.setProperty("--i", i);
      return ring;
    }),
  );
  resultEl.classList.toggle("is-animated", animated);
  resultEl.querySelector(".result-lengths").textContent = result.d.map(lengthOf).join(" · ");
  const seconds = totalSeconds();
  resultEl.querySelector(".result-time").textContent = seconds ? `in ${formatDuration(seconds)}` : "";
  const { current } = streaks(store.results, today);
  const streakEl = resultEl.querySelector(".result-streak");
  streakEl.hidden = archived || shuffled || current < 1;
  streakEl.textContent = current === 1 ? "First day of a streak" : `${current} days in a row`;
  const deepest = looks[LOOKS - 1].frag;
  const zoom = Math.min(MAX_MAGNIFICATION, 520 / deepest.s);
  resultEl.querySelector(".explore").href = `../${puzzle.slug}/${encodeView({ x: deepest.x / work.tiles.width, y: deepest.y / work.tiles.height, zoom })}`;
  resultEl.hidden = false;
  dial.hidden = true;
  worth.hidden = true;
  updateCountdown();
}

const shareButton = resultEl.querySelector(".share");
const shareTextArea = resultEl.querySelector(".share-text");
shareButton.addEventListener("click", async () => {
  const text = shareText({ n, points: result.points, lengths: result.d.map(lengthOf), seconds: totalSeconds(), url: `${data.pageUrl}?n=${n}` });
  if (navigator.share && !finePointer) {
    try {
      await navigator.share({ text });
      return;
    } catch (error) {
      if (error?.name === "AbortError") return;
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    shareButton.textContent = "Copied";
    setTimeout(() => (shareButton.textContent = "Share"), 1800);
  } catch {
    // No clipboard (some in-app browsers): show the text to copy by hand.
    shareTextArea.value = text;
    shareTextArea.hidden = false;
    shareTextArea.select();
  }
});

function totalSeconds() {
  return (result.t ?? []).reduce((sum, t) => sum + t, 0);
}

function updateCountdown() {
  const next = resultEl.querySelector(".result-next");
  if (shuffled) {
    next.innerHTML = '<a href="./">Another painting</a>';
    return;
  }
  next.textContent = archived ? "" : `Next painting in ${formatCountdown(msUntilMidnight(new Date()))}`;
}

// A new day: once today's game is over (or not begun), move on to the new painting.
function checkDay() {
  const now = todayNumber();
  if (now !== today) {
    today = now;
    if (!archived && !shuffled && (phase === "done" || result.points.length === 0)) location.reload();
  }
  if (phase === "done") updateCountdown();
}
setInterval(checkDay, 30000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkDay();
});

// ------------------------------------------------------------ first-visit line

const HINT_KEY = "art-daily-hint";
let hintSeen = false;
try {
  hintSeen = localStorage.getItem(HINT_KEY) === "1";
} catch {}

function hideAsk() {
  if (ask.hidden) return;
  ask.classList.add("is-done");
  try {
    localStorage.setItem(HINT_KEY, "1");
  } catch {}
}

// ------------------------------------------------------------ full screen

const fullscreenButton = document.querySelector(".fullscreen");
const fullscreenElement = () => document.fullscreenElement ?? document.webkitFullscreenElement;
const canFullscreen = document.fullscreenEnabled || document.webkitFullscreenEnabled;
if (canFullscreen) {
  fullscreenButton.hidden = false;
  fullscreenButton.addEventListener("click", () => {
    if (fullscreenElement()) (document.exitFullscreen ?? document.webkitExitFullscreen).call(document);
    else {
      const request = root.requestFullscreen ?? root.webkitRequestFullscreen;
      Promise.resolve(request.call(root)).catch(() => {});
    }
  });
  const sync = () => {
    const on = Boolean(fullscreenElement());
    root.classList.toggle("is-fullscreen", on);
    fullscreenButton.setAttribute("aria-label", on ? "Leave full screen" : "Full screen");
  };
  document.addEventListener("fullscreenchange", sync);
  document.addEventListener("webkitfullscreenchange", sync);
}

// ------------------------------------------------------------ start

window.addEventListener("resize", () => {
  relayout();
  if (phase !== "done" && looks[index]) drawLoupe(looks[index].frag);
});
// The ring's column changes size when the result replaces it or the typeface arrives.
let sideHeight = 0;
new ResizeObserver(([entry]) => {
  const height = Math.round(entry.contentRect.height);
  if (height !== sideHeight) {
    sideHeight = height;
    relayout();
  }
}).observe(side);

if (index >= LOOKS) {
  finish(false);
} else {
  if (!hintSeen && index === 0) ask.hidden = false;
  startLook(true);
}

if (params.has("debug")) window.daily = { viewer, looks, result, frame, get phase() { return phase; } };
