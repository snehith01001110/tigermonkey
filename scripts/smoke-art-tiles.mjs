// Checks the deployed tile host: for every work, fetch the smallest and the
// deepest corner tile and confirm status, CORS, and caching headers.
//
//   npm run smoke:art                 uses tileOrigin from art/works.json
//   npm run smoke:art -- <origin>     any other host

import { readFile } from "node:fs/promises";

const catalogue = JSON.parse(await readFile(new URL("../art/works.json", import.meta.url), "utf8"));
const origin = (process.argv[2] || catalogue.tileOrigin).replace(/\/$/, "");
if (!origin) {
  console.error("No tile origin. Set tileOrigin in art/works.json or pass one.");
  process.exit(1);
}

let failures = 0;
for (const work of catalogue.works.filter((w) => w.tiles)) {
  const maxLevel = Math.ceil(Math.log2(Math.max(work.tiles.width, work.tiles.height)));
  const last = (size) => Math.ceil(size / work.tiles.tileSize) - 1;
  const paths = [
    `0/0_0.${work.tiles.format}`,
    `${maxLevel}/${last(work.tiles.width)}_${last(work.tiles.height)}.${work.tiles.format}`,
  ];
  for (const path of paths) {
    const url = `${origin}/${catalogue.tileVersion}/${work.slug}_files/${path}`;
    const response = await fetch(url, { headers: { Origin: "https://example.com" } });
    const problems = [];
    if (response.status !== 200) problems.push(`status ${response.status}`);
    if (response.headers.get("access-control-allow-origin") !== "*") problems.push("no CORS header");
    if (!/max-age=31536000/.test(response.headers.get("cache-control") || "")) problems.push("short cache");
    if (!/^image\/jpeg/.test(response.headers.get("content-type") || "")) problems.push(`type ${response.headers.get("content-type")}`);
    await response.arrayBuffer();
    if (problems.length) failures += 1;
    console.log(`${problems.length ? "FAIL" : "ok  "} ${work.slug} ${path}${problems.length ? ` (${problems.join(", ")})` : ""}`);
  }
}
process.exit(failures ? 1 : 0);
