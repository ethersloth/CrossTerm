// Session identity across the workspace: which connection a terminal, a
// remote document or the remote file browser belongs to, its accent colour,
// and Follow Active Session (selecting one of them selects the others).
//
// Two identities are kept apart on purpose:
//   - the connection *target* (profile id or `alias:<host>`): persistent; it is
//     what remote documents and the file browser remember;
//   - the session *sid*: one live SSH transport, gone when it closes.
// Following only ever happens in response to a click, never from an effect, so
// panels cannot set each other off in a loop.
import { backend, type RemoteOp } from './backend';
import { errText, getState, notify, openSession, setState, subscribe, type OpenFile, type RemoteNav, type Session, type State, type UploadJob } from './store';
import { focusTerminal, reconnect } from './term/manager';
import { themeById } from './theme/themes';
import { resolveColours, sessionPalette, SESSION_SLOTS } from './theme/sessionColors';

// ---------- keys ----------

/** The connection-list key (selectedConn) for a persistent target. */
export const connKeyForTarget = (target: string) => (target.startsWith('alias:') ? target : `profile:${target}`);

/** The connection-list key of a session, if it came from the list. */
export function connKeyForSession(s: Session): string | null {
  if (s.open === 'profile') return `profile:${s.target}`;
  if (s.open === 'alias') return `alias:${s.target}`;
  if (s.open === 'local') return 'local';
  return null;
}

/** The colour key of a session: its persistent connection, or nothing for local shells. */
export function colourKeyForSession(s: Session): string | null {
  if (s.remote) return s.remote;
  if (s.profileId) return s.profileId;
  return null;
}

/** Name of a connection target: the profile name or the ssh alias. */
export function targetLabel(st: State, target: string) {
  if (target.startsWith('alias:')) return target.slice(6);
  return st.profiles.find((p) => p.id === target)?.name ?? target;
}

/** user@host[:port] for a target, as configured. */
export function targetHost(st: State, target: string) {
  if (target.startsWith('alias:')) {
    const h = st.inventory?.ssh.find((x) => x.alias === target.slice(6));
    return h ? `${h.user ? h.user + '@' : ''}${h.hostName || h.alias}` : target.slice(6);
  }
  const p = st.profiles.find((x) => x.id === target);
  if (!p) return '';
  return `${p.ssh.user ? p.ssh.user + '@' : ''}${p.ssh.host}${p.ssh.port && p.ssh.port !== 22 ? ':' + p.ssh.port : ''}`;
}

/** Sessions for a target, the connected one first. */
export function sessionsFor(st: State, target: string) {
  return st.sessions.filter((s) => s.remote === target).sort((a, b) => Number(b.state === 'connected') - Number(a.state === 'connected'));
}

export type LinkState = 'connected' | 'connecting' | 'disconnected';
export function linkState(st: State, target: string): LinkState {
  const list = sessionsFor(st, target);
  if (list.some((s) => s.state === 'connected')) return 'connected';
  if (list.some((s) => s.state === 'connecting')) return 'connecting';
  return 'disconnected';
}

/** The live session for a target, preferring `prefer` (a document's originating session). */
export function liveSessionFor(st: State, target: string, prefer?: string) {
  const list = sessionsFor(st, target).filter((s) => s.state === 'connected');
  return list.find((s) => s.sid === prefer) ?? list[0] ?? null;
}

// ---------- colours ----------

const SLOTS_KEY = 'ct2.sessionSlots';
const savedSlots: Record<string, number> = (() => {
  try {
    return JSON.parse(localStorage.getItem(SLOTS_KEY) || '{}') ?? {};
  } catch {
    return {};
  }
})();
/** Slot → key that used it in this run. */
const claimed = new Map<number, string>();

function liveKeys(st: State) {
  const k = new Set<string>();
  for (const s of st.sessions) {
    const c = colourKeyForSession(s);
    if (c) k.add(c);
  }
  for (const f of st.files) if (f.remote) k.add(f.remote.target);
  return k;
}

/**
 * A connection keeps its slot between runs; if another open connection holds
 * it right now, it moves to a free one so the two can be told apart.
 */
function slotFor(st: State, key: string) {
  const live = liveKeys(st);
  let slot = savedSlots[key];
  const holder = slot === undefined ? undefined : claimed.get(slot);
  if (slot === undefined || (holder && holder !== key && live.has(holder))) {
    const taken = new Set([...claimed].filter(([, k]) => k !== key && live.has(k)).map(([n]) => n));
    let free = 0;
    while (free < SESSION_SLOTS && taken.has(free)) free++;
    slot = free < SESSION_SLOTS ? free : [...key].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % SESSION_SLOTS;
    savedSlots[key] = slot;
    try {
      localStorage.setItem(SLOTS_KEY, JSON.stringify(savedSlots));
    } catch {
      /* private mode */
    }
  }
  claimed.set(slot, key);
  return slot;
}

function paletteOf(st: State) {
  return sessionPalette(themeById(st.theme).ui);
}

let cacheSig = '';
let cache = new Map<string, string>();
/** Accent colour of a connection, distinct among the open ones (see resolveColours). */
export function connColour(st: State, key: string | null | undefined): string {
  if (!key) return '';
  const own = (k: string) => st.profiles.find((p) => p.id === k)?.color ?? '';
  const live = [...liveKeys(st)];
  const sig = `${st.theme}|${live.join(',')}|${live.map(own).join(',')}`;
  if (sig !== cacheSig) {
    const palette = paletteOf(st);
    cache = resolveColours(live, own, palette, (k) => slotFor(st, k));
    cacheSig = sig;
  }
  return cache.get(key) ?? (own(key) || paletteOf(st)[slotFor(st, key)]);
}

/** Inline style carrying a connection's colour as --sess. */
export const sessStyle = (c: string) => (c ? ({ '--sess': c } as React.CSSProperties) : undefined);

// ---------- follow active session ----------

let keepFocusUntil = 0;
/**
 * False just after an editor tab or the connection list switched the terminal:
 * the newly shown terminal must not take the keyboard from where the user is typing.
 */
export const terminalMayFocus = () => Date.now() > keepFocusUntil;
const quietSwitch = () => {
  keepFocusUntil = Date.now() + 800;
};

/** Activates a terminal tab (and, when following, its connection and remote files). */
export function selectSession(sid: string) {
  const st = getState();
  const s = st.sessions.find((x) => x.sid === sid);
  if (!s) return;
  const patch: Partial<State> = { activeSid: sid };
  if (st.followSession) {
    const k = connKeyForSession(s);
    if (k) patch.selectedConn = k;
    if (s.remote) patch.remoteTarget = s.remote;
  }
  if (Object.entries(patch).every(([k, v]) => st[k as keyof State] === v)) return;
  setState(patch);
  if (patch.remoteTarget && !st.remoteNav[patch.remoteTarget] && s.state === 'connected') void loadRemote(patch.remoteTarget, '');
}

/** Activates an editor tab; a remote one brings its connection, terminal and folder along when following. */
export function selectFile(key: string) {
  const st = getState();
  const f = st.files.find((x) => x.key === key);
  if (!f) return;
  const patch: Partial<State> = { activeFile: key };
  if (st.followSession && f.remote) {
    const t = f.remote.target;
    patch.selectedConn = connKeyForTarget(t);
    patch.remoteTarget = t;
    const live = liveSessionFor(st, t, f.remote.sid);
    if (live && live.sid !== st.activeSid) {
      patch.activeSid = live.sid;
      quietSwitch();
    }
  }
  setState(patch);
  if (st.followSession && f.remote) revealInRemote(f, false);
  if (f.remote) void checkRemoteFile(f.key);
}

/** Selects a connection in the list; when following, shows its terminal and files. */
export function selectConnection(connKey: string) {
  const st = getState();
  const patch: Partial<State> = { selectedConn: connKey };
  if (st.followSession) {
    const live = st.sessions.find((s) => connKeyForSession(s) === connKey && s.state === 'connected');
    if (live) {
      if (live.sid !== st.activeSid) quietSwitch();
      patch.activeSid = live.sid;
      if (live.remote) patch.remoteTarget = live.remote;
    } else if (connKey.startsWith('alias:')) patch.remoteTarget = connKey;
    else if (connKey.startsWith('profile:') && st.profiles.find((p) => p.id === connKey.slice(8))?.kind === 'ssh') patch.remoteTarget = connKey.slice(8);
  }
  setState(patch);
}

// ---------- remote file browser ----------

const emptyNav: RemoteNav = { dir: '', listing: null, loading: false, error: null, refreshedAt: null, selected: null };

function patchNav(target: string, p: Partial<RemoteNav>) {
  setState((s) => ({ remoteNav: { ...s.remoteNav, [target]: { ...(s.remoteNav[target] ?? emptyNav), ...p } } }));
}

const inflight = new Map<string, { dir: string; token: number; done: Promise<void> }>();
let tokens = 0;

/**
 * Lists `dir` (default: the folder already shown) for one connection. A second
 * request for the same folder joins the one in flight; a newer request for
 * another folder wins over an older one. Results are stored under the target
 * that asked, so a slow reply can never land in another connection's view.
 */
export function loadRemote(target: string, dir?: string, select?: string | null): Promise<void> {
  const nav = getState().remoteNav[target] ?? emptyNav;
  const want = dir ?? nav.dir;
  const running = inflight.get(target);
  if (running && running.dir === want) return running.done;
  const token = ++tokens;
  patchNav(target, { loading: true, ...(select !== undefined ? { selected: select } : {}) });
  const done = backend
    .remoteList(target, want)
    .then((l) => {
      if (inflight.get(target)?.token !== token) return;
      const keep = getState().remoteNav[target]?.selected ?? null;
      patchNav(target, {
        dir: l.dir,
        listing: l,
        loading: false,
        error: null,
        refreshedAt: Date.now(),
        selected: keep && l.entries.some((e) => e.path === keep) ? keep : null,
      });
    })
    .catch((e) => {
      if (inflight.get(target)?.token !== token) return;
      patchNav(target, { loading: false, error: errText(e) });
    })
    .finally(() => {
      if (inflight.get(target)?.token === token) inflight.delete(target);
    });
  inflight.set(target, { dir: want, token, done });
  return done;
}

export const selectRemoteEntry = (target: string, path: string | null) => patchNav(target, { selected: path });

const parentOf = (p: string) => (p.replace(/\/[^/]*$/, '') || '/');

/** A file operation on one connection, then a refresh of the folder it touched. */
export async function remoteOp(target: string, op: RemoteOp, path: string, to?: string) {
  const label = targetLabel(getState(), target);
  try {
    await backend.remoteOp(target, op, path, to);
  } catch (e) {
    notify(`${label}: ${errText(e)}`);
    return false;
  }
  const nav = getState().remoteNav[target];
  const touched = [parentOf(path), to ? parentOf(to) : null];
  if (nav && touched.includes(nav.dir)) await loadRemote(target, nav.dir, op === 'delete' ? null : (to ?? path));
  if (op === 'rename' || op === 'delete') markMoved(target, path, op === 'rename' ? to! : null);
  return true;
}

let uploadListening = false;
function updateJob(job: string, f: (j: UploadJob) => Partial<UploadJob>) {
  setState((s) => ({ uploads: s.uploads.map((j) => (j.job === job ? { ...j, ...f(j) } : j)) }));
}
function listenUploads() {
  if (uploadListening) return;
  uploadListening = true;
  void backend.onUpload((e) => {
    const now = Date.now();
    updateJob(e.job, (j) => {
      // A new file started: the previous one's bytes count as finished.
      const before = e.index > j.index ? j.before + j.total : j.before;
      const b = before + (e.state === 'skipped' ? 0 : e.done);
      const samples = [...j.samples, { t: now, b }].filter((x) => now - x.t <= 8000);
      return {
        index: e.index, file: e.file, count: e.count, before,
        done: e.state === 'skipped' ? 0 : e.done, total: e.state === 'skipped' ? 0 : e.total,
        phase: e.state === 'finishing' ? 'finishing' : 'sending', samples,
      };
    });
  });
}

/** Removes a finished upload's bar. */
export function dismissUpload(job: string) {
  setState((s) => ({ uploads: s.uploads.filter((j) => j.job !== job) }));
}

export function cancelUpload(job: string) {
  backend.uploadCancel(job).catch((e) => notify(errText(e)));
}

/**
 * Uploads files with a progress bar for the connection. `display` is the
 * folder as the user knows it (e.g. ~/Desktop/workspace) when `dir` differs.
 */
export async function remoteUpload(target: string, dir: string, files: string[], display = dir) {
  listenUploads();
  const label = targetLabel(getState(), target);
  const job = `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const first = files[0]?.split(/[\\/]/).pop() ?? '';
  setState((s) => ({
    uploads: [...s.uploads, { job, target, label, display, count: files.length, index: 1, file: first, done: 0, total: 0, phase: 'sending', samples: [], before: 0 }],
  }));
  try {
    const done = await backend.remoteUpload(job, target, dir, files);
    updateJob(job, (j) => ({ phase: 'done', done: j.total, detail: `Uploaded ${done.length} file(s) to ${label}:${display}` }));
    window.setTimeout(() => dismissUpload(job), 5000);
  } catch (e) {
    updateJob(job, () => ({ phase: 'failed', detail: errText(e) }));
    notify(`${label}: ${errText(e)}`);
  }
  if (getState().remoteNav[target]?.dir === dir) await loadRemote(target, dir);
}

/** An open document whose file was renamed or deleted from the browser. */
function markMoved(target: string, from: string, to: string | null) {
  if (to) window.dispatchEvent(new CustomEvent('ct-file-moved', { detail: { from: `${target}::${from}`, to: `${target}::${to}` } }));
  setState((s) => ({
    files: s.files.map((f) =>
      f.remote?.target === target && f.path === from
        ? to
          ? { ...f, path: to, key: `${target}::${to}` }
          : { ...f, changedOnDevice: true }
        : f,
    ),
    activeFile: to && s.activeFile === `${target}::${from}` ? `${target}::${to}` : s.activeFile,
  }));
}

/** Shows a remote document's folder in the browser, with the file selected. */
export function revealInRemote(f: OpenFile, switchTab = true) {
  if (!f.remote) return;
  const t = f.remote.target;
  const dir = parentOf(f.path);
  setState({ remoteTarget: t, ...(switchTab ? { leftTab: 'remote' as const } : {}) });
  const nav = getState().remoteNav[t];
  if (linkState(getState(), t) !== 'connected') {
    if (switchTab) notify(`${f.remote.label} is disconnected. Reconnect to browse its files.`, 'info');
    return;
  }
  if (nav?.dir === dir && nav.listing) selectRemoteEntry(t, f.path);
  else void loadRemote(t, dir, f.path);
}

/** Reconnects a target: its closed session in place, or a new one. */
export function reconnectTarget(target: string) {
  const st = getState();
  const list = sessionsFor(st, target);
  if (list.some((s) => s.state === 'connected' || s.state === 'connecting')) return;
  if (list[0]) {
    reconnect(list[0].sid);
    selectSession(list[0].sid);
  } else if (target.startsWith('alias:')) openSession('alias', target.slice(6));
  else openSession('profile', target);
}

/** Brings up the terminal of a document's connection. */
export function focusTerminalFor(target: string, prefer?: string) {
  const live = liveSessionFor(getState(), target, prefer);
  if (!live) {
    notify(`${targetLabel(getState(), target)} has no open terminal. Use Reconnect to open one.`, 'info');
    return;
  }
  setState({ workspace: getState().workspace === 'serial' ? 'developer' : getState().workspace });
  selectSession(live.sid);
  requestAnimationFrame(() => focusTerminal(live.sid));
}

// ---------- remote document checks ----------

const lastCheck = new Map<string, number>();

/**
 * Asks the device whether a document's file changed and whether the same
 * machine still answers. Quiet when disconnected; at most every 10 s per file.
 */
export async function checkRemoteFile(key: string, force = false) {
  const f = getState().files.find((x) => x.key === key);
  if (!f?.remote || linkState(getState(), f.remote.target) !== 'connected') return;
  const now = Date.now();
  if (!force && now - (lastCheck.get(key) ?? 0) < 10_000) return;
  lastCheck.set(key, now);
  try {
    const r = await backend.remoteStat(f.remote.target, f.path);
    setState((s) => ({
      files: s.files.map((x) => {
        if (x.key !== key || !x.remote) return x;
        const wrong = x.remote.identity && r.identity !== x.remote.identity ? r.identity : undefined;
        const changed = !r.exists || Math.round(r.mtimeMs / 1000) !== Math.round(x.mtimeMs / 1000);
        return { ...x, wrongDevice: wrong, changedOnDevice: changed || x.changedOnDevice };
      }),
    }));
  } catch {
    /* the browser and save paths report connection problems */
  }
}

// When a connection comes back, check its open documents straight away: the
// reconnect may have reached a different machine.
let wasLive = new Set<string>();
subscribe(() => {
  const st = getState();
  const now = new Set(st.sessions.filter((s) => s.remote && s.state === 'connected').map((s) => s.remote!));
  if (now.size === wasLive.size && [...now].every((t) => wasLive.has(t))) return;
  const back = [...now].filter((t) => !wasLive.has(t));
  wasLive = now;
  for (const t of back) for (const f of st.files) if (f.remote?.target === t) void checkRemoteFile(f.key, true);
});
