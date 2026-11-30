// Generates the art gallery and one viewer page per work from art/works.json.
//
//   node scripts/art/build-pages.mjs
//
// Only works whose tiles have been built (they have a "tiles" entry) are published.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const artDir = join(root, "art");
const templateDir = join(dirname(fileURLToPath(import.meta.url)), "templates");

const catalogue = JSON.parse(await readFile(join(artDir, "works.json"), "utf8"));
const works = catalogue.works.filter((work) => work.tiles);
if (!works.length) {
  console.error("No works have tiles yet. Run npm run art:tiles first.");
  process.exit(1);
}
const skipped = catalogue.works.filter((work) => !work.tiles).map((work) => work.slug);
if (skipped.length) console.log(`Skipping (no tiles yet): ${skipped.join(", ")}`);

const galleryTemplate = await readFile(join(templateDir, "gallery.html"), "utf8");
const viewerTemplate = await readFile(join(templateDir, "viewer.html"), "utf8");
const siteUrl = catalogue.siteUrl.replace(/\/?$/, "/");
const tileOrigin = catalogue.tileOrigin.replace(/\/$/, "");

const previews = new Map();
for (const work of works) {
  const { width, height } = await sharp(join(artDir, "img", `${work.slug}-2400.jpg`)).metadata();
  previews.set(work.slug, { width, height });
}

// Gallery
const galleryItems = works.map((work, index) => {
  const preview = previews.get(work.slug);
  const ratio = (work.tiles.width / work.tiles.height).toFixed(4);
  return `      <li class="work" id="${work.slug}">
        <a href="${work.slug}/">
          <figure>
            <img src="img/${work.slug}-1600.jpg"
                 srcset="img/${work.slug}-800.jpg 800w, img/${work.slug}-1600.jpg 1600w, img/${work.slug}-2400.jpg 2400w"
                 sizes="(max-width: 640px) calc(100vw - 32px), min(1200px, 90vw)"
                 width="${preview.width}" height="${preview.height}"
                 alt="${escape(work.title)} by ${escape(work.artist)}"
                 ${index === 0 ? 'fetchpriority="high"' : 'loading="lazy"'} decoding="async"
                 style="--ratio: ${ratio}; view-transition-name: work-${work.slug}">
            <figcaption>
              <cite>${escape(work.title)}</cite>
              <span class="attribution">${escape(work.artist)}, ${escape(work.year)}</span>
            </figcaption>
          </figure>
        </a>
      </li>`;
});

const count = numberWord(works.length);
await writeFile(
  join(artDir, "index.html"),
  fill(galleryTemplate, {
    description: `${capitalise(count)} paintings, close enough to see the brushstrokes.`,
    intro: `${capitalise(count)} paintings, close enough to see the brushstrokes.`,
    footer: `Every painting here is in the public domain. The images come from the museums that hold them, by way of Wikimedia Commons.`,
    siteUrl,
    ogImage: `${siteUrl}img/${works[0].slug}-1600.jpg`,
    works: galleryItems.join("\n"),
  }, ["works"]),
);

// Viewer pages
for (const [index, work] of works.entries()) {
  const prev = works[(index - 1 + works.length) % works.length];
  const next = works[(index + 1) % works.length];
  const preview = previews.get(work.slug);
  const pageUrl = `${siteUrl}${work.slug}/`;
  const data = {
    slug: work.slug,
    tileVersion: catalogue.tileVersion,
    widthCm: work.widthCm,
    heightCm: work.heightCm,
    tiles: work.tiles,
  };
  const html = fill(viewerTemplate, {
    title: work.title,
    artist: work.artist,
    year: work.year,
    medium: work.medium,
    size: `${formatCm(work.heightCm)} × ${formatCm(work.widthCm)} cm`,
    collection: work.collection,
    accession: work.accession,
    credit: work.credit,
    sourcePage: work.source.page,
    pixels: `${work.tiles.width.toLocaleString("en-US")} × ${work.tiles.height.toLocaleString("en-US")} pixels`,
    description: `${work.title} by ${work.artist}, ${work.year}, in ${describePixels(work.tiles)}.`,
    pageUrl,
    ogImage: `${siteUrl}img/${work.slug}-1600.jpg`,
    tileOrigin,
    preconnect: tileOrigin ? `<link rel="preconnect" href="${escape(tileOrigin)}" crossorigin>` : "",
    slug: work.slug,
    ratio: (work.tiles.width / work.tiles.height).toFixed(4),
    previewWidth: preview.width,
    previewHeight: preview.height,
    prevSlug: prev.slug,
    prevTitle: prev.title,
    nextSlug: next.slug,
    nextTitle: next.title,
    position: index + 1,
    total: works.length,
    workJson: JSON.stringify(data).replace(/</g, "\\u003c"),
  }, ["preconnect", "workJson"]);
  await mkdir(join(artDir, work.slug), { recursive: true });
  await writeFile(join(artDir, work.slug, "index.html"), html);
}

console.log(`Wrote art/index.html and ${works.length} viewer pages.`);

function fill(template, values, raw = []) {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    if (!(key in values)) throw new Error(`Template value missing: ${key}`);
    return raw.includes(key) ? String(values[key]) : escape(values[key]);
  });
}

function escape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatCm(value) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function describePixels({ width, height }) {
  const pixels = width * height;
  if (pixels >= 1e9) return `${(pixels / 1e9).toFixed(1)} billion pixels`;
  return `${Math.round(pixels / 1e6)} million pixels`;
}

function numberWord(n) {
  return ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"][n] ?? String(n);
}

function capitalise(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
