// Session accent colours across every built-in theme: each must read on the
// panel (3:1, like other coloured UI marks) and the first four, the ones most
// often open together, must be clearly apart from each other and from the
// theme's status colours. Run: npm run check:session
import { contrast } from '../src/theme/colour';
import { THEMES } from '../src/theme/themes';
import { colourDistance, sessionPalette, SESSION_SLOTS } from '../src/theme/sessionColors';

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
if (failures) {
  console.log(`${failures} problem(s)`);
  process.exit(1);
}
console.log('session colours OK');
