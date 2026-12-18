import { useEffect, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { backend } from '../backend';
import { errText, getState, notify, openSession, setState, updateSession, useStore, type Session } from '../store';
import { closeSession, ensureTerminal, focusTerminal, mountTerminal, reconnect, setTerminalTheme, tabTitle } from '../term/manager';
import { IconMonitor, IconPlus, IconSerial, IconSplit, IconTerminal, IconTrash } from '../ui/icons';

export function KindIcon({ kind }: { kind: Session['kind'] }) {
  if (kind === 'serial') return <IconSerial />;
  if (kind === 'ssh') return <IconTerminal />;
  return <IconMonitor />;
}

export function dotClass(s: Session | undefined | null) {
  if (!s) return 'off';
  return s.state === 'connected' ? '' : s.state === 'error' ? 'bad' : s.state === 'connecting' ? 'warn' : 'off';
}

/** Starts terminals for new sessions and keeps their colours in sync. */
export function TerminalHost() {
  const sessions = useStore((s) => s.sessions);
  const theme = useStore((s) => s.theme);
  useEffect(() => {
    sessions.forEach(ensureTerminal);
  }, [sessions]);
  useEffect(() => setTerminalTheme(theme), [theme]);
  return <div id="term-park" aria-hidden="true" />;
}

export function TermView({ sid, focus }: { sid: string; focus?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const exists = useStore((s) => s.sessions.some((x) => x.sid === sid));
  useEffect(() => {
    if (!host.current || !exists) return;
    // ensureTerminal runs in TerminalHost's effect; wait a frame for it.
    let undo = () => {};
    const raf = requestAnimationFrame(() => {
      undo = mountTerminal(sid, host.current!);
      if (focus) focusTerminal(sid);
    });
    return () => {
      cancelAnimationFrame(raf);
      undo();
    };
  }, [sid, exists, focus]);
  return <div className="term-host" ref={host} onMouseDown={() => setState({ activeSid: sid })} />;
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

export function SessionTabs({ extra }: { extra?: React.ReactNode }) {
  const sessions = useStore((s) => s.sessions);
  const activeSid = useStore((s) => s.activeSid);
  return (
    <div className="tabs">
      {sessions.map((s) => (
        <div key={s.sid} className={`tab ${s.sid === activeSid ? 'active' : ''}`} onClick={() => setState({ activeSid: s.sid })} title={s.error ?? tabTitle(s)}>
          <span className={`dot ${dotClass(s)}`} />
          <span>{tabTitle(s)}</span>
          {s.logging && <span className="chip" title={`Logging to ${s.logging}`}>LOG</span>}
          <span className="close" title="Close session" onClick={(e) => { e.stopPropagation(); closeSession(s.sid); }}>✕</span>
        </div>
      ))}
      {sessions.length === 0 && <div className="tab active"><KindIcon kind="local" /> Terminal</div>}
      <div className="tab-actions">
        {extra}
        <button className="iconbtn small" title="New local shell (Ctrl+Shift+T)" onClick={() => openSession('local', '')}><IconPlus /></button>
        <button className="iconbtn small" title="Close active session" disabled={!activeSid} onClick={() => activeSid && closeSession(activeSid)}><IconTrash /></button>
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

export function CommandCenter() {
  const grid = useStore((s) => s.grid);
  const sessions = useStore((s) => s.sessions);
  const activeSid = useStore((s) => s.activeSid);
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
              <div className="cc-head">
                <span className={`dot ${dotClass(s)}`} />
                {s ? <KindIcon kind={s.kind} /> : null}
                <span className="cc-title">{s ? tabTitle(s) : `Cell ${i + 1}`}</span>
                <span className="spacer" />
                <CellPicker index={i} />
                {s && (
                  <button className="iconbtn small" title="Remove from grid (session stays open)" onClick={() => setState((st) => ({ grid: st.grid.map((g, j) => (j === i ? null : g)) }))}>✕</button>
                )}
              </div>
              {s && <XferBar s={s} />}
              {s && <SessionStateBar s={s} />}
              {s ? <TermView key={s.sid} sid={s.sid} /> : <div className="cc-empty">Choose a session or connection for this cell.</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
