import { useEffect, useRef, useState } from 'react';
import { backend, blankProfile } from '../backend';
import { activeSession, errText, notify, openSession, sessionProfile, setState, useStore, type Session } from '../store';
import { clearMonitor, monitorEvent, monitorOf, onMonitor, sendBytes, sendToSession, type MonitorEntry } from '../term/manager';
import { dotClass, TermView } from './TerminalPanel';
import { IconSerial } from '../ui/icons';

/** The serial session this workspace is about: the active one, else the newest serial session. */
export function useSerialSession(): Session | null {
  const sessions = useStore((s) => s.sessions);
  const active = useStore((s) => activeSession(s));
  if (active?.kind === 'serial') return active;
  return [...sessions].reverse().find((s) => s.kind === 'serial') ?? null;
}

function useMonitorTick() {
  const [, setN] = useState(0);
  useEffect(() => {
    let pending = false;
    return onMonitor(() => {
      if (pending) return;
      pending = true;
      requestAnimationFrame(() => {
        pending = false;
        setN((n) => n + 1);
      });
    });
  }, []);
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0').toUpperCase()).join(' ');
const ascii = (b: Uint8Array) =>
  Array.from(b, (x) => (x === 0x0d ? '␍' : x === 0x0a ? '␊' : x === 0x09 ? '→' : x >= 0x20 && x < 0x7f ? String.fromCharCode(x) : '·')).join('');
const ts = (t: number) => {
  const d = new Date(t);
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};

function Monitor({ sid, mode }: { sid: string; mode: 'ascii' | 'hex' | 'both' }) {
  useMonitorTick();
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const m = monitorOf(sid);
  const rows = (m?.entries ?? []).slice(-800);
  useEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  });
  return (
    <div
      className="monitor"
      ref={box}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 20;
      }}
    >
      {rows.length === 0 && <div className="empty-line">Nothing received yet.</div>}
      {rows.map((e: MonitorEntry, i) =>
        e.dir === 'EV' ? (
          <div key={i} className="mrow ev"><span className="mt">{ts(e.t)}</span><span className="md">EV</span><span className="mx">{e.text}</span></div>
        ) : (
          <div key={i} className={`mrow ${e.dir.toLowerCase()}`}>
            <span className="mt">{ts(e.t)}</span>
            <span className="md">{e.dir}</span>
            {mode !== 'hex' && <span className="mx" style={mode === 'ascii' ? { gridColumn: '3 / -1' } : undefined}>{e.dir === 'RX' ? '>' : '<'} {ascii(e.bytes)}</span>}
            {mode !== 'ascii' && <span className="mh" style={mode === 'hex' ? { gridColumn: '3 / -1' } : undefined}>{hex(e.bytes)}</span>}
          </div>
        ),
      )}
    </div>
  );
}

function parseHex(s: string): Uint8Array | null {
  const clean = s.replace(/0x/gi, '').replace(/[\s,:-]/g, '');
  if (!clean || clean.length % 2 || /[^0-9a-f]/i.test(clean)) return null;
  return Uint8Array.from(clean.match(/../g)!.map((h) => parseInt(h, 16)));
}

function SendBar({ s }: { s: Session }) {
  const profile = useStore((st) => sessionProfile(st, s));
  const [text, setText] = useState('');
  const [asHex, setAsHex] = useState(false);
  const [hist, setHist] = useState<string[]>([]);
  const [hi, setHi] = useState(-1);
  const live = s.state === 'connected';
  const ending = profile?.serial.lineEnding ?? 'cr';
  const send = () => {
    if (!text || !live) return;
    if (asHex) {
      const b = parseHex(text);
      if (!b) return notify('Hex must be byte pairs, e.g. 02 10 01 00 7E');
      sendBytes(s.sid, b);
    } else {
      sendToSession(s.sid, text + '\r');
    }
    setHist((h) => [text, ...h.filter((x) => x !== text)].slice(0, 50));
    setHi(-1);
    setText('');
  };
  return (
    <form className="sendbar" onSubmit={(e) => { e.preventDefault(); send(); }}>
      <span className="fl">Send:</span>
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={asHex ? '02 10 01 00 7E' : 'AT+CGMI'}
        spellCheck={false}
        disabled={!live}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' && hist.length) { e.preventDefault(); const n = Math.min(hi + 1, hist.length - 1); setHi(n); setText(hist[n]); }
          if (e.key === 'ArrowDown') { e.preventDefault(); const n = hi - 1; setHi(n); setText(n >= 0 ? hist[n] : ''); }
        }}
      />
      <label className="chk"><input type="checkbox" checked={asHex} onChange={(e) => setAsHex(e.target.checked)} /> Hex</label>
      <span className="muted" title="Set in the profile">{asHex ? 'raw bytes' : `+ ${ending.toUpperCase()}`}</span>
      <button className="btn primary" disabled={!live || !text}>Send</button>
    </form>
  );
}

export function SerialConsole() {
  const s = useSerialSession();
  const profiles = useStore((st) => st.profiles);
  const [tab, setTab] = useState<'console' | 'monitor'>('console');
  const [mode, setMode] = useState<'ascii' | 'hex' | 'both'>('both');
  const serialProfiles = profiles.filter((p) => p.kind === 'serial');

  if (!s) {
    return (
      <div className="panel" style={{ flex: 1 }}>
        <div className="tabs"><div className="tab active"><IconSerial /> Serial Console</div></div>
        <div className="launcher">
          <div className="launcher-inner">
            <h1>Serial <span>diagnostics</span></h1>
            <p>Open a serial profile to see its console, a timestamped RX/TX monitor and port statistics.</p>
            <div className="quick">
              {serialProfiles.map((p) => (
                <button key={p.id} onClick={() => openSession('profile', p.id)}>
                  <IconSerial />
                  <div><strong>{p.name}</strong><span>{p.serial.port} · {p.serial.baud} {p.serial.dataBits}{p.serial.parity[0].toUpperCase()}{p.serial.stopBits}</span></div>
                </button>
              ))}
              <button onClick={() => setState({ dialog: { kind: 'profile', profile: blankProfile('serial') } })}>
                <IconSerial />
                <div><strong>New serial profile</strong><span>Port, baud, framing, line ending</span></div>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="panel" style={{ flex: 1 }}>
      <div className="tabs">
        <div className={`tab ${tab === 'console' ? 'active' : ''}`} onClick={() => setTab('console')}><span className={`dot ${dotClass(s)}`} /> Serial Console · {s.label}</div>
        <div className={`tab ${tab === 'monitor' ? 'active' : ''}`} onClick={() => setTab('monitor')}>Monitor</div>
        <div className="tab-actions">
          {tab === 'monitor' && (
            <div className="seg small">
              {(['ascii', 'hex', 'both'] as const).map((m) => (
                <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>{m.toUpperCase()}</button>
              ))}
            </div>
          )}
          <button className="btn tiny" onClick={() => clearMonitor(s.sid)}>Clear</button>
        </div>
      </div>
      {tab === 'console' ? <TermView key={s.sid} sid={s.sid} focus /> : <Monitor sid={s.sid} mode={mode} />}
      <SendBar s={s} />
    </div>
  );
}

export function SerialConfigPanel() {
  const s = useSerialSession();
  const profile = useStore((st) => sessionProfile(st, s));
  const [dtr, setDtr] = useState(true);
  const [rts, setRts] = useState(true);
  const live = s?.state === 'connected';
  const signal = (sig: 'dtr' | 'rts' | 'break', on: boolean) => {
    if (!s) return;
    backend
      .serialSignal(s.sid, sig, on)
      .then(() => {
        monitorEvent(s.sid, sig === 'break' ? 'Break sent (250 ms)' : `${sig.toUpperCase()} ${on ? 'asserted' : 'cleared'}`);
        if (sig === 'dtr') setDtr(on);
        if (sig === 'rts') setRts(on);
      })
      .catch((e) => notify(errText(e)));
  };
  if (!s || !profile) return null;
  const c = profile.serial;
  return (
    <div className="panel" style={{ flex: 'none' }}>
      <div className="panel-head">
        <span className="panel-title">Serial Configuration</span>
        <span className="spacer" />
        <button className="btn tiny" onClick={() => setState({ dialog: { kind: 'profile', profile: structuredClone(profile) } })}>Edit…</button>
      </div>
      <div className="panel-body">
        <div className="kv">
          <span className="k">Device</span><span className="v">{c.port}</span><span />
          <span className="k">Baud rate</span><span className="v">{c.baud}</span><span />
          <span className="k">Framing</span><span className="v">{c.dataBits}{c.parity[0].toUpperCase()}{c.stopBits}</span><span />
          <span className="k">Flow control</span><span className="v">{c.flow === 'none' ? 'None' : c.flow === 'rtscts' ? 'RTS/CTS' : 'XON/XOFF'}</span><span />
          <span className="k">Enter sends</span><span className="v">{c.lineEnding.toUpperCase()}</span><span />
        </div>
        <div className={`conn-state ${live ? 'good' : ''}`}>
          <span className={`dot ${dotClass(s)}`} /> {s.state === 'connected' ? 'CONNECTED' : s.state.toUpperCase()}
          {s.error && <div className="muted">{s.error}</div>}
        </div>
        <div className="signals">
          <button className={`btn tiny ${dtr ? 'on' : ''}`} disabled={!live} onClick={() => signal('dtr', !dtr)} title="Data Terminal Ready">DTR {dtr ? 'on' : 'off'}</button>
          <button className={`btn tiny ${rts ? 'on' : ''}`} disabled={!live} onClick={() => signal('rts', !rts)} title="Request To Send">RTS {rts ? 'on' : 'off'}</button>
          <button className="btn tiny" disabled={!live} onClick={() => signal('break', true)}>Send Break</button>
        </div>
        <div className="field-note">Changing settings closes nothing: edit the profile, then reconnect the session to apply them.</div>
      </div>
    </div>
  );
}

const rateFmt = (b: number) => (b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MiB/s` : b >= 1024 ? `${(b / 1024).toFixed(1)} KiB/s` : `${b.toFixed(0)} B/s`);

export function PortStatsPanel() {
  const s = useSerialSession();
  const [hist, setHist] = useState<{ rx: number[]; tx: number[]; last: { rx: number; tx: number } }>({ rx: [], tx: [], last: { rx: 0, tx: 0 } });
  const sid = s?.sid;
  useEffect(() => {
    setHist({ rx: [], tx: [], last: { rx: 0, tx: 0 } });
    if (!sid) return;
    let prev = { ...(monitorOf(sid)?.stats ?? { rx: 0, tx: 0 }) };
    const t = setInterval(() => {
      const cur = monitorOf(sid)?.stats;
      if (!cur) return;
      const d = { rx: cur.rx - prev.rx, tx: cur.tx - prev.tx };
      prev = { ...cur };
      setHist((h) => ({ rx: [...h.rx, d.rx].slice(-60), tx: [...h.tx, d.tx].slice(-60), last: d }));
    }, 1000);
    return () => clearInterval(t);
  }, [sid]);
  useMonitorTick();
  if (!s) return null;
  const st = monitorOf(s.sid)?.stats ?? { rx: 0, tx: 0 };
  const max = Math.max(16, ...hist.rx, ...hist.tx);
  const line = (v: number[]) => v.map((x, i) => `${(i + 60 - v.length) * (100 / 59)},${34 - (x / max) * 32}`).join(' ');
  const events = (monitorOf(s.sid)?.entries ?? []).filter((e) => e.dir === 'EV').slice(-8);
  return (
    <>
      <div className="panel" style={{ flex: 'none' }}>
        <div className="panel-head"><span className="panel-title">Port Statistics</span><span className="spacer" /><span className="legend"><i className="rx" /> RX <i className="tx" /> TX</span></div>
        <div className="panel-body">
          <svg className="spark tall" viewBox="0 0 100 34" preserveAspectRatio="none">
            {[8.5, 17, 25.5].map((y) => <line key={y} x1="0" x2="100" y1={y} y2={y} stroke="var(--line)" strokeWidth="0.4" />)}
            <polyline points={line(hist.rx)} fill="none" stroke="var(--chart-rx)" strokeWidth="0.8" />
            <polyline points={line(hist.tx)} fill="none" stroke="var(--chart-tx)" strokeWidth="0.8" />
          </svg>
          <div className="kv">
            <span className="k">RX bytes</span><span className="v">{st.rx.toLocaleString()}</span><span className="r">{rateFmt(hist.last.rx)}</span>
            <span className="k">TX bytes</span><span className="v">{st.tx.toLocaleString()}</span><span className="r">{rateFmt(hist.last.tx)}</span>
            <span className="k">Total</span><span className="v">{(st.rx + st.tx).toLocaleString()}</span><span />
          </div>
        </div>
      </div>
      <div className="panel" style={{ flex: 'none' }}>
        <div className="panel-head"><span className="panel-title">Event Log</span></div>
        <div className="panel-body events">
          {events.length === 0 && <div className="empty-line">No events yet.</div>}
          {events.map((e, i) => (
            <div key={i} className="event"><span className={`dot ${/fail|closed/i.test(e.text ?? '') ? 'warn' : ''}`} /><span className="mt">{ts(e.t).slice(0, 8)}</span><span className="et">{e.text}</span></div>
          ))}
        </div>
      </div>
    </>
  );
}
