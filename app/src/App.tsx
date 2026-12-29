import { useEffect, useRef, useState } from 'react';
import { cancelDrop, confirmDrop, installFileDrop } from './dropFiles';
import { allThemes, setCustomThemes, themeById } from './theme/themes';
import { appClasses, appVars, autoScheme, effectiveTheme } from './theme/appearance';
import { fromStore } from './theme/custom';
import { backend, blankProfile } from './backend';
import { activeSession, getState, notify, openSession, sessionProfile, setAppearance, setState, useStore, type Workspace } from './store';
import { ConnectionsPanel, ProjectPanel } from './panels/Sidebar';
import { TransfersButton, TransfersPanel } from './panels/Transfers';
import { EditorPanel } from './panels/EditorPanel';
import { CommandCenter, EnvBadge, TerminalHost, TerminalPanel, useSessColour } from './panels/TerminalPanel';
import { sessStyle } from './session';
import { ContextMenuHost } from './ui/ContextMenu';
import { tabTitle } from './term/manager';
import { TelemetryPanel } from './panels/TelemetryPanel';
import { AssistantPanel } from './panels/AssistantPanel';
import { MediaPanel } from './panels/MediaPanel';
import { PortStatsPanel, SerialConfigPanel, SerialConsole, useSerialSession } from './panels/SerialPanel';
import { Dialogs } from './Dialogs';
import { Splash } from './Splash';
import { CompactApp, useCompact } from './Compact';
import { CrtFx } from './ui/CrtFx';
import { KeyboardToggle } from './ui/KeyboardToggle';
import { installSounds } from './sound/sounds';

installSounds();
import { IconBranch, IconCheck, IconGear, IconLayout, IconPalette, IconPlus, IconPulse, IconSerial, IconSpark, IconSplit, IconTerminal } from './ui/icons';

const WORKSPACES: { id: Workspace; label: string }[] = [
  { id: 'developer', label: 'Developer Workspace' },
  { id: 'command-center', label: 'Command Center' },
  { id: 'serial', label: 'Serial Diagnostics' },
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

/** Palette button: next theme. With automatic switching on, it becomes a manual override. */
function nextTheme() {
  const list = allThemes();
  const s = getState();
  const next = list[(list.findIndex((t) => t.id === s.theme) + 1) % list.length].id;
  setAppearance((a) => (a.auto.mode === 'manual' ? { theme: next } : { override: next }));
}

const osDarkQuery = () => (typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null);

/** Keeps state.theme on the theme in force (manual, OS light/dark, or schedule) and applies classes and variables. */
function useAppearance() {
  const appearance = useStore((s) => s.appearance);
  const theme = useStore((s) => s.theme);
  const lastScheme = useRef<string | null>(null);
  useEffect(() => {
    const update = () => {
      const a = getState().appearance;
      const osDark = osDarkQuery()?.matches ?? true;
      const scheme = autoScheme(a, new Date(), osDark);
      // The automatic switch happened: a manual override lasts until then.
      if (scheme && lastScheme.current && scheme !== lastScheme.current && a.override) {
        lastScheme.current = scheme;
        setAppearance({ override: null });
        return;
      }
      lastScheme.current = scheme;
      const t = effectiveTheme(a, new Date(), osDark);
      if (t !== getState().theme) setState({ theme: t });
    };
    update();
    const q = osDarkQuery();
    q?.addEventListener('change', update);
    const timer = appearance.auto.mode === 'schedule' ? window.setInterval(update, 30_000) : undefined;
    return () => {
      q?.removeEventListener('change', update);
      clearInterval(timer);
    };
  }, [appearance]);

  useEffect(() => {
    const t = themeById(theme);
    document.body.className = `theme-${t.id} ${appClasses(appearance, t)}`;
    const vars = appVars(appearance, t);
    const style = document.body.style;
    for (let i = style.length - 1; i >= 0; i--) if (style[i].startsWith('--')) style.removeProperty(style[i]);
    for (const [k, v] of Object.entries(vars)) style.setProperty(k, v);
  }, [theme, appearance]);

  // Custom themes live in the config dir; localStorage only caches them for start-up.
  useEffect(() => {
    backend
      .customThemesLoad()
      .then((text) => {
        const { themes, problems } = fromStore(text);
        setCustomThemes(themes);
        localStorage.setItem('ct2.customThemes', text);
        if (problems.length) notify(`Custom themes: ${problems.join('; ')}`);
        setState((s) => ({ appearance: { ...s.appearance } }));
      })
      .catch(() => {});
  }, []);
}

function TitleBar() {
  const workspace = useStore((s) => s.workspace);
  const theme = useStore((s) => s.theme);
  const crt = useStore((s) => s.appearance.crt.enabled);
  const session = useStore((s) => activeSession(s));
  const host = useStore((s) => s.info?.hostname);
  const connected = useStore((s) => s.sessions.filter((x) => x.state === 'connected').length);
  const colour = useSessColour(session);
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
      <div className={`target-pill ${session?.state === 'connected' ? '' : 'idle'} ${colour && workspace !== 'command-center' ? 'sess-mark' : ''}`} style={sessStyle(colour)} title={workspace === 'command-center' ? `${connected} connected sessions` : undefined}>
        <span className={`dot ${session?.state === 'connected' ? '' : 'off'}`} />
        {workspace === 'command-center' && connected > 1
          ? `Connected: ${connected} sessions`
          : session
            ? `${tabTitle(session)}${session.kind === 'local' ? ` (${host})` : ''}`
            : 'No active session'}
        {workspace !== 'command-center' && <EnvBadge s={session} />}
      </div>
      <div className="vsep" />
      <div style={{ display: 'flex', gap: 6 }}>
        <TransfersButton />
        <button className="iconbtn" title="New local shell (Ctrl+Shift+T)" onClick={() => openSession('local', '')}><IconTerminal /></button>
        <button className="iconbtn" title="New connection profile (Ctrl+Shift+N)" onClick={() => setState({ dialog: { kind: 'profile', profile: blankProfile('ssh') } })}><IconPlus /></button>
        <button className="iconbtn" title="Command Center 2×2 (Ctrl+2)" onClick={() => setState((s) => ({ workspace: s.workspace === 'command-center' ? 'developer' : 'command-center' }))}><IconSplit /></button>
        <button className="iconbtn" title="Serial Diagnostics (Ctrl+3)" onClick={() => setState({ workspace: 'serial' })}><IconSerial /></button>
        <KeyboardToggle />
        <button className="iconbtn" title="Network: ping, traceroute, DNS, ports, VPN" onClick={() => setState({ dialog: { kind: 'diag' } })}><IconPulse /></button>
        <button className="iconbtn" title={`CRT effects ${crt ? 'on' : 'off'}`} aria-pressed={crt} onClick={() => setAppearance((a) => ({ crt: { ...a.crt, enabled: !a.crt.enabled } }))}><IconLayout /></button>
        <button
          className="iconbtn"
          title={`Theme: ${themeById(theme).name}. Click for the next theme; right-click for Appearance settings`}
          onClick={nextTheme}
          onContextMenu={(e) => { e.preventDefault(); setState({ dialog: { kind: 'appearance' } }); }}
        ><IconPalette /></button>
        <button className="iconbtn" title="Settings (Ctrl+,)" onClick={() => setState({ dialog: { kind: 'settings' } })}><IconGear /></button>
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
  const workspace = useStore((s) => s.workspace);
  const profile = useStore((s) => sessionProfile(s, activeSession(s)));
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
      {workspace === 'developer' && activeFile && cursor && <span className="item">Ln {cursor.line}, Col {cursor.col}</span>}
      {workspace === 'developer' && activeFile && <span className="item">{language ?? 'plain'}</span>}
      <span className="item">UTF-8</span>
      <span className="sep" />
      {workspace === 'command-center' && <><span className="item">Layout: 2×2</span><span className="sep" /></>}
      {session?.logging && <><span className="item" title={session.logging}>● Logging</span><span className="sep" /></>}
      <span className="item">
        <span className={`dot ${session?.state === 'connected' ? '' : 'off'}`} />{' '}
        {session?.kind === 'serial' && profile
          ? `Serial: ${profile.serial.baud}/${profile.serial.dataBits}${profile.serial.parity[0].toUpperCase()}${profile.serial.stopBits}`
          : `Target: ${session ? `${session.label} (${session.kind === 'ssh' ? 'SSH' : session.kind === 'local' ? 'Local' : 'Serial'})` : 'none'}`}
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

/** Files dropped on an SSH terminal: confirm where they go before anything is copied. */
function DropPromptBar() {
  const p = useStore((s) => s.dropPrompt);
  if (!p) return null;
  const names = p.files.map((f) => f.split(/[\\/]/).pop()).join(', ');
  return (
    <div className="notice drop-prompt" role="dialog" aria-label="Upload dropped files">
      <div>
        Upload <b>{p.files.length === 1 ? '1 file' : `${p.files.length} files`}</b> to <b>{p.label}</b>:<code>{p.display}</code>?
      </div>
      <div className="drop-names" title={p.files.join('\n')}>{names}</div>
      <div className="drop-actions">
        <span className="muted">Existing files are never overwritten.</span>
        <span className="spacer" />
        <button className="btn primary" autoFocus onClick={() => void confirmDrop()}>Upload</button>
        <button className="btn" onClick={cancelDrop}>Cancel</button>
      </div>
    </div>
  );
}

/** A question that needs an answer (close with unsaved work, existing download names, ...). */
function ConfirmBar() {
  const c = useStore((s) => s.confirm);
  const [checked, setChecked] = useState(false);
  useEffect(() => setChecked(false), [c]);
  if (!c) return null;
  const pick = (run: (checked: boolean) => void) => {
    setState({ confirm: null });
    run(checked);
  };
  return (
    <div className="notice drop-prompt confirm-bar" role="alertdialog" aria-label={c.title}>
      <div className="confirm-title">{c.title}</div>
      <div><b>{c.text}</b></div>
      {c.detail && c.detail.split('\n').map((l, i) => <div key={i} className="muted">{l}</div>)}
      <div className="drop-actions">
        {c.check && (
          <label className="confirm-check"><input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} /> {c.check}</label>
        )}
        <span className="spacer" />
        {c.actions.map((a, i) => (
          <button key={a.label} className={`btn ${a.kind ?? ''}`} autoFocus={i === 0 && a.kind !== 'danger'} onClick={() => pick(a.run)}>{a.label}</button>
        ))}
      </div>
    </div>
  );
}

function RightTabs() {
  const tab = useStore((s) => s.rightTab);
  return (
    <div className="panel right-tabs">
      <div className="panel-head tabs-head">
        <button className={`ptab ${tab === 'assistant' ? 'on' : ''}`} onClick={() => setState({ rightTab: 'assistant' })}><IconSpark width={15} height={15} /> AI Assistant</button>
        <button className={`ptab ${tab === 'media' ? 'on' : ''}`} onClick={() => setState({ rightTab: 'media' })}>♪ Media</button>
      </div>
      <div style={{ display: tab === 'assistant' ? 'contents' : 'none' }}><AssistantPanel embedded /></div>
      <MediaPanel visible={tab === 'media'} />
    </div>
  );
}

function useShortcuts() {
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const key = e.key.toLowerCase();
      if (e.shiftKey && key === 't') openSession('local', '');
      else if (e.shiftKey && key === 'n') setState({ dialog: { kind: 'profile', profile: blankProfile('ssh') } });
      else if (!e.shiftKey && key === ',') setState({ dialog: { kind: 'settings' } });
      else if (!e.shiftKey && ['1', '2', '3'].includes(key)) setState({ workspace: (['developer', 'command-center', 'serial'] as Workspace[])[Number(key) - 1] });
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, []);
}

export function App() {
  const workspace = useStore((s) => s.workspace);
  const serial = useSerialSession();
  const [left, setLeft] = useSize('ct2.left', 272);
  const [right, setRight] = useSize('ct2.right', 372);
  const [termFrac, setTermFrac] = useSize('ct2.term', 0.4);
  const center = useRef<HTMLDivElement>(null);
  useShortcuts();
  useAppearance();
  useEffect(() => installFileDrop(), []);

  // Git status refresh (cheap, local only).
  useEffect(() => {
    const t = setInterval(() => !document.hidden && backend.git().then((git) => setState({ git })).catch(() => {}), 5000);
    return () => clearInterval(t);
  }, []);

  // Opening a serial session from elsewhere doesn't switch workspaces; the
  // serial workspace follows the active serial session.
  useEffect(() => {
    const s = activeSession(getState());
    if (workspace === 'serial' && s && s.kind !== 'serial' && serial) setState({ activeSid: serial.sid });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspace]);

  const compact = useCompact();
  if (compact) {
    return (
      <>
        <div className={`app compact-app ws-${workspace}`}>
          <CompactApp />
          <Notice />
          <DropPromptBar />
          <ConfirmBar />
          <CrtFx />
        </div>
        <TerminalHost />
        <Dialogs />
        <ContextMenuHost />
        <Splash />
      </>
    );
  }

  let leftCol: React.ReactNode;
  let centerCol: React.ReactNode;
  let rightCol: React.ReactNode;
  if (workspace === 'command-center') {
    leftCol = (<><ConnectionsPanel /><ProjectPanel /></>);
    centerCol = <CommandCenter />;
    rightCol = (<><TelemetryPanel /><RightTabs /></>);
  } else if (workspace === 'serial') {
    leftCol = (<><ConnectionsPanel grow={!serial} /><SerialConfigPanel /></>);
    centerCol = <SerialConsole />;
    rightCol = serial ? (<><PortStatsPanel /><RightTabs /></>) : (<><TelemetryPanel /><RightTabs /></>);
  } else {
    leftCol = (<><ConnectionsPanel /><ProjectPanel /></>);
    centerCol = (
      <>
        <div className="col" style={{ flex: `${1 - termFrac} 1 0` }}><EditorPanel /></div>
        <div
          className="splitter-h"
          onPointerDown={drag('y', (d) => {
            const h = center.current?.clientHeight ?? 1;
            setTermFrac(Math.min(0.8, Math.max(0.15, termFrac - d / h)));
          })}
        />
        <div className="col" style={{ flex: `${termFrac} 1 0` }}><TerminalPanel /></div>
      </>
    );
    rightCol = (<><TelemetryPanel /><RightTabs /></>);
  }

  return (
    <>
      <div className={`app ws-${workspace}`}>
        <TitleBar />
        <div className="main" style={{ gridTemplateColumns: `${left}px 8px minmax(0,1fr) 8px ${right}px` }}>
          <div className="col" style={{ gap: 8 }}>{leftCol}</div>
          <div className="splitter-v" onPointerDown={drag('x', (d) => setLeft(Math.min(480, Math.max(200, left + d))))} />
          <div className="col" ref={center}>{centerCol}</div>
          <div className="splitter-v" onPointerDown={drag('x', (d) => setRight(Math.min(560, Math.max(280, right - d))))} />
          <div className="col" style={{ gap: 8 }}>{rightCol}</div>
        </div>
        <Notice />
        <DropPromptBar />
        <ConfirmBar />
        <TransfersPanel />
        <StatusBar />
        <CrtFx />
      </div>
      <TerminalHost />
      <Dialogs />
      <ContextMenuHost />
      <Splash />
    </>
  );
}
