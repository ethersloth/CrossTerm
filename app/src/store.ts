// Minimal app store (useSyncExternalStore). Every session carries a stable id
// and an explicit target; nothing routes "to whatever tab is active" implicitly.
import { useSyncExternalStore } from 'react';
import { isThemeId, type ThemeId } from './theme/themes';
import type { AiProvider, ConnectionInventory, GitInfo, InitInfo, OpenKind, Profile, Settings, XferEvent } from './backend';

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
}

export interface OpenFile {
  /** Unique key: local path, or `<remote target>::<absolute path>`. */
  key: string;
  path: string;
  remote?: { target: string; label: string };
  mtimeMs: number;
  dirty: boolean;
  readOnly: boolean;
}

export type Dialog =
  | { kind: 'profile'; profile: Profile }
  | { kind: 'settings' }
  | { kind: 'import' }
  | { kind: 'ai' }
  | null;

export interface State {
  theme: Theme;
  workspace: Workspace;
  crt: boolean;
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
  leftTab: 'project' | 'remote';
  rightTab: 'assistant' | 'media';
  dialog: Dialog;
  notice: { kind: 'error' | 'info'; text: string } | null;
}

const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem('ct2.prefs') || '{}');
  } catch {
    return {};
  }
})();

let state: State = {
  theme: isThemeId(saved.theme) ? saved.theme : 'vapor',
  workspace: ['developer', 'command-center', 'serial'].includes(saved.workspace) ? saved.workspace : 'developer',
  crt: saved.crt ?? false,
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
  rightTab: saved.rightTab === 'media' ? 'media' : 'assistant',
  dialog: null,
  notice: null,
};

const subs = new Set<() => void>();
const PERSIST: (keyof State)[] = ['theme', 'workspace', 'crt', 'provider', 'rightTab'];

export function setState(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  if (PERSIST.some((k) => k in p)) {
    localStorage.setItem('ct2.prefs', JSON.stringify(Object.fromEntries(PERSIST.map((k) => [k, state[k]]))));
  }
  subs.forEach((f) => f());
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
  setState((st) => {
    // Fill the first empty Command Center cell too.
    const grid = [...st.grid];
    const free = grid.indexOf(null);
    if (free >= 0) grid[free] = sid;
    return {
      sessions: [...st.sessions, { sid, open, target, kind, label, remote, profileId, state: 'connecting' }],
      activeSid: sid,
      grid,
    };
  });
  return sid;
}

export function activeSession(s: State = state) {
  return s.sessions.find((x) => x.sid === s.activeSid) ?? null;
}

export function sessionProfile(s: State, sess: Session | null) {
  return sess?.profileId ? s.profiles.find((p) => p.id === sess.profileId) ?? null : null;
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
