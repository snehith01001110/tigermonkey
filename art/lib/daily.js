// Pure logic for the daily game: which puzzle is today's, where each look sits
// in the painting, how close a tap was, the share text, streaks, and the Deep
// Zoom tile maths used to draw a fragment straight from the tiles.
// No DOM access and no imports, so it runs the same in the browser, in the
// puzzle generator and under node --test.

export const GAME_NAME = "Fleck";
export const LOOKS = 5;

const DAY_MS = 86400000;

/** "2026-11-30" -> { y, m, d } */
export function parseDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text));
  if (!match) throw new Error(`Not a date: ${text}`);
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]) };
}

/**
 * Puzzle number for a calendar date: the epoch is puzzle 1. Counting whole
 * calendar days in UTC keeps daylight-saving changes out of it.
 * @param {{ y: number, m: number, d: number }} date the player's local date
 * @param {string} epoch "YYYY-MM-DD"
 */
export function dayNumber(date, epoch) {
  const start = parseDate(epoch);
  const days = (Date.UTC(date.y, date.m - 1, date.d) - Date.UTC(start.y, start.m - 1, start.d)) / DAY_MS;
  return Math.round(days) + 1;
}

/** The local calendar date of a Date object. */
export function localDate(now) {
  return { y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() };
}

/** Calendar date of puzzle n, as { y, m, d } (and the weekday, 0 = Monday). */
export function dateOfDay(n, epoch) {
  const start = parseDate(epoch);
  const at = new Date(Date.UTC(start.y, start.m - 1, start.d) + (n - 1) * DAY_MS);
  return { y: at.getUTCFullYear(), m: at.getUTCMonth() + 1, d: at.getUTCDate(), weekday: (at.getUTCDay() + 6) % 7 };
}

/** Milliseconds from now until the player's next local midnight. */
export function msUntilMidnight(now) {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return Math.max(0, next - now);
}

/** "5 h 12 min", "12 min", "under a minute" */
export function formatCountdown(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "under a minute";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
}

/** "41 s", "2 min 5 s" */
export function formatDuration(seconds) {
  const whole = Math.max(0, Math.round(seconds));
  if (whole < 60) return `${whole} s`;
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return s ? `${m} min ${s} s` : `${m} min`;
}

/** Puzzles repeat from the start if the schedule ever runs out. */
export function puzzleFor(days, n) {
  if (!days.length || !(n >= 1)) return null;
  return days[(n - 1) % days.length];
}

/**
 * Resolve a puzzle's looks into rectangles in image pixels. Each look is a
 * fragment (a square, shown in a circle) and the board it must be found on:
 * the whole image, or, for a look marked `nest`, the previous fragment, so
 * the game dives into one spot.
 * @returns {{ board: { x: number, y: number, w: number, h: number }, frag: { x: number, y: number, s: number } }[]}
 */
export function resolveLooks(puzzle, tiles) {
  const whole = { x: 0, y: 0, w: tiles.width, h: tiles.height };
  const looks = [];
  for (const look of puzzle.looks) {
    const prev = looks.at(-1);
    const board = look.nest && prev
      ? { x: prev.frag.x - prev.frag.s / 2, y: prev.frag.y - prev.frag.s / 2, w: prev.frag.s, h: prev.frag.s }
      : whole;
    looks.push({ board, frag: { x: look.x, y: look.y, s: look.s } });
  }
  return looks;
}

// k, bull and floor shape the distance score. Time: full points for `grace`
// seconds, then falling evenly over `span` seconds to `slowest` of them.
export const DEFAULT_SCORING = { k: 9, bull: 0.3, floor: 0.03, grace: 3, span: 30, slowest: 0.3 };

/** The share of the points kept after taking `seconds` to answer. */
export function timeFactor(seconds, scoring = DEFAULT_SCORING) {
  const { grace, span, slowest } = { ...DEFAULT_SCORING, ...scoring };
  const late = Math.min(1, Math.max(0, (seconds - grace) / span));
  return slowest + (1 - slowest) * (1 - late);
}

/**
 * Score one tap. Inside the bullseye (the middle of the fragment, never
 * smaller than a fingertip on the board) is 100; beyond it points fall away
 * with distance relative to the board, so a blind tap earns little. The
 * longer the tap took, the less of that is kept.
 * @param {{ x: number, y: number }} tap image pixels
 * @param {{ board: { w: number, h: number }, frag: { x: number, y: number, s: number } }} look
 * @param {number} seconds time taken to answer
 */
export function scoreLook(tap, look, scoring = DEFAULT_SCORING, seconds = 0) {
  const { k, bull, floor } = { ...DEFAULT_SCORING, ...scoring };
  const distance = Math.hypot(tap.x - look.frag.x, tap.y - look.frag.y);
  const diagonal = Math.hypot(look.board.w, look.board.h);
  const radius = Math.max(bull * look.frag.s, floor * diagonal);
  const accuracy = Math.exp((-k * Math.max(0, distance - radius)) / diagonal);
  const points = Math.round(100 * accuracy * timeFactor(seconds, scoring));
  return { distance, points };
}

/** A ring filled in proportion to the points: ● ◕ ◑ ◔ ○ */
export function glyph(points) {
  if (points >= 90) return "●";
  if (points >= 65) return "◕";
  if (points >= 40) return "◑";
  if (points >= 15) return "◔";
  return "○";
}

/**
 * The text a player shares. It names no painting and no place, so it spoils
 * nothing, and it links to the same puzzle so friends play the one they saw.
 */
export function shareText({ n, points, lengths, seconds, url }) {
  const total = points.reduce((sum, p) => sum + p, 0);
  const time = seconds > 0 ? ` · ${formatDuration(seconds)}` : "";
  return [
    `${GAME_NAME} ${n} · ${total}/${points.length * 100}${time}`,
    points.map(glyph).join(""),
    lengths.join(" · "),
    url,
  ].join("\n");
}

/**
 * Streaks over saved results ({ [n]: { points: number[], onDay: boolean } }).
 * Only games finished on their own day count. Today still unplayed does not
 * break a streak that reached yesterday.
 */
export function streaks(results, today) {
  const counts = (n) => {
    const result = results[n];
    return Boolean(result && result.onDay && result.points?.length === LOOKS);
  };
  let current = 0;
  for (let n = counts(today) ? today : today - 1; counts(n); n -= 1) current += 1;
  let best = 0;
  let run = 0;
  const played = Object.keys(results).map(Number).filter(counts).sort((a, b) => a - b);
  for (const [index, n] of played.entries()) {
    run = index > 0 && played[index - 1] === n - 1 ? run + 1 : 1;
    best = Math.max(best, run);
  }
  return { current, best: Math.max(best, current) };
}

// ------------------------------------------------------------ tile maths
//
// Deep Zoom pyramids as written by sharp/libvips (layout "dz"): level 0 is
// 1×1 pixel, the top level is full size, and each level halves the one above,
// rounding up. Tiles are tileSize square plus `overlap` pixels shared with
// each neighbour (none on the outer edges).

/** The full-resolution level. */
export function maxLevel(tiles) {
  return Math.ceil(Math.log2(Math.max(tiles.width, tiles.height)));
}

/** Size of the image at a level, as a fraction of full size. */
export function levelScale(tiles, level) {
  return 2 ** (level - maxLevel(tiles));
}

export function levelSize(tiles, level) {
  const shrink = 2 ** (maxLevel(tiles) - level);
  return { width: Math.ceil(tiles.width / shrink), height: Math.ceil(tiles.height / shrink) };
}

/** The smallest level at which `sidePx` image pixels span at least `destPx` pixels. */
export function pickLevel(tiles, sidePx, destPx) {
  const top = maxLevel(tiles);
  if (!(sidePx > destPx)) return top;
  const steps = Math.floor(Math.log2(sidePx / destPx));
  return Math.max(0, Math.min(top, top - steps));
}

/**
 * The tiles that cover a box of a level (integer level pixels, x0 ≤ x < x1),
 * each with the part of the tile image to copy and where it goes in the box.
 * Only each tile's own area is copied, never its overlap, so pieces meet
 * exactly and leave no seams.
 */
export function tilesForBox(tiles, level, box) {
  const { width: levelW, height: levelH } = levelSize(tiles, level);
  const size = tiles.tileSize;
  const overlap = tiles.overlap;
  const x0 = Math.max(0, Math.floor(box.x0));
  const y0 = Math.max(0, Math.floor(box.y0));
  const x1 = Math.min(levelW, Math.ceil(box.x1));
  const y1 = Math.min(levelH, Math.ceil(box.y1));
  const pieces = [];
  if (x1 <= x0 || y1 <= y0) return pieces;
  for (let row = Math.floor(y0 / size); row <= Math.floor((y1 - 1) / size); row += 1) {
    for (let col = Math.floor(x0 / size); col <= Math.floor((x1 - 1) / size); col += 1) {
      const ix0 = Math.max(x0, col * size);
      const ix1 = Math.min(x1, (col + 1) * size);
      const iy0 = Math.max(y0, row * size);
      const iy1 = Math.min(y1, (row + 1) * size);
      // A tile's image starts `overlap` pixels before its own area, except in the first column or row.
      const tileX = col * size - (col > 0 ? overlap : 0);
      const tileY = row * size - (row > 0 ? overlap : 0);
      pieces.push({
        col,
        row,
        sx: ix0 - tileX,
        sy: iy0 - tileY,
        sw: ix1 - ix0,
        sh: iy1 - iy0,
        dx: ix0 - x0,
        dy: iy0 - y0,
      });
    }
  }
  return pieces;
}

/**
 * Everything needed to draw a square fragment of the image at about destPx
 * pixels: the level, the integer box of that level to assemble, the pieces,
 * and where the fragment sits inside the assembled box.
 */
export function fragmentPlan(tiles, frag, destPx) {
  const level = pickLevel(tiles, frag.s, destPx);
  const scale = levelScale(tiles, level);
  const left = (frag.x - frag.s / 2) * scale;
  const top = (frag.y - frag.s / 2) * scale;
  const side = frag.s * scale;
  const box = { x0: Math.floor(left), y0: Math.floor(top), x1: Math.ceil(left + side), y1: Math.ceil(top + side) };
  return {
    level,
    box,
    width: box.x1 - box.x0,
    height: box.y1 - box.y0,
    pieces: tilesForBox(tiles, level, box),
    crop: { x: left - box.x0, y: top - box.y0, side },
  };
}

export function tileUrl(base, version, slug, level, col, row, format) {
  return `${base}/${version}/${slug}_files/${level}/${col}_${row}.${format}`;
}
