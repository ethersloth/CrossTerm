import { useEffect, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { backend } from '../backend';
import { errText, getState, notify, openSession, sessionBadge, sessionTheme, setState, updateSession, useStore, type Session } from '../store';
import { applyTerminalAppearance, closeSession, ensureTerminal, focusTerminal, mountTerminal, reconnect, setPersistence, tabTitle } from '../term/manager';
import { CrtFx } from '../ui/CrtFx';
import { themeById } from '../theme/themes';
import { crtVars } from '../theme/appearance';
import { cancelUpload, colourKeyForSession, connColour, dismissUpload, selectSession, sessStyle, targetHost, terminalMayFocus } from '../session';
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

const units = ['B', 'KB', 'MB', 'GB'];
function bytes(n: number) {
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}
function clock(sec: number) {
  if (!isFinite(sec) || sec < 0) return '';
  const s = Math.round(sec);
  return s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Upload progress bars for one connection (terminal and Remote browser). */
export function UploadBars({ target }: { target: string | null | undefined }) {
  const jobs = useStore((s) => s.uploads);
  const mine = target ? jobs.filter((j) => j.target === target) : [];
  if (!mine.length) return null;
  return (
    <>
      {mine.map((j) => {
        const pct = j.phase === 'done' ? 100 : j.total ? Math.min(100, (j.done / j.total) * 100) : 0;
        // Speed over the last few seconds of confirmed bytes (needs 2 s of data).
        const moving = j.samples.filter((x) => x.b > 0);
        const first = moving[0];
        const last = moving[moving.length - 1];
        const rate = first && last && last.t - first.t >= 2000 ? ((last.b - first.b) * 1000) / (last.t - first.t) : 0;
        const left = rate > 0 ? clock((j.total - j.done) / rate) : '';
        const ended = j.phase === 'done' || j.phase === 'failed';
        return (
          <div key={j.job} className={`xfer-bar upload ${j.phase}`} role="status">
            <span className="chip accent">UPLOAD</span>
            <div className="upload-main">
              <div className="upload-line">
                {ended ? (
                  <span className="upload-detail" title={j.detail}>{j.detail}</span>
                ) : (
                  <>
                    <code>{j.file}</code>
                    {j.count > 1 && <span className="muted"> ({j.index}/{j.count})</span>}
                    <span className="muted"> → {j.label}:{j.display}</span>
                  </>
                )}
              </div>
              {!ended && (
                <div className="upload-line">
                  <div className="upload-track"><div className="upload-fill" style={{ width: `${pct}%` }} /></div>
                  <span className="upload-stats">
                    {j.phase === 'finishing' && j.done >= j.total
                      ? 'checking…'
                      : `${bytes(j.done)} / ${j.total ? bytes(j.total) : '…'}${rate > 0 ? ` · ${bytes(rate)}/s` : ''}${left ? ` · ${left} left` : ''}`}
                  </span>
                </div>
              )}
            </div>
            {ended ? (
              <button className="btn" onClick={() => dismissUpload(j.job)}>Dismiss</button>
            ) : (
              <button className="btn" onClick={() => cancelUpload(j.job)}>Cancel</button>
            )}
          </div>
        );
      })}
    </>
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

function SessionTab({ s, active }: { s: Session; active: boolean }) {
  const themeClass = useSessionThemeClass(s);
  const colour = useSessColour(s);
  const host = useStore((st) => (s.remote ? targetHost(st, s.remote) : ''));
  return (
    <div
      className={`tab ${active ? 'active' : ''} ${themeClass} ${colour ? 'sess-mark' : ''}`}
      style={sessStyle(colour)}
      onClick={() => selectSession(s.sid)}
      title={s.error ?? `${tabTitle(s)}${host ? ` · ${host}` : ''} · ${s.state}`}
    >
      <span className={`dot ${dotClass(s)}`} />
      <span>{tabTitle(s)}</span>
      <EnvBadge s={s} />
      {s.logging && <span className="chip" title={`Logging to ${s.logging}`}>LOG</span>}
      <span className="close" title="Close session" onClick={(e) => { e.stopPropagation(); closeSession(s.sid); }}>✕</span>
    </div>
  );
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
      {active?.kind === 'ssh' && <UploadBars target={active.remote} />}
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
                <span className="cc-title">{s ? tabTitle(s) : `Cell ${i + 1}`}</span>
                <EnvBadge s={s} />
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
