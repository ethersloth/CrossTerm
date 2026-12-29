import { useEffect, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { backend } from '../backend';
import { errText, getState, notify, openSession, sessionBadge, sessionTheme, setState, updateSession, useStore, type Session } from '../store';
import { applyTerminalAppearance, closeSession, defaultTitle, disconnectSession, ensureTerminal, focusTerminal, mountTerminal, reconnect, setPersistence, tabTitle } from '../term/manager';
import { CrtFx } from '../ui/CrtFx';
import { themeById } from '../theme/themes';
import { crtVars } from '../theme/appearance';
import {
  browseContext, browseSession, colourKeyForSession, connColour, duplicateSession, moveSession, moveToCommandCenter, openNewSession, renameSession, requestClose, selectSession, sessStyle, siblings,
  targetHost, terminalMayFocus,
} from '../session';
import { ask, groupKey } from '../store';
import { openMenu, openMenuAt, openMenuBelow, type MenuItem } from '../ui/ContextMenu';
import { TransferBars } from './Transfers';
import { IconFolder, IconMonitor, IconPlus, IconSerial, IconSplit, IconTerminal, IconTrash } from '../ui/icons';

export function KindIcon({ kind }: { kind: Session['kind'] }) {
  if (kind === 'serial') return <IconSerial />;
  if (kind === 'ssh') return <IconTerminal />;
  return <IconMonitor />;
}

export function dotClass(s: Session | undefined | null) {
  if (!s) return 'off';
  return s.state === 'connected' ? '' : s.state === 'error' ? 'bad' : s.state === 'connecting' ? 'warn' : 'off';
}

/** Starts terminals for new sessions and keeps their colours, fonts and effects in sync. */
export function TerminalHost() {
  const sessions = useStore((s) => s.sessions);
  const theme = useStore((s) => s.theme);
  const appearance = useStore((s) => s.appearance);
  const profiles = useStore((s) => s.profiles);
  useEffect(() => {
    sessions.forEach(ensureTerminal);
  }, [sessions]);
  useEffect(() => applyTerminalAppearance(), [theme, appearance, profiles, sessions]);
  const c = appearance.crt;
  useEffect(() => setPersistence(c.enabled && c.persistence && !c.reduceMotion), [c.enabled, c.persistence, c.reduceMotion]);
  return <div id="term-park" aria-hidden="true" />;
}

/** A connection's text label (e.g. PROD) with its colour as a marker, so it never relies on colour alone. */
export function EnvBadge({ s }: { s: Session | null | undefined }) {
  // Select primitives: a fresh object per read would make useSyncExternalStore loop.
  const label = useStore((st) => (s ? sessionBadge(st, s)?.label ?? '' : ''));
  const color = useStore((st) => (s ? (sessionBadge(st, s) ? connColour(st, colourKeyForSession(s)) : '') : ''));
  if (!label) return null;
  const b = { label, color };
  return (
    <span className="env-badge" style={b.color ? ({ '--badge': b.color } as React.CSSProperties) : undefined} title={`Connection label: ${b.label}`}>
      {b.label}
    </span>
  );
}

/** Theme class for a session that has its own look (empty when it follows the app). */
export function useSessionThemeClass(s: Session | null | undefined) {
  return useStore((st) => {
    if (!s) return '';
    const t = sessionTheme(st, s);
    return t === st.theme ? '' : `theme-${t}`;
  });
}

export function TermView({ sid, focus }: { sid: string; focus?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const exists = useStore((s) => s.sessions.some((x) => x.sid === sid));
  const session = useStore((s) => s.sessions.find((x) => x.sid === sid));
  const themeClass = useSessionThemeClass(session);
  // A connection with its own theme also gets that theme's default CRT levels.
  const fx = useStore((st) => {
    if (!themeClass || !st.appearance.crt.follow) return '';
    const t = themeById(sessionTheme(st, session ?? null));
    return JSON.stringify(crtVars(t.crt, t.ui['--accent']));
  });
  useEffect(() => {
    if (!host.current || !exists) return;
    // ensureTerminal runs in TerminalHost's effect; wait a frame for it.
    let undo = () => {};
    const raf = requestAnimationFrame(() => {
      undo = mountTerminal(sid, host.current!);
      if (focus && terminalMayFocus()) focusTerminal(sid);
    });
    return () => {
      cancelAnimationFrame(raf);
      undo();
    };
  }, [sid, exists, focus]);
  return (
    <div className={`term-host ${themeClass}`} data-drop-sid={sid} style={fx ? (JSON.parse(fx) as React.CSSProperties) : undefined} ref={host} onMouseDown={() => selectSession(sid)}>
      <CrtFx />
    </div>
  );
}

function XferBar({ s }: { s: Session }) {
  const x = s.xfer;
  if (!x) return null;
  const dismiss = () => updateSession(s.sid, { xfer: null });
  const cancel = () => backend.zmodemCancel(s.sid).catch((e) => notify(errText(e))).finally(dismiss);
  if (x.state === 'upload-request') {
    const choose = async () => {
      const picked = await openDialog({ multiple: true, directory: false, title: `Send files to ${s.label} (ZModem)` });
      const files = Array.isArray(picked) ? picked : picked ? [picked] : [];
      if (!files.length) return;
      backend.zmodemSend(s.sid, files).catch((e) => notify(errText(e)));
    };
    return (
      <div className="xfer-bar">
        <span className="chip accent">ZMODEM</span>
        <span>{s.label} is waiting for a file (rz).</span>
        <span className="spacer" />
        <button className="btn primary" onClick={choose}>Choose files…</button>
        <button className="btn" onClick={cancel}>Decline</button>
      </div>
    );
  }
  const running = x.state === 'receiving' || x.state === 'sending';
  return (
    <div className={`xfer-bar ${x.state}`}>
      <span className="chip accent">ZMODEM</span>
      <span>
        {x.state === 'receiving' && <>Receiving into <code>{x.detail}</code>…</>}
        {x.state === 'sending' && <>Sending {x.detail.split('\n').length} file(s)…</>}
        {x.state === 'done' && <>Transfer complete · <code>{x.detail.split('\n')[0]}</code>{x.detail.split('\n')[1] ? ` · ${x.detail.split('\n')[1]}` : ''}</>}
        {x.state === 'failed' && <>Transfer failed · {x.detail.split('\n').slice(1).join(' ') || 'see terminal'}</>}
      </span>
      <span className="spacer" />
      {running ? <button className="btn" onClick={cancel}>Cancel</button> : <button className="btn" onClick={dismiss}>Dismiss</button>}
    </div>
  );
}

function SessionStateBar({ s }: { s: Session }) {
  if (s.state !== 'closed' && s.state !== 'error') return null;
  return (
    <div className="xfer-bar closed">
      <span className={`dot ${dotClass(s)}`} />
      <span>{s.state === 'error' ? `Could not open: ${s.error}` : 'Session ended.'}</span>
      <span className="spacer" />
      <button className="btn primary" onClick={() => reconnect(s.sid)}>{s.open === 'setup' ? 'Run again' : 'Reconnect'}</button>
      <button className="btn" onClick={() => closeSession(s.sid)}>Close</button>
    </div>
  );
}

/** A session's connection colour (empty for local shells). */
export function useSessColour(s: Session | null | undefined) {
  return useStore((st) => (s ? connColour(st, colourKeyForSession(s)) : ''));
}

/** Starts renaming a tab (from its menu); the tab shows an input. */
export function startRename(sid: string) {
  window.dispatchEvent(new CustomEvent('ct-rename-tab', { detail: sid }));
}

/** Reconnects one session in place; a live one is asked about first (its shell ends). */
export function reconnectSession(sid: string) {
  const st = getState();
  const s = st.sessions.find((x) => x.sid === sid);
  if (!s) return;
  if (s.state !== 'connected' && s.state !== 'connecting') return reconnect(sid);
  ask({
    title: 'Reconnect session',
    text: `Reconnect ${tabTitle(s)}?`,
    detail: 'Its shell and anything running in it end; a new login starts in the same tab. Other sessions are not affected.',
    actions: [
      { label: 'Reconnect', kind: 'danger', run: () => { disconnectSession(sid); reconnect(sid); } },
      { label: 'Cancel', run: () => {} },
    ],
  });
}

/** Move to Command Center; with every pane in use, asks which pane to replace. */
export function sendToCommandCenter(sid: string, x: number, y: number) {
  if (moveToCommandCenter(sid) !== false) return;
  const st = getState();
  openMenuAt(x, y, [
    { header: 'Every pane is in use. Replace which one?' },
    ...st.grid.map((g, i): MenuItem => {
      const o = st.sessions.find((v) => v.sid === g);
      return { label: `Pane ${i + 1}: ${o ? tabTitle(o) : 'empty'}`, onClick: () => moveToCommandCenter(sid, i), hint: 'The session there stays open; it only leaves the pane.' };
    }),
    'sep',
    { label: 'Cancel', onClick: () => {} },
  ]);
}

const canBrowse = (s: Session | undefined | null) => !!s && s.open !== 'setup' && (s.kind === 'local' || (s.kind === 'ssh' && !!s.remote));

export function tabMenu(s: Session, x: number, y: number): MenuItem[] {
  const st = getState();
  const i = st.sessions.findIndex((v) => v.sid === s.sid);
  const host = s.remote ? targetHost(st, s.remote) : '';
  const live = s.state === 'connected' || s.state === 'connecting';
  const others = st.sessions.filter((v) => v.sid !== s.sid).map((v) => v.sid);
  return [
    { header: `${defaultTitle(s)}${host ? ` · ${host}` : ''}` },
    { label: 'Duplicate Session', onClick: () => duplicateSession(s.sid), disabled: s.open === 'setup', hint: 'A new, independent terminal on the same connection' },
    { label: 'Rename Tab…', onClick: () => startRename(s.sid) },
    { label: 'Browse Session Files', onClick: () => void browseSession(s.sid), disabled: !canBrowse(s) },
    { label: st.grid.includes(s.sid) ? 'Show in Command Center' : 'Move to Command Center', onClick: () => sendToCommandCenter(s.sid, x, y) },
    'sep',
    { label: 'Move Tab Left', onClick: () => moveSession(s.sid, -1), disabled: i <= 0 },
    { label: 'Move Tab Right', onClick: () => moveSession(s.sid, 1), disabled: i < 0 || i >= st.sessions.length - 1 },
    { label: 'Reconnect Session', onClick: () => reconnectSession(s.sid), disabled: s.kind === 'serial' && live },
    'sep',
    { label: 'Close Tab', onClick: () => requestClose([s.sid], 'close') },
    { label: 'Close Other Tabs', onClick: () => requestClose(others, 'close', true), disabled: !others.length },
    { label: 'Disconnect Session', danger: true, onClick: () => requestClose([s.sid], 'disconnect'), disabled: !live || s.kind === 'serial' },
  ];
}

function SessionTab({ s, active }: { s: Session; active: boolean }) {
  const themeClass = useSessionThemeClass(s);
  const colour = useSessColour(s);
  const host = useStore((st) => (s.remote ? targetHost(st, s.remote) : ''));
  // Numbering depends on the other sessions of the connection.
  const title = useStore(() => tabTitle(s));
  const plain = useStore(() => defaultTitle(s));
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    const on = (e: Event) => (e as CustomEvent<string>).detail === s.sid && setEditing(true);
    window.addEventListener('ct-rename-tab', on);
    return () => window.removeEventListener('ct-rename-tab', on);
  }, [s.sid]);
  const commit = (v: string | null) => {
    if (v !== null) renameSession(s.sid, v);
    setEditing(false);
  };
  return (
    <div
      className={`tab ${active ? 'active' : ''} ${themeClass} ${colour ? 'sess-mark' : ''}`}
      style={sessStyle(colour)}
      onClick={() => selectSession(s.sid)}
      onDoubleClick={() => setEditing(true)}
      onContextMenu={(e) => openMenu(e, tabMenu(s, e.clientX, e.clientY))}
      title={s.error ?? `${title}${s.title ? `\n${plain}` : ''}${host ? ` · ${host}` : ''} · ${s.state}\nDouble-click to rename; right-click for more`}
    >
      <span className={`dot ${dotClass(s)}`} />
      {editing ? (
        <input
          className="tab-rename"
          autoFocus
          defaultValue={s.title ?? ''}
          placeholder={plain}
          aria-label="Tab name (empty for the default)"
          onClick={(e) => e.stopPropagation()}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') commit(e.currentTarget.value);
            if (e.key === 'Escape') commit(null);
          }}
          onBlur={(e) => commit(e.currentTarget.value)}
        />
      ) : (
        <span>{title}</span>
      )}
      <EnvBadge s={s} />
      {s.logging && <span className="chip" title={`Logging to ${s.logging}`}>LOG</span>}
      <span className="close" title="Close session" onClick={(e) => { e.stopPropagation(); requestClose([s.sid], 'close'); }}>✕</span>
    </div>
  );
}

/** Connections offered by the + menu: profiles and ~/.ssh/config hosts, with their open session counts. */
function connectionItems(): MenuItem[] {
  const st = getState();
  const count = (open: 'profile' | 'alias', target: string) => siblings(st, { open, target }).filter((v) => v.state === 'connected').length;
  const n = (k: number) => (k ? ` (${k} open)` : '');
  const profiled = new Set(st.profiles.filter((p) => p.kind === 'ssh').map((p) => p.ssh.host));
  const aliases = (st.inventory?.ssh ?? []).filter((h) => !profiled.has(h.alias));
  const items: MenuItem[] = [{ header: 'Open a new session of…' }];
  for (const p of st.profiles) items.push({ label: `${p.name}${n(count('profile', p.id))}`, onClick: () => openNewSession('profile', p.id), hint: p.kind.toUpperCase() });
  for (const h of aliases) items.push({ label: `${h.alias}${n(count('alias', h.alias))}`, onClick: () => openNewSession('alias', h.alias), hint: 'SSH · ~/.ssh/config' });
  if (items.length === 1) items.push({ label: 'No saved connections yet', onClick: () => {}, disabled: true });
  return items;
}

function newTerminalMenu(e: React.MouseEvent) {
  const st = getState();
  const a = st.sessions.find((v) => v.sid === st.activeSid);
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  if (!a) {
    openMenuBelow(e, [{ label: 'New Local Terminal', onClick: () => openNewSession('local', '') }, 'sep', ...connectionItems()]);
    return;
  }
  const same = (a.open === 'profile' || a.open === 'alias') ? a : null;
  openMenuBelow(e, [
    { header: 'New Terminal' },
    ...(same ? [{ label: `New Session: ${a.label}`, onClick: () => openNewSession(same.open as 'profile' | 'alias', same.target), hint: `${siblings(st, same).length} open now` } as MenuItem] : []),
    { label: 'New Local Terminal', onClick: () => openNewSession('local', '') },
    { label: 'Select Saved Connection…', onClick: () => openMenuAt(r.left, r.bottom + 2, connectionItems()) },
  ]);
}

export function SessionTabs({ extra }: { extra?: React.ReactNode }) {
  const sessions = useStore((s) => s.sessions);
  const activeSid = useStore((s) => s.activeSid);
  return (
    <div className="tabs">
      {sessions.map((s) => <SessionTab key={s.sid} s={s} active={s.sid === activeSid} />)}
      {sessions.length === 0 && <div className="tab active"><KindIcon kind="local" /> Terminal</div>}
      <div className="tab-actions">
        {extra}
        <button className="iconbtn small" title="New terminal: another session of this connection, a local shell, or a saved connection (Ctrl+Shift+T: local shell)" onClick={newTerminalMenu}><IconPlus /></button>
        <button className="iconbtn small" title="Close active session" disabled={!activeSid} onClick={() => activeSid && requestClose([activeSid], 'close')}><IconTrash /></button>
      </div>
    </div>
  );
}

export function TerminalPanel() {
  const sessions = useStore((s) => s.sessions);
  const activeSid = useStore((s) => s.activeSid);
  const active = sessions.find((s) => s.sid === activeSid);
  const user = useStore((s) => s.info?.user);

  return (
    <div className="panel" style={{ flex: 1 }}>
      <SessionTabs
        extra={
          <button className="iconbtn small" title="Command Center (2×2)" onClick={() => setState({ workspace: 'command-center' })}><IconSplit /></button>
        }
      />
      {active && <XferBar s={active} />}
      {active?.kind === 'ssh' && <TransferBars target={active.remote} />}
      {active && <SessionStateBar s={active} />}
      {active ? (
        <TermView key={active.sid} sid={active.sid} focus />
      ) : (
        <div className="term-host">
          <div className="launcher" style={{ background: 'transparent' }}>
            <div style={{ color: 'var(--muted)', fontSize: 13 }}>
              No sessions{user ? ` for ${user}` : ''}. Double-click a connection on the left or press <span className="key">+</span> for a local shell.
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function CellPicker({ index }: { index: number }) {
  const sessions = useStore((s) => s.sessions);
  const profiles = useStore((s) => s.profiles);
  const grid = useStore((s) => s.grid);
  const [val, setVal] = useState('');
  const assign = (v: string) => {
    setVal('');
    if (!v) return;
    let sid = v;
    if (v === 'new:local') sid = openSession('local', '');
    else if (v.startsWith('new:profile:')) sid = openSession('profile', v.slice(12));
    if (!sid) return;
    setState((s) => {
      const g = s.grid.map((x) => (x === sid ? null : x));
      g[index] = sid;
      return { grid: g, activeSid: sid };
    });
  };
  return (
    <select className="cell-picker" value={val} onChange={(e) => assign(e.target.value)} aria-label={`Session for cell ${index + 1}`}>
      <option value="">{grid[index] ? 'Switch…' : 'Choose session…'}</option>
      {sessions.length > 0 && (
        <optgroup label="Open sessions">
          {sessions.map((s) => <option key={s.sid} value={s.sid}>{tabTitle(s)}</option>)}
        </optgroup>
      )}
      <optgroup label="Connect">
        <option value="new:local">Local shell</option>
        {profiles.map((p) => <option key={p.id} value={`new:profile:${p.id}`}>{p.name} ({p.kind.toUpperCase()})</option>)}
      </optgroup>
    </select>
  );
}

/** Folder button of a Command Center pane: pins the file browser to that pane's session. */
function PaneFolderButton({ s, pane }: { s: Session | undefined; pane: number }) {
  const browsed = useStore((st) => browseContext(st)?.sid ?? null);
  const shown = useStore((st) => (st.workspace === 'command-center' ? st.ccLeftTab : st.leftTab) === 'remote');
  const ok = canBrowse(s);
  const why = !s ? 'No session in this pane' : s.kind === 'serial' ? 'Serial connections have no file system to browse' : s.open === 'setup' ? 'Setup terminals have no files to browse' : '';
  const on = ok && browsed === s!.sid && shown;
  return (
    <button
      className={`iconbtn small cc-folder ${on ? 'on' : ''}`}
      disabled={!ok}
      aria-pressed={on}
      aria-label={`Files of pane ${pane + 1}`}
      title={ok ? `${s!.kind === 'local' ? 'Local' : 'Remote'} files of ${tabTitle(s!)} (Pane ${pane + 1}), in the panel at the bottom left${s!.kind === 'ssh' && s!.state !== 'connected' ? ' · disconnected' : ''}` : why}
      onClick={() => s && void browseSession(s.sid)}
    >
      <IconFolder />
    </button>
  );
}

export function CommandCenter() {
  const grid = useStore((s) => s.grid);
  const sessions = useStore((s) => s.sessions);
  const activeSid = useStore((s) => s.activeSid);
  // Connection colour per cell (a string so unrelated changes don't redraw the grid).
  const colours: string[] = JSON.parse(
    useStore((st) => JSON.stringify(st.grid.map((sid) => {
      const x = st.sessions.find((y) => y.sid === sid);
      return x ? connColour(st, colourKeyForSession(x)) : '';
    }))),
  );
  // Cells drop sessions that have since been closed.
  useEffect(() => {
    const ids = new Set(sessions.map((s) => s.sid));
    if (getState().grid.some((g) => g && !ids.has(g))) setState((s) => ({ grid: s.grid.map((g) => (g && ids.has(g) ? g : null)) }));
  }, [sessions]);

  return (
    <div className="panel cc" style={{ flex: 1 }}>
      <SessionTabs />
      <div className="cc-grid">
        {grid.map((sid, i) => {
          const s = sessions.find((x) => x.sid === sid);
          return (
            <div key={i} className={`cc-cell ${s && s.sid === activeSid ? 'active' : ''}`}>
              <div className={`cc-head ${colours[i] ? 'sess-mark' : ''}`} style={sessStyle(colours[i])}>
                <span className={`dot ${dotClass(s)}`} />
                {s ? <KindIcon kind={s.kind} /> : null}
                <span className="cc-title" onContextMenu={(e) => s && openMenu(e, tabMenu(s, e.clientX, e.clientY))} title={s ? `Pane ${i + 1} · ${defaultTitle(s)}` : undefined}>{s ? tabTitle(s) : `Pane ${i + 1}`}</span>
                <EnvBadge s={s} />
                <span className="spacer" />
                <PaneFolderButton s={s} pane={i} />
                <CellPicker index={i} />
                {s && (
                  <button className="iconbtn small" title="Remove from grid (session stays open)" onClick={() => setState((st) => ({ grid: st.grid.map((g, j) => (j === i ? null : g)) }))}>✕</button>
                )}
              </div>
              {s && <XferBar s={s} />}
              {s?.kind === 'ssh' && <TransferBars target={s.remote} />}
              {s && <SessionStateBar s={s} />}
              {s ? <TermView key={s.sid} sid={s.sid} /> : <div className="cc-empty">Choose a session or connection for this cell.</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
