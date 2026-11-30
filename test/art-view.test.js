import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cmPerImagePixel, decodeView, encodeView, formatLength, scaleBar } from "../art/lib/view.js";

test("cmPerImagePixel uses the real size of the painting", () => {
  const work = { widthCm: 155.5, heightCm: 114.4, tiles: { width: 30000, height: 21952 } };
  const cm = cmPerImagePixel(work);
  assert.ok(Math.abs(cm - 0.00519) < 0.00002, `got ${cm}`);
});

test("cmPerImagePixel uses what the scan covers when it includes a frame", () => {
  const framed = { widthCm: 384.9, heightCm: 205.5, scanWidthCm: 390, scanHeightCm: 220, tiles: { width: 30000, height: 17078 } };
  const expected = Math.sqrt((390 / 30000) * (220 / 17078));
  assert.ok(Math.abs(cmPerImagePixel(framed) - expected) < 1e-12);
});

test("scaleBar picks the longest round length that fits", () => {
  // 1 mm per screen pixel: 50 mm = 50 px fits in 96, 100 mm does not.
  assert.deepEqual(scaleBar(1, 96), { mm: 50, px: 50, label: "5 cm" });
  // Zoomed far in: 0.01 mm per pixel → 0.5 mm = 50 px.
  const close = scaleBar(0.01, 96);
  assert.equal(close.label, "0.5 mm");
  assert.ok(Math.abs(close.px - 50) < 1e-9);
  // Zoomed out on a large canvas: 40 mm per pixel → 2 m = 50 px.
  assert.equal(scaleBar(40, 96).label, "2 m");
});

test("scaleBar never exceeds the maximum width", () => {
  for (let mmPerPx = 0.003; mmPerPx < 100; mmPerPx *= 1.37) {
    const bar = scaleBar(mmPerPx, 96);
    assert.ok(bar.px <= 96 + 1e-9, `${mmPerPx}: ${bar.px}`);
    assert.ok(bar.px > 96 / 2.5 - 1e-9, `${mmPerPx}: bar too short (${bar.px})`);
  }
});

test("scaleBar handles nonsense input", () => {
  assert.deepEqual(scaleBar(0), { mm: 0, px: 0, label: "" });
  assert.deepEqual(scaleBar(Number.NaN), { mm: 0, px: 0, label: "" });
});

test("formatLength uses mm, cm and m", () => {
  assert.equal(formatLength(0.2), "0.2 mm");
  assert.equal(formatLength(5), "5 mm");
  assert.equal(formatLength(10), "1 cm");
  assert.equal(formatLength(500), "50 cm");
  assert.equal(formatLength(2000), "2 m");
});

test("views round-trip through the URL hash", () => {
  const view = { x: 0.423107, y: 0.3121, zoom: 0.256789 };
  const hash = encodeView(view);
  assert.equal(hash, "#x=0.42311&y=0.31210&z=0.2568");
  assert.deepEqual(decodeView(hash), { x: 0.42311, y: 0.3121, zoom: 0.2568 });
});

test("decodeView rejects malformed or out-of-range hashes", () => {
  for (const hash of ["", "#", "#x=0.5&y=0.5", "#x=a&y=0.5&z=1", "#x=1.5&y=0.5&z=1", "#x=0.5&y=0.5&z=0", "#x=0.5&y=0.5&z=-2", "#x=0.5&y=0.5&z=1000", null]) {
    assert.equal(decodeView(hash), null, String(hash));
  }
});

test("every work in the catalogue is complete", () => {
  const catalogue = JSON.parse(readFileSync(new URL("../art/works.json", import.meta.url), "utf8"));
  const slugs = new Set();
  for (const work of catalogue.works) {
    assert.match(work.slug, /^[a-z0-9-]+$/);
    assert.ok(!slugs.has(work.slug), `duplicate ${work.slug}`);
    slugs.add(work.slug);
    for (const key of ["title", "artist", "year", "medium", "collection", "credit"]) {
      assert.ok(work[key], `${work.slug} is missing ${key}`);
    }
    assert.ok(work.widthCm > 0 && work.heightCm > 0, `${work.slug} needs real dimensions`);
    if (work.tiles) {
      // The scan's proportions should match the painting's to within a few percent.
      // The scan's proportions should match what it covers (the painting, or the
      // painting in its frame) to within a few percent; this catches a wrong file.
      const scan = work.tiles.width / work.tiles.height;
      const real = (work.scanWidthCm ?? work.widthCm) / (work.scanHeightCm ?? work.heightCm);
      assert.ok(Math.abs(scan / real - 1) < 0.05, `${work.slug}: scan ${scan.toFixed(3)} vs real ${real.toFixed(3)}`);
      assert.equal(work.tiles.format, "jpeg");
    }
  }
});
