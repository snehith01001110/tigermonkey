// The daily game. One painting a day; a ring shows a fragment of it and the
// player taps where it is. Five looks, each closer than the last: the first
// on the whole painting, the deeper ones inside the previous fragment. After
// each tap the answer is drawn and the camera dives into the fragment.
//
// Puzzles and works come inline in #daily-data; progress lives in
// localStorage. Nothing here talks to a server except the tile host.
import { cmPerImagePixel, encodeView, formatLength } from "./lib/view.js?v=8b8d175375";
import {
  GAME_NAME,
  LOOKS,
  dayNumber,
  formatCountdown,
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
} from "./lib/daily.js?v=9a87d6c568";

const root = document.documentElement;
root.classList.remove("no-js");

const data = JSON.parse(document.getElementById("daily-data").textContent);
const stage = document.getElementById("stage");
const preview = document.querySelector(".preview");
const side = document.querySelector(".side");
const loupe = document.querySelector(".loupe");
const loupeCanvas = loupe.querySelector("canvas");
const ask = document.querySelector(".ask");
const resultEl = document.querySelector(".result");
const answerMark = document.querySelector(".marks .answer");
const guessMark = document.querySelector(".marks .guess");
const markLabel = document.querySelector(".mark-label");
const pips = [...document.querySelectorAll(".pips i")];
const running = document.querySelector(".running");
const announce = document.getElementById("announce");
const status = document.getElementById("status");

const finePointer = matchMedia("(hover: hover) and (pointer: fine)").matches;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
// The most a board or answer is magnified: past this the scan's own pixels show.
const MAX_MAGNIFICATION = 1.5;
const PAUSE_BEFORE_DIVE = reduceMotion ? 300 : 1000;
const DIVE = reduceMotion ? 200 : 1500;
const HOLD_AFTER_DIVE = 700;

// ------------------------------------------------------------ which puzzle

const params = new URLSearchParams(location.search);
const onDevMachine = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const todayNumber = () => dayNumber(localDate(new Date()), data.epoch);
let today = todayNumber();
const asked = Number(params.get("n"));
// Past puzzles can be played from a shared link; future ones only on a development machine.
const archived = Number.isInteger(asked) && asked >= 1 && (asked <= today || onDevMachine) && asked !== today;
const n = archived ? asked : Math.max(1, today);
const puzzle = puzzleFor(data.days, n);
const work = data.works[puzzle.slug];
const looks = resolveLooks(puzzle, work.tiles);
const mmPerPixel = cmPerImagePixel(work) * 10;
const whole = { x: 0, y: 0, w: work.tiles.width, h: work.tiles.height };

document.querySelector(".number").textContent = `${GAME_NAME} ${n}`;
document.querySelector(".work-title").textContent = work.title;
document.querySelector(".attribution").textContent = `${work.artist}, ${work.year}`;
document.title = `${GAME_NAME} ${n}`;

// ------------------------------------------------------------ saved progress

const STORE = "art-daily";
const store = load();
const result = (store.results[n] ??= { taps: [], d: [], points: [] });
let index = Math.min(result.points.length, LOOKS);

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE));
    if (saved && typeof saved.results === "object") return saved;
  } catch {}
  return { results: {} };
}

function save() {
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

/** Frame a rectangle of the painting in the space left beside the ring. */
function frame(rect, immediately = false) {
  target = rect;
  if (!viewer.world.getItemCount()) return;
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
  viewer.viewport.fitBounds(viewer.viewport.imageToViewportRectangle(x, y, w, h), immediately || reduceMotion);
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
    await paint(sharp);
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
  const truth = answerMark.querySelector(".truth");
  truth.setAttribute("cx", centre.x.toFixed(1));
  truth.setAttribute("cy", centre.y.toFixed(1));
  truth.setAttribute("r", radius.toFixed(1));
  const hair = answerMark.querySelector(".hair");
  let labelAt = { x: centre.x, y: centre.y - radius - 14 };
  if (marker) {
    const tap = toScreen(marker.x, marker.y);
    const dx = tap.x - centre.x;
    const dy = tap.y - centre.y;
    const length = Math.hypot(dx, dy);
    if (length > radius + 14) {
      // From the ring's edge to just short of the tap's ring.
      const ux = dx / length;
      const uy = dy / length;
      hair.setAttribute("x1", (centre.x + ux * radius).toFixed(1));
      hair.setAttribute("y1", (centre.y + uy * radius).toFixed(1));
      hair.setAttribute("x2", (tap.x - ux * 13).toFixed(1));
      hair.setAttribute("y2", (tap.y - uy * 13).toFixed(1));
      hair.removeAttribute("hidden");
      labelAt = { x: (centre.x + tap.x) / 2, y: (centre.y + tap.y) / 2 - 16 };
    } else {
      hair.setAttribute("hidden", "");
    }
  } else {
    hair.setAttribute("hidden", "");
  }
  markLabel.textContent = answerText;
  markLabel.style.translate = `${labelAt.x.toFixed(1)}px ${labelAt.y.toFixed(1)}px`;
}

// ------------------------------------------------------------ playing

let phase = "loading"; // place → lock → reveal → … → done
let lockTimer = 0;
let revealTimers = [];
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
});

stage.addEventListener("pointermove", (event) => {
  if (pressing) placeAt(event);
});

stage.addEventListener("pointerup", (event) => {
  if (!pressing) return;
  pressing = false;
  placeAt(event);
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
  const look = looks[index];
  const { distance, points } = scoreLook(marker, look, data.scoring);
  if (result.onDay === undefined) result.onDay = !archived && n === todayNumber();
  result.taps.push([Math.round(marker.x), Math.round(marker.y)]);
  result.d.push(Math.round(distance));
  result.points.push(points);
  save();
  hideAsk();
  answer = look.frag;
  answerText = lengthOf(distance);
  announce.textContent = `${answerText} away. ${points} points.`;
  drawMarks();
  answerMark.classList.remove("is-shown");
  markLabel.classList.remove("is-shown");
  requestAnimationFrame(() => {
    answerMark.classList.add("is-shown");
    markLabel.classList.add("is-shown");
  });
  tally();
  const last = index === LOOKS - 1;
  revealTimers = [
    setTimeout(() => frame(rectOf(look.frag)), PAUSE_BEFORE_DIVE),
    setTimeout(last ? finish : nextLook, PAUSE_BEFORE_DIVE + DIVE + (last ? HOLD_AFTER_DIVE * 2 : HOLD_AFTER_DIVE)),
  ];
}

function skipReveal() {
  revealTimers.forEach(clearTimeout);
  revealTimers = [];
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
  answer = null;
  drawMarks();
  const onWhole = look.board.w === whole.w && look.board.h === whole.h;
  setClip(onWhole ? null : look.board);
  frame(look.board, immediately);
  drawLoupe(look.frag);
  prefetch(looks[index + 1]);
  tally();
  phase = "place";
}

function tally() {
  for (const [i, pip] of pips.entries()) {
    const points = result.points[i];
    pip.style.setProperty("--p", points === undefined ? 0 : (points / 100).toFixed(2));
    pip.classList.toggle("is-done", points !== undefined);
    pip.classList.toggle("is-current", i === index && phase !== "done");
  }
  const total = result.points.reduce((sum, p) => sum + p, 0);
  running.textContent = result.points.length ? String(total) : "";
}

// ------------------------------------------------------------ the end

function finish() {
  revealTimers.forEach(clearTimeout);
  phase = "done";
  index = LOOKS;
  const deepest = looks[LOOKS - 1].frag;
  marker = null;
  // Where the dive ended, marked on the whole painting.
  answer = { x: deepest.x, y: deepest.y, s: deepest.s };
  answerText = "";
  answerMark.classList.add("is-shown");
  root.classList.add("is-finished");
  setClip(null);
  loupeToken += 1;
  showResult();
  relayout();
  frame(whole);
  tally();
}

function showResult() {
  const total = result.points.reduce((sum, p) => sum + p, 0);
  resultEl.querySelector(".total-number").textContent = String(total);
  resultEl.querySelector(".result-rings").textContent = result.points.map(glyph).join("");
  resultEl.querySelector(".result-lengths").textContent = result.d.map(lengthOf).join(" · ");
  const { current } = streaks(store.results, today);
  const streakEl = resultEl.querySelector(".result-streak");
  streakEl.hidden = archived || current < 1;
  streakEl.textContent = current === 1 ? "First day of a streak" : `${current} days in a row`;
  const deepest = looks[LOOKS - 1].frag;
  const zoom = Math.min(MAX_MAGNIFICATION, 520 / deepest.s);
  resultEl.querySelector(".explore").href = `../${puzzle.slug}/${encodeView({ x: deepest.x / work.tiles.width, y: deepest.y / work.tiles.height, zoom })}`;
  resultEl.hidden = false;
  loupe.hidden = true;
  updateCountdown();
}

const shareButton = resultEl.querySelector(".share");
const shareTextArea = resultEl.querySelector(".share-text");
shareButton.addEventListener("click", async () => {
  const text = shareText({ n, points: result.points, lengths: result.d.map(lengthOf), url: `${data.pageUrl}?n=${n}` });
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

function updateCountdown() {
  const next = resultEl.querySelector(".result-next");
  next.textContent = archived ? "" : `Next painting in ${formatCountdown(msUntilMidnight(new Date()))}`;
}

// A new day: once today's game is over (or not begun), move on to the new painting.
function checkDay() {
  const now = todayNumber();
  if (now !== today) {
    today = now;
    if (!archived && (phase === "done" || result.points.length === 0)) location.reload();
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
  finish();
} else {
  if (!hintSeen && index === 0) ask.hidden = false;
  startLook(true);
}

if (params.has("debug")) window.daily = { viewer, looks, result, frame };
