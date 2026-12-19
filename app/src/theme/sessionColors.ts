// Session accent colours: one per open connection, derived from the active
// theme's accent so they sit inside its look, spread around the hue wheel so
// neighbours are easy to tell apart, and kept readable on the panel colour.
import { contrast, ensureContrast, parseHex, toHex, type RGB } from './colour';

export const SESSION_SLOTS = 8;
// Hue offsets from the accent, ordered so the first few are far apart.
const OFFSETS = [0, 180, 90, 270, 45, 225, 135, 315];

function toHsl([r, g, b]: RGB): [number, number, number] {
  const x = r / 255, y = g / 255, z = b / 255;
  const max = Math.max(x, y, z), min = Math.min(x, y, z);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === x ? (y - z) / d + (y < z ? 6 : 0) : max === y ? (z - x) / d + 2 : (x - y) / d + 4;
  return [h * 60, s, l];
}

function fromHsl(h: number, s: number, l: number): RGB {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

/** The session palette for a theme: `ui` is the theme's CSS variables. */
export function sessionPalette(ui: Record<string, string>): string[] {
  const accent = parseHex(ui['--accent'] ?? '') ?? [120, 200, 120];
  const panel = (ui['--panel'] ?? '#101010').slice(0, 7);
  const light = (parseHex(panel) ?? [0, 0, 0]).reduce((a, b) => a + b, 0) > 3 * 140;
  const [h, s0, l0] = toHsl(accent);
  // Monochrome themes still need distinct hues: give them some saturation.
  const s = Math.min(0.85, Math.max(0.55, s0));
  const l = light ? Math.min(0.42, Math.max(0.3, l0)) : Math.min(0.68, Math.max(0.55, l0));
  return OFFSETS.map((o) => ensureContrast(toHex(fromHsl((h + o) % 360, s, l)), panel, 3));
}

/** Rough perceptual distance (redmean); used by the theme check. */
export function colourDistance(a: string, b: string) {
  const x = parseHex(a) ?? [0, 0, 0];
  const y = parseHex(b) ?? [0, 0, 0];
  const rm = (x[0] + y[0]) / 2;
  const dr = x[0] - y[0], dg = x[1] - y[1], db = x[2] - y[2];
  return Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db);
}

export { contrast };
