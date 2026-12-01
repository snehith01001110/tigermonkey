import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  LOOKS,
  dateOfDay,
  dayNumber,
  formatCountdown,
  formatDuration,
  fragmentPlan,
  glyph,
  levelSize,
  maxLevel,
  msUntilMidnight,
  pickLevel,
  puzzleFor,
  resolveLooks,
  scoreLook,
  shareText,
  streaks,
  tileUrl,
  tilesForBox,
  timeFactor,
} from "../art/lib/daily.js";

const tiles = (width, height) => ({ width, height, tileSize: 1024, overlap: 1, format: "jpeg" });
const greatWave = tiles(3859, 2594);
const kiss = tiles(7376, 7401);
const garden = tiles(30000, 17078);

/** Width and height of a tile's image file, as sharp writes it. */
function tileImageSize(t, level, col, row) {
  const { width, height } = levelSize(t, level);
  const span = (index, limit) => Math.min(limit, (index + 1) * t.tileSize + t.overlap) - (index * t.tileSize - (index > 0 ? t.overlap : 0));
  return { width: span(col, width), height: span(row, height) };
}

test("tile geometry matches real edge tiles on the tile host", () => {
  assert.equal(maxLevel(greatWave), 12);
  assert.deepEqual(tileImageSize(greatWave, 12, 3, 2), { width: 788, height: 547 });
  assert.deepEqual(tileImageSize(kiss, 13, 7, 7), { width: 209, height: 234 });
  assert.deepEqual(tileImageSize(garden, 15, 29, 16), { width: 305, height: 695 });
  assert.deepEqual(levelSize(greatWave, 11), { width: 1930, height: 1297 });
  assert.deepEqual(levelSize(greatWave, 0), { width: 1, height: 1 });
});

test("tilesForBox covers any box exactly once and stays inside each tile image", () => {
  let seed = 7;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (const t of [greatWave, kiss, garden]) {
    for (let i = 0; i < 60; i += 1) {
      const level = maxLevel(t) - Math.floor(random() * 4);
      const { width, height } = levelSize(t, level);
      const x0 = Math.floor(random() * width);
      const y0 = Math.floor(random() * height);
      const box = { x0, y0, x1: x0 + 1 + Math.floor(random() * (width - x0)), y1: y0 + 1 + Math.floor(random() * (height - y0)) };
      const pieces = tilesForBox(t, level, box);
      let area = 0;
      for (const piece of pieces) {
        const image = tileImageSize(t, level, piece.col, piece.row);
        assert.ok(piece.sx >= 0 && piece.sy >= 0, "starts inside the tile");
        assert.ok(piece.sx + piece.sw <= image.width && piece.sy + piece.sh <= image.height, "ends inside the tile");
        assert.ok(piece.dx >= 0 && piece.dy >= 0);
        assert.ok(piece.dx + piece.sw <= box.x1 - box.x0 && piece.dy + piece.sh <= box.y1 - box.y0);
        area += piece.sw * piece.sh;
      }
      assert.equal(area, (box.x1 - box.x0) * (box.y1 - box.y0), "no gaps, no double cover");
    }
  }
});

test("pickLevel gives enough pixels without loading more than needed", () => {
  assert.equal(pickLevel(greatWave, 200, 400), 12, "never past full resolution");
  assert.equal(pickLevel(garden, 30000, 400), 9);
  const level = pickLevel(garden, 5000, 600);
  const span = 5000 * 2 ** (level - maxLevel(garden));
  assert.ok(span >= 600 && span < 1200, `span ${span}`);
  const plan = fragmentPlan(garden, { x: 15000, y: 8000, s: 5000 }, 600);
  assert.ok(plan.pieces.length <= 4, "a fragment needs at most four tiles");
  assert.ok(plan.crop.side >= 600);
});

test("tile addresses follow the Deep Zoom layout", () => {
  assert.equal(tileUrl("https://t.example", "v1", "the-kiss", 13, 7, 7, "jpeg"), "https://t.example/v1/the-kiss_files/13/7_7.jpeg");
});

test("puzzle numbers count calendar days, across daylight saving and year end", () => {
  const epoch = "2026-11-30";
  assert.equal(dayNumber({ y: 2026, m: 11, d: 30 }, epoch), 1);
  assert.equal(dayNumber({ y: 2026, m: 12, d: 31 }, epoch), 32);
  assert.equal(dayNumber({ y: 2027, m: 1, d: 1 }, epoch), 33);
  assert.equal(dayNumber({ y: 2027, m: 3, d: 14 }, epoch) - dayNumber({ y: 2027, m: 3, d: 13 }, epoch), 1, "US clocks change");
  assert.equal(dayNumber({ y: 2027, m: 3, d: 28 }, epoch) - dayNumber({ y: 2027, m: 3, d: 27 }, epoch), 1, "EU clocks change");
  assert.equal(dayNumber({ y: 2028, m: 3, d: 1 }, epoch) - dayNumber({ y: 2028, m: 2, d: 28 }, epoch), 2, "leap day");
  assert.equal(dayNumber({ y: 2026, m: 11, d: 29 }, epoch), 0);
  assert.deepEqual(dateOfDay(33, epoch), { y: 2027, m: 1, d: 1, weekday: 4 });
  assert.equal(dateOfDay(1, epoch).weekday, 0, "the first puzzle is a Monday");
});

test("the countdown runs to local midnight", () => {
  assert.equal(msUntilMidnight(new Date(2026, 10, 30, 23, 0, 0)), 3600000);
  assert.equal(formatCountdown(3600000 * 5 + 60000 * 12 + 5000), "5 h 12 min");
  assert.equal(formatCountdown(60000 * 12), "12 min");
  assert.equal(formatCountdown(30000), "under a minute");
});

test("the schedule wraps instead of running out", () => {
  const days = [{ slug: "a" }, { slug: "b" }];
  assert.equal(puzzleFor(days, 1).slug, "a");
  assert.equal(puzzleFor(days, 4).slug, "b");
  assert.equal(puzzleFor(days, 0), null);
});

test("nested looks are found inside the previous fragment", () => {
  const looks = resolveLooks({ looks: [{ x: 1000, y: 800, s: 600 }, { x: 1100, y: 850, s: 200, nest: true }] }, tiles(4000, 3000));
  assert.deepEqual(looks[0].board, { x: 0, y: 0, w: 4000, h: 3000 });
  assert.deepEqual(looks[1].board, { x: 700, y: 500, w: 600, h: 600 });
});

test("scoring: 100 in the bullseye, falling with distance, little for a blind tap", () => {
  const look = { board: { x: 0, y: 0, w: 4000, h: 3000 }, frag: { x: 1000, y: 1000, s: 800 } };
  assert.equal(scoreLook({ x: 1000, y: 1000 }, look).points, 100);
  assert.equal(scoreLook({ x: 1200, y: 1000 }, look).points, 100, "inside the middle of the fragment");
  let last = 101;
  for (let d = 0; d <= 4000; d += 250) {
    const { points, distance } = scoreLook({ x: 1000 + d * 0.6, y: 1000 + d * 0.8 }, look);
    assert.ok(points <= last, `monotone at ${d}`);
    assert.ok(Math.abs(distance - d) < 1e-6);
    last = points;
  }
  // A tap anywhere on the board, against fragments anywhere on it.
  let seed = 3;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let sum = 0;
  const trials = 4000;
  for (let i = 0; i < trials; i += 1) {
    const frag = { x: 400 + random() * 3200, y: 400 + random() * 2200, s: 750 };
    sum += scoreLook({ x: random() * 4000, y: random() * 3000 }, { board: look.board, frag }).points;
  }
  assert.ok(sum / trials < 20, `blind tap mean ${sum / trials}`);
  // The bullseye never shrinks below a fingertip's share of the board.
  const tiny = { board: look.board, frag: { x: 2000, y: 1500, s: 10 } };
  assert.equal(scoreLook({ x: 2100, y: 1500 }, tiny).points, 100);
});

test("taking longer keeps fewer points, but never none", () => {
  assert.equal(timeFactor(0), 1);
  assert.equal(timeFactor(3), 1, "a short grace");
  assert.ok(timeFactor(10) < 1 && timeFactor(10) > timeFactor(20));
  assert.equal(timeFactor(33), 0.3);
  assert.equal(timeFactor(600), 0.3, "a slow find still counts");
  const look = { board: { x: 0, y: 0, w: 4000, h: 3000 }, frag: { x: 1000, y: 1000, s: 800 } };
  assert.equal(scoreLook({ x: 1000, y: 1000 }, look, undefined, 2).points, 100);
  assert.equal(scoreLook({ x: 1000, y: 1000 }, look, undefined, 18).points, 65);
  let last = 101;
  for (let t = 0; t <= 60; t += 1) {
    const { points } = scoreLook({ x: 1600, y: 1300 }, look, undefined, t);
    assert.ok(points <= last, `monotone at ${t} s`);
    last = points;
  }
  assert.equal(formatDuration(41.4), "41 s");
  assert.equal(formatDuration(125), "2 min 5 s");
});

test("share text spoils nothing and links back to the same puzzle", () => {
  const text = shareText({ n: 12, points: [100, 80, 50, 20, 0], lengths: ["1.1 m", "9 cm", "2 cm", "4 mm", "1 mm"], seconds: 41.2, url: "https://tigermonkey.com/art/daily/?n=12" });
  assert.equal(text, "Fleck 12 · 250/500 · 41 s\n●◕◑◔○\n1.1 m · 9 cm · 2 cm · 4 mm · 1 mm\nhttps://tigermonkey.com/art/daily/?n=12");
  const catalogue = JSON.parse(readFileSync(new URL("../art/works.json", import.meta.url), "utf8"));
  for (const work of catalogue.works) {
    assert.ok(!text.includes(work.title) && !text.includes(work.artist));
  }
  assert.equal(glyph(95), "●");
  assert.equal(glyph(0), "○");
});

test("streaks count consecutive days played on the day", () => {
  const done = (onDay = true) => ({ points: [1, 1, 1, 1, 1], onDay });
  assert.deepEqual(streaks({}, 10), { current: 0, best: 0 });
  assert.deepEqual(streaks({ 8: done(), 9: done() }, 10), { current: 2, best: 2 }, "today not played yet");
  assert.deepEqual(streaks({ 8: done(), 9: done(), 10: done() }, 10), { current: 3, best: 3 });
  assert.deepEqual(streaks({ 7: done(), 9: done(), 10: done() }, 10), { current: 2, best: 2 }, "a missed day resets");
  assert.deepEqual(streaks({ 9: done(false), 10: done() }, 10), { current: 1, best: 1 }, "catching up later does not count");
  assert.deepEqual(streaks({ 1: done(), 2: done(), 3: done(), 4: done(), 10: { points: [1, 1], onDay: true } }, 10), { current: 0, best: 4 }, "unfinished does not count");
});

test("the published schedule is sound", () => {
  const catalogue = JSON.parse(readFileSync(new URL("../art/works.json", import.meta.url), "utf8"));
  const works = new Map(catalogue.works.map((work) => [work.slug, work]));
  assert.ok(!works.has("daily"), "the slug 'daily' belongs to the game page");
  const schedule = JSON.parse(readFileSync(new URL("../art/daily/puzzles.json", import.meta.url), "utf8"));
  assert.ok(schedule.days.length >= 60, "at least two months scheduled");
  const lastSeen = new Map();
  for (const [index, day] of schedule.days.entries()) {
    const work = works.get(day.slug);
    assert.ok(work?.tiles, `day ${index + 1}: unknown or untiled ${day.slug}`);
    assert.equal(day.looks.length, LOOKS);
    if (lastSeen.has(day.slug)) assert.ok(index - lastSeen.get(day.slug) >= 14, `day ${index + 1}: ${day.slug} repeats too soon`);
    lastSeen.set(day.slug, index);
    const [px, py, pw, ph] = work.paint ?? [0, 0, work.tiles.width, work.tiles.height];
    for (const { board, frag } of resolveLooks(day, work.tiles)) {
      const half = frag.s / 2;
      assert.ok(frag.x - half >= px - 1 && frag.x + half <= px + pw + 1 && frag.y - half >= py - 1 && frag.y + half <= py + ph + 1, `day ${index + 1}: fragment off the paint`);
      assert.ok(frag.x - half >= board.x - 1 && frag.x + half <= board.x + board.w + 1, `day ${index + 1}: fragment outside its board`);
      assert.ok(frag.y - half >= board.y - 1 && frag.y + half <= board.y + board.h + 1, `day ${index + 1}: fragment outside its board`);
      assert.ok(frag.s >= 150, `day ${index + 1}: fragment too small to show`);
    }
  }
});
