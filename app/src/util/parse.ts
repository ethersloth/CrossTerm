// Small parsers with no UI dependencies (tested by scripts/check-session.ts).

/** `user@host: ~/dir` or `user@host:/etc` (a shell's window title) → the directory part; null otherwise. */
export function cwdFromTitle(t: string): string | null {
  const m = /^[\w.-]+@[\w.-]+:\s?([~/][^\n]*)$/.exec(t.trim());
  return m ? m[1].trim() : null;
}

/** Splits an answer into text and fenced blocks, keeping each block's info word (```file, ```sh…). */
export function splitAnswer(text: string): { text?: string; code?: string; lang?: string }[] {
  const out: { text?: string; code?: string; lang?: string }[] = [];
  const re = /```([\w-]*)[^\n]*\n?([\s\S]*?)(```|$)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > last) out.push({ text: text.slice(last, m.index) });
    out.push({ code: m[2].replace(/\n$/, ''), lang: m[1].toLowerCase() });
    last = m.index! + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}
