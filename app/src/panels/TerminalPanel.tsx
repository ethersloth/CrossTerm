import { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { backend } from '../backend';
import { getState, openSession, setState, updateSession, useStore, type Session, type Theme } from '../store';
import { IconDots, IconMonitor, IconPlus, IconSerial, IconTerminal, IconTrash } from '../ui/icons';

export const xtermThemes: Record<Theme, Record<string, string>> = {
  vapor: {
    background: '#090816', foreground: '#e3dcff', cursor: '#6ff2ea', cursorAccent: '#090816',
    selectionBackground: '#e070ff55',
    black: '#1b1730', red: '#ff5f7a', green: '#4cf08c', yellow: '#ffc45e', blue: '#7aa6ff', magenta: '#e070ff', cyan: '#6ff2ea', white: '#d9d2f5',
    brightBlack: '#5b5385', brightRed: '#ff8aa0', brightGreen: '#8cffb4', brightYellow: '#ffd98a', brightBlue: '#a8c4ff', brightMagenta: '#f0a0ff', brightCyan: '#a5fff8', brightWhite: '#ffffff',
  },
  phosphor: {
    background: '#07110b', foreground: '#cfe9cf', cursor: '#8ff0a8', cursorAccent: '#07110b',
    selectionBackground: '#8ff0a840',
    black: '#0f1f15', red: '#ff6b5e', green: '#8ff0a8', yellow: '#ffbf5a', blue: '#7fc8b0', magenta: '#d2a8d8', cyan: '#9fe6d6', white: '#d6e8d0',
    brightBlack: '#4b6a55', brightRed: '#ff978c', brightGreen: '#b9ffcb', brightYellow: '#ffd690', brightBlue: '#a9e2cf', brightMagenta: '#e8c6ec', brightCyan: '#c4fff1', brightWhite: '#f4fff0',
  },
};

interface Live {
  term: Terminal;
  fit: FitAddon;
  el: HTMLDivElement;
  dispose: () => void;
}
const live = new Map<string, Live>();

function KindIcon({ kind }: { kind: Session['kind'] }) {
  if (kind === 'serial') return <IconSerial />;
  if (kind === 'ssh') return <IconTerminal />;
  return <IconMonitor />;
}

export function tabTitle(s: Session) {
  if (s.kind === 'ssh') return `SSH: ${s.label}`;
  if (s.kind === 'serial') return `Serial: ${s.label}`;
  return s.label;
}

export function closeSession(sid: string) {
  backend.kill(sid).catch(() => {});
  live.get(sid)?.dispose();
  live.delete(sid);
  setState((s) => {
    const sessions = s.sessions.filter((x) => x.sid !== sid);
    return { sessions, activeSid: s.activeSid === sid ? (sessions.at(-1)?.sid ?? null) : s.activeSid };
  });
}

export function TerminalPanel() {
  const sessions = useStore((s) => s.sessions);
  const activeSid = useStore((s) => s.activeSid);
  const theme = useStore((s) => s.theme);
  const host = useRef<HTMLDivElement>(null);

  // Create terminals for new sessions; keep existing ones alive while hidden.
  useEffect(() => {
    for (const s of sessions) {
      if (live.has(s.sid) || !host.current) continue;
      const el = document.createElement('div');
      el.className = 'xterm-pane';
      host.current.appendChild(el);
      const term = new Terminal({
        fontFamily: "'IBM Plex Mono', monospace",
        fontSize: 14,
        lineHeight: 1.15,
        cursorBlink: true,
        cursorStyle: 'block',
        scrollback: 10000,
        allowProposedApi: false,
        theme: xtermThemes[getState().theme],
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(el);
      try {
        term.loadAddon(new WebglAddon());
      } catch {
        /* canvas fallback */
      }
      fit.fit();
      const offData = backend.onPtyData(s.sid, (d) => term.write(d));
      const offExit = backend.onPtyExit(s.sid, (code) => {
        term.write(`\r\n\x1b[2m[session ended · exit ${code}]\x1b[0m\r\n`);
        updateSession(s.sid, { state: 'closed' });
      });
      const input = term.onData((d) => backend.write(s.sid, d));
      const resize = term.onResize(({ cols, rows }) => backend.resize(s.sid, cols, rows));
      backend
        .spawn(s.sid, s.kind, s.target, term.cols, term.rows)
        .then(() => updateSession(s.sid, { state: 'connected' }))
        .catch((e) => {
          term.write(`\x1b[31m${String(e.message ?? e)}\x1b[0m\r\n`);
          updateSession(s.sid, { state: 'error', error: String(e.message ?? e) });
        });
      live.set(s.sid, {
        term, fit, el,
        dispose: () => {
          offData(); offExit(); input.dispose(); resize.dispose(); term.dispose(); el.remove();
        },
      });
    }
  }, [sessions]);

  // Show the active one, refit on layout changes.
  useEffect(() => {
    for (const [sid, l] of live) l.el.classList.toggle('hidden', sid !== activeSid);
    const l = activeSid ? live.get(activeSid) : null;
    if (l) requestAnimationFrame(() => { l.fit.fit(); l.term.focus(); });
  }, [activeSid, sessions.length]);

  useEffect(() => {
    if (!host.current) return;
    const ro = new ResizeObserver(() => {
      const l = getState().activeSid ? live.get(getState().activeSid!) : null;
      l?.fit.fit();
    });
    ro.observe(host.current);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    for (const l of live.values()) l.term.options.theme = xtermThemes[theme];
  }, [theme]);

  const shell = useStore((s) => s.info?.user);

  return (
    <div className="panel" style={{ flex: 1 }}>
      <div className="tabs">
        {sessions.map((s) => (
          <div key={s.sid} className={`tab ${s.sid === activeSid ? 'active' : ''}`} onClick={() => setState({ activeSid: s.sid })}>
            <span className={`dot ${s.state === 'connected' ? '' : s.state === 'error' ? 'bad' : s.state === 'connecting' ? 'warn' : 'off'}`} />
            <span>{tabTitle(s)}</span>
            <span className="close" title="Close session" onClick={(e) => { e.stopPropagation(); closeSession(s.sid); }}>✕</span>
          </div>
        ))}
        {sessions.length === 0 && <div className="tab active"><KindIcon kind="local" /> Terminal</div>}
        <div className="tab-actions">
          <button className="iconbtn small" title="New local shell" onClick={() => openSession('local', '', 'Local')}><IconPlus /></button>
          <button className="iconbtn small" title="Close active session" disabled={!activeSid} onClick={() => activeSid && closeSession(activeSid)}><IconTrash /></button>
          <button className="iconbtn small" title="More"><IconDots /></button>
        </div>
      </div>
      <div className="term-host" ref={host}>
        {sessions.length === 0 && (
          <div className="launcher" style={{ background: 'transparent' }}>
            <div style={{ color: 'var(--muted)', fontSize: 13 }}>
              No sessions{shell ? ` for ${shell}` : ''}. Pick a connection on the left or press <span className="key">+</span> for a local shell.
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
