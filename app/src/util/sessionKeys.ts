// Pure helpers for session identity (kept free of app state so scripts/check-session.ts can test them).

/** Key of one file browser view: a connection, and the session whose folder it keeps. */
export const navKey = (target: string, sid?: string | null) => (sid ? `${target}|${sid}` : target);

/** The connection of a view key (session ids look like `s<base36>`; targets never end in `|s…`). */
export const keyTarget = (key: string) => key.replace(/\|s[0-9a-z]+$/, '');

/** The lowest session number (1, 2, ...) not in use: #2 closes, the next new one is #2 again. */
export function lowestFree(used: Iterable<number | undefined>) {
  const set = new Set(used);
  let n = 1;
  while (set.has(n)) n++;
  return n;
}
