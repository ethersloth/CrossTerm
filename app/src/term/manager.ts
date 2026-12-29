// Terminal manager: one xterm per session, alive while the session exists and
// mountable into any container (a tab, a Command Center cell). Also owns the
// serial monitor buffer and byte counters for the Serial Diagnostics view.
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { themeById } from '../theme/themes';
import { withAlpha } from '../theme/colour';
import { crtLevels, fontStack } from '../theme/appearance';
import { backend } from '../backend';
import { playEvent } from '../sound/sounds';
import { cwdFromTitle } from '../util/parse';
import { errText, getState, groupKey, notify, sessionProfile, sessionTheme, setState, updateSession, type Session, type Theme } from '../store';

export const xtermTheme = (id: Theme) => themeById(id).term;

/** xterm options for a session from the appearance preferences and its connection. */
function termOptions(sid: string) {
  const st = getState();
  const s = st.sessions.find((x) => x.sid === sid) ?? null;
  const t = st.appearance.type;
  const base = themeById(sessionTheme(st, s)).term;
  // Glow (a drop-shadow on the canvas) and background opacity need the glyphs
  // on a transparent canvas; the .term-host behind it paints the colour.
  const glow = st.appearance.crt.enabled && crtLevels(st.appearance, themeById(st.theme)).glow > 0;
  const transparent = glow || t.termOpacity < 1;
  const theme = transparent ? { ...base, background: withAlpha(base.background, 0) } : base;
  return {
    // Only when needed: glyphs drawn for a transparent canvas lose contrast on light backgrounds.
    allowTransparency: transparent,
    fontFamily: fontStack(t.termFont),
    fontSize: t.termSize,
    lineHeight: t.lineHeight,
    letterSpacing: t.letterSpacing,
    cursorStyle: t.cursorStyle,
    cursorBlink: t.cursorBlink,
    theme,
  };
}

/** Re-applies theme, font and cursor settings to every terminal, in place. */
export function applyTerminalAppearance() {
  for (const l of live.values()) {
    const o = termOptions(l.sid);
    const key = JSON.stringify(o);
    if (key === l.applied) continue;
    const metricsKey = (k: string) => {
      const x = JSON.parse(k);
      return [x.fontFamily, x.fontSize, x.lineHeight, x.letterSpacing].join('|');
    };
    const metrics = !l.applied || metricsKey(l.applied) !== metricsKey(key);
    l.applied = key;
    Object.assign(l.term.options, o);
    // xterm's WebGL renderer keeps the old colours until something redraws.
    const term = l.term;
    requestAnimationFrame(() => {
      term.clearTextureAtlas();
      term.refresh(0, term.rows - 1);
    });
    if (metrics) {
      try {
        l.fit.fit();
      } catch {
        /* hidden */
      }
    }
  }
}

let persistenceOn = false;
/** Phosphor persistence: fading copies of the terminal canvas after each redraw. Off by default. */
export function setPersistence(on: boolean) {
  if (on === persistenceOn) return;
  persistenceOn = on;
  for (const l of live.values()) {
    l.ghost?.();
    l.ghost = on ? attachGhost(l) : undefined;
  }
}

function attachGhost(l: Live): (() => void) | undefined {
  const screen = l.el.querySelector<HTMLElement>('.xterm-screen');
  if (!screen) return undefined;
  const ghost = document.createElement('canvas');
  ghost.className = 'crt-ghost';
  ghost.setAttribute('aria-hidden', 'true');
  const g = ghost.getContext('2d');
  if (!g) return undefined;
  screen.appendChild(ghost);
  // The text canvas: the largest one that isn't ours.
  const source = () =>
    [...screen.querySelectorAll('canvas')].filter((c) => c !== ghost).sort((a, b) => b.width * b.height - a.width * a.height)[0];
  let frames = 0;
  let raf = 0;
  const fade = (k: number) => {
    g.globalCompositeOperation = 'destination-out';
    g.fillStyle = `rgba(0,0,0,${k})`;
    g.fillRect(0, 0, ghost.width, ghost.height);
    g.globalCompositeOperation = 'source-over';
  };
  const step = () => {
    raf = 0;
    fade(0.16);
    if (--frames > 0) raf = requestAnimationFrame(step);
    else g.clearRect(0, 0, ghost.width, ghost.height);
  };
  // onRender fires right after xterm draws, while the WebGL buffer still holds the frame.
  const sub = l.term.onRender(() => {
    const src = source();
    if (!src || !src.width) return;
    if (ghost.width !== src.width || ghost.height !== src.height) {
      ghost.width = src.width;
      ghost.height = src.height;
    }
    fade(0.3);
    g.globalAlpha = 0.5;
    g.drawImage(src, 0, 0);
    g.globalAlpha = 1;
    frames = 30;
    if (!raf) raf = requestAnimationFrame(step);
  });
  return () => {
    sub.dispose();
    cancelAnimationFrame(raf);
    ghost.remove();
  };
}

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
  sid: string;
  /** Last options applied, to skip no-op updates (a font change rebuilds the glyph atlas). */
  applied?: string;
  ghost?: () => void;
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

export const IS_ANDROID = /Android/i.test(navigator.userAgent);

export function ensureTerminal(s: Session) {
  if (live.has(s.sid)) return;
  const el = document.createElement('div');
  el.className = 'xterm-pane';
  // Park off-screen until a view mounts it (xterm needs a DOM parent to open).
  const park = document.getElementById('term-park')!;
  park.appendChild(el);
  const opts = termOptions(s.sid);
  const term = new Terminal({
    ...opts,
    scrollback: 10000,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  if (IS_ANDROID) {
    // Keyboard suggestions and autocorrect make Android keyboards resend
    // words; the terminal wants plain keys.
    const ta = el.querySelector('textarea');
    ta?.setAttribute('autocomplete', 'off');
    ta?.setAttribute('autocorrect', 'off');
    ta?.setAttribute('autocapitalize', 'off');
    ta?.setAttribute('spellcheck', 'false');
    ta?.setAttribute('inputmode', 'text');
  } else {
    // WebGL glyph atlases break on some mobile GPUs; desktops get the faster renderer.
    try {
      term.loadAddon(new WebglAddon());
    } catch {
      /* canvas fallback */
    }
  }
  const l: Live = { term, fit, el, sid: s.sid, applied: JSON.stringify(opts), dispose: () => {}, monitor: [], stats: { rx: 0, tx: 0 }, rxPending: [] };
  live.set(s.sid, l);
  if (persistenceOn) l.ghost = attachGhost(l);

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
    if (s.open === 'setup') {
      // An install or sign-in finished: refresh what the assistant can use.
      backend.aiProviders().then((providers) => setState({ providers })).catch(() => {});
      window.dispatchEvent(new Event('ct-ai-accounts-changed'));
      if (code === 0) notify(`${s.label}: done`, 'info');
    }
  });
  const offXfer = backend.onXfer(s.sid, (e) => {
    updateSession(s.sid, { xfer: e });
    if (e.state === 'done') notify(`ZModem transfer finished${e.detail ? `: ${e.detail.split('\n')[0]}` : ''}`, 'info');
    if (e.state === 'failed') notify(`ZModem transfer failed: ${e.detail.split('\n').slice(-1)[0] || 'see terminal'}`);
  });
  // Shells that say where they are: OSC 7 (file://host/path) or the common
  // `user@host: dir` window title (Fedora, Debian, Ubuntu defaults).
  const osc7 = term.parser.registerOscHandler(7, (data) => {
    const m = /^file:\/\/[^/]*(\/.*)$/.exec(data);
    if (m) {
      try {
        reportCwd(s.sid, decodeURIComponent(m[1]));
      } catch {
        /* malformed */
      }
    }
    return false;
  });
  const title = term.onTitleChange((t) => {
    const p = cwdFromTitle(t);
    if (p) reportCwd(s.sid, p);
  });
  const input = term.onData((d) => {
    if (getState().sessions.find((x) => x.sid === s.sid)?.state === 'connected') sendToSession(s.sid, withCtrl(d));
  });
  const bell = term.onBell(() => playEvent('bell'));
  const resize = term.onResize(({ cols, rows }) => backend.resize(s.sid, cols, rows).catch(() => {}));
  l.dispose = () => {
    l.ghost?.();
    offData(); offBin(); offExit(); offXfer(); osc7.dispose(); title.dispose(); input.dispose(); bell.dispose(); resize.dispose(); term.dispose(); el.remove();
    clearTimeout(l.rxTimer);
  };

  // Reconnect rebuilds the terminal: show it where the old one was.
  const m = mounts.get(s.sid);
  if (m) m.undo = attach(l, m.host);
  try {
    fit.fit();
  } catch {
    /* not laid out yet */
  }
  // SSH: start the shared connection outside this terminal first, so closing
  // this tab later does not take the connection away from its other tabs.
  const warm = s.kind === 'ssh' ? backend.sshPrewarm(s.open, s.target).catch(() => false) : Promise.resolve(false);
  warm
    .then(() => backend.open(s.sid, s.open, s.target, Math.max(term.cols, 20), Math.max(term.rows, 5)))
    .then((o) => {
      updateSession(s.sid, { state: 'connected', logging: o.logging, label: o.label });
      // A terminal to the AI host may have just made it reachable (login, host key).
      if (s.remote && s.remote === getState().settings?.aiHost) {
        backend.aiProviders().then((providers) => setState({ providers })).catch(() => {});
      }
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

/** Where each session's terminal is shown, so a rebuilt terminal (Reconnect) goes back there. */
const mounts = new Map<string, { host: HTMLElement; undo: () => void }>();

function attach(l: Live, host: HTMLElement) {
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

export function mountTerminal(sid: string, host: HTMLElement) {
  mounts.get(sid)?.undo();
  const l = live.get(sid);
  const m = { host, undo: l ? attach(l, host) : () => {} };
  mounts.set(sid, m);
  return () => {
    m.undo();
    if (mounts.get(sid) === m) mounts.delete(sid);
  };
}

export function focusTerminal(sid: string) {
  live.get(sid)?.term.focus();
}


export function closeSession(sid: string) {
  backend.close(sid).catch(() => {});
  mounts.get(sid)?.undo();
  mounts.delete(sid);
  live.get(sid)?.dispose();
  live.delete(sid);
  setState((s) => {
    const sessions = s.sessions.filter((x) => x.sid !== sid);
    return {
      sessions,
      grid: s.grid.map((g) => (g === sid ? null : g)),
      activeSid: s.activeSid === sid ? (sessions.at(-1)?.sid ?? null) : s.activeSid,
      fsPin: s.fsPin === sid ? null : s.fsPin,
    };
  });
}

/** Re-open a closed/failed session in place (same tab, same grid cell). */
export function reconnect(sid: string) {
  const s = getState().sessions.find((x) => x.sid === sid);
  if (!s) return;
  mounts.get(sid)?.undo();
  live.get(sid)?.dispose();
  live.delete(sid);
  updateSession(sid, { state: 'connecting', error: undefined, xfer: null });
  ensureTerminal({ ...s, state: 'connecting' });
}

/** " #2" when more than one session of the connection exists (or this is not the first). */
export function numSuffix(s: Session) {
  if (!s.num || s.open === 'setup') return '';
  const g = groupKey(s);
  const many = s.num > 1 || getState().sessions.some((x) => x.sid !== s.sid && groupKey(x) === g);
  return many ? ` #${s.num}` : '';
}

/** Tab title: the name the user gave it, else kind, connection and number (SSH: demos #2). */
export function tabTitle(s: Session) {
  if (s.title) return s.title;
  return defaultTitle(s);
}

/** The title without the user's name for it (tooltips, rename placeholder). */
export function defaultTitle(s: Session) {
  const n = numSuffix(s);
  if (s.kind === 'ssh') return `SSH: ${s.label}${n}`;
  if (s.kind === 'serial') return `Serial: ${s.label}${n}`;
  if (s.open === 'setup') return s.label;
  return s.label === 'Local' ? `Local: workstation${n}` : `Local: ${s.label}${n}`;
}

/** Connection name and number, no kind (demos #2), or the user's name for the tab. */
export function sessionName(s: Session) {
  return s.title || `${s.label}${numSuffix(s)}`;
}

/**
 * Ends one session's connection but keeps its tab, buffer and grid cell, so
 * it can be reconnected in place. Other sessions of the connection are untouched.
 */
export function disconnectSession(sid: string) {
  const s = getState().sessions.find((x) => x.sid === sid);
  if (!s || (s.state !== 'connected' && s.state !== 'connecting')) return;
  backend.close(sid).catch(() => {});
  live.get(sid)?.term.write('\r\n\x1b[2m[disconnected]\x1b[0m\r\n');
  updateSession(sid, { state: 'closed', xfer: null });
  monitorEvent(sid, 'Disconnected');
}

function reportCwd(sid: string, path: string) {
  const s = getState().sessions.find((x) => x.sid === sid);
  if (!s || s.kind === 'serial' || s.cwd?.path === path) return;
  // Local shells are read from the system instead (exact).
  if (s.kind === 'local') return;
  updateSession(sid, { cwd: { path, how: 'shell' } });
}

/** Re-reads a local shell's folder from the system; SSH folders come from the shell's own reports. */
export async function refreshCwd(sid: string) {
  const s = getState().sessions.find((x) => x.sid === sid);
  if (!s || s.kind !== 'local' || s.state !== 'connected') return s?.cwd ?? null;
  const path = await backend.sessionCwd(sid).catch(() => null);
  if (path && path !== s.cwd?.path) updateSession(sid, { cwd: { path, how: 'system' } });
  return path ? { path, how: 'system' as const } : null;
}

/**
 * Phone keyboards have no Ctrl key: the key row arms it for the next key
 * typed into the terminal (Ctrl+C, Ctrl+D, …).
 */
let ctrlArmed = false;
const ctrlListeners = new Set<(on: boolean) => void>();
export function armCtrl(on: boolean) {
  ctrlArmed = on;
  ctrlListeners.forEach((f) => f(on));
}
export function onCtrlArmed(f: (on: boolean) => void) {
  ctrlListeners.add(f);
  return () => ctrlListeners.delete(f);
}
function withCtrl(d: string) {
  if (!ctrlArmed || d.length !== 1) return d;
  armCtrl(false);
  const c = d.toLowerCase().charCodeAt(0);
  if (c >= 97 && c <= 122) return String.fromCharCode(c - 96);
  const map: Record<string, string> = { '[': '\x1b', '\\': '\x1c', ']': '\x1d', ' ': '\x00', '?': '\x7f' };
  return map[d] ?? d;
}
