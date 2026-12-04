import sharp from "sharp";
import { PROFILE_NFT_BADGE } from "../shared/profile-nft-art.js";

// The image model paints "pixel art": tens of thousands of colors, blocks of
// uneven size, soft glows behind the figure. This step makes it real. The
// figure is cut from its transparent background, reduced to one fixed grid and
// one fixed palette, outlined, and set on a frame drawn here: a flat disc in
// the member's first color and a ring of twelve ticks, lit up to the rank, in
// the second. Nothing in the frame is left to the model.

const { grid: GRID, scale: SCALE, colors: COLORS, figure: FIGURE, frame: FRAME, outline: OUTLINE, dim: DIM } = PROFILE_NFT_BADGE;
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const rgb = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));

// Redmean distance: cheap, and much closer to what the eye sees than plain RGB.
function distance(a, b) {
  const mean = (a[0] + b[0]) / 2, dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
  return (2 + mean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - mean) / 256) * db * db;
}

// The renderer is asked for a transparent background, so the cut-out is the
// image's own alpha channel and dark armor is never confused with a dark backdrop.

export function profileNftBadgePalette(artSpec) {
  const [first, second] = artSpec.colors;
  return { disc: rgb(COLORS[first]), accent: rgb(COLORS[second]), figure: [...FIGURE.map(rgb), rgb(COLORS[second])] };
}

// Returns a GRID x GRID array of palette colors (or null for background).
export function reduceProfileNftFigure({ data, width, height, channels }, palette) {
  const cellW = width / GRID, cellH = height / GRID, cells = new Array(GRID * GRID).fill(null);
  let figureCells = 0;
  for (let cy = 0; cy < GRID; cy++) for (let cx = 0; cx < GRID; cx++) {
    let r = 0, g = 0, b = 0, kept = 0, total = 0;
    const x0 = Math.floor(cx * cellW), x1 = Math.floor((cx + 1) * cellW), y0 = Math.floor(cy * cellH), y1 = Math.floor((cy + 1) * cellH);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const at = (y * width + x) * channels; total++;
      if (channels < 4 || data[at + 3] < 128) continue;
      r += data[at]; g += data[at + 1]; b += data[at + 2]; kept++;
    }
    if (!total || kept * 2 < total) continue;
    const mean = [r / kept, g / kept, b / kept];
    let best = palette.figure[0], bestDistance = Infinity;
    for (const color of palette.figure) { const d = distance(mean, color); if (d < bestDistance) { bestDistance = d; best = color; } }
    cells[cy * GRID + cx] = best; figureCells++;
  }
  return { cells, coverage: figureCells / (GRID * GRID) };
}

function frameCell(cx, cy, palette, rank) {
  const mid = (GRID - 1) / 2, dx = cx - mid, dy = cy - mid, radius = Math.hypot(dx, dy), outer = GRID / 2;
  if (radius > outer) return rgb(FRAME);
  if (radius > outer - 3) {
    // Twelve ticks, clockwise from the top, with a one-cell gap between them.
    const turn = (Math.atan2(dx, -dy) / (2 * Math.PI) + 1) % 1, slot = Math.floor(turn * 12), within = turn * 12 - slot;
    if (within < 0.12 || within > 0.88) return rgb(FRAME);
    return slot < rank ? palette.accent : rgb(DIM);
  }
  if (radius > outer - 4) return rgb(FRAME);
  return palette.disc;
}

export async function composeProfileNftBadge({ imageBytes, artSpec } = {}) {
  if (!imageBytes?.length) fail("profile_nft_badge_image_missing");
  if (!artSpec || !Array.isArray(artSpec.colors) || !Number.isInteger(artSpec.creature_level)) fail("profile_nft_badge_spec_invalid");
  const raw = await sharp(imageBytes, { failOn: "none", limitInputPixels: 64_000_000 }).raw().toBuffer({ resolveWithObject: true });
  const palette = profileNftBadgePalette(artSpec);
  const { cells, coverage } = reduceProfileNftFigure({ data: raw.data, width: raw.info.width, height: raw.info.height, channels: raw.info.channels }, palette);
  // No transparent background came back, or almost nothing was drawn: do not mint it.
  if (raw.info.channels < 4 || coverage < 0.12 || coverage > 0.8) fail("profile_nft_badge_cutout_failed");
  const out = Buffer.alloc(GRID * GRID * 3), line = rgb(OUTLINE), inner = GRID / 2 - 4, mid = (GRID - 1) / 2;
  for (let cy = 0; cy < GRID; cy++) for (let cx = 0; cx < GRID; cx++) {
    const inside = Math.hypot(cx - mid, cy - mid) <= inner;
    let color = frameCell(cx, cy, palette, artSpec.creature_level);
    if (inside) {
      const own = cells[cy * GRID + cx];
      if (own) color = own;
      else if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => cx + dx >= 0 && cx + dx < GRID && cy + dy >= 0 && cy + dy < GRID && cells[(cy + dy) * GRID + cx + dx])) color = line;
    }
    out.set(color, (cy * GRID + cx) * 3);
  }
  const bytes = await sharp(out, { raw: { width: GRID, height: GRID, channels: 3 } })
    .resize(GRID * SCALE, GRID * SCALE, { kernel: "nearest" }).png({ compressionLevel: 9, palette: true, colors: 32 }).toBuffer();
  return { bytes, coverage, grid: GRID };
}
