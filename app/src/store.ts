// Minimal app store (useSyncExternalStore). Every session carries a stable id
// and an explicit target; nothing routes "to whatever tab is active" implicitly.
import { useSyncExternalStore } from 'react';
import { isThemeId, setCustomThemes, type ThemeId } from './theme/themes';
import { loadAppearance, type Appearance } from './theme/appearance';
import { fromStore } from './theme/custom';
import { lowestFree } from './util/sessionKeys';
import type { AiProvider, ConnectionInventory, GitInfo, InitInfo, OpenKind, Profile, RemoteListing, Settings, XferEvent } from './backend';

export type Theme = ThemeId;
export type Workspace = 'developer' | 'command-center' | 'serial';

export interface Session {
  sid: string;
  open: OpenKind;
  /** Profile id, ssh alias, or '' for the default local shell. */
  target: string;
  kind: 'local' | 'ssh' | 'serial';
  label: string;
  state: 'connecting' | 'connected' | 'closed' | 'error';
  error?: string;
  /** For SSH sessions: the target string remote file/telemetry calls use. */
  remote?: string;
  profileId?: string;
  logging?: string | null;
  xfer?: XferEvent | null;
  /**
   * Working directory: `system` = read from the OS (local shells), `shell` =
   * reported by the shell itself (OSC 7, or a `user@host: dir` window title).
   */
  cwd?: { path: string; how: 'system' | 'shell' };
  /**
   * Number among the sessions of the same connection (#1, #2, ...): the lowest
   * free one when it opened; it never changes while the session exists.
   */
  num?: number;
  /** Name the user gave the tab. Display only: never used to find a session. */
  title?: string;
}

/**
 * Where a remote document lives. It is fixed when the file opens and every
 * save goes here: never to whichever terminal or connection happens to be
 * selected. `target` (profile id or `alias:name`) outlives SSH sessions, so a
 * document survives a reconnect; `identity` makes sure the same machine
 * answers before anything is written.
 */
export interface RemoteOrigin {
  /** Persistent connection: profile id, or `alias:<ssh config host>`. */
  target: string;
  /** Connection name shown in tabs, e.g. GregDebNas. */
  label: string;
  profileId?: string;
  /** The SSH session the file was opened from (it may since have closed). */
  sid?: string;
  /** user@host[:port] as configured. */
  host: string;
  /** `host|machine-id|mac` reported by the device when the file was read. */
  identity?: string;
}

export interface OpenFile {
  /** Unique key: local path, or `<remote target>::<absolute path>`. */
  key: string;
  path: string;
  remote?: RemoteOrigin;
  mtimeMs: number;
  dirty: boolean;
  readOnly: boolean;
  /** The copy on the device changed after it was opened (or saving found a conflict). */
  changedOnDevice?: boolean;
  /** A different machine answered for this connection: saving is blocked. */
  wrongDevice?: string;
  /** A question waiting in the document bar: reload over edits, or a save conflict. */
  prompt?: 'reload' | 'conflict';
}

/** Remote file browser state, kept per connection so switching back restores it. */
export interface RemoteNav {
  dir: string;
  listing: RemoteListing | null;
  loading: boolean;
  error: string | null;
  refreshedAt: number | null;
  selected: string | null;
}

/** A running or finished upload or download (the transfer manager and progress bars). */
export interface TransferJob {
  job: string;
  direction: 'up' | 'down';
  /** Connection (persistent target) and its name. */
  target: string;
  label: string;
  /** The session it was started from (sid and its name then), if any. */
  sid?: string;
  session?: string;
  /** Source and destination as shown to the user. */
  from: string;
  to: string;
  count: number;
  /** Current file (1-based), its name and bytes. */
  index: number;
  file: string;
  done: number;
  total: number;
  phase: 'queued' | 'preparing' | 'sending' | 'finishing' | 'done' | 'failed' | 'cancelled';
  /** Bytes of the whole job, when known (downloads). */
  grand?: number;
  /** Cancel was pressed; the backend is stopping it. */
  cancelling?: boolean;
  /** Finished a while ago: only the Transfers list still shows it. */
  quiet?: boolean;
  /** Local files a download wrote. */
  results?: string[];
  /** Recent (time, bytes of whole job) samples for the speed. */
  samples: { t: number; b: number }[];
  /** Bytes of files already finished in this job. */
  before: number;
  detail?: string;
}

/** Files dropped on an SSH terminal, waiting for the user to confirm the destination. */
export interface DropPrompt {
  sid: string;
  /** Remote target string (profile id or alias:name). */
  target: string;
  label: string;
  /** Directory handed to the backend: absolute, or relative to the login folder. */
  dir: string;
  /** The same folder as the user knows it (e.g. ~/Desktop/workspace). */
  display: string;
  files: string[];
}

/** A question shown in a bar at the bottom (never a blocking window). */
export interface Confirm {
  title: string;
  text: string;
  detail?: string;
  /** An "apply to all" style checkbox; its value is passed to the actions. */
  check?: string;
  actions: { label: string; kind?: 'primary' | 'danger'; run: (checked: boolean) => void }[];
}

export type LeftTab = 'project' | 'remote' | 'commands';

export type Dialog =
  | { kind: 'profile'; profile: Profile }
  | { kind: 'settings' }
  | { kind: 'import' }
  | { kind: 'profiles-io'; tab?: 'export' | 'import' | 'keys' }
  | { kind: 'ai' }
  | { kind: 'diag' }
  | { kind: 'appearance'; section?: string }
  | null;

export interface State {
  /** The app theme in effect (manual choice, or what automatic switching picked). */
  theme: Theme;
  appearance: Appearance;
  workspace: Workspace;
  info: InitInfo | null;
  git: GitInfo | null;
  inventory: ConnectionInventory | null;
  profiles: Profile[];
  settings: Settings | null;
  sessions: Session[];
  activeSid: string | null;
  grid: (string | null)[];
  selectedConn: string | null;
  files: OpenFile[];
  activeFile: string | null;
  cursor: { line: number; col: number } | null;
  language: string | null;
  providers: AiProvider[];
  provider: string | null;
  /** Bottom-left panel tab: Developer Workspace and Command Center each keep their own. */
  leftTab: LeftTab;
  ccLeftTab: LeftTab;
  /** Connection the Remote file browser shows (persistent target, not a session id). */
  remoteTarget: string | null;
  /**
   * Session the file browser is pinned to (Folder button, Browse Session
   * Files). While set, focusing other terminals does not move the browser.
   */
  fsPin: string | null;
  remoteNav: Record<string, RemoteNav>;
  /** Editor, terminal, connections and remote browser follow each other. */
  followSession: boolean;
  rightTab: 'assistant' | 'media';
  dialog: Dialog;
  /** An AI-proposed change waiting for review in the editor (never applied without a click). */
  review: { key: string; proposed: string; source: string } | null;
  notice: { kind: 'error' | 'info'; text: string } | null;
  dropPrompt: DropPrompt | null;
  transfers: TransferJob[];
  transfersOpen: boolean;
  confirm: Confirm | null;
}

const readJson = (key: string) => {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
};
const saved = readJson('ct2.prefs') ?? {};
// Custom themes are stored in the config dir; this cached copy only avoids a
// flash of the fallback theme at start-up.
setCustomThemes(fromStore(localStorage.getItem('ct2.customThemes') || '').themes);
const savedAppearance = loadAppearance(readJson('ct2.appearance'), saved.theme, saved.crt);

let state: State = {
  theme: savedAppearance.theme,
  appearance: savedAppearance,
  workspace: ['developer', 'command-center', 'serial'].includes(saved.workspace) ? saved.workspace : 'developer',
  info: null,
  git: null,
  inventory: null,
  profiles: [],
  settings: null,
  sessions: [],
  activeSid: null,
  grid: [null, null, null, null],
  selectedConn: null,
  files: [],
  activeFile: null,
  cursor: null,
  language: null,
  providers: [],
  provider: saved.provider ?? null,
  leftTab: 'project',
  ccLeftTab: 'commands',
  remoteTarget: null,
  fsPin: null,
  remoteNav: {},
  followSession: saved.followSession !== false,
  rightTab: saved.rightTab === 'media' ? 'media' : 'assistant',
  dialog: null,
  review: null,
  notice: null,
  dropPrompt: null,
  transfers: [],
  transfersOpen: false,
  confirm: null,
};

const subs = new Set<() => void>();
const PERSIST: (keyof State)[] = ['workspace', 'provider', 'rightTab', 'followSession'];
/** While the Appearance dialog previews changes, nothing is saved until Save. */
let previewing = false;
export function setPreviewing(on: boolean) {
  previewing = on;
}

function persist(appearance: boolean) {
  // `theme` and `crt` stay in ct2.prefs so an older build still finds them.
  const a = state.appearance;
  localStorage.setItem('ct2.prefs', JSON.stringify({ ...Object.fromEntries(PERSIST.map((k) => [k, state[k]])), theme: a.theme, crt: a.crt.enabled }));
  if (appearance) localStorage.setItem('ct2.appearance', JSON.stringify(a));
}

export function setState(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  if (PERSIST.some((k) => k in p) || ('appearance' in p && !previewing)) persist('appearance' in p);
  subs.forEach((f) => f());
}

/** Saves the current appearance now (the Appearance dialog's Save). */
export const saveAppearance = () => persist(true);

/** Updates appearance preferences: a partial patch, or a function of the current value. */
export function setAppearance(patch: Partial<Appearance> | ((a: Appearance) => Partial<Appearance>)) {
  setState((s) => ({ appearance: { ...s.appearance, ...(typeof patch === 'function' ? patch(s.appearance) : patch) } }));
}

/** Calls `f` after every state change; returns the unsubscribe. */
export function subscribe(f: () => void) {
  subs.add(f);
  return () => subs.delete(f);
}

export function getState() {
  return state;
}

export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(
    (cb) => {
      subs.add(cb);
      return () => subs.delete(cb);
    },
    () => sel(state),
  );
}

export function updateSession(sid: string, patch: Partial<Session>) {
  setState((s) => ({ sessions: s.sessions.map((x) => (x.sid === sid ? { ...x, ...patch } : x)) }));
}

let counter = 0;
export function newSid() {
  counter += 1;
  return `s${Date.now().toString(36)}${counter}`;
}

/** Register a session; the terminal manager starts it. Returns the sid. */
export function openSession(open: OpenKind, target: string): string {
  const s = getState();
  let kind: Session['kind'] = open === 'alias' ? 'ssh' : 'local';
  const SETUP_LABELS: Record<string, string> = {
    'codex-install': 'Install ChatGPT Codex', 'codex-login': 'Sign in: ChatGPT Codex',
    'claude-install': 'Install Claude Code', 'claude-login': 'Sign in: Claude Code',
    'copilot-install': 'Install GitHub Copilot', 'copilot-login': 'Sign in: GitHub Copilot',
    'copilot-lsinstall': 'Install Copilot completions',
  };
  let label = open === 'alias' ? target : open === 'setup' ? SETUP_LABELS[target] ?? 'AI setup' : 'Local';
  let remote: string | undefined = open === 'alias' ? `alias:${target}` : undefined;
  let profileId: string | undefined;
  if (open === 'profile') {
    const p = s.profiles.find((x) => x.id === target);
    if (!p) {
      notify('That profile no longer exists.');
      return '';
    }
    kind = p.kind;
    label = p.name;
    profileId = p.id;
    remote = p.kind === 'ssh' ? p.id : undefined;
  }
  const sid = newSid();
  // #1, #2, ...: the lowest number no open session of this connection uses.
  const group = groupKey({ open, target });
  const num = lowestFree(s.sessions.filter((x) => groupKey(x) === group).map((x) => x.num));
  setState((st) => {
    // Fill the first empty Command Center cell too.
    const grid = [...st.grid];
    const free = grid.indexOf(null);
    if (free >= 0) grid[free] = sid;
    return {
      sessions: [...st.sessions, { sid, open, target, kind, label, remote, profileId, state: 'connecting', num }],
      activeSid: sid,
      grid,
    };
  });
  return sid;
}

/** Sessions of one connection share this key (numbering, counts, "Open New Terminal Tab"). */
export function groupKey(x: { open: OpenKind; target: string }) {
  return x.open === 'setup' ? `setup:${x.target}` : `${x.open}:${x.target}`;
}

/** Shows a question in the bottom bar. */
export function ask(c: Confirm) {
  setState({ confirm: c });
}

export function activeSession(s: State = state) {
  return s.sessions.find((x) => x.sid === s.activeSid) ?? null;
}

export function sessionProfile(s: State, sess: Session | null) {
  return sess?.profileId ? s.profiles.find((p) => p.id === sess.profileId) ?? null : null;
}

/** Theme for a session's terminal: the connection's own, else the terminal scheme, else the app theme. */
export function sessionTheme(s: State, sess: Session | null): string {
  const own = sessionProfile(s, sess)?.appearance?.theme;
  if (own && isThemeId(own)) return own;
  const t = s.appearance.termTheme;
  return t && isThemeId(t) ? t : s.theme;
}

/** The connection label (e.g. PROD) and colour of a session, if its profile has them. */
export function sessionBadge(s: State, sess: Session | null) {
  const p = sessionProfile(s, sess);
  return p?.appearance?.label ? { label: p.appearance.label, color: p.color } : null;
}

let noticeTimer: number | undefined;
export function notify(text: string, kind: 'error' | 'info' = 'error') {
  setState({ notice: { kind, text } });
  clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => setState({ notice: null }), kind === 'error' ? 10000 : 6000);
  if (kind === 'error') console.error('[crossterm]', text);
}

export function errText(e: unknown): string {
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object' && 'message' in e) return String((e as { message: unknown }).message);
  return String(e);
}
