import { useEffect, useRef, useState } from 'react';
import { onBackButtonPress } from '@tauri-apps/api/app';
import { activeSession, getState, setState, subscribe, useStore } from './store';
import { ConnectionsPanel, ProjectPanel } from './panels/Sidebar';
import { EditorPanel } from './panels/EditorPanel';
import { TerminalPanel, useSessColour } from './panels/TerminalPanel';
import { TelemetryPanel } from './panels/TelemetryPanel';
import { AssistantPanel } from './panels/AssistantPanel';
import { MediaPanel } from './panels/MediaPanel';
import { sessStyle } from './session';
import { IS_ANDROID, armCtrl, onCtrlArmed, sendToSession, tabTitle } from './term/manager';
import { IconGear, IconPalette, IconPulse } from './ui/icons';
import { KeyboardToggle } from './ui/KeyboardToggle';

/** Phones in portrait: one panel at a time, tabs at the bottom. */
export function useCompact() {
  const q = '(max-width: 759px)';
  const [on, setOn] = useState(() => window.matchMedia(q).matches);
  useEffect(() => {
    const m = window.matchMedia(q);
    const f = () => setOn(m.matches);
    m.addEventListener('change', f);
    return () => m.removeEventListener('change', f);
  }, []);
  return on;
}

type Tab = 'hosts' | 'files' | 'term' | 'edit' | 'ai' | 'media';
const TABS: { id: Tab; label: string }[] = [
  { id: 'hosts', label: 'Hosts' },
  { id: 'files', label: 'Files' },
  { id: 'term', label: 'Term' },
  { id: 'edit', label: 'Edit' },
  { id: 'ai', label: 'AI' },
  { id: 'media', label: 'Media' },
];

/** Keys a phone keyboard lacks, for the active terminal. Ctrl applies to the next key typed. */
function KeyRow() {
  const sid = useStore((s) => activeSession(s)?.sid);
  const [ctrl, setCtrl] = useState(false);
  useEffect(() => {
    const off = onCtrlArmed(setCtrl);
    return () => void off();
  }, []);
  const send = (d: string) => sid && void sendToSession(sid, d);
  const keys: [string, string][] = [
    ['Esc', '\x1b'], ['Tab', '\t'], ['↑', '\x1b[A'], ['↓', '\x1b[B'], ['←', '\x1b[D'], ['→', '\x1b[C'], ['|', '|'], ['~', '~'], ['/', '/'], ['-', '-'],
  ];
  return (
    <div className="key-row" role="toolbar" aria-label="Terminal keys">
      <button className={`key ${ctrl ? 'on' : ''}`} aria-pressed={ctrl} disabled={!sid} onPointerDown={(e) => e.preventDefault()} onClick={() => armCtrl(!ctrl)}>Ctrl</button>
      {keys.map(([l, d]) => (
        <button key={l} className="key" disabled={!sid} onPointerDown={(e) => e.preventDefault()} onClick={() => send(d)}>{l}</button>
      ))}
    </div>
  );
}

function CompactBar() {
  const session = useStore((s) => activeSession(s));
  const colour = useSessColour(session ?? null);
  return (
    <header className="compact-bar">
      <span className="brand"><img src="/icon-128.png" alt="" />CROSSTERM</span>
      <span className={`target-pill ${session ? 'sess-mark' : ''}`} style={sessStyle(colour)} title="The terminal commands go to">
        <span className={`dot ${session?.state === 'connected' ? '' : 'off'}`} /> <span className="sess-label">{session ? tabTitle(session) : 'No session'}</span>
      </span>
      <span className="spacer" />
      <KeyboardToggle />
      <button className="iconbtn" title="Network: diagnostics and VPN" onClick={() => setState({ dialog: { kind: 'diag' } })}><IconPulse /></button>
      <button className="iconbtn" title="Appearance" onClick={() => setState({ dialog: { kind: 'appearance' } })}><IconPalette /></button>
      <button className="iconbtn" title="Settings" onClick={() => setState({ dialog: { kind: 'settings' } })}><IconGear /></button>
    </header>
  );
}

/** The on-screen keyboard overlaps the page: size the layout to what is visible. */
function useVisibleHeight() {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const f = () => document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    f();
    vv.addEventListener('resize', f);
    return () => {
      vv.removeEventListener('resize', f);
      document.documentElement.style.removeProperty('--vvh');
    };
  }, []);
}

export function CompactApp() {
  useVisibleHeight();
  const [tab, setTab] = useState<Tab>(() => (localStorage.getItem('ct2.compactTab') as Tab) || 'hosts');
  useEffect(() => localStorage.setItem('ct2.compactTab', tab), [tab]);

  // Go where the user's action leads: a new or chosen session → Term, an opened file → Edit.
  useEffect(() => {
    let prev = getState();
    const off = subscribe(() => {
      const s = getState();
      if (s.sessions.length > prev.sessions.length || (s.activeSid !== prev.activeSid && s.activeSid)) setTab('term');
      else if (s.activeFile && s.activeFile !== prev.activeFile) setTab('edit');
      prev = s;
    });
    return () => void off();
  }, []);

  useAndroidBack(tab !== 'hosts', () => setTab('hosts'));

  const show = (t: Tab) => ({ display: tab === t ? 'flex' : 'none' });
  return (
    <div className="compact">
      <CompactBar />
      <main className="compact-body">
        <div className="compact-page" style={show('hosts')}><ConnectionsPanel grow /><TelemetryPanel /></div>
        <div className="compact-page" style={show('files')}><ProjectPanel /></div>
        <div className="compact-page" style={show('term')}><TerminalPanel /><KeyRow /></div>
        <div className="compact-page" style={show('edit')}><EditorPanel /></div>
        <div className="compact-page" style={show('ai')}><div className="panel" style={{ flex: 1 }}><AssistantPanel embedded /></div></div>
        <div className="compact-page" style={show('media')}><div className="panel" style={{ flex: 1 }}><MediaPanel visible={tab === 'media'} /></div></div>
      </main>
      <nav className="compact-tabs">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'on' : ''} aria-current={tab === t.id} onClick={() => setTab(t.id)}>{t.label}</button>
        ))}
      </nav>
    </div>
  );
}

/**
 * Android Back: closes an open dialog, else returns to Hosts (`toHosts`).
 * With nothing to close, the listener is removed so Android's own Back
 * applies, which sends the app to the background (sessions keep running)
 * instead of quitting.
 */
function useAndroidBack(offHosts: boolean, toHosts: () => void) {
  const dialog = useStore((s) => s.dialog);
  const active = !!dialog || offHosts;
  const goHosts = useRef(toHosts);
  goHosts.current = toHosts;
  useEffect(() => {
    if (!IS_ANDROID || !active) return;
    let gone = false;
    let off: (() => void) | null = null;
    onBackButtonPress(() => {
      if (getState().dialog) setState({ dialog: null });
      else goHosts.current();
    })
      .then((l) => (gone ? void l.unregister() : (off = () => void l.unregister())))
      .catch(() => {});
    return () => {
      gone = true;
      off?.();
    };
  }, [active]);
}
