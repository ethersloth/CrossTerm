// Theme registry. Every theme, built-in or custom, is one ThemeDef: UI tokens
// (CSS variables), the xterm palette, Monaco syntax and editor colours, and
// default CRT effect levels. Built-ins are read-only; ids are stable because
// they are saved in preferences and connection profiles.
//
// The seven original themes keep their hand-tuned values. The newer ones are
// derived from five palette colours plus hand-picked ANSI, syntax and status
// colours (see derive()). Community palettes are credited in
// THIRD_PARTY_THEMES.md.

import { bestInk, ensureContrast, mix, rgba, withAlpha } from './colour';

export type ThemeId = string;
export type Category = 'original' | 'retro' | 'scifi' | 'pro' | 'custom';

export const CATEGORIES: { id: Category; name: string }[] = [
  { id: 'original', name: 'Original CrossTerm' },
  { id: 'retro', name: 'Retro-Futuristic' },
  { id: 'scifi', name: 'Science Fiction & Cyberpunk' },
  { id: 'pro', name: 'Professional Developer' },
  { id: 'custom', name: 'Custom Themes' },
];

export interface Syntax {
  keyword: string;
  string: string;
  comment: string;
  number: string;
  type: string;
  ident: string;
  delimiter: string;
}

export interface EditorColours {
  bg: string; fg: string; lineNo: string; lineNoActive: string; lineHi: string; selection: string;
  cursor: string; ghost: string; widget: string; widgetBorder: string; scroll: string;
}

/** Default effect levels, 0–1. Users can override them independently. */
export interface CrtLevels {
  scanlines: number;
  glow: number;
  curvature: number;
  vignette: number;
  noise: number;
}

export interface ThemeDef {
  id: ThemeId;
  name: string;
  description: string;
  category: Category;
  light: boolean;
  /** CSS variables. */
  ui: Record<string, string>;
  /** xterm ITheme: background, foreground, cursor, cursorAccent, selectionBackground and the 16 ANSI colours. */
  term: Record<string, string>;
  syntax: Syntax;
  editor: EditorColours;
  crt: CrtLevels;
  credit?: string;
  /** Custom themes: the theme they started from (used by "reset"). */
  basedOn?: ThemeId;
}

export const UI_KEYS = [
  '--bg', '--bg-deep', '--panel', '--panel-raised', '--frame', '--frame-glow', '--frame-dim', '--line',
  '--ink', '--ink-soft', '--muted', '--accent', '--accent-2', '--accent-ink', '--select-bg', '--select-ink',
  '--good', '--warn', '--bad', '--info', '--focus', '--seg-off', '--editor-bg', '--term-bg', '--hover',
  '--chart-cpu', '--chart-net', '--chart-rx', '--chart-tx', '--meter', '--meter-hot',
  '--wordmark-a', '--wordmark-b', '--wordmark-hi', '--panel-shade', '--notice-ink',
] as const;

export const ANSI_NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'].flatMap((k) => [k, `bright${k[0].toUpperCase()}${k.slice(1)}`]);
export const ansiKeys = () => [...ANSI_NAMES.filter((_, i) => i % 2 === 0), ...ANSI_NAMES.filter((_, i) => i % 2 === 1)];

const ansi = (a: string[]) => {
  const n = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  const o: Record<string, string> = {};
  n.forEach((k, i) => {
    o[k] = a[i];
    o[`bright${k[0].toUpperCase()}${k.slice(1)}`] = a[i + 8];
  });
  return o;
};

const NO_CRT: CrtLevels = { scanlines: 0, glow: 0, curvature: 0, vignette: 0, noise: 0 };

/** Tokens added after the original seven were designed; derived from their own colours. */
function withExtras(ui: Record<string, string>, light: boolean): Record<string, string> {
  return {
    '--info': ui['--accent'],
    '--focus': ui['--accent'],
    '--chart-cpu': ui['--good'],
    '--chart-net': ui['--accent'],
    '--chart-rx': ui['--accent'],
    '--chart-tx': ui['--accent-2'],
    '--meter': ui['--good'],
    '--meter-hot': ui['--warn'],
    '--wordmark-hi': '#ffffff',
    '--panel-shade': light ? 'rgba(60, 40, 120, 0.05)' : 'rgba(0, 0, 0, 0.35)',
    '--notice-ink': light ? '#7a1022' : '#ffd6dd',
    ...ui,
  };
}

interface RawDef {
  id: ThemeId;
  name: string;
  light?: boolean;
  ui: Record<string, string>;
  term: Record<string, string>;
  syntax: Record<keyof Syntax, string>;
  editor: EditorColours;
}

const ORIGINAL_RAW: RawDef[] = [
  {
    id: 'vapor',
    name: 'Vaporwave',
    ui: {
      '--bg': '#0a0918', '--bg-deep': '#070612', '--panel': '#0f0d22', '--panel-raised': '#17132f',
      '--frame': '#7d3fb0', '--frame-glow': 'rgba(196, 92, 255, 0.35)', '--frame-dim': '#3a2a5c', '--line': '#2b2449',
      '--ink': '#e6e1ff', '--ink-soft': '#c9c1ef', '--muted': '#8a82b3', '--accent': '#6ff2ea', '--accent-2': '#e070ff',
      '--accent-ink': '#120a24', '--select-bg': '#b583f0', '--select-ink': '#10081f', '--good': '#4cf08c', '--warn': '#ffc45e',
      '--bad': '#ff5f7a', '--seg-off': '#2a2546', '--editor-bg': '#0b0a1a', '--term-bg': '#090816', '--hover': '#1d1838',
      '--wordmark-a': '#9ad8ff', '--wordmark-b': '#e070ff',
    },
    term: {
      background: '#090816', foreground: '#e3dcff', cursor: '#6ff2ea', cursorAccent: '#090816', selectionBackground: '#e070ff55',
      ...ansi(['#1b1730', '#ff5f7a', '#4cf08c', '#ffc45e', '#7aa6ff', '#e070ff', '#6ff2ea', '#d9d2f5', '#5b5385', '#ff8aa0', '#8cffb4', '#ffd98a', '#a8c4ff', '#f0a0ff', '#a5fff8', '#ffffff']),
    },
    syntax: { keyword: 'e070ff', string: 'ffc77a', comment: '7f78a8', number: '8cffb4', type: '6ff2ea', ident: 'e6e1ff', delimiter: 'b9b0e0' },
    editor: { bg: '#0b0a1a', fg: '#e6e1ff', lineNo: '#5d5688', lineNoActive: '#6ff2ea', lineHi: '#1a153333', selection: '#e070ff40', cursor: '#6ff2ea', ghost: '#8b84b8', widget: '#120f26', widgetBorder: '#7d3fb0', scroll: '#3a2a5c88' },
  },
  {
    id: 'phosphor',
    name: 'Phosphor',
    ui: {
      '--bg': '#08100c', '--bg-deep': '#050a07', '--panel': '#0b1510', '--panel-raised': '#112018',
      '--frame': '#3e7a55', '--frame-glow': 'rgba(110, 240, 160, 0.22)', '--frame-dim': '#23402f', '--line': '#1d3326',
      '--ink': '#e3eed8', '--ink-soft': '#bcd3bd', '--muted': '#7c9a86', '--accent': '#8ff0a8', '--accent-2': '#e6c47c',
      '--accent-ink': '#06140b', '--select-bg': '#6fd28e', '--select-ink': '#06140b', '--good': '#8ff0a8', '--warn': '#ffbf5a',
      '--bad': '#ff6b5e', '--seg-off': '#1f3527', '--editor-bg': '#09130e', '--term-bg': '#07110b', '--hover': '#143022',
      '--wordmark-a': '#e3f5d8', '--wordmark-b': '#8ff0a8',
    },
    term: {
      background: '#07110b', foreground: '#cfe9cf', cursor: '#8ff0a8', cursorAccent: '#07110b', selectionBackground: '#8ff0a840',
      ...ansi(['#0f1f15', '#ff6b5e', '#8ff0a8', '#ffbf5a', '#7fc8b0', '#d2a8d8', '#9fe6d6', '#d6e8d0', '#4b6a55', '#ff978c', '#b9ffcb', '#ffd690', '#a9e2cf', '#e8c6ec', '#c4fff1', '#f4fff0']),
    },
    syntax: { keyword: 'd7b4d9', string: 'e7c58e', comment: '6e8f78', number: 'b9ffcb', type: '9fe6d6', ident: 'e3eed8', delimiter: 'a9c4ad' },
    editor: { bg: '#09130e', fg: '#e3eed8', lineNo: '#4b6a55', lineNoActive: '#8ff0a8', lineHi: '#14302233', selection: '#8ff0a833', cursor: '#8ff0a8', ghost: '#6e8f78', widget: '#0b1510', widgetBorder: '#3e7a55', scroll: '#23402f88' },
  },
  {
    id: 'amber',
    name: 'Amber CRT',
    ui: {
      '--bg': '#120c04', '--bg-deep': '#0b0702', '--panel': '#171006', '--panel-raised': '#21170a',
      '--frame': '#8a5a17', '--frame-glow': 'rgba(255, 176, 60, 0.25)', '--frame-dim': '#4a3210', '--line': '#33230c',
      '--ink': '#ffd9a0', '--ink-soft': '#e9bf7f', '--muted': '#a07c4a', '--accent': '#ffb347', '--accent-2': '#ff7a3d',
      '--accent-ink': '#1a0f02', '--select-bg': '#ffb347', '--select-ink': '#1a0f02', '--good': '#ffcf6e', '--warn': '#ff9f43',
      '--bad': '#ff5a4a', '--seg-off': '#3a2810', '--editor-bg': '#140d05', '--term-bg': '#100a03', '--hover': '#2c1e0b',
      '--wordmark-a': '#ffd28a', '--wordmark-b': '#ff8a3d',
    },
    term: {
      background: '#100a03', foreground: '#ffcf8a', cursor: '#ffb347', cursorAccent: '#100a03', selectionBackground: '#ffb34744',
      ...ansi(['#2a1d0a', '#ff6a4a', '#e8c25a', '#ffb347', '#d9a066', '#ff8f6b', '#f0c890', '#ffdcae', '#7a5a30', '#ff9478', '#ffe08a', '#ffcc7a', '#f0bf8a', '#ffb29a', '#ffe2b8', '#fff2dc']),
    },
    syntax: { keyword: 'ff8a3d', string: 'ffd28a', comment: '8f6c3e', number: 'ffe08a', type: 'ffb347', ident: 'ffd9a0', delimiter: 'c9a06a' },
    editor: { bg: '#140d05', fg: '#ffd9a0', lineNo: '#6e5128', lineNoActive: '#ffb347', lineHi: '#2c1e0b55', selection: '#ffb34738', cursor: '#ffb347', ghost: '#9a7a4c', widget: '#1b1208', widgetBorder: '#8a5a17', scroll: '#4a321088' },
  },
  {
    id: 'midnight',
    name: 'Midnight',
    ui: {
      '--bg': '#0a1020', '--bg-deep': '#060a15', '--panel': '#0e1528', '--panel-raised': '#142038',
      '--frame': '#2f5a9a', '--frame-glow': 'rgba(90, 160, 255, 0.22)', '--frame-dim': '#1f3456', '--line': '#1a2a46',
      '--ink': '#e2ecff', '--ink-soft': '#bccbea', '--muted': '#7488ad', '--accent': '#7cc4ff', '--accent-2': '#ff8f80',
      '--accent-ink': '#06101f', '--select-bg': '#7cc4ff', '--select-ink': '#06101f', '--good': '#6fe3a5', '--warn': '#ffc66b',
      '--bad': '#ff6b7d', '--seg-off': '#1d2b48', '--editor-bg': '#0b1222', '--term-bg': '#080e1c', '--hover': '#18264a',
      '--wordmark-a': '#bfe3ff', '--wordmark-b': '#7cc4ff',
    },
    term: {
      background: '#080e1c', foreground: '#dbe6ff', cursor: '#7cc4ff', cursorAccent: '#080e1c', selectionBackground: '#7cc4ff44',
      ...ansi(['#18223a', '#ff6b7d', '#6fe3a5', '#ffc66b', '#6aa8ff', '#c39bff', '#7cc4ff', '#d4def5', '#4f6188', '#ff95a3', '#9cf0c3', '#ffd893', '#9cc6ff', '#dbbfff', '#b0dcff', '#ffffff']),
    },
    syntax: { keyword: 'c39bff', string: 'ffcf8f', comment: '6a7ea6', number: '9cf0c3', type: '7cc4ff', ident: 'e2ecff', delimiter: 'a9b8d8' },
    editor: { bg: '#0b1222', fg: '#e2ecff', lineNo: '#4a5b80', lineNoActive: '#7cc4ff', lineHi: '#18264a55', selection: '#7cc4ff38', cursor: '#7cc4ff', ghost: '#7c8db0', widget: '#0f172b', widgetBorder: '#2f5a9a', scroll: '#1f345688' },
  },
  {
    id: 'ember',
    name: 'Ember',
    ui: {
      '--bg': '#141010', '--bg-deep': '#0d0a0a', '--panel': '#1a1414', '--panel-raised': '#241a19',
      '--frame': '#8c3a2a', '--frame-glow': 'rgba(255, 110, 70, 0.22)', '--frame-dim': '#4a2620', '--line': '#33211e',
      '--ink': '#f3e6df', '--ink-soft': '#d9c4ba', '--muted': '#9a8178', '--accent': '#ff8a4c', '--accent-2': '#ffd166',
      '--accent-ink': '#1a0c06', '--select-bg': '#ff8a4c', '--select-ink': '#1a0c06', '--good': '#9be38a', '--warn': '#ffd166',
      '--bad': '#ff5c5c', '--seg-off': '#3a2622', '--editor-bg': '#161111', '--term-bg': '#120e0e', '--hover': '#2e201d',
      '--wordmark-a': '#ffd6a8', '--wordmark-b': '#ff6a3d',
    },
    term: {
      background: '#120e0e', foreground: '#eedfd7', cursor: '#ff8a4c', cursorAccent: '#120e0e', selectionBackground: '#ff8a4c40',
      ...ansi(['#2a1f1d', '#ff5c5c', '#9be38a', '#ffd166', '#e99a6a', '#e58fb0', '#f2b58c', '#e8dad2', '#6e5650', '#ff8585', '#bff2b0', '#ffe08f', '#f5b98f', '#f2b3cb', '#ffd0ad', '#fff5ef']),
    },
    syntax: { keyword: 'ff8a4c', string: 'ffd166', comment: '86706a', number: 'bff2b0', type: 'f2b58c', ident: 'f3e6df', delimiter: 'c8aca0' },
    editor: { bg: '#161111', fg: '#f3e6df', lineNo: '#6a524c', lineNoActive: '#ff8a4c', lineHi: '#2e201d55', selection: '#ff8a4c33', cursor: '#ff8a4c', ghost: '#9a8178', widget: '#1c1515', widgetBorder: '#8c3a2a', scroll: '#4a262088' },
  },
  {
    id: 'slate',
    name: 'Slate (low glow)',
    ui: {
      '--bg': '#16181d', '--bg-deep': '#111317', '--panel': '#1b1e24', '--panel-raised': '#22262e',
      '--frame': '#3a404c', '--frame-glow': 'rgba(0, 0, 0, 0)', '--frame-dim': '#2c313a', '--line': '#2a2e36',
      '--ink': '#e4e7ec', '--ink-soft': '#c3c8d1', '--muted': '#8a919e', '--accent': '#5fb3f5', '--accent-2': '#c792ea',
      '--accent-ink': '#0c1520', '--select-bg': '#3d6fa3', '--select-ink': '#ffffff', '--good': '#6ccf8e', '--warn': '#e5b567',
      '--bad': '#ef6b73', '--seg-off': '#2c313a', '--editor-bg': '#181a1f', '--term-bg': '#15171b', '--hover': '#262b34',
      '--wordmark-a': '#e4e7ec', '--wordmark-b': '#5fb3f5',
    },
    term: {
      background: '#15171b', foreground: '#d8dce3', cursor: '#5fb3f5', cursorAccent: '#15171b', selectionBackground: '#5fb3f540',
      ...ansi(['#272b33', '#ef6b73', '#6ccf8e', '#e5b567', '#5fb3f5', '#c792ea', '#5fd1d1', '#d0d4db', '#5c6370', '#f2878d', '#8fdcaa', '#ecc68a', '#86c6f7', '#d7aef0', '#86e0e0', '#f5f6f8']),
    },
    syntax: { keyword: 'c792ea', string: 'a5d6a7', comment: '6b7280', number: 'f2a65a', type: '5fd1d1', ident: 'e4e7ec', delimiter: 'a0a7b4' },
    editor: { bg: '#181a1f', fg: '#e4e7ec', lineNo: '#4b525e', lineNoActive: '#c3c8d1', lineHi: '#262b3455', selection: '#3d6fa366', cursor: '#5fb3f5', ghost: '#7a8190', widget: '#1d2026', widgetBorder: '#3a404c', scroll: '#3a404c88' },
  },
  {
    id: 'daylight',
    name: 'Daylight (light)',
    light: true,
    ui: {
      '--bg': '#f4f2f8', '--bg-deep': '#e8e5f0', '--panel': '#fbfaff', '--panel-raised': '#ffffff',
      '--frame': '#b8a6dc', '--frame-glow': 'rgba(120, 80, 200, 0.10)', '--frame-dim': '#d8d0ea', '--line': '#e2ddef',
      '--ink': '#221d33', '--ink-soft': '#3d3654', '--muted': '#6f6890', '--accent': '#0b8f8a', '--accent-2': '#8a3fd1',
      '--accent-ink': '#ffffff', '--select-bg': '#7a4fd0', '--select-ink': '#ffffff', '--good': '#1f9d55', '--warn': '#b7791f',
      '--bad': '#d1344f', '--seg-off': '#dcd6ea', '--editor-bg': '#ffffff', '--term-bg': '#fdfcff', '--hover': '#ece8f6',
      '--wordmark-a': '#5b3fb0', '--wordmark-b': '#0b8f8a', '--wordmark-hi': '#8a3fd1', '--panel-shade': 'rgba(60, 40, 120, 0.05)',
      '--notice-ink': '#7a1022',
    },
    term: {
      background: '#fdfcff', foreground: '#2a2440', cursor: '#7a4fd0', cursorAccent: '#fdfcff', selectionBackground: '#7a4fd033',
      ...ansi(['#2a2440', '#c42b45', '#1a8a4a', '#9a6510', '#2f5fc4', '#8a3fd1', '#0b7f7a', '#b8b2cc', '#6f6890', '#d84a62', '#25a05a', '#b7791f', '#4a78dd', '#a35de0', '#109a94', '#e8e5f0']),
    },
    syntax: { keyword: '8a3fd1', string: 'a85a00', comment: '8a84a3', number: '1a8a4a', type: '0b7f7a', ident: '221d33', delimiter: '5c5576' },
    editor: { bg: '#ffffff', fg: '#221d33', lineNo: '#aaa3c4', lineNoActive: '#7a4fd0', lineHi: '#ece8f680', selection: '#7a4fd02e', cursor: '#7a4fd0', ghost: '#a19bbd', widget: '#ffffff', widgetBorder: '#b8a6dc', scroll: '#b8a6dc66' },
  },
];

const ORIGINAL_META: Record<string, { description: string; crt: CrtLevels }> = {
  vapor: { description: 'The CrossTerm signature: violet frames, cyan and magenta glow.', crt: { scanlines: 0.3, glow: 0.15, curvature: 0.1, vignette: 0.25, noise: 0.05 } },
  phosphor: { description: 'Green phosphor workstation with warm amber highlights.', crt: { scanlines: 0.35, glow: 0.3, curvature: 0.2, vignette: 0.3, noise: 0.08 } },
  amber: { description: 'Monochrome amber CRT, warm and low-blue.', crt: { scanlines: 0.35, glow: 0.3, curvature: 0.2, vignette: 0.3, noise: 0.08 } },
  midnight: { description: 'Deep navy with sky-blue accents and coral highlights.', crt: { scanlines: 0.2, glow: 0.15, curvature: 0.1, vignette: 0.2, noise: 0.04 } },
  ember: { description: 'Charcoal and glowing orange, like a banked fire.', crt: { scanlines: 0.25, glow: 0.2, curvature: 0.1, vignette: 0.25, noise: 0.05 } },
  slate: { description: 'Neutral grey with no glow, for long sessions.', crt: NO_CRT },
  daylight: { description: 'Light lavender paper with teal and violet accents.', crt: NO_CRT },
};

const ORIGINALS: ThemeDef[] = ORIGINAL_RAW.map((r) => ({
  id: r.id,
  name: r.name,
  description: ORIGINAL_META[r.id].description,
  category: 'original',
  light: !!r.light,
  ui: withExtras(r.ui, !!r.light),
  term: r.term,
  syntax: Object.fromEntries(Object.entries(r.syntax).map(([k, v]) => [k, '#' + v])) as unknown as Syntax,
  editor: r.editor,
  crt: ORIGINAL_META[r.id].crt,
}));

/** A theme described by its palette; everything else is derived. */
interface Spec {
  id: string;
  name: string;
  category: Category;
  description: string;
  light?: boolean;
  bg: string; surface: string; fg: string; accent: string; secondary: string;
  /** Frame glow strength, 0–1. */
  glow: number;
  good: string; warn: string; bad: string; info: string;
  /** black, red, green, yellow, blue, magenta, cyan, white, then the 8 bright ones. */
  ansi: string[];
  syntax: Partial<Syntax> & Pick<Syntax, 'keyword' | 'string' | 'comment' | 'number' | 'type'>;
  crt?: Partial<CrtLevels>;
  termFg?: string;
  termBg?: string;
  credit?: string;
  /** Raw token overrides (e.g. --radius for square-cornered themes). */
  ui?: Record<string, string>;
}

function derive(s: Spec): ThemeDef {
  const L = !!s.light;
  const white = '#ffffff';
  const panel = L ? mix(s.bg, white, 0.45) : mix(s.bg, s.surface, 0.4);
  const raised = L ? mix(s.bg, white, 0.7) : s.surface;
  const editorBg = L ? mix(s.bg, white, 0.6) : mix(s.bg, s.surface, 0.12);
  const termBg = s.termBg ?? (L ? mix(s.bg, white, 0.35) : s.bg);
  const accent2 = ensureContrast(s.secondary, panel, 3);
  const accentText = ensureContrast(s.accent, panel, 3);
  const selectInk = bestInk(s.accent, s.bg, s.fg, '#000000', white);
  const ui: Record<string, string> = {
    '--bg': s.bg,
    '--bg-deep': L ? s.surface : mix(s.bg, '#000000', 0.35),
    '--panel': panel,
    '--panel-raised': raised,
    '--frame': L ? mix(s.surface, s.accent, 0.45) : mix(s.surface, s.accent, 0.5),
    '--frame-glow': s.glow > 0 ? rgba(s.accent, s.glow * 0.35) : 'rgba(0, 0, 0, 0)',
    '--frame-dim': L ? mix(s.surface, s.fg, 0.1) : mix(s.bg, s.accent, 0.25),
    '--line': mix(panel, s.fg, L ? 0.12 : 0.09),
    '--ink': s.fg,
    '--ink-soft': ensureContrast(mix(s.fg, s.bg, 0.18), panel, 7, s.fg),
    '--muted': ensureContrast(mix(s.fg, s.bg, 0.45), panel, 4.6, s.fg),
    '--accent': accentText,
    '--accent-2': accent2,
    '--accent-ink': selectInk,
    '--select-bg': s.accent,
    '--select-ink': selectInk,
    '--good': ensureContrast(s.good, panel, 3),
    '--warn': ensureContrast(s.warn, panel, 3),
    '--bad': ensureContrast(s.bad, panel, 3),
    '--info': ensureContrast(s.info, panel, 3),
    '--focus': accentText,
    '--seg-off': mix(panel, s.fg, L ? 0.14 : 0.12),
    '--editor-bg': editorBg,
    '--term-bg': termBg,
    '--hover': mix(panel, s.accent, L ? 0.12 : 0.14),
    '--chart-cpu': s.good,
    '--chart-net': s.accent,
    '--chart-rx': s.accent,
    '--chart-tx': s.secondary,
    '--meter': s.good,
    '--meter-hot': s.warn,
    '--wordmark-a': L ? mix(s.fg, s.accent, 0.4) : mix(s.fg, white, 0.3),
    '--wordmark-b': s.accent,
    '--wordmark-hi': L ? s.secondary : white,
    '--panel-shade': L ? 'rgba(40, 30, 10, 0.05)' : 'rgba(0, 0, 0, 0.35)',
    '--notice-ink': L ? mix(s.bad, '#000000', 0.45) : mix(s.bad, white, 0.6),
    ...s.ui,
  };
  const termFg = s.termFg ?? s.fg;
  const sx = s.syntax;
  return {
    id: s.id,
    name: s.name,
    description: s.description,
    category: s.category,
    light: L,
    ui,
    term: {
      background: termBg, foreground: termFg, cursor: s.accent, cursorAccent: termBg,
      selectionBackground: withAlpha(s.accent, L ? 0.25 : 0.3),
      ...ansi(s.ansi),
    },
    syntax: { ident: s.fg, delimiter: mix(s.fg, s.bg, 0.3), ...sx },
    editor: {
      bg: editorBg, fg: s.fg,
      lineNo: mix(s.fg, editorBg, 0.6), lineNoActive: s.accent,
      lineHi: withAlpha(mix(editorBg, s.fg, 0.12), 0.45),
      selection: withAlpha(s.accent, L ? 0.22 : 0.26),
      cursor: s.accent,
      ghost: ensureContrast(mix(s.fg, editorBg, 0.5), editorBg, 3, s.fg),
      widget: L ? raised : mix(s.bg, s.surface, 0.5),
      widgetBorder: ui['--frame'],
      scroll: withAlpha(ui['--frame-dim'], 0.55),
    },
    crt: { ...NO_CRT, ...s.crt },
    credit: s.credit,
  };
}

const SPECS: Spec[] = [
  // ---------- Retro-Futuristic ----------
  {
    id: 'lunar', name: 'Lunar Station', category: 'retro',
    description: 'Lunar facility workstation: olive-grey panels, cream text, industrial orange indicators.',
    bg: '#101310', surface: '#20251f', fg: '#d4d7b8', accent: '#899478', secondary: '#e6a35c', glow: 0.35,
    good: '#a3b86c', warn: '#e6a35c', bad: '#d9644a', info: '#8fb3b0',
    ansi: ['#1a1e19', '#c8664e', '#9aab6e', '#e6a35c', '#7d9aa6', '#b08a8f', '#8fb3a8', '#c9ccae', '#5b6255', '#e08a6e', '#b9c98c', '#f2c088', '#a1bac4', '#c9a6aa', '#b2d1c6', '#eef0d6'],
    syntax: { keyword: '#e6a35c', string: '#b9c98c', comment: '#737e68', number: '#e08a6e', type: '#a1bac4' },
    crt: { scanlines: 0.35, glow: 0.25, curvature: 0.3, vignette: 0.4, noise: 0.15 },
  },
  {
    id: 'mainframe', name: 'Mainframe 1984', category: 'retro',
    description: 'Vintage corporate mainframe: muted teal, warm ivory, amber indicators.',
    bg: '#101c1d', surface: '#203334', fg: '#e0ddc6', accent: '#62b5ad', secondary: '#e5b46b', glow: 0.3,
    good: '#7fc99a', warn: '#e5b46b', bad: '#e0705f', info: '#62b5ad',
    ansi: ['#1a2a2b', '#d9705f', '#7fc99a', '#e5b46b', '#5f9fc9', '#b48ab8', '#62b5ad', '#d2cfb8', '#4d6566', '#ef8f7f', '#a2dbb5', '#f2cd92', '#8abfe0', '#cfa9d3', '#8fd3cc', '#f5f2dd'],
    syntax: { keyword: '#e5b46b', string: '#a2dbb5', comment: '#728d8b', number: '#ef8f7f', type: '#62b5ad' },
    crt: { scanlines: 0.25, glow: 0.2, curvature: 0.2, vignette: 0.3, noise: 0.1 },
  },
  {
    id: 'ice', name: 'Ice CRT', category: 'retro',
    description: 'Cold blue-white phosphor monitor with subtle cyan light.',
    bg: '#060e16', surface: '#101e2c', fg: '#d5f5ff', accent: '#76d7f5', secondary: '#3984ae', glow: 0.45,
    good: '#7cf0c8', warn: '#f5d76e', bad: '#ff6f8a', info: '#76d7f5',
    ansi: ['#12202e', '#ff6f8a', '#7cf0c8', '#f5d76e', '#4fa3d9', '#a99cf5', '#76d7f5', '#c5e3ee', '#3e5a72', '#ff94aa', '#a6f7dc', '#fae79c', '#86c3ee', '#c7bdfa', '#a8e8fb', '#f0fcff'],
    syntax: { keyword: '#76d7f5', string: '#a6f7dc', comment: '#5f8399', number: '#fae79c', type: '#86c3ee' },
    crt: { scanlines: 0.3, glow: 0.35, curvature: 0.25, vignette: 0.35, noise: 0.1 },
  },
  {
    id: 'redalert', name: 'Red Alert', category: 'retro',
    description: 'Emergency control terminal: deep black and red light. Errors stay pink-red, warnings amber.',
    bg: '#100607', surface: '#200c0e', fg: '#ffb0a8', accent: '#ff4141', secondary: '#91282d', glow: 0.45,
    good: '#9fdc8c', warn: '#ffb347', bad: '#ff7ea0', info: '#8fb4ff',
    ansi: ['#2a1012', '#ff4141', '#9fdc8c', '#ffb347', '#7f9cff', '#ff6fae', '#7fd6d0', '#f0c8c2', '#6e3a3d', '#ff7070', '#bdf0ac', '#ffd08a', '#a9bcff', '#ff9fca', '#a8ece6', '#ffe6e2'],
    syntax: { keyword: '#ff5a5a', string: '#ffd08a', comment: '#9a6466', number: '#ff9fca', type: '#ff8a7e' },
    crt: { scanlines: 0.35, glow: 0.3, curvature: 0.25, vignette: 0.45, noise: 0.12 },
  },
  {
    id: 'vector', name: 'Vector', category: 'retro',
    description: 'Vector display: luminous mint lines, thin square borders.',
    bg: '#030b09', surface: '#0b1914', fg: '#c0ffdf', accent: '#36ffaa', secondary: '#197c5b', glow: 0.5,
    good: '#36ffaa', warn: '#f0e36a', bad: '#ff6b6b', info: '#6fd8ff',
    ansi: ['#0f221b', '#ff6b6b', '#36ffaa', '#f0e36a', '#5fc8ff', '#d78cff', '#5ff0e0', '#b0eecf', '#2f5a4a', '#ff9191', '#8affcc', '#fff29a', '#93dcff', '#e8b4ff', '#9ffff2', '#eafff5'],
    syntax: { keyword: '#36ffaa', string: '#fff29a', comment: '#558a75', number: '#9ffff2', type: '#93dcff' },
    crt: { scanlines: 0.3, glow: 0.45, curvature: 0.2, vignette: 0.3, noise: 0.08 },
    ui: { '--radius': '0px' },
  },
  // ---------- Science Fiction & Cyberpunk ----------
  {
    id: 'neontokyo', name: 'Neon Tokyo', category: 'scifi',
    description: 'High-energy cyberpunk: electric pink, ultraviolet and cyan.',
    bg: '#090515', surface: '#211037', fg: '#f2cfef', accent: '#ff39a8', secondary: '#00deff', glow: 0.55,
    good: '#3dffa8', warn: '#ffd23f', bad: '#ff4f5e', info: '#00deff',
    ansi: ['#1d1030', '#ff4f5e', '#3dffa8', '#ffd23f', '#5c8dff', '#ff39a8', '#00deff', '#e6c6e3', '#5a4778', '#ff7a85', '#7affc3', '#ffe27a', '#8fb0ff', '#ff79c4', '#6aeaff', '#fff0fb'],
    syntax: { keyword: '#ff39a8', string: '#ffe27a', comment: '#86739f', number: '#7affc3', type: '#00deff' },
    crt: { scanlines: 0.25, glow: 0.4, curvature: 0.15, vignette: 0.3, noise: 0.08 },
  },
  {
    id: 'tron', name: 'TRON', category: 'scifi',
    description: 'Black surfaces, electric cyan borders, orange secondary indicators.',
    bg: '#020609', surface: '#081922', fg: '#d6f6ff', accent: '#00e5ff', secondary: '#ffab40', glow: 0.6,
    good: '#5dffb1', warn: '#ffab40', bad: '#ff5470', info: '#00e5ff',
    ansi: ['#0d1d27', '#ff5470', '#5dffb1', '#ffab40', '#3a9bff', '#c38bff', '#00e5ff', '#c8e6f0', '#3a5a6b', '#ff8095', '#94ffcf', '#ffc77a', '#7cbcff', '#d9b3ff', '#7af1ff', '#f2fdff'],
    syntax: { keyword: '#00e5ff', string: '#ffc77a', comment: '#577c8f', number: '#ffab40', type: '#7af1ff' },
    crt: { scanlines: 0.2, glow: 0.45, curvature: 0.1, vignette: 0.25, noise: 0.05 },
    ui: { '--radius': '0px' },
  },
  {
    id: 'nostromo', name: 'Nostromo', category: 'scifi',
    description: 'Retro spacecraft workstation: olive panels, cream text, industrial yellow.',
    bg: '#171a10', surface: '#292d20', fg: '#d9dcad', accent: '#939c68', secondary: '#e4b94d', glow: 0.3,
    good: '#a9c26b', warn: '#e4b94d', bad: '#d86a4a', info: '#8fb0a0',
    ansi: ['#23271a', '#d86a4a', '#a9c26b', '#e4b94d', '#7f9aa8', '#b38f8a', '#8fb0a0', '#cfd2a4', '#5e6448', '#e88f72', '#c4d98e', '#f0d07e', '#a3bac6', '#cbaaa4', '#b2cdbf', '#f2f4d2'],
    syntax: { keyword: '#e4b94d', string: '#c4d98e', comment: '#7b8161', number: '#e88f72', type: '#a3bac6' },
    crt: { scanlines: 0.35, glow: 0.25, curvature: 0.35, vignette: 0.45, noise: 0.18 },
  },
  {
    id: 'deepspace', name: 'Deep Space', category: 'scifi',
    description: 'Near-black purple with soft lavender light.',
    bg: '#080711', surface: '#181327', fg: '#dce5ff', accent: '#b7a3ff', secondary: '#7356c8', glow: 0.4,
    good: '#7ee6b8', warn: '#ffd38a', bad: '#ff7a9a', info: '#8fc4ff',
    ansi: ['#1a1630', '#ff7a9a', '#7ee6b8', '#ffd38a', '#8fa8ff', '#b7a3ff', '#7fd8f0', '#cdd5f0', '#4a4470', '#ff9fb6', '#a8f2d2', '#ffe3b0', '#b3c5ff', '#d3c6ff', '#a8e8f8', '#f4f6ff'],
    syntax: { keyword: '#b7a3ff', string: '#ffe3b0', comment: '#716ba0', number: '#a8f2d2', type: '#8fc4ff' },
    crt: { scanlines: 0.2, glow: 0.3, curvature: 0.15, vignette: 0.4, noise: 0.06 },
  },
  {
    id: 'cyberdeck', name: 'Cyberdeck', category: 'scifi',
    description: 'Rugged portable hacker rig: acid yellow and turquoise on gunmetal.',
    bg: '#0c1012', surface: '#1c2427', fg: '#b6c4c8', accent: '#d9ff38', secondary: '#27d9b5', glow: 0.3,
    good: '#27d9b5', warn: '#ffb238', bad: '#ff5a5f', info: '#5cc8ff',
    ansi: ['#1a2226', '#ff5a5f', '#9be564', '#d9ff38', '#5cc8ff', '#d78bff', '#27d9b5', '#aebcc0', '#4a5a60', '#ff8589', '#bdf08f', '#ecff8a', '#8ad8ff', '#e6b3ff', '#6cf0d3', '#e8f0f2'],
    syntax: { keyword: '#d9ff38', string: '#6cf0d3', comment: '#66787f', number: '#ffb238', type: '#8ad8ff' },
    crt: { scanlines: 0.25, glow: 0.2, curvature: 0.1, vignette: 0.3, noise: 0.12 },
    ui: { '--radius': '1px' },
  },
  {
    id: 'ghost', name: 'Ghost Protocol', category: 'scifi',
    description: 'Stealth monochrome workstation: restrained light, ice-white text.',
    bg: '#08090b', surface: '#181b20', fg: '#e1e6ec', accent: '#89929f', secondary: '#b3c9dd', glow: 0,
    good: '#8fd1a8', warn: '#e3c27a', bad: '#ef7a7a', info: '#b3c9dd',
    ansi: ['#1a1d22', '#ef7a7a', '#8fd1a8', '#e3c27a', '#8fb2d6', '#b9a3d0', '#9fcfd3', '#c9ced6', '#4b525c', '#f59c9c', '#b0e3c3', '#eed6a0', '#b3c9dd', '#d0c0e2', '#c0e3e6', '#f4f6f8'],
    syntax: { keyword: '#b3c9dd', string: '#b0c4a6', comment: '#69717c', number: '#d6c49a', type: '#9fcfd3' },
    crt: { scanlines: 0.1, glow: 0, curvature: 0, vignette: 0.2, noise: 0.05 },
  },
  // ---------- Professional Developer (no CRT by default) ----------
  {
    id: 'nord', name: 'Nord', category: 'pro',
    description: 'Arctic, north-bluish palette. Comments use a lighter grey than nord3 for readability.',
    credit: 'Palette: Nord by Sven Greb (MIT)',
    bg: '#2e3440', surface: '#3b4252', fg: '#eceff4', accent: '#88c0d0', secondary: '#a3be8c', glow: 0,
    good: '#a3be8c', warn: '#ebcb8b', bad: '#bf616a', info: '#81a1c1', termFg: '#d8dee9',
    ansi: ['#3b4252', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#88c0d0', '#e5e9f0', '#4c566a', '#bf616a', '#a3be8c', '#ebcb8b', '#81a1c1', '#b48ead', '#8fbcbb', '#eceff4'],
    syntax: { keyword: '#81a1c1', string: '#a3be8c', comment: '#7b88a1', number: '#b48ead', type: '#8fbcbb', ident: '#d8dee9', delimiter: '#eceff4' },
  },
  {
    id: 'dracula', name: 'Dracula', category: 'pro',
    description: 'The Dracula Classic palette: purple, pink and green on dark grey.',
    credit: 'Palette: Dracula Theme (MIT)',
    bg: '#282a36', surface: '#44475a', fg: '#f8f8f2', accent: '#bd93f9', secondary: '#ff79c6', glow: 0,
    good: '#50fa7b', warn: '#ffb86c', bad: '#ff5555', info: '#8be9fd',
    ansi: ['#21222c', '#ff5555', '#50fa7b', '#f1fa8c', '#bd93f9', '#ff79c6', '#8be9fd', '#f8f8f2', '#6272a4', '#ff6e6e', '#69ff94', '#ffffa5', '#d6acff', '#ff92df', '#a4ffff', '#ffffff'],
    syntax: { keyword: '#ff79c6', string: '#f1fa8c', comment: '#6272a4', number: '#bd93f9', type: '#8be9fd', ident: '#f8f8f2', delimiter: '#f8f8f2' },
  },
  {
    id: 'tokyonight', name: 'Tokyo Night', category: 'pro',
    description: 'Tokyo Night (night variant): soft blues and purples on deep indigo.',
    credit: 'Palette: Tokyo Night by folke (Apache-2.0)',
    bg: '#1a1b26', surface: '#24283b', fg: '#c0caf5', accent: '#7aa2f7', secondary: '#bb9af7', glow: 0,
    good: '#9ece6a', warn: '#e0af68', bad: '#f7768e', info: '#7dcfff',
    ansi: ['#15161e', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#a9b1d6', '#414868', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#c0caf5'],
    syntax: { keyword: '#bb9af7', string: '#9ece6a', comment: '#565f89', number: '#ff9e64', type: '#7dcfff', ident: '#c0caf5', delimiter: '#a9b1d6' },
  },
  {
    id: 'gruvbox', name: 'Gruvbox', category: 'pro',
    description: 'Gruvbox dark (medium contrast): retro groove, warm and easy on the eyes.',
    credit: 'Palette: gruvbox by morhetz (MIT/X11)',
    bg: '#282828', surface: '#3c3836', fg: '#ebdbb2', accent: '#fabd2f', secondary: '#b8bb26', glow: 0,
    good: '#b8bb26', warn: '#fe8019', bad: '#fb4934', info: '#83a598',
    ansi: ['#282828', '#cc241d', '#98971a', '#d79921', '#458588', '#b16286', '#689d6a', '#a89984', '#928374', '#fb4934', '#b8bb26', '#fabd2f', '#83a598', '#d3869b', '#8ec07c', '#ebdbb2'],
    syntax: { keyword: '#fb4934', string: '#b8bb26', comment: '#928374', number: '#d3869b', type: '#fabd2f', ident: '#ebdbb2', delimiter: '#a89984' },
  },
  {
    id: 'mocha', name: 'Catppuccin Mocha', category: 'pro',
    description: 'Catppuccin Mocha: soothing pastels on a dark base.',
    credit: 'Palette: Catppuccin (MIT)',
    bg: '#1e1e2e', surface: '#313244', fg: '#cdd6f4', accent: '#cba6f7', secondary: '#89b4fa', glow: 0,
    good: '#a6e3a1', warn: '#f9e2af', bad: '#f38ba8', info: '#89dceb',
    ansi: ['#45475a', '#f38ba8', '#a6e3a1', '#f9e2af', '#89b4fa', '#f5c2e7', '#94e2d5', '#bac2de', '#585b70', '#f38ba8', '#a6e3a1', '#f9e2af', '#89b4fa', '#f5c2e7', '#94e2d5', '#a6adc8'],
    syntax: { keyword: '#cba6f7', string: '#a6e3a1', comment: '#9399b2', number: '#fab387', type: '#f9e2af', ident: '#cdd6f4', delimiter: '#bac2de' },
  },
  {
    id: 'oled', name: 'OLED Black', category: 'pro',
    description: 'True black for OLED panels, cyan accent, neutral greys.',
    bg: '#000000', surface: '#101010', fg: '#e4e4e4', accent: '#00c8e8', secondary: '#858585', glow: 0,
    good: '#4ade80', warn: '#fbbf24', bad: '#f87171', info: '#00c8e8',
    ansi: ['#262626', '#f87171', '#4ade80', '#fbbf24', '#60a5fa', '#e879f9', '#22d3ee', '#d4d4d4', '#6b6b6b', '#fca5a5', '#86efac', '#fde68a', '#93c5fd', '#f0abfc', '#67e8f9', '#ffffff'],
    syntax: { keyword: '#c084fc', string: '#86efac', comment: '#7a7a7a', number: '#fbbf24', type: '#22d3ee' },
    ui: { '--bg-deep': '#000000' },
  },
  {
    id: 'blueprint', name: 'Blueprint', category: 'pro',
    description: 'Engineering blueprint: white lines on drafting blue.',
    bg: '#102541', surface: '#193657', fg: '#edf6ff', accent: '#5baaff', secondary: '#a9d6ff', glow: 0.15,
    good: '#7ee0a8', warn: '#ffd27a', bad: '#ff7d8a', info: '#a9d6ff',
    ansi: ['#1c3a5e', '#ff7d8a', '#7ee0a8', '#ffd27a', '#5baaff', '#c6a6ff', '#7fe0f0', '#d6e6f5', '#5a7ca3', '#ff9ea8', '#a6eec4', '#ffe2a6', '#8cc4ff', '#dbc6ff', '#a8ecf6', '#ffffff'],
    syntax: { keyword: '#ffd27a', string: '#a6eec4', comment: '#86a3c6', number: '#ff9ea8', type: '#8cc4ff' },
  },
  {
    id: 'paper', name: 'Paper Terminal', category: 'pro', light: true,
    description: 'Warm paper with ink-green accents. Light theme for bright rooms.',
    bg: '#f2efe5', surface: '#e4dfd1', fg: '#303c36', accent: '#417b65', secondary: '#9a6235', glow: 0,
    good: '#2f7d4f', warn: '#8f6210', bad: '#b33a3a', info: '#2f6690',
    ansi: ['#303c36', '#b33a3a', '#2f7d4f', '#8a6510', '#2f6690', '#8a4a7a', '#2a7a7a', '#a39d8c', '#6b7268', '#c24848', '#36885a', '#9a7414', '#3a72a0', '#9a5689', '#30878a', '#c8c2b2'],
    syntax: { keyword: '#8a4a7a', string: '#8a5a2e', comment: '#7c7c6c', number: '#2f6690', type: '#3a6e5a' },
  },
];

export const THEMES: ThemeDef[] = [...ORIGINALS, ...SPECS.map(derive)];
const BUILT_IN = new Set(THEMES.map((t) => t.id));
export const isBuiltIn = (id: string) => BUILT_IN.has(id);

let custom: ThemeDef[] = [];
const listeners = new Set<() => void>();
/** Custom themes (from the config dir). Replaces the CSS and Monaco definitions. */
export function setCustomThemes(list: ThemeDef[]) {
  custom = list.filter((t) => !BUILT_IN.has(t.id));
  installCustomCss();
  listeners.forEach((f) => f());
}
export const customThemes = () => custom;
export const allThemes = () => [...THEMES, ...custom];
export function onThemesChanged(f: () => void) {
  listeners.add(f);
  return () => void listeners.delete(f);
}

export const themeById = (id: string): ThemeDef => THEMES.find((t) => t.id === id) ?? custom.find((t) => t.id === id) ?? THEMES[0];
export const isThemeId = (id: unknown): id is ThemeId => typeof id === 'string' && (BUILT_IN.has(id) || custom.some((t) => t.id === id));

/** CSS variables of a theme as one rule. */
export function themeCss(t: ThemeDef) {
  return `.theme-${t.id} {\n  color-scheme: ${t.light ? 'light' : 'dark'};\n${Object.entries(t.ui).map(([k, v]) => `  ${k}: ${v};`).join('\n')}\n}`;
}

/** Adds the CSS-variable blocks for built-in themes (once). */
export function installThemeCss() {
  if (document.getElementById('ct-themes')) return;
  const el = document.createElement('style');
  el.id = 'ct-themes';
  el.textContent = THEMES.map(themeCss).join('\n');
  document.head.appendChild(el);
}

function installCustomCss() {
  if (typeof document === 'undefined') return;
  let el = document.getElementById('ct-custom-themes');
  if (!el) {
    el = document.createElement('style');
    el.id = 'ct-custom-themes';
    document.head.appendChild(el);
  }
  el.textContent = custom.map(themeCss).join('\n');
}

const bare = (c: string) => c.replace(/^#/, '');

/** Monaco theme data for a registry entry. */
export function monacoTheme(t: ThemeDef) {
  const s = t.syntax;
  const e = t.editor;
  return {
    base: (t.light ? 'vs' : 'vs-dark') as 'vs' | 'vs-dark',
    inherit: true,
    rules: [
      { token: 'keyword', foreground: bare(s.keyword) },
      { token: 'string', foreground: bare(s.string) },
      { token: 'comment', foreground: bare(s.comment), fontStyle: 'italic' },
      { token: 'number', foreground: bare(s.number) },
      { token: 'type', foreground: bare(s.type) },
      { token: 'identifier', foreground: bare(s.ident) },
      { token: 'delimiter', foreground: bare(s.delimiter) },
    ],
    colors: {
      'editor.background': e.bg, 'editor.foreground': e.fg,
      'editorLineNumber.foreground': e.lineNo, 'editorLineNumber.activeForeground': e.lineNoActive,
      'editor.lineHighlightBackground': e.lineHi, 'editor.selectionBackground': e.selection,
      'editorCursor.foreground': e.cursor, 'editorGhostText.foreground': e.ghost,
      'editorWidget.background': e.widget, 'editorWidget.border': e.widgetBorder,
      'scrollbarSlider.background': e.scroll,
    },
  };
}
