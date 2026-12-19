// Contrast and completeness check for every built-in theme (WCAG ratios).
// Run: npm run check:themes
import { contrast, isColour } from '../src/theme/colour';
import { ANSI_NAMES, THEMES, UI_KEYS } from '../src/theme/themes';
import { validateTheme } from '../src/theme/custom';

let failures = 0;
const fail = (t: string, msg: string) => {
  failures++;
  console.log(`  FAIL ${t}: ${msg}`);
};

// Minimums. Text: 7 (AAA) for body ink, 4.5 (AA) for muted text and terminal
// foreground, 3 for coloured UI text, ANSI colours and syntax (large / non-text
// contrast). Comments may be dimmer (2.4): they are meant to recede, and the
// upstream community palettes put them there. ANSI black (white on light
// themes) is exempt: it is background-like by design.
const checks: [string, (t: (typeof THEMES)[number]) => [string, string], number][] = [
  ['ink on panel', (t) => [t.ui['--ink'], t.ui['--panel']], 7],
  ['ink on bg', (t) => [t.ui['--ink'], t.ui['--bg']], 7],
  ['muted on panel', (t) => [t.ui['--muted'], t.ui['--panel']], 4.5],
  ['accent on panel', (t) => [t.ui['--accent'], t.ui['--panel']], 3],
  ['accent-2 on panel', (t) => [t.ui['--accent-2'], t.ui['--panel']], 3],
  ['select-ink on select-bg', (t) => [t.ui['--select-ink'], t.ui['--select-bg']], 4.5],
  ['good on panel', (t) => [t.ui['--good'], t.ui['--panel']], 3],
  ['warn on panel', (t) => [t.ui['--warn'], t.ui['--panel']], 3],
  ['bad on panel', (t) => [t.ui['--bad'], t.ui['--panel']], 3],
  ['terminal fg', (t) => [t.term.foreground, t.term.background], 7],
  ['editor fg', (t) => [t.editor.fg, t.editor.bg], 7],
  ['ghost text', (t) => [t.editor.ghost, t.editor.bg], 2.4],
];

const report: string[] = [];
for (const t of THEMES) {
  const before = failures;
  for (const k of UI_KEYS) if (!(k in t.ui)) fail(t.id, `missing ${k}`);
  for (const [k, v] of Object.entries(t.ui)) if (k !== '--radius' && !isColour(v)) fail(t.id, `${k} is not a colour: ${v}`);
  for (const k of ANSI_NAMES) if (!isColour(t.term[k])) fail(t.id, `ANSI ${k} missing`);
  for (const [name, pick, min] of checks) {
    const [a, b] = pick(t);
    const r = contrast(a, b);
    if (r < min) fail(t.id, `${name} ${r.toFixed(2)} < ${min}`);
  }
  // Legacy themes were tuned by eye before this check existed, and credited
  // community palettes keep their upstream values: both are reported as notes.
  // Every other theme must pass.
  const strict = t.category !== 'original' && !t.credit;
  // Dark themes: black is background-like; light themes: white is.
  const exempt = t.light ? /white/i : /black/i;
  for (const k of ANSI_NAMES.filter((k) => !exempt.test(k))) {
    const r = contrast(t.term[k], t.term.background);
    if (r < 3) (strict ? fail : warn)(t.id, `ANSI ${k} ${r.toFixed(2)} < 3`);
  }
  for (const [k, v] of Object.entries(t.syntax)) {
    const min = k === 'comment' ? 2.4 : 3;
    const r = contrast(v, t.editor.bg);
    if (r < min) (strict ? fail : warn)(t.id, `syntax ${k} ${r.toFixed(2)} < ${min}`);
  }
  // Warning and error must not look the same.
  const d = (a: string, b: string) => {
    const p = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
    const x = p(a), y = p(b);
    return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
  };
  if (d(t.ui['--warn'], t.ui['--bad']) < 60) fail(t.id, 'warn and bad are too close');
  if (d(t.ui['--good'], t.ui['--bad']) < 60) fail(t.id, 'good and bad are too close');
  // Round trip through the theme file format.
  const v = validateTheme({ format: 'crossterm-theme', version: 1, theme: { ...t, terminal: t.term } }, 'custom-check');
  if (!v.theme || v.warnings.length) fail(t.id, `round trip: ${v.error ?? v.warnings.join('; ')}`);
  report.push(`${failures === before ? 'ok  ' : 'FAIL'} ${t.id.padEnd(11)} ${t.name} (${t.category}${t.light ? ', light' : ''})`);
}
function warn(t: string, msg: string) {
  console.log(`  note ${t}: ${msg}`);
}

// Hostile and broken imports must be refused or repaired, never throw.
const bad: unknown[] = [null, 42, 'x', [], {}, { format: 'crossterm-theme', version: 99 }, { format: 'crossterm-theme', version: 1, theme: { ui: { '--bg': 'url(javascript:alert(1))', '--accent': 'red;}body{display:none' } } }, { format: 'crossterm-theme', version: 1, theme: { name: '<img src=x>', ui: { __proto__: { x: 1 } }, terminal: 5, syntax: 'a' } }];
for (const b of bad) {
  try {
    const r = validateTheme(b, 'custom-bad');
    if (r.theme && Object.values(r.theme.ui).some((v) => /[;{}()]/.test(v) && !/^rgba?\(/.test(v))) fail('import', `unsafe value kept from ${JSON.stringify(b)}`);
  } catch (e) {
    fail('import', `threw on ${JSON.stringify(b)}: ${e}`);
  }
}

console.log(report.join('\n'));
console.log(`${THEMES.length} themes, ${failures} failures`);
process.exit(failures ? 1 : 0);
