import { useEffect, useRef, useState } from 'react';
import { backend } from './backend';
import { activeSession, openSession, setState, useStore, type Workspace } from './store';
import { ConnectionsPanel, ProjectPanel } from './panels/Sidebar';
import { EditorPanel } from './panels/EditorPanel';
import { TerminalPanel, tabTitle } from './panels/TerminalPanel';
import { TelemetryPanel } from './panels/TelemetryPanel';
import { AssistantPanel } from './panels/AssistantPanel';
import { Splash } from './Splash';
import { IconBranch, IconCheck, IconLayout, IconPalette, IconSplit, IconTerminal } from './ui/icons';

const WORKSPACES: { id: Workspace; label: string }[] = [
  { id: 'developer', label: 'Developer Workspace' },
  { id: 'command-center', label: 'Command Center' },
];

function useSize(key: string, initial: number) {
  const [v, setV] = useState<number>(() => Number(localStorage.getItem(key)) || initial);
  useEffect(() => localStorage.setItem(key, String(v)), [key, v]);
  return [v, setV] as const;
}

function drag(axis: 'x' | 'y', apply: (delta: number) => void) {
  return (e: React.PointerEvent) => {
    e.preventDefault();
    const origin = axis === 'x' ? e.clientX : e.clientY;
    const move = (ev: PointerEvent) => apply((axis === 'x' ? ev.clientX : ev.clientY) - origin);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.style.cursor = '';
    };
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
}

function TitleBar() {
  const workspace = useStore((s) => s.workspace);
  const theme = useStore((s) => s.theme);
  const crt = useStore((s) => s.crt);
  const session = useStore((s) => activeSession(s));
  const host = useStore((s) => s.info?.hostname);
  return (
    <header className="titlebar">
      <div className="brand">
        <img src="/icon-128.png" alt="" />
        <div className="wordmark">CROSSTERM<small>2.0</small></div>
      </div>
      <div className="vsep" />
      <select className="workspace-name" value={workspace} onChange={(e) => setState({ workspace: e.target.value as Workspace })} aria-label="Workspace">
        {WORKSPACES.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
      </select>
      <div className="spacer" />
      <div className={`target-pill ${session?.state === 'connected' ? '' : 'idle'}`}>
        <span className={`dot ${session?.state === 'connected' ? '' : 'off'}`} />
        {session ? `${tabTitle(session)}${session.kind === 'local' ? ` (${host})` : ''}` : 'No active session'}
      </div>
      <div className="vsep" />
      <div style={{ display: 'flex', gap: 6 }}>
        <button className="iconbtn" title="New local shell" onClick={() => openSession('local', '', 'Local')}><IconTerminal /></button>
        <button className="iconbtn" title="Toggle workspace" onClick={() => setState((s) => ({ workspace: s.workspace === 'developer' ? 'command-center' : 'developer' }))}><IconSplit /></button>
        <button className="iconbtn" title={`CRT scanlines ${crt ? 'on' : 'off'}`} onClick={() => setState((s) => ({ crt: !s.crt }))}><IconLayout /></button>
        <button className="iconbtn" title={`Theme: ${theme} (click to switch)`} onClick={() => setState((s) => ({ theme: s.theme === 'vapor' ? 'phosphor' : 'vapor' }))}><IconPalette /></button>
      </div>
    </header>
  );
}

function StatusBar() {
  const git = useStore((s) => s.git);
  const sessions = useStore((s) => s.sessions);
  const session = useStore((s) => activeSession(s));
  const cursor = useStore((s) => s.cursor);
  const language = useStore((s) => s.language);
  const activeFile = useStore((s) => s.activeFile);
  const mode = backend.mode;
  const counts = ['ssh', 'local', 'serial']
    .map((k) => [k, sessions.filter((s) => s.kind === k && s.state === 'connected').length] as const)
    .filter(([, n]) => n);
  return (
    <footer className="statusbar">
      <span className="item"><IconBranch /> Git: <span className="accent">{git?.branch ?? '—'}</span></span>
      <span className="sep" />
      <span className="item">{git ? (git.changed ? `${git.changed} changed` : <><IconCheck /> Clean</>) : 'no repository'}</span>
      <span className="sep" />
      <span className="item">
        {counts.length ? `${counts.reduce((a, [, n]) => a + n, 0)} sessions (${counts.map(([k, n]) => `${n} ${k === 'ssh' ? 'SSH' : k === 'local' ? 'Local' : 'Serial'}`).join(', ')})` : 'No sessions'}
      </span>
      <span className="spacer" style={{ flex: 1 }} />
      {activeFile && cursor && <span className="item">Ln {cursor.line}, Col {cursor.col}</span>}
      {activeFile && <span className="item">{language ?? 'plain'}</span>}
      <span className="item">UTF-8</span>
      <span className="sep" />
      <span className="item" title="Backend in use">{mode === 'tauri' ? 'native' : 'preview bridge'}</span>
      <span className="sep" />
      <span className="item">
        <span className={`dot ${session?.state === 'connected' ? '' : 'off'}`} /> Target: {session ? `${session.label} (${session.kind === 'ssh' ? 'SSH' : session.kind === 'local' ? 'Local' : 'Serial'})` : 'none'}
      </span>
    </footer>
  );
}

function Notice() {
  const notice = useStore((s) => s.notice);
  if (!notice) return null;
  return (
    <div className={`notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'} onClick={() => setState({ notice: null })}>
      {notice.text}
    </div>
  );
}

export function App() {
  const theme = useStore((s) => s.theme);
  const crt = useStore((s) => s.crt);
  const workspace = useStore((s) => s.workspace);
  const [left, setLeft] = useSize('ct2.left', 272);
  const [right, setRight] = useSize('ct2.right', 372);
  const [termFrac, setTermFrac] = useSize('ct2.term', 0.4);
  const center = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.body.className = `theme-${theme}`;
  }, [theme]);

  // Git status refresh (cheap, local only).
  useEffect(() => {
    const t = setInterval(() => backend.git().then((git) => setState({ git })).catch(() => {}), 5000);
    return () => clearInterval(t);
  }, []);

  const showEditor = workspace === 'developer';

  return (
    <>
      <div className={`app theme-${theme} ${crt ? 'crt' : ''}`}>
        <TitleBar />
        <div className="main" style={{ gridTemplateColumns: `${left}px 8px minmax(0,1fr) 8px ${right}px` }}>
          <div className="col" style={{ gap: 8 }}>
            <ConnectionsPanel />
            <ProjectPanel />
          </div>
          <div className="splitter-v" onPointerDown={drag('x', (d) => setLeft(Math.min(480, Math.max(200, left + d))))} />
          <div className="col" ref={center}>
            {showEditor && (
              <>
                <div className="col" style={{ flex: `${1 - termFrac} 1 0` }}><EditorPanel /></div>
                <div
                  className="splitter-h"
                  onPointerDown={drag('y', (d) => {
                    const h = center.current?.clientHeight ?? 1;
                    setTermFrac(Math.min(0.8, Math.max(0.15, termFrac - d / h)));
                  })}
                />
              </>
            )}
            <div className="col" style={{ flex: showEditor ? `${termFrac} 1 0` : '1 1 0' }}><TerminalPanel /></div>
          </div>
          <div className="splitter-v" onPointerDown={drag('x', (d) => setRight(Math.min(560, Math.max(280, right - d))))} />
          <div className="col" style={{ gap: 8 }}>
            <TelemetryPanel />
            <AssistantPanel />
          </div>
        </div>
        <Notice />
        <StatusBar />
      </div>
      <Splash />
    </>
  );
}
