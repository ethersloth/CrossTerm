// Custom themes: the versioned file format, validation with safe fallback,
// and conversion for import, export and storage. Only allow-listed keys are
// ever copied out of a file, each checked as a colour or a bounded number,
// so a theme file cannot inject CSS or change anything but colours.

import { isColour } from './colour';
import { ANSI_NAMES, THEMES, UI_KEYS, themeById, type CrtLevels, type EditorColours, type Syntax, type ThemeDef } from './themes';

export const FORMAT = 'crossterm-theme';
export const VERSION = 1;
export const MAX_FILE_BYTES = 256 * 1024;

const TERM_KEYS = ['background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground', ...ANSI_NAMES];
const SYNTAX_KEYS: (keyof Syntax)[] = ['keyword', 'string', 'comment', 'number', 'type', 'ident', 'delimiter'];
const EDITOR_KEYS: (keyof EditorColours)[] = ['bg', 'fg', 'lineNo', 'lineNoActive', 'lineHi', 'selection', 'cursor', 'ghost', 'widget', 'widgetBorder', 'scroll'];
const CRT_KEYS: (keyof CrtLevels)[] = ['scanlines', 'glow', 'curvature', 'vignette', 'noise'];

export interface Validation {
  theme: ThemeDef | null;
  warnings: string[];
  error?: string;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, max) : '');

function colours<K extends string>(src: unknown, keys: readonly K[], base: Record<K, string>, where: string, warnings: string[]) {
  const out = { ...base };
  if (src === undefined) return out;
  if (!isObj(src)) {
    warnings.push(`${where}: not an object, using the base theme`);
    return out;
  }
  for (const k of Object.keys(src)) {
    if (!(keys as readonly string[]).includes(k)) {
      if (!(where === 'ui' && k === '--radius')) warnings.push(`${where}: unknown key ${JSON.stringify(k).slice(0, 40)} ignored`);
      continue;
    }
    const v = src[k];
    if (isColour(v)) out[k as K] = v;
    else warnings.push(`${where}.${k}: not a colour, using the base theme`);
  }
  return out;
}

/**
 * Checks a parsed theme file and returns a complete theme. Missing values come
 * from `basedOn` (or Vaporwave); invalid values are replaced and reported.
 */
export function validateTheme(input: unknown, id: string): Validation {
  const warnings: string[] = [];
  if (!isObj(input)) return { theme: null, warnings, error: 'Not a CrossTerm theme file.' };
  if (input.format !== FORMAT) return { theme: null, warnings, error: 'Not a CrossTerm theme file (missing "format": "crossterm-theme").' };
  if (typeof input.version !== 'number' || input.version < 1) return { theme: null, warnings, error: 'Theme file has no valid version.' };
  if (input.version > VERSION) return { theme: null, warnings, error: `Theme file version ${input.version} needs a newer CrossTerm.` };
  const t = input.theme;
  if (!isObj(t)) return { theme: null, warnings, error: 'Theme file has no "theme" object.' };

  const baseId = typeof t.basedOn === 'string' ? t.basedOn : '';
  const base = baseId && themeById(baseId).id === baseId ? themeById(baseId) : THEMES[0];
  if (baseId && base.id !== baseId) warnings.push(`basedOn "${clean(baseId, 40)}" is unknown, using ${base.name}`);

  const ui = colours(t.ui, UI_KEYS, Object.fromEntries(UI_KEYS.map((k) => [k, base.ui[k]])) as Record<(typeof UI_KEYS)[number], string>, 'ui', warnings) as Record<string, string>;
  const radius = isObj(t.ui) && own(t.ui, '--radius') ? t.ui['--radius'] : base.ui['--radius'];
  if (typeof radius === 'string' && /^\d{1,2}px$/.test(radius)) ui['--radius'] = radius;
  else if (radius !== undefined) warnings.push('ui.--radius: expected e.g. "3px"');

  const crtBase = base.crt;
  const crt = { ...crtBase };
  if (t.crt !== undefined) {
    if (!isObj(t.crt)) warnings.push('crt: not an object');
    else
      for (const k of CRT_KEYS) {
        if (!own(t.crt, k)) continue;
        const v = t.crt[k];
        if (typeof v === 'number' && isFinite(v)) crt[k] = Math.min(1, Math.max(0, v));
        else warnings.push(`crt.${k}: expected a number from 0 to 1`);
      }
  }

  const theme: ThemeDef = {
    id,
    name: clean(t.name, 60) || 'Custom theme',
    description: clean(t.description, 200),
    category: 'custom',
    light: typeof t.light === 'boolean' ? t.light : base.light,
    ui,
    term: colours(t.terminal, TERM_KEYS, Object.fromEntries(TERM_KEYS.map((k) => [k, base.term[k]])), 'terminal', warnings),
    syntax: colours(t.syntax, SYNTAX_KEYS, base.syntax, 'syntax', warnings),
    editor: colours(t.editor, EDITOR_KEYS, base.editor, 'editor', warnings),
    crt,
    basedOn: base.category === 'custom' ? base.basedOn : base.id,
  };
  return { theme, warnings };
}

/** The portable form written by Export and accepted by Import. */
export function toFile(t: ThemeDef) {
  return {
    format: FORMAT,
    version: VERSION,
    theme: {
      name: t.name,
      description: t.description,
      light: t.light,
      basedOn: t.basedOn ?? (t.category === 'custom' ? undefined : t.id),
      ui: t.ui,
      terminal: t.term,
      syntax: t.syntax,
      editor: t.editor,
      crt: t.crt,
    },
  };
}

export function exportJson(t: ThemeDef) {
  return JSON.stringify(toFile(t), null, 2) + '\n';
}

/** Parses an imported file's text. Never throws. */
export function importJson(text: string, id: string): Validation {
  if (text.length > MAX_FILE_BYTES) return { theme: null, warnings: [], error: 'Theme file is larger than 256 KB.' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { theme: null, warnings: [], error: `Not valid JSON: ${(e as Error).message}` };
  }
  return validateTheme(parsed, id);
}

export const CUSTOM_ID = /^custom-[a-z0-9-]{1,48}$/;

/** A fresh custom id from a name, unique among `taken`. */
export function newCustomId(name: string, taken: string[]) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'theme';
  let id = `custom-${slug}`;
  for (let i = 2; taken.includes(id); i++) id = `custom-${slug}-${i}`;
  return id;
}

/** A copy of any theme as an editable custom theme. */
export function duplicate(t: ThemeDef, taken: string[], name = `${t.name} copy`): ThemeDef {
  return {
    ...structuredClone(t),
    id: newCustomId(name, taken),
    name: name.slice(0, 60),
    category: 'custom',
    credit: undefined,
    basedOn: t.category === 'custom' ? t.basedOn : t.id,
  };
}

/** Storage file (<config dir>/themes.json): every custom theme in file form, with its id. */
export function toStore(list: ThemeDef[]) {
  return JSON.stringify({ format: 'crossterm-themes', version: VERSION, themes: list.map((t) => ({ id: t.id, ...toFile(t) })) }, null, 2);
}

export function fromStore(text: string): { themes: ThemeDef[]; problems: string[] } {
  const problems: string[] = [];
  if (!text.trim()) return { themes: [], problems };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { themes: [], problems: ['themes.json is not valid JSON; custom themes were not loaded'] };
  }
  if (!isObj(parsed) || !Array.isArray(parsed.themes)) return { themes: [], problems: ['themes.json has an unexpected shape'] };
  const themes: ThemeDef[] = [];
  for (const entry of parsed.themes.slice(0, 200)) {
    if (!isObj(entry) || typeof entry.id !== 'string' || !CUSTOM_ID.test(entry.id) || themes.some((t) => t.id === entry.id)) {
      problems.push('skipped a custom theme with a missing or duplicate id');
      continue;
    }
    const v = validateTheme(entry, entry.id);
    if (v.theme) themes.push(v.theme);
    else problems.push(`${entry.id}: ${v.error}`);
  }
  return { themes, problems };
}
