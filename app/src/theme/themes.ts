// Theme registry: one entry per theme drives the UI tokens (CSS variables),
// the xterm palette and the Monaco syntax colours. Vaporwave and Phosphor keep
// their hand-tuned UI tokens in theme.css; every other theme's tokens are
// injected from here.

export type ThemeId = 'vapor' | 'phosphor' | 'amber' | 'midnight' | 'ember' | 'slate' | 'daylight';

interface Syntax {
  keyword: string;
  string: string;
  comment: string;
  number: string;
  type: string;
  ident: string;
  delimiter: string;
}

export interface ThemeDef {
  id: ThemeId;
  name: string;
  light?: boolean;
  /** CSS variables; omitted for themes defined in theme.css. */
  ui?: Record<string, string>;
  term: Record<string, string>;
  syntax: Syntax;
  /** Editor chrome colours. */
  editor: { bg: string; fg: string; lineNo: string; lineNoActive: string; lineHi: string; selection: string; cursor: string; ghost: string; widget: string; widgetBorder: string; scroll: string };
}

const ansi = (a: string[]) => {
  const n = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  const o: Record<string, string> = {};
  n.forEach((k, i) => {
    o[k] = a[i];
    o[`bright${k[0].toUpperCase()}${k.slice(1)}`] = a[i + 8];
  });
  return o;
};

export const THEMES: ThemeDef[] = [
  {
    id: 'vapor',
    name: 'Vaporwave',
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

export const themeById = (id: string): ThemeDef => THEMES.find((t) => t.id === id) ?? THEMES[0];
export const isThemeId = (id: unknown): id is ThemeId => typeof id === 'string' && THEMES.some((t) => t.id === id);

/** Adds the CSS-variable blocks for registry-defined themes (once). */
export function installThemeCss() {
  if (document.getElementById('ct-themes')) return;
  const css = THEMES.filter((t) => t.ui)
    .map((t) => `.theme-${t.id} {\n  color-scheme: ${t.light ? 'light' : 'dark'};\n${Object.entries(t.ui!).map(([k, v]) => `  ${k}: ${v};`).join('\n')}\n}`)
    .join('\n');
  const el = document.createElement('style');
  el.id = 'ct-themes';
  el.textContent = css;
  document.head.appendChild(el);
}

/** Monaco theme data for a registry entry. */
export function monacoTheme(t: ThemeDef) {
  const s = t.syntax;
  const e = t.editor;
  return {
    base: (t.light ? 'vs' : 'vs-dark') as 'vs' | 'vs-dark',
    inherit: true,
    rules: [
      { token: 'keyword', foreground: s.keyword },
      { token: 'string', foreground: s.string },
      { token: 'comment', foreground: s.comment, fontStyle: 'italic' },
      { token: 'number', foreground: s.number },
      { token: 'type', foreground: s.type },
      { token: 'identifier', foreground: s.ident },
      { token: 'delimiter', foreground: s.delimiter },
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
