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
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { downloadDir, homeDir } from '@tauri-apps/api/path';
import { backend, type DownloadMode, type RemoteOp } from './backend';
import { activeSession, ask, errText, getState, groupKey, notify, openSession, setState, subscribe, type OpenFile, type RemoteNav, type Session, type State, type TransferJob } from './store';
import { closeSession, disconnectSession, focusTerminal, reconnect, refreshCwd, sessionName, tabTitle } from './term/manager';
import { sshDropDir } from './util/parse';
import { keyTarget, navKey } from './util/sessionKeys';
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

/**
 * The file browser's pseudo-target for this computer (a local terminal's
 * folder button). Listing only goes through backend.localList.
 */
export const LOCAL = 'local';

/** Name of a connection target: the profile name or the ssh alias. */
export function targetLabel(st: State, target: string) {
  if (target === LOCAL) return st.info?.hostname ? `This computer (${st.info.hostname})` : 'This computer';
  if (target.startsWith('alias:')) return target.slice(6);
  return st.profiles.find((p) => p.id === target)?.name ?? target;
}

/** user@host[:port] for a target, as configured. */
export function targetHost(st: State, target: string) {
  if (target === LOCAL) return st.info?.hostname ?? '';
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
  if (target === LOCAL) return 'connected';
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

/** When each session was last shown (not state: it changes on every click). */
const lastActive = new Map<string, number>();
export const lastActiveAt = (sid: string) => lastActive.get(sid) ?? 0;

/**
 * Activates a terminal tab (and, when following, its connection and remote
 * files). A file browser pinned to a session stays where it is.
 */
export function selectSession(sid: string) {
  const st = getState();
  const s = st.sessions.find((x) => x.sid === sid);
  if (!s) return;
  lastActive.set(sid, Date.now());
  const patch: Partial<State> = { activeSid: sid };
  if (st.followSession) {
    const k = connKeyForSession(s);
    if (k) patch.selectedConn = k;
    if (s.remote && !st.fsPin) patch.remoteTarget = s.remote;
  }
  if (Object.entries(patch).every(([k, v]) => st[k as keyof State] === v)) return;
  setState(patch);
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
    if (!st.fsPin) patch.remoteTarget = t;
    const live = liveSessionFor(st, t, f.remote.sid);
    if (live && live.sid !== st.activeSid) {
      patch.activeSid = live.sid;
      quietSwitch();
    }
  }
  setState(patch);
  if (st.followSession && !st.fsPin && f.remote) revealInRemote(f, false);
  if (f.remote) void checkRemoteFile(f.key);
}

/** Selects a connection in the list; when following, shows its terminal and files. */
export function selectConnection(connKey: string) {
  const st = getState();
  const patch: Partial<State> = { selectedConn: connKey };
  if (st.followSession) {
    const live = recent(st.sessions.filter((s) => connKeyForSession(s) === connKey && s.state === 'connected'));
    if (live) {
      if (live.sid !== st.activeSid) quietSwitch();
      patch.activeSid = live.sid;
      if (live.remote && !st.fsPin) patch.remoteTarget = live.remote;
    } else if (st.fsPin) {
      /* the pinned browser stays */
    } else if (connKey.startsWith('alias:')) patch.remoteTarget = connKey;
    else if (connKey.startsWith('profile:') && st.profiles.find((p) => p.id === connKey.slice(8))?.kind === 'ssh') patch.remoteTarget = connKey.slice(8);
  }
  setState(patch);
}

// ---------- sessions of one connection ----------

/** The most recently shown of `list` (connected ones first). */
export function recent(list: Session[]) {
  return [...list].sort((a, b) => Number(b.state === 'connected') - Number(a.state === 'connected') || lastActiveAt(b.sid) - lastActiveAt(a.sid) || (b.num ?? 0) - (a.num ?? 0))[0] ?? null;
}

/** Open sessions of the same connection as `s` (itself included). */
export const siblings = (st: State, s: { open: Session['open']; target: string }) => st.sessions.filter((x) => groupKey(x) === groupKey(s));

/**
 * Double-click on a connection: show its most recently used session; a
 * closed one reconnects in place; with none, open one.
 */
export function showConnection(open: 'local' | 'profile' | 'alias', target: string) {
  const list = siblings(getState(), { open, target });
  const live = recent(list.filter((x) => x.state === 'connected' || x.state === 'connecting'));
  if (live) return selectSession(live.sid);
  const last = recent(list);
  if (last && open !== 'local') {
    reconnect(last.sid);
    return selectSession(last.sid);
  }
  return openNewSession(open, target);
}

/** Always a new, independent terminal (its own shell, buffer and number). */
export function openNewSession(open: 'local' | 'profile' | 'alias', target: string) {
  const sid = openSession(open, target);
  if (sid) selectSession(sid);
  return sid;
}

/** A new session of the same connection; nothing of the original (shell, process, input) is copied. */
export function duplicateSession(sid: string) {
  const s = getState().sessions.find((x) => x.sid === sid);
  if (!s || s.open === 'setup') return;
  openNewSession(s.open, s.target);
}

export function renameSession(sid: string, title: string) {
  const t = title.trim().slice(0, 60);
  setState((st) => ({ sessions: st.sessions.map((x) => (x.sid === sid ? { ...x, title: t || undefined } : x)) }));
}

/** Moves a tab one place left (-1) or right (+1). */
export function moveSession(sid: string, by: -1 | 1) {
  setState((st) => {
    const i = st.sessions.findIndex((x) => x.sid === sid);
    const j = i + by;
    if (i < 0 || j < 0 || j >= st.sessions.length) return {};
    const list = [...st.sessions];
    [list[i], list[j]] = [list[j], list[i]];
    return { sessions: list };
  });
}

/** Puts a live session into a Command Center pane (no reconnect). `pane` replaces that pane's assignment. */
export function moveToCommandCenter(sid: string, pane?: number) {
  const st = getState();
  if (st.grid.includes(sid)) {
    setState({ workspace: 'command-center', activeSid: sid });
    return;
  }
  const free = pane ?? st.grid.indexOf(null);
  if (free < 0) return false;
  setState((x) => ({ grid: x.grid.map((g, i) => (i === free ? sid : g)), workspace: 'command-center', activeSid: sid }));
  return true;
}

/** What closing or disconnecting these sessions would leave behind, for the warning. */
function closeWarnings(st: State, sids: string[]) {
  const out: string[] = [];
  const set = new Set(sids);
  const docs = st.files.filter((f) => f.dirty && f.remote?.sid && set.has(f.remote.sid));
  if (docs.length) out.push(`${docs.length === 1 ? docs[0].path.split('/').pop() + ' has' : docs.length + ' documents have'} unsaved changes from ${docs.length === 1 ? 'this session' : 'these sessions'}. ${docs.length === 1 ? 'It stays' : 'They stay'} open; saving will ask for the session to be reconnected or another session of the same device to be chosen.`);
  const running = st.transfers.filter((t) => !['done', 'failed', 'cancelled'].includes(t.phase));
  for (const t of running) {
    const others = st.sessions.some((x) => x.remote === t.target && !set.has(x.sid) && x.state === 'connected');
    if (t.sid && set.has(t.sid)) out.push(`${t.direction === 'down' ? 'Download' : 'Upload'} of ${t.file || 'files'} was started here. It uses ${t.label}'s shared connection${others ? ' and keeps running in the other open session' : ', which stays up until the transfer ends'}.`);
  }
  return out;
}

/** Close (tab goes away) or disconnect (tab stays) with a warning about unsaved documents and transfers. */
export function requestClose(sids: string[], how: 'close' | 'disconnect', always = false) {
  const st = getState();
  const list = st.sessions.filter((x) => sids.includes(x.sid));
  if (!list.length) return;
  const run = () => list.forEach((x) => (how === 'close' ? closeSession(x.sid) : disconnectSession(x.sid)));
  const warn = closeWarnings(st, sids);
  if (!warn.length && !always) return run();
  const names = list.length === 1 ? tabTitle(list[0]) : `${list.length} sessions`;
  ask({
    title: how === 'close' ? 'Close session' : 'Disconnect session',
    text: `${how === 'close' ? 'Close' : 'Disconnect'} ${names}?`,
    detail: warn.join('\n'),
    actions: [
      { label: how === 'close' ? 'Close' : 'Disconnect', kind: 'danger', run },
      { label: 'Cancel', run: () => {} },
    ],
  });
}

/** Disconnects every session of one connection, after asking. */
export function disconnectAll(open: 'profile' | 'alias', target: string) {
  const st = getState();
  const live = siblings(st, { open, target }).filter((x) => x.state === 'connected' || x.state === 'connecting');
  if (!live.length) return;
  const name = targetLabel(st, open === 'alias' ? `alias:${target}` : target);
  const warn = closeWarnings(st, live.map((x) => x.sid));
  ask({
    title: 'Disconnect all sessions',
    text: live.length === 1 ? `Disconnect the open session of ${name}?` : `Disconnect all ${live.length} sessions of ${name}?`,
    detail: ['Their tabs stay, so each can be reconnected. Running commands in them end.', ...warn].join('\n'),
    actions: [
      { label: `Disconnect ${live.length}`, kind: 'danger', run: () => live.forEach((x) => disconnectSession(x.sid)) },
      { label: 'Cancel', run: () => {} },
    ],
  });
}

// ---------- file browser ----------

/**
 * Who the file browser shows. Remote calls always go to `target` (the
 * connection: its sessions share one authenticated SSH connection); `sid`
 * is the session whose folder state is kept (`key`), so two terminals on the
 * same server each remember their own folder.
 */
export interface BrowseCtx {
  target: string;
  sid: string | null;
  key: string;
  local: boolean;
  pinned: boolean;
}

export { navKey, keyTarget };

/** Connections the browser can show: SSH sessions (open or closed) and remote documents. */
export function browseTargets(st: State) {
  const t = new Set<string>();
  st.sessions.forEach((x) => x.kind === 'ssh' && x.remote && t.add(x.remote));
  st.files.forEach((f) => f.remote && t.add(f.remote.target));
  return [...t];
}

export function browseContext(st: State): BrowseCtx | null {
  const pin = st.fsPin ? st.sessions.find((x) => x.sid === st.fsPin) : undefined;
  if (pin?.kind === 'local') return { target: LOCAL, sid: pin.sid, key: navKey(LOCAL, pin.sid), local: true, pinned: true };
  if (pin?.kind === 'ssh' && pin.remote) return { target: pin.remote, sid: pin.sid, key: navKey(pin.remote, pin.sid), local: false, pinned: true };
  const targets = browseTargets(st);
  const active = activeSession(st);
  const target =
    (st.remoteTarget && targets.includes(st.remoteTarget) ? st.remoteTarget : null) ??
    (active?.kind === 'ssh' && active.remote ? active.remote : null) ??
    st.sessions.find((x) => x.kind === 'ssh' && x.state === 'connected')?.remote ??
    targets[0] ??
    null;
  if (!target) return null;
  const sid = active?.remote === target ? active.sid : (recent(sessionsFor(st, target))?.sid ?? null);
  return { target, sid, key: navKey(target, sid), local: false, pinned: false };
}

/** A session's own folder as the browser's starting point (its shell's folder, else the connection's last). */
function seedDir(st: State, ctx: BrowseCtx) {
  const s = ctx.sid ? st.sessions.find((x) => x.sid === ctx.sid) : null;
  if (ctx.local) return s?.cwd?.path ?? '';
  if (s?.cwd?.path) {
    const d = sshDropDir(s.cwd.path).dir;
    return d === '.' ? '' : d;
  }
  const last = Object.entries(st.remoteNav).find(([k, v]) => keyTarget(k) === ctx.target && v.dir);
  return last?.[1].dir ?? '';
}

/** Loads the browser's folder for its context the first time it is shown. */
export function ensureBrowsed(ctx: BrowseCtx) {
  const st = getState();
  const nav = st.remoteNav[ctx.key];
  if (nav?.listing || nav?.loading || linkState(st, ctx.target) !== 'connected') return;
  void loadRemote(ctx.target, nav?.dir || seedDir(st, ctx), undefined, ctx.key);
}

/**
 * Folder button and Browse Session Files: pin the browser to this session
 * and show it in the bottom-left panel of the current workspace.
 */
export async function browseSession(sid: string) {
  const st = getState();
  const s = st.sessions.find((x) => x.sid === sid);
  if (!s || s.kind === 'serial' || (s.kind === 'ssh' && !s.remote)) return;
  if (s.kind === 'local') await refreshCwd(sid);
  const tab = st.workspace === 'command-center' ? { ccLeftTab: 'remote' as const } : { leftTab: 'remote' as const };
  setState({ fsPin: sid, ...(s.remote ? { remoteTarget: s.remote } : {}), ...tab, ...(st.workspace === 'serial' ? { workspace: 'developer' as const } : {}) });
  const ctx = browseContext(getState());
  if (ctx) ensureBrowsed(ctx);
}

/** Unpins the browser; it follows the active session again (if Follow is on). */
export function unpinBrowser() {
  const st = getState();
  const a = activeSession(st);
  setState({ fsPin: null, ...(st.followSession && a?.remote ? { remoteTarget: a.remote } : {}) });
}

const emptyNav: RemoteNav = { dir: '', listing: null, loading: false, error: null, refreshedAt: null, selected: null };

function patchNav(key: string, p: Partial<RemoteNav>) {
  setState((s) => ({ remoteNav: { ...s.remoteNav, [key]: { ...(s.remoteNav[key] ?? emptyNav), ...p } } }));
}

const inflight = new Map<string, { dir: string; token: number; done: Promise<void> }>();
let tokens = 0;

/**
 * Lists `dir` (default: the folder already shown) for one browser key
 * (connection + session). A second request for the same folder joins the one
 * in flight; a newer request for another folder wins over an older one.
 * Results are stored under the key that asked, so a slow reply can never land
 * in another session's or connection's view.
 */
export function loadRemote(target: string, dir?: string, select?: string | null, key = target): Promise<void> {
  const nav = getState().remoteNav[key] ?? emptyNav;
  const want = dir ?? nav.dir;
  const running = inflight.get(key);
  if (running && running.dir === want) return running.done;
  const token = ++tokens;
  patchNav(key, { loading: true, ...(select !== undefined ? { selected: select } : {}) });
  const list = target === LOCAL ? backend.localList(want) : backend.remoteList(target, want);
  const done = list
    .then((l) => {
      if (inflight.get(key)?.token !== token) return;
      const keep = getState().remoteNav[key]?.selected ?? null;
      patchNav(key, {
        dir: l.dir,
        listing: l,
        loading: false,
        error: null,
        refreshedAt: Date.now(),
        selected: keep && l.entries.some((e) => e.path === keep) ? keep : null,
      });
    })
    .catch((e) => {
      if (inflight.get(key)?.token !== token) return;
      patchNav(key, { loading: false, error: errText(e) });
    })
    .finally(() => {
      if (inflight.get(key)?.token === token) inflight.delete(key);
    });
  inflight.set(key, { dir: want, token, done });
  return done;
}

/** Re-lists every view of `target` showing one of `dirs` (all sessions' browsers). */
async function refreshViews(target: string, dirs: (string | null)[], select?: string | null) {
  const navs = Object.entries(getState().remoteNav).filter(([k, v]) => keyTarget(k) === target && dirs.includes(v.dir));
  await Promise.all(navs.map(([k, v]) => loadRemote(target, v.dir, select, k)));
}

export const selectRemoteEntry = (key: string, path: string | null) => patchNav(key, { selected: path });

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
  await refreshViews(target, [parentOf(path), to ? parentOf(to) : null], op === 'delete' ? null : (to ?? path));
  if (op === 'rename' || op === 'delete') markMoved(target, path, op === 'rename' ? to! : null);
  return true;
}

// ---------- transfers (uploads and downloads) ----------

let transferListening = false;
/** How to run a transfer again (Retry), by job. */
const retries = new Map<string, () => void>();
export const canRetry = (job: string) => retries.has(job);
export function retryTransfer(job: string) {
  const r = retries.get(job);
  if (!r) return;
  dismissTransfer(job);
  r();
}

const newJob = (kind: 'up' | 'dn') => `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
export const ENDED: TransferJob['phase'][] = ['done', 'failed', 'cancelled'];

function updateJob(job: string, f: (j: TransferJob) => Partial<TransferJob>) {
  let ended = false;
  setState((s) => ({
    transfers: s.transfers.map((j) => {
      if (j.job !== job) return j;
      const p = f(j);
      ended = !!p.phase && ENDED.includes(p.phase) && !ENDED.includes(j.phase);
      return { ...j, ...p };
    }),
  }));
  // Finished bars leave the terminal and browser after a moment; the Transfers list keeps them.
  if (ended) window.setTimeout(() => setState((s) => ({ transfers: s.transfers.map((j) => (j.job === job ? { ...j, quiet: true } : j)) })), 8000);
}
function addJob(j: Omit<TransferJob, 'index' | 'done' | 'total' | 'samples' | 'before' | 'file'> & { file?: string }) {
  setState((s) => ({ transfers: [...s.transfers, { index: 1, done: 0, total: 0, samples: [], before: 0, file: '', ...j }] }));
}
function listenTransfers() {
  if (transferListening) return;
  transferListening = true;
  void backend.onTransfer((e) => {
    const now = Date.now();
    updateJob(e.job, (j) => {
      if (ENDED.includes(j.phase)) return {};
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

/** Removes a finished transfer from the list. */
export function dismissTransfer(job: string) {
  retries.delete(job);
  setState((s) => ({ transfers: s.transfers.filter((j) => j.job !== job) }));
}
export const dismissUpload = dismissTransfer;
export function clearFinishedTransfers() {
  const st = getState();
  st.transfers.filter((j) => ENDED.includes(j.phase)).forEach((j) => retries.delete(j.job));
  setState({ transfers: st.transfers.filter((j) => !ENDED.includes(j.phase)) });
}

export function cancelTransfer(job: string) {
  const j = getState().transfers.find((x) => x.job === job);
  // Not started yet (waiting for a decision): just drop it.
  if (j && (j.phase === 'queued' || j.phase === 'preparing')) updateJob(job, () => ({ phase: 'cancelled', detail: 'Cancelled before it started' }));
  else updateJob(job, () => ({ cancelling: true }));
  backend.uploadCancel(job).catch((e) => notify(errText(e)));
}
export const cancelUpload = cancelTransfer;

const sessName = (sid?: string) => {
  const s = sid ? getState().sessions.find((x) => x.sid === sid) : undefined;
  return s ? sessionName(s) : undefined;
};

/**
 * Uploads files with a progress bar for the connection. `display` is the
 * folder as the user knows it (e.g. ~/Desktop/workspace) when `dir` differs.
 */
export async function remoteUpload(target: string, dir: string, files: string[], display = dir, sid?: string) {
  listenTransfers();
  const label = targetLabel(getState(), target);
  const job = newJob('up');
  const names = files.map((f) => f.split(/[\\/]/).pop() ?? f);
  retries.set(job, () => void remoteUpload(target, dir, files, display, sid));
  addJob({ job, direction: 'up', target, label, sid, session: sessName(sid), from: names.length === 1 ? files[0] : `${names.length} files from this computer`, to: `${label}:${display}`, count: files.length, file: names[0] ?? '', phase: 'sending' });
  try {
    const done = await backend.remoteUpload(job, target, dir, files);
    updateJob(job, (j) => ({ phase: 'done', done: j.total, detail: `Uploaded ${done.length} file(s) to ${label}:${display}` }));
    retries.delete(job);
  } catch (e) {
    const msg = errText(e);
    const cancelled = /cancelled/.test(msg);
    updateJob(job, () => ({ phase: cancelled ? 'cancelled' : 'failed', detail: msg }));
    if (!cancelled) notify(`Upload to ${label} failed: ${msg}`);
  }
  await refreshViews(target, [dir]);
}

// ---------- downloads ----------

const DL_KEY = 'ct2.downloadDir';
const sepOf = (p: string) => (p.includes('\\') && !p.includes('/') ? '\\' : '/');
const dirOf = (p: string) => p.replace(/[\\/][^\\/]*$/, '') || sepOf(p);
const baseOf = (p: string) => p.split(/[\\/]/).pop() ?? p;

/** Where the Save dialog starts: the last folder that worked, else the Downloads folder. */
export async function startDir() {
  const home = await homeDir().catch(() => '');
  const candidates = [
    localStorage.getItem(DL_KEY),
    getState().settings?.downloadDir,
    await downloadDir().catch(() => ''),
    home && `${home.replace(/[\\/]$/, '')}${sepOf(home)}Downloads`,
    home,
  ];
  // The dialog ignores a folder that does not exist (a deleted last folder, no XDG Downloads).
  for (const c of candidates) if (c && (await backend.localList(c).then(() => true, () => false))) return c;
  return '';
}

/** Asks Overwrite / Rename / Skip / Cancel for one existing name; `all` = apply to the rest. */
function askConflict(name: string, dest: string, left: number): Promise<{ mode: DownloadMode | 'cancel'; all: boolean }> {
  return new Promise((resolve) => {
    const act = (mode: DownloadMode | 'cancel') => (all: boolean) => resolve({ mode, all });
    ask({
      title: 'Download',
      text: `${name} already exists in ${dest}.`,
      detail: 'Rename keeps both (the download gets a new name like "name (1)"). Skip keeps the existing file.',
      check: left > 1 ? `Do this for the other ${left - 1} existing name${left > 2 ? 's' : ''} too` : undefined,
      actions: [
        { label: 'Overwrite', kind: 'danger', run: act('overwrite') },
        { label: 'Rename', kind: 'primary', run: act('rename') },
        { label: 'Skip', run: act('skip') },
        { label: 'Cancel download', run: act('cancel') },
      ],
    });
  });
}

/**
 * Downloads remote files and folders to this computer over the connection
 * of the session that asked (`sid`, shown in the transfer manager). One
 * file: a Save As dialog. Several, or a folder: a folder dialog.
 */
export async function downloadRemote(target: string, sid: string | null, entries: { path: string; dir: boolean }[], again?: { dest: string; rename?: string; savedAs: boolean }) {
  if (!entries.length) return;
  listenTransfers();
  const st = getState();
  const label = targetLabel(st, target);
  if (linkState(st, target) !== 'connected') {
    notify(`${label} is disconnected. Reconnect to download.`);
    return;
  }
  let dest = again?.dest ?? '';
  let rename = again?.rename;
  let savedAs = again?.savedAs ?? false;
  if (!again) {
    const start = await startDir();
    const single = entries.length === 1 && !entries[0].dir;
    if (single) {
      const name = baseOf(entries[0].path);
      const picked = await saveDialog({ title: `Download ${name} from ${label}`, defaultPath: start ? `${start}${sepOf(start)}${name}` : name });
      if (!picked) return;
      dest = dirOf(picked);
      rename = baseOf(picked) !== name ? baseOf(picked) : undefined;
      // The Save dialog already asked before replacing an existing file.
      savedAs = true;
    } else {
      const picked = await openDialog({ directory: true, multiple: false, title: `Download ${entries.length === 1 ? baseOf(entries[0].path) : entries.length + ' items'} from ${label} into…`, defaultPath: start || undefined });
      if (typeof picked !== 'string') return;
      dest = picked;
    }
  }
  const job = newJob('dn');
  const paths = entries.map((e) => e.path);
  retries.set(job, () => void downloadRemote(target, sid, entries, { dest, rename, savedAs }));
  addJob({
    job, direction: 'down', target, label, sid: sid ?? undefined, session: sessName(sid ?? undefined),
    from: `${label}:${paths.length === 1 ? paths[0] : `${paths.length} items in ${parentOf(paths[0])}`}`,
    to: rename ? `${dest}${sepOf(dest)}${rename}` : dest,
    count: 0, file: baseOf(paths[0]), phase: 'preparing',
  });
  const stopped = () => ENDED.includes(getState().transfers.find((j) => j.job === job)?.phase ?? 'cancelled');
  try {
    const plan = await backend.downloadPlan(target, paths, dest, rename);
    if (stopped()) return;
    updateJob(job, () => ({ count: plan.files, grand: plan.total, phase: 'queued' }));
    // Decide every existing name before anything is copied.
    const conflicts = plan.items.filter((i) => i.exists);
    const modes = new Map<string, DownloadMode>();
    let all: DownloadMode | null = savedAs ? 'overwrite' : null;
    for (const [n, c] of conflicts.entries()) {
      if (all) {
        modes.set(c.rel, all);
        continue;
      }
      const r = await askConflict(c.rel, dest, conflicts.length - n);
      if (r.mode === 'cancel' || stopped()) {
        updateJob(job, () => ({ phase: 'cancelled', detail: 'Cancelled: nothing was copied' }));
        return;
      }
      modes.set(c.rel, r.mode);
      if (r.all) all = r.mode;
    }
    updateJob(job, () => ({ phase: 'sending' }));
    const items = plan.items.map((i) => ({ rel: i.rel, remote: i.remote, dir: i.dir, mode: modes.get(i.rel) ?? ('new' as DownloadMode) }));
    const r = await backend.download(job, target, dest, items);
    const problems = [...plan.skipped, ...r.skipped, ...r.failed];
    const what = r.done.length === 1 ? baseOf(r.done[0]) : `${r.done.length} files`;
    if (r.cancelled) {
      updateJob(job, () => ({ phase: 'cancelled', results: r.done, detail: `Cancelled${r.done.length ? `; ${what} finished before that and ${r.done.length === 1 ? 'was' : 'were'} kept` : '; nothing partial was kept'}` }));
      return;
    }
    if (r.done.length) localStorage.setItem(DL_KEY, dest);
    const failed = r.failed.length > 0 || (!r.done.length && plan.files > 0);
    updateJob(job, (j) => ({
      phase: failed && !r.done.length ? 'failed' : 'done',
      done: j.total,
      results: r.done,
      detail: `${r.done.length ? `Downloaded ${what} to ${dest}` : 'Nothing was downloaded'}${problems.length ? ` · ${problems.length} not copied: ${problems.slice(0, 3).join('; ')}${problems.length > 3 ? '…' : ''}` : ''}`,
    }));
    if (!failed || r.done.length) retries.delete(job);
    if (r.done.length) notify(`DOWNLOAD · ${what} downloaded from ${label}${problems.length ? ` (${problems.length} not copied; see Transfers)` : ''}.`, problems.length ? 'error' : 'info');
    else notify(`TRANSFER FAILED · ${problems[0] ?? 'nothing could be copied'}`);
  } catch (e) {
    updateJob(job, () => ({ phase: 'failed', detail: errText(e) }));
    notify(`TRANSFER FAILED · ${label}: ${errText(e)}`);
  }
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
  const st0 = getState();
  // Asked for explicitly: show it in the document's own session (pinned when that session is open).
  const own = switchTab && f.remote.sid && st0.sessions.some((x) => x.sid === f.remote!.sid) ? f.remote.sid : null;
  const tab = st0.workspace === 'command-center' ? { ccLeftTab: 'remote' as const } : { leftTab: 'remote' as const };
  setState({ remoteTarget: t, ...(switchTab ? { ...tab, fsPin: own } : {}) });
  if (linkState(getState(), t) !== 'connected') {
    if (switchTab) notify(`${f.remote.label} is disconnected. Reconnect to browse its files.`, 'info');
    return;
  }
  const ctx = browseContext(getState());
  if (!ctx || ctx.target !== t) return;
  const nav = getState().remoteNav[ctx.key];
  if (nav?.dir === dir && nav.listing) selectRemoteEntry(ctx.key, f.path);
  else void loadRemote(t, dir, f.path, ctx.key);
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
