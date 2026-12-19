// Appearance preferences: which theme (manual, following the OS, or on a
// schedule), CRT effects, typography and density. Pure functions here; the
// store holds the value and App applies it.

import { themeById, type CrtLevels, type ThemeDef } from './themes';
import { hex6, rgba } from './colour';

export type CursorStyle = 'block' | 'underline' | 'bar';
export type Density = 'compact' | 'standard' | 'cinematic';
export type AutoMode = 'manual' | 'system' | 'schedule';

export interface CrtPrefs extends CrtLevels {
  enabled: boolean;
  /** Use the theme's default levels; switched off when a slider is moved. */
  follow: boolean;
  flicker: boolean;
  persistence: boolean;
  scope: 'terminal' | 'app';
  reduceMotion: boolean;
}

export interface TypePrefs {
  termFont: string;
  termSize: number;
  editorFont: string;
  editorSize: number;
  lineHeight: number;
  letterSpacing: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  /** '' = the theme's accent. */
  accent: string;
  /** Terminal background opacity, 0.5–1. */
  termOpacity: number;
  density: Density;
}

/** Things that can make a sound. */
export const SOUND_EVENTS = ['key', 'enter', 'paste', 'save', 'connect', 'disconnect', 'bell', 'error', 'dialog', 'theme'] as const;
export type SoundEvent = (typeof SOUND_EVENTS)[number];
/** Per event: 'off', 'synth', 'file:<name>' or 'group:<prefix>'; absent = the pack's own choice. */
export type SoundChoice = string;
export interface SoundPrefs {
  enabled: boolean;
  volume: number;
  /** 'synth' (built in) or an imported pack id. */
  pack: string;
  /** Keys, Enter and key combinations. */
  typing: boolean;
  /** Paste, save, connections, bell, errors, dialogs, theme changes. */
  events: boolean;
  /** Choices per pack, by event. */
  map: Record<string, Partial<Record<SoundEvent, SoundChoice>>>;
}

export interface Appearance {
  version: 1;
  /** App theme when switching is manual. */
  theme: string;
  /** Terminal colour scheme; '' = same as the app. */
  termTheme: string;
  auto: { mode: AutoMode; light: string; dark: string; lightAt: string; darkAt: string };
  /** A theme picked by hand while automatic switching is on; cleared at the next switch. */
  override: string | null;
  crt: CrtPrefs;
  type: TypePrefs;
  sound: SoundPrefs;
}

export const FONTS: { name: string; note?: string }[] = [
  { name: 'IBM Plex Mono', note: 'bundled' },
  { name: 'JetBrains Mono' },
  { name: 'Fira Code' },
  { name: 'Cascadia Code' },
  { name: 'Iosevka' },
  { name: 'Terminus' },
  { name: 'VT323', note: 'bundled; pixel font, best at 16+' },
  { name: 'monospace', note: 'system default' },
];

export const fontStack = (f: string) => (f === 'monospace' ? 'monospace' : `'${f.replace(/'/g, '')}', 'IBM Plex Mono', monospace`);

const prefersReducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

export function defaultAppearance(theme = 'vapor', crtOn = false): Appearance {
  return {
    version: 1,
    theme,
    termTheme: '',
    // The saved theme fills whichever slot matches it; the other gets a sensible default.
    auto: { mode: 'manual', light: themeById(theme).light ? theme : 'daylight', dark: themeById(theme).light ? 'vapor' : theme, lightAt: '07:00', darkAt: '19:00' },
    override: null,
    crt: {
      enabled: crtOn, follow: true, flicker: false, persistence: false, scope: 'terminal', reduceMotion: prefersReducedMotion(),
      ...themeById(theme).crt,
    },
    type: {
      termFont: 'IBM Plex Mono', termSize: 14, editorFont: 'IBM Plex Mono', editorSize: 14, lineHeight: 1.15, letterSpacing: 0,
      cursorStyle: 'block', cursorBlink: true, accent: '', termOpacity: 1, density: 'standard',
    },
    sound: { enabled: false, volume: 0.5, pack: 'synth', typing: true, events: true, map: {} },
  };
}

const num = (v: unknown, lo: number, hi: number, d: number) => (typeof v === 'number' && isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
const str = (v: unknown, d: string, max = 80) => (typeof v === 'string' && v.length <= max ? v : d);
const oneOf = <T extends string>(v: unknown, opts: readonly T[], d: T): T => (opts.includes(v as T) ? (v as T) : d);
const time = (v: unknown, d: string) => (typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : d);

/** Reads saved preferences; anything missing or invalid falls back to defaults. */
export function loadAppearance(raw: unknown, legacyTheme: unknown, legacyCrt: unknown): Appearance {
  const theme = typeof legacyTheme === 'string' ? legacyTheme : 'vapor';
  const d = defaultAppearance(theme, legacyCrt === true);
  if (typeof raw !== 'object' || raw === null) return d;
  const r = raw as Record<string, any>;
  const c = r.crt ?? {};
  const t = r.type ?? {};
  const a = r.auto ?? {};
  return {
    version: 1,
    theme: str(r.theme, d.theme),
    termTheme: str(r.termTheme, ''),
    auto: {
      mode: oneOf(a.mode, ['manual', 'system', 'schedule'] as const, 'manual'),
      light: str(a.light, d.auto.light),
      // An earlier build could save a light theme here.
      dark: typeof a.dark === 'string' && !themeById(a.dark).light ? a.dark : d.auto.dark,
      lightAt: time(a.lightAt, d.auto.lightAt), darkAt: time(a.darkAt, d.auto.darkAt),
    },
    override: typeof r.override === 'string' ? r.override : null,
    crt: {
      enabled: typeof c.enabled === 'boolean' ? c.enabled : d.crt.enabled,
      follow: c.follow !== false,
      flicker: c.flicker === true,
      persistence: c.persistence === true,
      scope: oneOf(c.scope, ['terminal', 'app'] as const, 'terminal'),
      reduceMotion: typeof c.reduceMotion === 'boolean' ? c.reduceMotion : d.crt.reduceMotion,
      scanlines: num(c.scanlines, 0, 1, d.crt.scanlines), glow: num(c.glow, 0, 1, d.crt.glow),
      curvature: num(c.curvature, 0, 1, d.crt.curvature), vignette: num(c.vignette, 0, 1, d.crt.vignette),
      noise: num(c.noise, 0, 1, d.crt.noise),
    },
    type: {
      termFont: str(t.termFont, d.type.termFont, 60), termSize: num(t.termSize, 8, 32, 14),
      editorFont: str(t.editorFont, d.type.editorFont, 60), editorSize: num(t.editorSize, 8, 32, 14),
      lineHeight: num(t.lineHeight, 1, 2, 1.15), letterSpacing: num(t.letterSpacing, -2, 4, 0),
      cursorStyle: oneOf(t.cursorStyle, ['block', 'underline', 'bar'] as const, 'block'),
      cursorBlink: t.cursorBlink !== false,
      accent: typeof t.accent === 'string' && /^#[0-9a-f]{6}$/i.test(t.accent) ? t.accent : '',
      termOpacity: num(t.termOpacity, 0.5, 1, 1),
      density: oneOf(t.density, ['compact', 'standard', 'cinematic'] as const, 'standard'),
    },
    sound: loadSound(r.sound, d.sound),
  };
}

const CHOICE = /^(off|synth|file:[\w .()-]{1,96}|group:[\w .()-]{1,96})$/;
function loadSound(raw: unknown, d: SoundPrefs): SoundPrefs {
  if (typeof raw !== 'object' || raw === null) return d;
  const r = raw as Record<string, any>;
  const map: SoundPrefs['map'] = {};
  if (typeof r.map === 'object' && r.map) {
    for (const [pack, m] of Object.entries(r.map).slice(0, 64)) {
      if (!/^[\w .()-]{1,64}$/.test(pack) || typeof m !== 'object' || !m) continue;
      const out: Partial<Record<SoundEvent, SoundChoice>> = {};
      for (const ev of SOUND_EVENTS) {
        const v = (m as Record<string, unknown>)[ev];
        if (typeof v === 'string' && CHOICE.test(v)) out[ev] = v;
      }
      map[pack] = out;
    }
  }
  return {
    enabled: r.enabled === true,
    volume: num(r.volume, 0, 1, d.volume),
    pack: typeof r.pack === 'string' && /^[\w .()-]{1,64}$/.test(r.pack) ? r.pack : 'synth',
    typing: r.typing !== false,
    events: r.events !== false,
    map,
  };
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Which scheme automatic switching wants now. */
export function autoScheme(a: Appearance, now: Date, osDark: boolean): 'light' | 'dark' | null {
  if (a.auto.mode === 'system') return osDark ? 'dark' : 'light';
  if (a.auto.mode === 'schedule') {
    const m = now.getHours() * 60 + now.getMinutes();
    const l = minutes(a.auto.lightAt);
    const d = minutes(a.auto.darkAt);
    const light = l <= d ? m >= l && m < d : m >= l || m < d;
    return light ? 'light' : 'dark';
  }
  return null;
}

/** The app theme to show. */
export function effectiveTheme(a: Appearance, now: Date, osDark: boolean): string {
  const scheme = autoScheme(a, now, osDark);
  if (!scheme) return a.theme;
  return a.override ?? (scheme === 'light' ? a.auto.light : a.auto.dark);
}

/** CRT levels in force: the theme's defaults unless the user set their own. */
export const crtLevels = (a: Appearance, t: ThemeDef): CrtLevels => (a.crt.follow ? t.crt : a.crt);

/** Classes for the app root. */
export function appClasses(a: Appearance, t: ThemeDef) {
  const lv = crtLevels(a, t);
  const on = a.crt.enabled && Object.values(lv).some((v) => v > 0);
  const motion = !a.crt.reduceMotion;
  return [
    `density-${a.type.density}`,
    on ? `crt-on crt-${a.crt.scope}` : '',
    on && lv.glow > 0 ? 'crt-glow' : '',
    on && a.crt.flicker && motion ? 'crt-flicker' : '',
    a.crt.reduceMotion ? 'reduce-motion' : '',
  ].filter(Boolean).join(' ');
}

/** The CSS variables that size each CRT layer. */
export function crtVars(lv: CrtLevels, accent: string): Record<string, string> {
  return {
    '--crt-scan': (lv.scanlines * 0.5).toFixed(3),
    '--crt-glow': `${(lv.glow * 7).toFixed(1)}px`,
    '--crt-glow-colour': rgba(hex6(accent) || '#ffffff', 0.25 + lv.glow * 0.4),
    '--crt-curve': lv.curvature.toFixed(3),
    '--crt-vignette': (lv.vignette * 0.75).toFixed(3),
    '--crt-noise': (lv.noise * 0.22).toFixed(3),
  };
}

/** CSS custom properties set on <body> (so dialogs follow them too). */
export function appVars(a: Appearance, t: ThemeDef): Record<string, string> {
  const lv = crtLevels(a, t);
  const v: Record<string, string> = {
    ...crtVars(lv, a.type.accent || t.ui['--accent']),
    '--term-opacity': a.type.termOpacity.toFixed(2),
    '--term-font': fontStack(a.type.termFont),
    '--editor-font': fontStack(a.type.editorFont),
  };
  if (a.type.accent) {
    Object.assign(v, {
      '--accent': a.type.accent, '--focus': a.type.accent, '--select-bg': a.type.accent,
      '--chart-net': a.type.accent, '--chart-rx': a.type.accent, '--wordmark-b': a.type.accent,
    });
  }
  return v;
}

/** Fonts that are actually available, by comparing rendered widths with the fallbacks. */
export function fontInstalled(name: string) {
  if (name === 'monospace') return true;
  if (typeof document === 'undefined') return false;
  const c = document.createElement('canvas').getContext('2d');
  if (!c) return false;
  const sample = 'mmmmmmmmmmlli10OO@#';
  return ['monospace', 'serif'].some((fallback) => {
    c.font = `20px ${fallback}`;
    const w0 = c.measureText(sample).width;
    c.font = `20px '${name}', ${fallback}`;
    return c.measureText(sample).width !== w0;
  });
}
