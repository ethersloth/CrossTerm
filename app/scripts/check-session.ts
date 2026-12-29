// Session accent colours across every built-in theme: each must read on the
// panel (3:1, like other coloured UI marks) and the first four, the ones most
// often open together, must be clearly apart from each other and from the
// theme's status colours. Run: npm run check:session
import { contrast } from '../src/theme/colour';
import { THEMES } from '../src/theme/themes';
import { colourDistance, DISTINCT, resolveColours, sessionPalette, SESSION_SLOTS } from '../src/theme/sessionColors';
import { cwdFromTitle, shellQuote, splitAnswer, sshDropDir } from '../src/util/parse';
import { keyTarget, lowestFree, navKey } from '../src/util/sessionKeys';

let failures = 0;
let worst = Infinity;
for (const t of THEMES) {
  const p = sessionPalette(t.ui);
  const panel = t.ui['--panel'];
  if (p.length !== SESSION_SLOTS) { failures++; console.log(`  FAIL ${t.id}: ${p.length} colours`); }
  p.forEach((c, i) => {
    const r = contrast(c, panel);
    if (r < 3) { failures++; console.log(`  FAIL ${t.id}: slot ${i} ${c} on ${panel} = ${r.toFixed(2)}`); }
  });
  for (let i = 0; i < 4; i++)
    for (let j = i + 1; j < 4; j++) {
      const d = colourDistance(p[i], p[j]);
      worst = Math.min(worst, d);
      if (d < 120) { failures++; console.log(`  FAIL ${t.id}: slots ${i}/${j} too close (${p[i]} ${p[j]}, ${d.toFixed(0)})`); }
    }
}
console.log(`${THEMES.length} themes, closest pair among the first four slots: ${worst.toFixed(0)}`);

// Overlapping colours: four connections, two set to the same red, one to a
// near-identical red, and one taking a theme slot that matches it. All four
// must come out clearly different on every theme; the first keeps its colour.
let worstMix = Infinity;
for (const t of THEMES) {
  const p = sessionPalette(t.ui);
  const own: Record<string, string> = { a: '#e05050', b: '#e05050', c: '#e25552', d: '' };
  const slots: Record<string, number> = { a: 0, b: 0, c: 0, d: 0 };
  const r = resolveColours(['a', 'b', 'c', 'd'], (k) => own[k], p, (k) => slots[k]);
  const cs = [...r.values()];
  if (r.get('a') !== '#e05050') { failures++; console.log(`  FAIL ${t.id}: first connection lost its own colour`); }
  for (let i = 0; i < cs.length; i++)
    for (let j = i + 1; j < cs.length; j++) {
      const d = colourDistance(cs[i], cs[j]);
      worstMix = Math.min(worstMix, d);
      if (d < DISTINCT * 0.75) { failures++; console.log(`  FAIL ${t.id}: overlapping colours ${cs[i]} ${cs[j]} (${d.toFixed(0)})`); }
    }
  // Distinct own colours are kept as they are.
  const keep = resolveColours(['x', 'y'], (k) => (k === 'x' ? '#e05050' : '#3070e0'), p, () => 0);
  if (keep.get('x') !== '#e05050' || keep.get('y') !== '#3070e0') { failures++; console.log(`  FAIL ${t.id}: distinct profile colours were changed`); }
}
console.log(`overlapping profile colours: closest pair after resolving ${worstMix.toFixed(0)}`);

// Shell-reported folders and answer blocks.
const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) { failures++; console.log(`  FAIL ${what}: ${JSON.stringify(a)} ≠ ${JSON.stringify(b)}`); }
};
eq(cwdFromTitle('greg@plc-b: ~/app'), '~/app', 'title with ~');
eq(cwdFromTitle('root@ram-9931:/etc/config'), '/etc/config', 'title with /');
eq(cwdFromTitle('vim notes.txt'), null, 'non-shell title');
eq(cwdFromTitle('htop'), null, 'program title');
const parts = splitAnswer('Do this:\n```sh\nls -la\n```\nthen\n```file\na=1\n```');
eq(parts.map((x) => x.lang ?? 'text'), ['text', 'sh', 'text', 'file'], 'answer block kinds');
eq(parts[3].code, 'a=1', 'file block body');
eq(splitAnswer('```selection\nx\n').at(-1), { code: 'x', lang: 'selection' }, 'unterminated block while streaming');
eq(splitAnswer('no code'), [{ text: 'no code' }], 'plain answer');
// Where files dropped on an SSH terminal go (relative = from the login folder).
eq(sshDropDir('~/Desktop/workspace'), { dir: 'Desktop/workspace', display: '~/Desktop/workspace' }, 'drop into ~/dir');
eq(sshDropDir('~'), { dir: '.', display: '~' }, 'drop into ~');
eq(sshDropDir('~/'), { dir: '.', display: '~' }, 'drop into ~/');
eq(sshDropDir('/etc/config/'), { dir: '/etc/config/', display: '/etc/config/' }, 'drop into absolute dir');
eq(sshDropDir(undefined).dir, '.', 'no reported folder → home');
eq(sshDropDir('~bob/x').dir, '.', '~user → home, not a literal ~bob folder');
eq(shellQuote('/home/g/a.txt'), '/home/g/a.txt', 'plain path unquoted');
eq(shellQuote("/tmp/it's here"), "'/tmp/it'\\''s here'", 'quote and apostrophe');
eq(shellQuote('/tmp/$(rm -rf ~)'), "'/tmp/$(rm -rf ~)'", 'no expansion in dropped names');
// File browser views are per session; remote calls go to the connection.
const uuid = '3f2c9a1e-7b44-4c1d-9e0a-2b6f8d5c1a90';
eq(navKey(uuid, 'smq1x2y3'), `${uuid}|smq1x2y3`, 'view key with session');
eq(navKey(uuid, null), uuid, 'view key without session');
eq(keyTarget(navKey(uuid, 'smq1x2y3')), uuid, 'profile target from view key');
eq(keyTarget(navKey('alias:gw-demos', 'sa9')), 'alias:gw-demos', 'alias target from view key');
eq(keyTarget('alias:gw-demos'), 'alias:gw-demos', 'target key unchanged');
// Session numbers: the lowest free one; #1 stays #1 when #2 closes.
eq(lowestFree([]), 1, 'first session is #1');
eq(lowestFree([1, 2, 3]), 4, 'next after three');
eq(lowestFree([1, 3]), 2, 'a closed #2 is reused');
eq(lowestFree([undefined, 2]), 1, 'sessions from before numbering');
if (failures) {
  console.log(`${failures} problem(s)`);
  process.exit(1);
}
console.log('session colours OK');
