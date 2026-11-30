// Pure helpers for the art viewer: physical scale and shareable view links.
// No DOM access here so it can be unit tested under Node.

/** Real-world centimetres covered by one pixel of the scan. */
export function cmPerImagePixel({ widthCm, heightCm, scanWidthCm, scanHeightCm, tiles }) {
  // Some scans include the frame; scanWidthCm/scanHeightCm say what the scan covers.
  const w = scanWidthCm ?? widthCm;
  const h = scanHeightCm ?? heightCm;
  // Geometric mean of both axes: scans are sometimes cropped a little
  // differently from the museum's measurement, and this splits the difference.
  return Math.sqrt((w / tiles.width) * (h / tiles.height));
}

const STEPS_MM = [];
for (let exp = -2; exp <= 4; exp += 1) {
  for (const m of [1, 2, 5]) STEPS_MM.push(m * 10 ** exp);
}

/**
 * Pick the longest round length (1, 2 or 5 × a power of ten, in mm) whose
 * on-screen bar fits within maxPx.
 * @param {number} mmPerScreenPx real millimetres under one CSS pixel
 * @param {number} maxPx longest bar allowed, in CSS pixels
 * @returns {{ mm: number, px: number, label: string }}
 */
export function scaleBar(mmPerScreenPx, maxPx = 96) {
  if (!(mmPerScreenPx > 0) || !(maxPx > 0)) return { mm: 0, px: 0, label: "" };
  let mm = STEPS_MM[0];
  for (const step of STEPS_MM) {
    if (step / mmPerScreenPx <= maxPx) mm = step;
    else break;
  }
  return { mm, px: mm / mmPerScreenPx, label: formatLength(mm) };
}

export function formatLength(mm) {
  const trim = (n) => String(Number(n.toPrecision(3)));
  if (mm >= 1000) return `${trim(mm / 1000)} m`;
  if (mm >= 10) return `${trim(mm / 10)} cm`;
  return `${trim(mm)} mm`;
}

/**
 * A view is the centre of the screen as a fraction of the image (0–1 on each
 * axis) and the magnification in screen pixels per image pixel. Both are
 * independent of window size, so a shared link shows the same detail anywhere.
 * @param {{ x: number, y: number, zoom: number }} view
 */
export function encodeView({ x, y, zoom }) {
  const params = new URLSearchParams({
    x: x.toFixed(5),
    y: y.toFixed(5),
    z: Number(zoom.toPrecision(4)).toString(),
  });
  return `#${params}`;
}

/** @returns {{ x: number, y: number, zoom: number } | null} */
export function decodeView(hash) {
  if (typeof hash !== "string") return null;
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  if (!params.has("x") || !params.has("y") || !params.has("z")) return null;
  const x = Number(params.get("x"));
  const y = Number(params.get("y"));
  const zoom = Number(params.get("z"));
  if (![x, y, zoom].every(Number.isFinite)) return null;
  if (x < 0 || x > 1 || y < 0 || y > 1 || zoom <= 0 || zoom > 64) return null;
  return { x, y, zoom };
}
