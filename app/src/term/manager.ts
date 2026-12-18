// Terminal manager: one xterm per session, alive while the session exists and
// mountable into any container (a tab, a Command Center cell). Also owns the
// serial monitor buffer and byte counters for the Serial Diagnostics view.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { backend } from '../backend';
import { errText, getState, notify, sessionProfile, setState, updateSession, type Session, type Theme } from '../store';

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

export interface MonitorEntry {
  t: number;
  dir: 'RX' | 'TX' | 'EV';
  bytes: Uint8Array;
  text?: string;
}

interface Live {
  term: Terminal;
  fit: FitAddon;
  el: HTMLDivElement;
  dispose: () => void;
  monitor: MonitorEntry[];
  stats: { rx: number; tx: number };
  rxPending: number[];
  rxTimer?: number;
}

const live = new Map<string, Live>();
const monitorSubs = new Set<() => void>();
const MONITOR_MAX = 4000;

export function onMonitor(cb: () => void) {
  monitorSubs.add(cb);
  return () => {
    monitorSubs.delete(cb);
  };
}
function pingMonitor() {
  monitorSubs.forEach((f) => f());
}
export function monitorOf(sid: string) {
  const l = live.get(sid);
  return l ? { entries: l.monitor, stats: l.stats } : null;
}
function pushMonitor(l: Live, e: MonitorEntry) {
  l.monitor.push(e);
  if (l.monitor.length > MONITOR_MAX) l.monitor.splice(0, l.monitor.length - MONITOR_MAX);
  pingMonitor();
}
function flushRx(l: Live) {
  clearTimeout(l.rxTimer);
  l.rxTimer = undefined;
  if (!l.rxPending.length) return;
  pushMonitor(l, { t: Date.now(), dir: 'RX', bytes: Uint8Array.from(l.rxPending) });
  l.rxPending = [];
}
export function monitorEvent(sid: string, text: string) {
  const l = live.get(sid);
  if (l) pushMonitor(l, { t: Date.now(), dir: 'EV', bytes: new Uint8Array(), text });
}
export function clearMonitor(sid: string) {
  const l = live.get(sid);
  if (l) {
    l.monitor = [];
    pingMonitor();
  }
}

const enc = new TextEncoder();

function lineEnding(sess: Session) {
  const p = sessionProfile(getState(), sess);
  return p?.serial.lineEnding === 'lf' ? '\n' : p?.serial.lineEnding === 'crlf' ? '\r\n' : '\r';
}

/** Send keystrokes/text to a session. Serial input gets the profile's line ending. */
export function sendToSession(sid: string, data: string) {
  const sess = getState().sessions.find((s) => s.sid === sid);
  if (!sess || sess.state !== 'connected') {
    notify('That session is not connected.');
    return Promise.resolve();
  }
  const l = live.get(sid);
  if (sess.kind === 'serial') {
    const out = data.replace(/\r\n|\r|\n/g, lineEnding(sess));
    const p = sessionProfile(getState(), sess);
    if (l) {
      l.stats.tx += enc.encode(out).length;
      pushMonitor(l, { t: Date.now(), dir: 'TX', bytes: enc.encode(out) });
      if (p?.serial.localEcho) l.term.write(out.replace(/\r(?!\n)/g, '\r\n'));
    }
    return backend.write(sid, out).catch((e) => notify(errText(e)));
  }
  return backend.write(sid, data).catch((e) => notify(errText(e)));
}

/** Raw bytes for serial (hex send). */
export function sendBytes(sid: string, bytes: Uint8Array) {
  const l = live.get(sid);
  if (l) {
    l.stats.tx += bytes.length;
    pushMonitor(l, { t: Date.now(), dir: 'TX', bytes });
  }
  return backend.writeBytes(sid, bytes).catch((e) => notify(errText(e)));
}

function b64bytes(b64: string) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function ensureTerminal(s: Session) {
  if (live.has(s.sid)) return;
  const el = document.createElement('div');
  el.className = 'xterm-pane';
  // Park off-screen until a view mounts it (xterm needs a DOM parent to open).
  const park = document.getElementById('term-park')!;
  park.appendChild(el);
  const term = new Terminal({
    fontFamily: "'IBM Plex Mono', monospace",
    fontSize: 14,
    lineHeight: 1.15,
    cursorBlink: true,
    cursorStyle: 'block',
    scrollback: 10000,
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
  const l: Live = { term, fit, el, dispose: () => {}, monitor: [], stats: { rx: 0, tx: 0 }, rxPending: [] };
  live.set(s.sid, l);

  const offData = backend.onData(s.sid, (d) => term.write(d));
  const offBin = backend.onBinary(s.sid, (b64) => {
    const bytes = b64bytes(b64);
    term.write(bytes);
    l.stats.rx += bytes.length;
    for (const b of bytes) {
      l.rxPending.push(b);
      if (b === 0x0a || l.rxPending.length >= 96) flushRx(l);
    }
    if (l.rxPending.length && !l.rxTimer) l.rxTimer = window.setTimeout(() => flushRx(l), 120);
  });
  const offExit = backend.onExit(s.sid, (code) => {
    term.write(`\r\n\x1b[2m[session ended${code >= 0 ? ` · exit ${code}` : ''}]\x1b[0m\r\n`);
    updateSession(s.sid, { state: 'closed', xfer: null });
    monitorEvent(s.sid, 'Session closed');
  });
  const offXfer = backend.onXfer(s.sid, (e) => {
    updateSession(s.sid, { xfer: e });
    if (e.state === 'done') notify(`ZModem transfer finished${e.detail ? `: ${e.detail.split('\n')[0]}` : ''}`, 'info');
    if (e.state === 'failed') notify(`ZModem transfer failed: ${e.detail.split('\n').slice(-1)[0] || 'see terminal'}`);
  });
  const input = term.onData((d) => {
    if (getState().sessions.find((x) => x.sid === s.sid)?.state === 'connected') sendToSession(s.sid, d);
  });
  const resize = term.onResize(({ cols, rows }) => backend.resize(s.sid, cols, rows).catch(() => {}));
  l.dispose = () => {
    offData(); offBin(); offExit(); offXfer(); input.dispose(); resize.dispose(); term.dispose(); el.remove();
    clearTimeout(l.rxTimer);
  };

  try {
    fit.fit();
  } catch {
    /* not laid out yet */
  }
  backend
    .open(s.sid, s.open, s.target, Math.max(term.cols, 20), Math.max(term.rows, 5))
    .then((o) => {
      updateSession(s.sid, { state: 'connected', logging: o.logging, label: o.label });
      if (o.logging) term.write(`\x1b[2m[logging to ${o.logging}]\x1b[0m\r\n`);
      if (s.kind === 'serial') {
        const p = sessionProfile(getState(), s);
        monitorEvent(s.sid, `Port opened: ${p?.serial.port} (${p?.serial.baud} ${p?.serial.dataBits}${(p?.serial.parity ?? 'n')[0].toUpperCase()}${p?.serial.stopBits})`);
      }
    })
    .catch((e) => {
      term.write(`\x1b[31m${errText(e)}\x1b[0m\r\n`);
      updateSession(s.sid, { state: 'error', error: errText(e) });
      monitorEvent(s.sid, `Open failed: ${errText(e)}`);
    });
}

export function mountTerminal(sid: string, host: HTMLElement) {
  const l = live.get(sid);
  if (!l) return () => {};
  host.appendChild(l.el);
  l.el.classList.remove('hidden');
  const refit = () => {
    try {
      l.fit.fit();
    } catch {
      /* hidden */
    }
  };
  requestAnimationFrame(refit);
  const ro = new ResizeObserver(refit);
  ro.observe(host);
  return () => {
    ro.disconnect();
    if (l.el.parentElement === host) document.getElementById('term-park')?.appendChild(l.el);
  };
}

export function focusTerminal(sid: string) {
  live.get(sid)?.term.focus();
}

export function setTerminalTheme(theme: Theme) {
  for (const l of live.values()) l.term.options.theme = xtermThemes[theme];
}

export function closeSession(sid: string) {
  backend.close(sid).catch(() => {});
  live.get(sid)?.dispose();
  live.delete(sid);
  setState((s) => {
    const sessions = s.sessions.filter((x) => x.sid !== sid);
    return {
      sessions,
      grid: s.grid.map((g) => (g === sid ? null : g)),
      activeSid: s.activeSid === sid ? (sessions.at(-1)?.sid ?? null) : s.activeSid,
    };
  });
}

/** Re-open a closed/failed session in place (same tab, same grid cell). */
export function reconnect(sid: string) {
  const s = getState().sessions.find((x) => x.sid === sid);
  if (!s) return;
  live.get(sid)?.dispose();
  live.delete(sid);
  updateSession(sid, { state: 'connecting', error: undefined, xfer: null });
  ensureTerminal({ ...s, state: 'connecting' });
}

export function tabTitle(s: Session) {
  if (s.kind === 'ssh') return `SSH: ${s.label}`;
  if (s.kind === 'serial') return `Serial: ${s.label}`;
  return s.label === 'Local' ? 'Local: workstation' : `Local: ${s.label}`;
}
