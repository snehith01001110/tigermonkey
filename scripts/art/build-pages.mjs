// Generates the art gallery and one viewer page per work from art/works.json.
//
//   node scripts/art/build-pages.mjs
//
// Only works whose tiles have been built (they have a "tiles" entry) are published.

import { createHash } from "node:crypto";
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

// Fingerprint the stylesheet and scripts so a changed file always gets a new
// address: browsers can then never pair a new page with an old cached file.
const viewHelpers = await readFile(join(artDir, "lib", "view.js"));
const viewerPath = join(artDir, "viewer.js");
const viewerSource = (await readFile(viewerPath, "utf8")).replace(
  /from "\.\/lib\/view\.js(\?v=[0-9a-f]+)?"/,
  `from "./lib/view.js?v=${fingerprint(viewHelpers)}"`,
);
await writeFile(viewerPath, viewerSource);
const versions = {
  cssVersion: fingerprint(await readFile(join(artDir, "art.css"))),
  jsVersion: fingerprint(viewerSource),
  osdVersion: fingerprint(await readFile(join(artDir, "vendor", "openseadragon.min.js"))),
};

const galleryTemplate = await readFile(join(templateDir, "gallery.html"), "utf8");
const viewerTemplate = await readFile(join(templateDir, "viewer.html"), "utf8");
const siteUrl = catalogue.siteUrl.replace(/\/?$/, "/");
const tileOrigin = catalogue.tileOrigin.replace(/\/$/, "");

const previews = new Map();
for (const work of works) {
  const { width, height } = await sharp(join(artDir, "img", `${work.slug}-2400.jpg`)).metadata();
  previews.set(work.slug, { width, height });
}

// Gallery: rooms by century, hung chronologically.
const ordered = [...works].sort((a, b) => yearOf(a) - yearOf(b) || a.artist.localeCompare(b.artist));
const rooms = [];
for (const work of ordered) {
  const century = Math.floor(yearOf(work) / 100) + 1;
  if (!rooms.length || rooms.at(-1).century !== century) rooms.push({ century, works: [] });
  rooms.at(-1).works.push(work);
}

const roomNav = rooms
  .map((room) => `      <a href="#c${room.century}">${(room.century - 1) * 100}s</a>`)
  .join("\n");

let shown = 0;
const roomHtml = rooms
  .map((room) => {
    const start = (room.century - 1) * 100;
    const items = room.works.map((work) => wallItem(work, shown++ < 4)).join("\n");
    const n = room.works.length;
    return `    <section class="room" id="c${room.century}" aria-labelledby="c${room.century}-title">
      <header class="room-head">
        <h2 id="c${room.century}-title">${capitalise(ordinalWord(room.century))} century</h2>
        <p>${start}–${start + 99} · ${capitalise(numberWord(n))} ${n === 1 ? "work" : "works"}</p>
      </header>
      <ul class="wall">
${items}
      </ul>
    </section>`;
  })
  .join("\n\n");

const count = numberWord(works.length);
await writeFile(
  join(artDir, "index.html"),
  fill(galleryTemplate, {
    description: `${capitalise(count)} paintings, close enough to see the brushstrokes.`,
    siteUrl,
    ogImage: `${siteUrl}img/${ordered[0].slug}-1600.jpg`,
    nav: roomNav,
    rooms: roomHtml,
    cssVersion: versions.cssVersion,
  }, ["nav", "rooms"]),
);

/** One painting on the wall: hung at the row's height, keeping its proportions. */
function wallItem(work, eager) {
  const preview = previews.get(work.slug);
  const ratio = work.tiles.width / work.tiles.height;
  // Rows are 280 px tall (210 on tablets, 128 on phones) and stretch up to 1.4× (2.8× on phones).
  const size = (rowHeight, stretch = 1.4) => Math.ceil(ratio * rowHeight * stretch);
  return `        <li id="${work.slug}" style="--r: ${ratio.toFixed(4)}">
          <a href="${work.slug}/">
            <img src="img/${work.slug}-800.jpg"
                 srcset="img/${work.slug}-800.jpg 800w, img/${work.slug}-1600.jpg 1600w"
                 sizes="(max-width: 640px) ${size(128, 2.8)}px, (max-width: 1000px) ${size(210)}px, ${size(280)}px"
                 width="${preview.width}" height="${preview.height}"
                 alt="${escape(work.title)} by ${escape(work.artist)}"
                 ${eager ? "" : 'loading="lazy" '}decoding="async">
            <span class="label">
              <cite>${escape(work.title)}</cite>
              <span>${escape(work.artist)}, ${escape(work.year)}</span>
            </span>
          </a>
        </li>`;
}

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
    scanWidthCm: work.scanWidthCm,
    scanHeightCm: work.scanHeightCm,
    tiles: work.tiles,
  };
  const rows = [
    ["Medium", escape(work.medium)],
    ["Size", escape(`${formatCm(work.heightCm)} × ${formatCm(work.widthCm)} cm`)],
    ["Collection", escape(work.collection)],
    work.accession ? ["Number", escape(work.accession)] : null,
    ["Image", `<a href="${escape(work.source.page)}" rel="noopener">${escape(work.credit)}</a>`],
    ["Scan", escape(`${work.tiles.width.toLocaleString("en-US")} × ${work.tiles.height.toLocaleString("en-US")} pixels`)],
  ].filter(Boolean);
  const details = rows.map(([term, value]) => `        <dt>${term}</dt><dd>${value}</dd>`).join("\n");
  const html = fill(viewerTemplate, {
    title: work.title,
    artist: work.artist,
    year: work.year,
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
    details,
    ...versions,
    workJson: JSON.stringify(data).replace(/</g, "\\u003c"),
  }, ["preconnect", "workJson", "details"]);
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
  return ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"][n] ?? String(n);
}

/** The first four-digit year in a date such as "c. 1474–78". */
function yearOf(work) {
  const match = /\d{4}/.exec(work.year);
  if (!match) throw new Error(`${work.slug}: no year in "${work.year}"`);
  return Number(match[0]);
}

function ordinalWord(n) {
  const words = ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth", "thirteenth", "fourteenth", "fifteenth", "sixteenth", "seventeenth", "eighteenth", "nineteenth", "twentieth", "twenty-first"];
  return words[n] ?? `${n}th`;
}

function fingerprint(content) {
  return createHash("sha256").update(content).digest("hex").slice(0, 10);
}

function capitalise(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
