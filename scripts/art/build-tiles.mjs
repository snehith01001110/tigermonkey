// Builds Deep Zoom tile pyramids and gallery previews for the art viewer.
//
//   node scripts/art/build-tiles.mjs                 every work
//   node scripts/art/build-tiles.mjs the-night-watch  one or more slugs
//
// Originals are downloaded from Wikimedia Commons into art-tiles/src/ (once,
// checksum-verified). Tiles go to art-tiles/public/<version>/, previews to
// art/img/, and each pyramid's real geometry is written back into
// art/works.json so the viewer pages can never disagree with the tiles.

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const worksPath = join(root, "art", "works.json");
const srcDir = join(root, "art-tiles", "src");
const publicDir = join(root, "art-tiles", "public");
const imgDir = join(root, "art", "img");

const TILE_SIZE = 1024;
const OVERLAP = 1;
const DEFAULT_QUALITY = 85;
const PREVIEW_WIDTHS = [2400, 1600, 800];
const USER_AGENT = "art-tiles-builder/1.0 (static gallery build script)";

sharp.cache(false);
sharp.concurrency(0);

const catalogue = JSON.parse(await readFile(worksPath, "utf8"));
const wanted = process.argv.slice(2);
const unknown = wanted.filter((slug) => !catalogue.works.some((w) => w.slug === slug));
if (unknown.length) {
  console.error(`Unknown slug: ${unknown.join(", ")}`);
  process.exit(1);
}
const works = wanted.length ? catalogue.works.filter((w) => wanted.includes(w.slug)) : catalogue.works;

await mkdir(srcDir, { recursive: true });
await mkdir(imgDir, { recursive: true });
const versionDir = join(publicDir, catalogue.tileVersion);
await mkdir(versionDir, { recursive: true });

for (const work of works) {
  const started = Date.now();
  const source = await ensureSource(work);
  const { width, height } = await sharp(source, { limitInputPixels: false }).metadata();
  console.log(`${work.slug}: ${width} × ${height}`);

  await buildPreviews(work, source);
  const files = await buildTiles(work, source);

  work.tiles = { width, height, tileSize: TILE_SIZE, overlap: OVERLAP, format: "jpeg" };
  await writeFile(worksPath, JSON.stringify(catalogue, null, 2) + "\n");
  const minutes = ((Date.now() - started) / 60000).toFixed(1);
  console.log(`${work.slug}: ${files.count} tiles, ${(files.bytes / 1e6).toFixed(0)} MB, ${minutes} min`);
}

await writeServingRules();
const total = await countFiles(publicDir);
console.log(`art-tiles/public: ${total.count} files, ${(total.bytes / 1e9).toFixed(2)} GB (Worker limit 20,000 files)`);

async function ensureSource(work) {
  const file = join(srcDir, `${work.slug}.jpg`);
  if (existsSync(file) && (await sha1(file)) === work.source.sha1) return file;
  console.log(`${work.slug}: downloading original`);
  const response = await fetch(work.source.url, { headers: { "User-Agent": USER_AGENT } });
  if (!response.ok) throw new Error(`${work.slug}: download failed with HTTP ${response.status}`);
  const part = `${file}.part`;
  await pipeline(Readable.fromWeb(response.body), createWriteStream(part));
  const digest = await sha1(part);
  if (digest !== work.source.sha1) throw new Error(`${work.slug}: checksum mismatch (${digest})`);
  await rename(part, file);
  return file;
}

async function buildPreviews(work, source) {
  // One decode at the largest size, then smaller sizes from that.
  const largest = await sharp(source, { limitInputPixels: false })
    .resize({ width: PREVIEW_WIDTHS[0], withoutEnlargement: true })
    .toBuffer();
  for (const previewWidth of PREVIEW_WIDTHS) {
    await sharp(largest)
      .resize({ width: previewWidth, withoutEnlargement: true })
      .jpeg({ quality: 82, progressive: true, mozjpeg: true })
      .toFile(join(imgDir, `${work.slug}-${previewWidth}.jpg`));
  }
}

async function buildTiles(work, source) {
  const base = join(versionDir, work.slug);
  await rm(`${base}_files`, { recursive: true, force: true });
  await rm(`${base}.dzi`, { force: true });
  await sharp(source, { limitInputPixels: false })
    // Baseline JPEG (no mozjpeg preset, which would make tiles progressive).
    .jpeg({
      quality: work.quality ?? DEFAULT_QUALITY,
      trellisQuantisation: true,
      overshootDeringing: true,
      quantisationTable: 3,
    })
    .tile({ size: TILE_SIZE, overlap: OVERLAP, layout: "dz" })
    .toFile(`${base}.dz`);
  // The viewer gets geometry inline from works.json; the descriptor is not served.
  await rm(`${base}.dzi`, { force: true });
  await rm(join(`${base}_files`, "vips-properties.xml"), { force: true });
  return countFiles(`${base}_files`);
}

async function writeServingRules() {
  await writeFile(
    join(publicDir, "_headers"),
    [
      "/*",
      "  Access-Control-Allow-Origin: *",
      "  Cache-Control: public, max-age=31536000, immutable",
      "  X-Robots-Tag: noindex",
      "",
    ].join("\n"),
  );
  await writeFile(join(publicDir, ".assetsignore"), [".DS_Store", "*.dzi", "*.part", ""].join("\n"));
}

async function countFiles(dir) {
  let count = 0;
  let bytes = 0;
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || entry.name.startsWith(".") || entry.name === "_headers") continue;
    count += 1;
    bytes += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return { count, bytes };
}

function sha1(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha1");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}
