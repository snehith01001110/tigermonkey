// Writes the daily game's schedule, art/daily/puzzles.json: one painting a day
// and five looks into it, each a fragment to find on a board (the whole
// painting, or for the deeper looks the previous fragment).
//
//   node scripts/art/build-daily.mjs                 append days up to --days (default 120)
//   node scripts/art/build-daily.mjs --rebuild       regenerate every day (only before launch)
//   node scripts/art/build-daily.mjs --sheets DIR    also write a contact sheet per new day to DIR
//
// Days already in the file are kept as they are, so a published puzzle never
// changes. Fragments are read from the local tiles (art-tiles/public), so run
// npm run art:tiles first. Look at the contact sheets before publishing.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { DEFAULT_SCORING, LOOKS, dateOfDay, levelScale, pickLevel, tilesForBox } from "../../art/lib/daily.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const artDir = join(root, "art");
const scheduleFile = join(artDir, "daily", "puzzles.json");

const EPOCH = "2026-11-30"; // puzzle 1, a Monday
// The order the paintings come round in: well-known first, big and small mixed.
// Nineteen works means each returns every nineteen days.
const ORDER = [
  "the-starry-night",
  "the-great-wave",
  "the-hunters-in-the-snow",
  "the-night-watch",
  "girl-with-a-pearl-earring",
  "the-garden-of-earthly-delights",
  "the-kiss",
  "the-third-of-may-1808",
  "las-meninas",
  "the-scream",
  "a-sunday-on-la-grande-jatte",
  "the-birth-of-venus",
  "the-descent-from-the-cross",
  "the-tower-of-babel",
  "woman-with-a-parasol",
  "the-ambassadors",
  "ginevra-de-benci",
  "portrait-of-a-cardinal",
  "the-bedroom",
];
// Smallest fragment, in scan pixels: below this the ring would be drawn blurred.
const MIN_SIDE = 240;
// Easy on Monday, hardest on Saturday, gentler on Sunday.
const WEEKDAY_DIFFICULTY = [0, 0.2, 0.4, 0.6, 0.8, 1, 0.5];

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const target = Number(option("--days") ?? 120);
const rebuild = args.includes("--rebuild");
const sheetsDir = option("--sheets");

const catalogue = JSON.parse(await readFile(join(artDir, "works.json"), "utf8"));
const works = new Map(catalogue.works.filter((work) => work.tiles).map((work) => [work.slug, work]));
const tileRoot = join(root, "art-tiles", "public", catalogue.tileVersion);
const previewCache = new Map();
for (const slug of ORDER) {
  if (!works.has(slug)) throw new Error(`${slug} is in ORDER but has no tiles`);
}

let schedule = { epoch: EPOCH, scoring: DEFAULT_SCORING, days: [] };
if (!rebuild) {
  try {
    schedule = JSON.parse(await readFile(scheduleFile, "utf8"));
  } catch {}
}
if (schedule.epoch !== EPOCH) throw new Error(`Schedule epoch ${schedule.epoch} differs from ${EPOCH}`);
if (sheetsDir) await mkdir(sheetsDir, { recursive: true });

// Where each painting's looks on the whole board have already been, so later days go elsewhere.
const used = new Map();
for (const day of schedule.days) {
  for (const look of day.looks) if (!look.nest) (used.get(day.slug) ?? used.set(day.slug, []).get(day.slug)).push(look);
}

for (let n = schedule.days.length + 1; n <= target; n += 1) {
  const slug = ORDER[(n - 1) % ORDER.length];
  const work = works.get(slug);
  const { weekday } = dateOfDay(n, EPOCH);
  const random = rng(`${n}:${slug}`);
  const past = used.get(slug) ?? [];
  const looks = await planDay(work, WEEKDAY_DIFFICULTY[weekday], random, past);
  used.set(slug, [...past, ...looks.filter((look) => !look.nest)]);
  schedule.days.push({ slug, looks: looks.map(({ x, y, s, nest }) => (nest ? { x, y, s, nest } : { x, y, s })) });
  if (sheetsDir) await contactSheet(work, looks, join(sheetsDir, `day-${String(n).padStart(3, "0")}.jpg`));
  process.stdout.write(`${n} ${slug} ${looks.map((look) => `${look.nest ? "↳" : ""}${look.s}`).join(" ")}\n`);
}

await mkdir(dirname(scheduleFile), { recursive: true });
await writeFile(scheduleFile, `${JSON.stringify(schedule, null, 0).replace(/\{"slug"/g, '\n{"slug"')}\n`);
console.log(`Wrote ${schedule.days.length} days to art/daily/puzzles.json`);

// ------------------------------------------------------------------ planning

/**
 * Fragment sizes for the day: the first looks on the whole painting, the last
 * ones diving into the previous fragment, as deep as the scan allows.
 */
function ladder(work, difficulty) {
  const [, , pw, ph] = paintRect(work);
  const short = Math.min(pw, ph);
  const first = short / (3.5 + 1.5 * difficulty);
  const shrink = 0.6 - 0.1 * difficulty;
  const ratio = 3 + difficulty;
  const sizes = (nested, r) => {
    const list = [{ s: first, nest: false }];
    let s = first;
    for (let i = 1; i < LOOKS; i += 1) {
      const nest = i >= LOOKS - nested;
      s = nest ? s / r : s * shrink;
      list.push({ s: Math.max(MIN_SIDE, s), nest });
    }
    return list;
  };
  const fits = (nested, r) => (first * shrink ** (LOOKS - 1 - nested)) / r ** nested >= MIN_SIDE;
  for (let nested = LOOKS - 1; nested >= 2; nested -= 1) {
    if (fits(nested, ratio)) return sizes(nested, ratio);
  }
  // Two dives at the usual ratio do not fit: dive twice more gently if the scan allows.
  const gentle = Math.sqrt((first * shrink ** (LOOKS - 3)) / MIN_SIDE);
  if (gentle >= 2.5) return sizes(2, Math.min(ratio, gentle));
  return sizes(fits(1, ratio) ? 1 : 0, ratio);
}

async function planDay(work, difficulty, random, past = []) {
  const looks = [];
  for (const { s, nest } of ladder(work, difficulty)) {
    const prev = looks.at(-1);
    const board = nest
      ? { x: prev.x - prev.s / 2, y: prev.y - prev.s / 2, w: prev.s, h: prev.s }
      : { x: 0, y: 0, w: work.tiles.width, h: work.tiles.height };
    const side = Math.round(s);
    const spot = await chooseFragment(work, board, side, nest ? [] : looks, random, nest ? [] : past);
    looks.push({ ...spot, s: side, nest, board });
  }
  return looks;
}

/**
 * Pick where a fragment of side s sits on a board: somewhere with detail, not
 * in flat dark varnish or bare paper, and unlike the rest of the board, so it
 * can actually be found. Picks at random among the best, seeded by the day.
 */
async function chooseFragment(work, board, s, earlier, random, past = []) {
  const image = await analysisImage(work, board, s);
  const k = image.width / board.w; // analysis pixels per scan pixel
  const f = s * k;
  const [px, py, pw, ph] = paintRect(work);
  // Allowed centres: on the board and on the paint, with the whole fragment inside both.
  const minX = Math.max(board.x, px) + s / 2;
  const maxX = Math.min(board.x + board.w, px + pw) - s / 2;
  const minY = Math.max(board.y, py) + s / 2;
  const maxY = Math.min(board.y + board.h, py + ph) - s / 2;
  if (maxX < minX || maxY < minY) throw new Error(`${work.slug}: fragment ${s} does not fit its board`);
  const stats = integrals(image);
  const stride = Math.max(1, f / 4) / k;
  const candidates = [];
  for (let y = minY; y <= maxY + 0.5; y += stride) {
    for (let x = minX; x <= maxX + 0.5; x += stride) {
      const cx = Math.min(x, maxX);
      const cy = Math.min(y, maxY);
      const ax = (cx - board.x) * k;
      const ay = (cy - board.y) * k;
      const cell = describe(stats, ax - f / 2, ay - f / 2, f);
      candidates.push({ x: cx, y: cy, ...cell });
    }
  }
  // Ambiguity: the share of the board's other spots that look about the same.
  const sample = candidates.length > 320 ? Array.from({ length: 320 }, () => candidates[Math.floor(random() * candidates.length)]) : candidates;
  for (const candidate of candidates) {
    let alike = 0;
    let compared = 0;
    for (const other of sample) {
      if (Math.hypot(other.x - candidate.x, other.y - candidate.y) < s * 0.75) continue;
      compared += 1;
      if (distance(candidate.colours, other.colours) < 16) alike += 1;
    }
    candidate.ambiguity = compared ? alike / compared : 0;
  }
  const centre = { x: board.x + board.w / 2, y: board.y + board.h / 2 };
  const allowed = (candidate, strict) =>
    candidate.mean > (strict ? 32 : 18) &&
    candidate.spread > (strict ? 12 : 6) &&
    // Not where an earlier look on the whole painting already was.
    earlier.every((look) => Math.hypot(look.x - candidate.x, look.y - candidate.y) > Math.max(look.s * 0.75, s * 2)) &&
    // Inside a dive, not dead centre, where a blind tap would find it.
    (board.w === work.tiles.width || Math.hypot(candidate.x - centre.x, candidate.y - centre.y) > board.w * 0.12);
  let pool = candidates.filter((candidate) => allowed(candidate, true));
  if (pool.length < 4) pool = candidates.filter((candidate) => allowed(candidate, false));
  if (!pool.length) pool = candidates;
  for (const candidate of pool) candidate.score = candidate.texture * (1 - candidate.ambiguity) ** 3;
  pool.sort((a, b) => b.score - a.score);
  // Any spot in the better half can be found; taking only the very best keeps
  // landing on the same few details, so spread the choice over the board.
  const good = pool.slice(0, Math.max(4, Math.ceil(pool.length * 0.5)));
  // A 3×3 grid over the allowed area: pick a cell, then a spot in it. Cells
  // this painting's earlier days already used are much less likely.
  const cells = new Map();
  const cellOf = (p) => {
    const cx = Math.min(2, Math.floor(((p.x - minX) / Math.max(1, maxX - minX)) * 3));
    const cy = Math.min(2, Math.floor(((p.y - minY) / Math.max(1, maxY - minY)) * 3));
    return cy * 3 + cx;
  };
  for (const candidate of good) {
    const key = cellOf(candidate);
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(candidate);
  }
  const recent = past.slice(-12);
  const weights = [...cells.keys()].map((key) => {
    const visits = recent.reduce((sum, look) => sum + (cellOf(look) === key ? 1 : 0), 0);
    return 1 / (1 + 3 * visits);
  });
  const cell = [...cells.values()][weightedIndex(weights, random)];
  // In the cell, keep clear of earlier days' spots, and favour the clearer details.
  const fresh = cell.filter((candidate) => past.every((look) => Math.hypot(look.x - candidate.x, look.y - candidate.y) > Math.max(look.s, s) * 0.75));
  const choices = fresh.length ? fresh : cell;
  const pick = choices[weightedIndex(choices.map((candidate) => Math.sqrt(candidate.score) + 1e-6), random)];
  return { x: Math.round(pick.x), y: Math.round(pick.y) };
}

function weightedIndex(weights, random) {
  const total = weights.reduce((sum, w) => sum + w, 0);
  let r = random() * total;
  for (const [i, w] of weights.entries()) {
    r -= w;
    if (r <= 0) return i;
  }
  return weights.length - 1;
}

function paintRect(work) {
  return work.paint ?? [0, 0, work.tiles.width, work.tiles.height];
}

// --------------------------------------------------------------- pixel work


/** The board as RGB pixels, sized so the fragment spans about 32 pixels. */
async function analysisImage(work, board, s) {
  const wholeBoard = board.w === work.tiles.width && board.h === work.tiles.height;
  const width = Math.round(Math.min(wholeBoard ? 2400 : 1024, Math.max(256, (32 * board.w) / s)));
  if (wholeBoard) {
    const key = `${work.slug}:${width}`;
    if (!previewCache.has(key)) {
      const { data, info } = await sharp(join(artDir, "img", `${work.slug}-2400.jpg`))
        .resize({ width })
        .removeAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      previewCache.set(key, { data, width: info.width, height: info.height });
    }
    return previewCache.get(key);
  }
  return renderRegion(work, board, width);
}

/** Assemble any rectangle of the scan from its tiles, at `width` pixels wide. */
async function renderRegion(work, rect, width) {
  const tiles = work.tiles;
  const level = pickLevel(tiles, rect.w, width);
  const scale = levelScale(tiles, level);
  const box = {
    x0: Math.floor(rect.x * scale),
    y0: Math.floor(rect.y * scale),
    x1: Math.ceil((rect.x + rect.w) * scale),
    y1: Math.ceil((rect.y + rect.h) * scale),
  };
  const pieces = tilesForBox(tiles, level, box);
  const layers = await Promise.all(
    pieces.map(async (piece) => ({
      input: await sharp(join(tileRoot, `${work.slug}_files`, String(level), `${piece.col}_${piece.row}.${tiles.format}`))
        .extract({ left: piece.sx, top: piece.sy, width: piece.sw, height: piece.sh })
        .toBuffer(),
      left: piece.dx,
      top: piece.dy,
    })),
  );
  const assembled = await sharp({
    create: { width: box.x1 - box.x0, height: box.y1 - box.y0, channels: 3, background: "#000" },
  })
    .composite(layers)
    .png()
    .toBuffer();
  const height = Math.max(1, Math.round((width * rect.h) / rect.w));
  const { data, info } = await sharp(assembled)
    .resize({ width, height, fit: "fill" })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** Summed-area tables for brightness, its square, edge strength, and colour. */
function integrals({ data, width, height }) {
  const size = (width + 1) * (height + 1);
  const tables = { lum: new Float64Array(size), lum2: new Float64Array(size), edge: new Float64Array(size), r: new Float64Array(size), g: new Float64Array(size), b: new Float64Array(size) };
  const lumAt = (x, y) => {
    const i = (y * width + x) * 3;
    return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 3;
      const l = lumAt(x, y);
      const edge = Math.abs(lumAt(Math.min(width - 1, x + 1), y) - l) + Math.abs(lumAt(x, Math.min(height - 1, y + 1)) - l);
      const values = { lum: l, lum2: l * l, edge, r: data[i], g: data[i + 1], b: data[i + 2] };
      const at = (y + 1) * (width + 1) + (x + 1);
      for (const key in tables) {
        const t = tables[key];
        t[at] = values[key] + t[at - 1] + t[at - width - 1] - t[at - width - 2];
      }
    }
  }
  return { tables, width, height };
}

function boxSum(stats, table, x0, y0, x1, y1) {
  const w = stats.width + 1;
  const clampX = (v) => Math.max(0, Math.min(stats.width, Math.round(v)));
  const clampY = (v) => Math.max(0, Math.min(stats.height, Math.round(v)));
  const a = clampX(x0);
  const b = clampY(y0);
  const c = Math.max(a + 1, clampX(x1));
  const d = Math.max(b + 1, clampY(y1));
  const t = stats.tables[table];
  return { sum: t[d * w + c] - t[b * w + c] - t[d * w + a] + t[b * w + a], area: (c - a) * (d - b) };
}

/** Brightness, contrast, texture, and a 5×5 colour layout of a square patch. */
function describe(stats, x, y, side) {
  const lum = boxSum(stats, "lum", x, y, x + side, y + side);
  const lum2 = boxSum(stats, "lum2", x, y, x + side, y + side);
  const edge = boxSum(stats, "edge", x, y, x + side, y + side);
  const mean = lum.sum / lum.area;
  const spread = Math.sqrt(Math.max(0, lum2.sum / lum2.area - mean * mean));
  const colours = [];
  const cell = side / 5;
  for (let j = 0; j < 5; j += 1) {
    for (let i = 0; i < 5; i += 1) {
      for (const channel of ["r", "g", "b"]) {
        const part = boxSum(stats, channel, x + i * cell, y + j * cell, x + (i + 1) * cell, y + (j + 1) * cell);
        colours.push(part.sum / part.area);
      }
    }
  }
  return { mean, spread, texture: edge.sum / edge.area, colours };
}

function distance(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += (a[i] - b[i]) ** 2;
  return Math.sqrt(sum / a.length);
}

/** A small seeded generator, so each day's picks are reproducible. */
function rng(seedText) {
  let h = 1779033703 ^ seedText.length;
  for (let i = 0; i < seedText.length; i += 1) {
    h = Math.imul(h ^ seedText.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let state = h >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------ contact sheet

/** Each look's board with the fragment outlined, above the fragment itself. */
async function contactSheet(work, looks, file) {
  const panel = 300;
  const layers = [];
  for (const [index, look] of looks.entries()) {
    const boardHeight = Math.round((panel * look.board.h) / look.board.w);
    const board = await renderRegion(work, look.board, panel);
    const k = panel / look.board.w;
    const outline = Buffer.from(
      `<svg width="${panel}" height="${boardHeight}"><rect x="${(look.x - look.s / 2 - look.board.x) * k}" y="${(look.y - look.s / 2 - look.board.y) * k}" width="${Math.max(2, look.s * k)}" height="${Math.max(2, look.s * k)}" fill="none" stroke="#ff2d55" stroke-width="2"/></svg>`,
    );
    const boardImage = await sharp(board.data, { raw: { width: board.width, height: board.height, channels: 3 } })
      .composite([{ input: outline }])
      .jpeg()
      .toBuffer();
    const fragment = await renderRegion(work, { x: look.x - look.s / 2, y: look.y - look.s / 2, w: look.s, h: look.s }, 200);
    const fragmentImage = await sharp(fragment.data, { raw: { width: fragment.width, height: fragment.height, channels: 3 } }).jpeg().toBuffer();
    layers.push({ input: boardImage, left: index * (panel + 10), top: 0 });
    layers.push({ input: fragmentImage, left: index * (panel + 10) + 50, top: 320 });
  }
  await sharp({ create: { width: LOOKS * (panel + 10), height: 530, channels: 3, background: "#222" } })
    .composite(layers)
    .jpeg({ quality: 80 })
    .toFile(file);
}
