// Colour math used to derive full themes from a few palette colours, and to
// check contrast. sRGB only; inputs are #rgb, #rrggbb or #rrggbbaa.

export type RGB = [number, number, number];

export function parseHex(hex: string): RGB | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})([0-9a-f]{2})?$/i.exec(hex.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

const hx = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0');
export const toHex = (c: RGB) => `#${hx(c[0])}${hx(c[1])}${hx(c[2])}`;

const rgb = (hex: string): RGB => parseHex(hex) ?? [128, 128, 128];

/** a → b by t (0 = a, 1 = b). */
export function mix(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return toHex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]);
}

/** #rrggbbaa (what xterm and Monaco accept). */
export const withAlpha = (hex: string, a: number) => toHex(rgb(hex)) + hx(a * 255);
/** rgba() for CSS. */
export function rgba(hex: string, a: number) {
  const c = rgb(hex);
  return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${+a.toFixed(3)})`;
}

function lin(v: number) {
  const s = v / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}
export function luminance(hex: string) {
  const c = rgb(hex);
  return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
}
/** WCAG contrast ratio (1–21). Alpha in the first argument is ignored. */
export function contrast(a: string, b: string) {
  const x = luminance(a.slice(0, 7));
  const y = luminance(b.slice(0, 7));
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Moves fg toward `toward` (default: whichever of black/white contrasts more) until it reaches `min`. */
export function ensureContrast(fg: string, bg: string, min: number, toward?: string) {
  const target = toward ?? (luminance(bg) > 0.4 ? '#000000' : '#ffffff');
  let c = fg;
  for (let i = 1; i <= 20 && contrast(c, bg) < min; i++) c = mix(fg, target, i / 20);
  return c;
}

/** Whichever candidate reads best on bg. */
export const bestInk = (bg: string, ...cands: string[]) =>
  cands.reduce((best, c) => (contrast(c, bg) > contrast(best, bg) ? c : best));

/** Accepts #rgb, #rgba, #rrggbb, #rrggbbaa and rgb()/rgba() with numeric parts. */
export function isColour(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 40) return false;
  if (/^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) return true;
  return /^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\)$/i.test(v);
}

/** First 6 hex digits of a colour, for <input type=color>; null for rgba(). */
export function hex6(v: string): string | null {
  const c = parseHex(v.length === 5 ? v.slice(0, 4) : v.length === 9 ? v.slice(0, 7) : v);
  return c ? toHex(c) : null;
}
