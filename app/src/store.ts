// Minimal app store (useSyncExternalStore). Every session carries a stable id
// and an explicit target; nothing routes "to whatever tab is active" implicitly.
import { useSyncExternalStore } from 'react';
import type { AiProvider, GitInfo, InitInfo, SessionKind } from './backend';

export type Theme = 'vapor' | 'phosphor';
export type Workspace = 'developer' | 'command-center' | 'diagnostics';

export interface Session {
  sid: string;
  kind: SessionKind;
  target: string; // shell path, ssh alias or serial device
  label: string;
  state: 'connecting' | 'connected' | 'closed' | 'error';
  error?: string;
}

export interface OpenFile {
  path: string;
  mtimeMs: number;
  dirty: boolean;
}

export interface State {
  theme: Theme;
  workspace: Workspace;
  crt: boolean;
  info: InitInfo | null;
  git: GitInfo | null;
  sessions: Session[];
  activeSid: string | null;
  selectedConn: string | null;
  files: OpenFile[];
  activeFile: string | null;
  cursor: { line: number; col: number } | null;
  language: string | null;
  providers: AiProvider[];
  provider: string | null;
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
  theme: saved.theme === 'phosphor' ? 'phosphor' : 'vapor',
  workspace: saved.workspace ?? 'developer',
  crt: saved.crt ?? false,
  info: null,
  git: null,
  sessions: [],
  activeSid: null,
  selectedConn: null,
  files: [],
  activeFile: null,
  cursor: null,
  language: null,
  providers: [],
  provider: saved.provider ?? null,
  notice: null,
};

const subs = new Set<() => void>();

export function setState(patch: Partial<State> | ((s: State) => Partial<State>)) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  if ('theme' in p || 'workspace' in p || 'crt' in p || 'provider' in p) {
    localStorage.setItem(
      'ct2.prefs',
      JSON.stringify({ theme: state.theme, workspace: state.workspace, crt: state.crt, provider: state.provider }),
    );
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

export function openSession(kind: SessionKind, target: string, label: string) {
  const sid = newSid();
  setState((s) => ({
    sessions: [...s.sessions, { sid, kind, target, label, state: 'connecting' }],
    activeSid: sid,
  }));
  return sid;
}

export function activeSession(s: State = state) {
  return s.sessions.find((x) => x.sid === s.activeSid) ?? null;
}

let noticeTimer: number | undefined;
export function notify(text: string, kind: 'error' | 'info' = 'error') {
  setState({ notice: { kind, text } });
  clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => setState({ notice: null }), 8000);
  if (kind === 'error') console.error('[crossterm]', text);
}
