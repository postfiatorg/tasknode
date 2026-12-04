import sharp from "sharp";
import { PROFILE_NFT_BADGE } from "../shared/profile-nft-art.js";

// The image model paints "pixel art": tens of thousands of colors, blocks of
// uneven size, soft glows behind the figure. This step makes it real. The
// figure is cut from its transparent background, reduced to one fixed grid and
// one fixed palette, cleaned, outlined, and set on a frame drawn here: a flat
// disc in the member's first color and a ring of twelve ticks, lit up to the
// rank, in the second. Nothing in the frame is left to the model.

const { grid: GRID, scale: SCALE, colors: COLORS, greys: GREYS, skin: SKIN, discs: DISCS, frame: FRAME, dim: DIM, fit: FIT, minLight: MIN_LIGHT } = PROFILE_NFT_BADGE;
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const rgb = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
const luma = ([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b;
const GREY = GREYS.map(rgb), FLESH = SKIN.map(rgb), BLACK = GREY[0];
const nearestByLuma = (ramp, value) => ramp.reduce((best, color) => (Math.abs(luma(color) - value) < Math.abs(luma(best) - value) ? color : best));

// Each source pixel is sorted by MATERIAL, not by nearest color: the member's
// light, skin, or steel. Steel may only become a grey and skin only a skin
// tone, so a shadow on a cheek never turns to steel and no stray hue survives.
function classifier(second, accent) {
  const light = {
    red: (r, g, b) => r > 140 && r - Math.max(g, b) > 70,
    green: (r, g, b) => g > 120 && g - Math.max(r, b) > 50,
    blue: (r, g, b) => b > 130 && b - r > 60 && b - g > 25,
    white: (r, g, b) => Math.min(r, g, b) > 236,
    black: () => false,
  }[second];
  return (r, g, b) => {
    if (light(r, g, b)) return accent;
    const value = luma([r, g, b]);
    if (value > 38 && r > g && g >= b && r - b > 28 && r - b < 150 && g - b > 6) return nearestByLuma(FLESH, value);
    // With a white light, the brightest grey is held back so the light stays the brightest thing on the figure.
    return nearestByLuma(second === "white" ? GREY.slice(0, -1) : GREY, value);
  };
}

export function profileNftBadgePalette(artSpec) {
  const [first, second] = artSpec.colors;
  const accent = rgb(COLORS[second]);
  return { disc: rgb(DISCS[first] || COLORS[first]), rim: first === "black" ? GREY[3] : null, accent, second, figure: [...GREY, ...FLESH, accent] };
}

// Returns a GRID x GRID array of palette colors (null for background). Each cell
// takes the most common material color among its source pixels, not their average.
export function reduceProfileNftFigure({ data, width, height, channels }, palette) {
  const classify = classifier(palette.second, palette.accent), cells = new Array(GRID * GRID).fill(null), mid = GRID / 2;
  let sampled = 0;
  if (channels < 4) return { cells, coverage: 1, filled: 1 };
  for (let cy = 0; cy < GRID; cy++) for (let cx = 0; cx < GRID; cx++) {
    // The figure is drawn a little smaller than rendered, standing on the bottom edge, so the disc shows around the head.
    const sx0 = ((cx - mid) / FIT + mid) / GRID * width, sx1 = ((cx + 1 - mid) / FIT + mid) / GRID * width;
    const sy0 = ((cy - GRID) / FIT + GRID) / GRID * height, sy1 = ((cy + 1 - GRID) / FIT + GRID) / GRID * height;
    if (sx0 < 0 || sy0 < 0 || sx1 > width || sy1 > height) continue;
    sampled++;
    const votes = new Map(); let opaque = 0, total = 0;
    for (let y = Math.floor(sy0); y < Math.floor(sy1); y++) for (let x = Math.floor(sx0); x < Math.floor(sx1); x++) {
      const at = (y * width + x) * channels; total++;
      if (data[at + 3] < 128) continue;
      opaque++;
      const color = classify(data[at], data[at + 1], data[at + 2]);
      votes.set(color, (votes.get(color) || 0) + 1);
    }
    if (!total || opaque * 2 < total) continue;
    let best = null, most = 0;
    for (const [color, count] of votes) {
      // The light is small by design: it wins a cell with a quarter of the votes.
      const weight = color === palette.accent ? count * 3 : count;
      if (weight > most) { most = weight; best = color; }
    }
    cells[cy * GRID + cx] = best;
  }
  const drawn = cells.filter(Boolean).length;
  // coverage: share of the badge the figure takes. filled: share of the render that was opaque.
  return { cells, coverage: drawn / (GRID * GRID), filled: sampled ? drawn / sampled : 1 };
}

const inGrid = (x, y) => x >= 0 && x < GRID && y >= 0 && y < GRID;
const AROUND = [[1, 0], [-1, 0], [0, 1], [0, -1]];

// Gaps the cut-out left inside the figure would show the disc through the head: close them.
function fillHoles(cells) {
  const outside = new Uint8Array(GRID * GRID), queue = [];
  for (let i = 0; i < GRID; i++) for (const [x, y] of [[i, 0], [i, GRID - 1], [0, i], [GRID - 1, i]]) if (!cells[y * GRID + x] && !outside[y * GRID + x]) { outside[y * GRID + x] = 1; queue.push([x, y]); }
  while (queue.length) {
    const [x, y] = queue.pop();
    for (const [dx, dy] of AROUND) { const nx = x + dx, ny = y + dy; if (inGrid(nx, ny) && !cells[ny * GRID + nx] && !outside[ny * GRID + nx]) { outside[ny * GRID + nx] = 1; queue.push([nx, ny]); } }
  }
  for (let i = 0; i < cells.length; i++) if (!cells[i] && !outside[i]) cells[i] = BLACK;
}

// A single cell that matches none of its neighbors is noise from the reduction, not drawing.
function removeSpecks(cells, accent) {
  const next = cells.slice();
  for (let y = 0; y < GRID; y++) for (let x = 0; x < GRID; x++) {
    const own = cells[y * GRID + x];
    if (!own || own === accent) continue;
    const near = AROUND.map(([dx, dy]) => (inGrid(x + dx, y + dy) ? cells[(y + dy) * GRID + x + dx] : null)).filter(Boolean);
    if (near.length < 3 || near.includes(own)) continue;
    const counts = new Map(); for (const color of near) counts.set(color, (counts.get(color) || 0) + 1);
    const [common, count] = [...counts].sort((a, b) => b[1] - a[1])[0];
    if (count >= 2 && common !== accent) next[y * GRID + x] = common;
  }
  for (let i = 0; i < cells.length; i++) cells[i] = next[i];
}

// The member's light must survive at 16 pixels. If the model drew it too small it is grown here; if it drew none, the render is refused.
function growLight(cells, accent) {
  const count = () => cells.reduce((n, color) => n + (color === accent ? 1 : 0), 0);
  let lit = count();
  if (!lit) fail("profile_nft_badge_light_missing");
  for (let pass = 0; pass < 3 && lit < MIN_LIGHT; pass++) {
    const grow = [];
    for (let y = 0; y < GRID; y++) for (let x = 0; x < GRID; x++) if (cells[y * GRID + x] === accent) for (const [dx, dy] of AROUND) if (inGrid(x + dx, y + dy) && cells[(y + dy) * GRID + x + dx]) grow.push((y + dy) * GRID + x + dx);
    for (const at of grow) cells[at] = accent;
    lit = count();
  }
  return lit;
}

function frameCell(cx, cy, palette, rank) {
  const mid = (GRID - 1) / 2, dx = cx - mid, dy = cy - mid, radius = Math.hypot(dx, dy), outer = GRID / 2;
  if (radius > outer) return rgb(FRAME);
  if (radius > outer - 3) {
    // Twelve ticks, clockwise from the top, with a gap between them.
    const turn = (Math.atan2(dx, -dy) / (2 * Math.PI) + 1) % 1, slot = Math.floor(turn * 12), within = turn * 12 - slot;
    if (within < 0.1 || within > 0.9) return rgb(FRAME);
    if (slot >= rank) return rgb(DIM);
    // A black light cannot glow: its lit ticks are black cores inside pale edges.
    return palette.second === "black" ? (radius > outer - 1 || radius <= outer - 2 ? GREY[5] : BLACK) : palette.accent;
  }
  if (radius > outer - 4) return rgb(FRAME);
  if (palette.rim && radius > outer - 5) return palette.rim;
  return palette.disc;
}

export async function composeProfileNftBadge({ imageBytes, artSpec } = {}) {
  if (!imageBytes?.length) fail("profile_nft_badge_image_missing");
  if (!artSpec || !Array.isArray(artSpec.colors) || !COLORS[artSpec.colors[0]] || !COLORS[artSpec.colors[1]] || !Number.isInteger(artSpec.creature_level)) fail("profile_nft_badge_spec_invalid");
  const raw = await sharp(imageBytes, { failOn: "none", limitInputPixels: 64_000_000 }).raw().toBuffer({ resolveWithObject: true });
  const palette = profileNftBadgePalette(artSpec);
  const { cells, coverage, filled } = reduceProfileNftFigure({ data: raw.data, width: raw.info.width, height: raw.info.height, channels: raw.info.channels }, palette);
  // No transparent background came back, or almost nothing was drawn: do not mint it.
  if (raw.info.channels < 4 || coverage < 0.1 || filled > 0.9) fail("profile_nft_badge_cutout_failed");
  fillHoles(cells); removeSpecks(cells, palette.accent); removeSpecks(cells, palette.accent);
  const light = palette.second === "black" ? 0 : growLight(cells, palette.accent);
  const out = Buffer.alloc(GRID * GRID * 3), inner = GRID / 2 - 4, mid = (GRID - 1) / 2;
  for (let cy = 0; cy < GRID; cy++) for (let cx = 0; cx < GRID; cx++) {
    let color = frameCell(cx, cy, palette, artSpec.creature_level);
    if (Math.hypot(cx - mid, cy - mid) <= inner) {
      const own = cells[cy * GRID + cx];
      if (own) color = own;
      // One cell of black outline, only where the figure's own edge is not already dark.
      else if (AROUND.some(([dx, dy]) => { const near = inGrid(cx + dx, cy + dy) && cells[(cy + dy) * GRID + cx + dx]; return near && luma(near) > 45; })) color = BLACK;
    }
    out.set(color, (cy * GRID + cx) * 3);
  }
  const bytes = await sharp(out, { raw: { width: GRID, height: GRID, channels: 3 } })
    .resize(GRID * SCALE, GRID * SCALE, { kernel: "nearest" }).png({ compressionLevel: 9, palette: true, colors: 32 }).toBuffer();
  return { bytes, coverage, light, grid: GRID };
}
