// Network dialog: diagnostics (ping, traceroute, DNS lookup, TCP port check,
// the device's addresses; streamed by the backend on `diag-<id>`) and VPN.
import { useEffect, useRef, useState } from 'react';
import { Modal } from './Dialogs';
import { backend, type DiagKind } from './backend';
import { activeSession, getState, setState } from './store';
import { VpnTab } from './VpnTab';

const TABS: { id: DiagKind; label: string; hint: string }[] = [
  { id: 'ping', label: 'Ping', hint: 'Echo requests, one a second.' },
  { id: 'trace', label: 'Traceroute', hint: 'Each router on the way, three probes per hop.' },
  { id: 'dns', label: 'DNS', hint: 'Addresses for a name, and the reverse name.' },
  { id: 'port', label: 'Port', hint: 'Whether a TCP port answers (SSH 22, HTTPS 443, SMB 445…).' },
  { id: 'ifaces', label: 'Interfaces', hint: 'This device’s network addresses.' },
];
type Tab = DiagKind | 'vpn';

/** The host of the active SSH session, as a sensible first target. */
function sessionHost(): string {
  const st = getState();
  const s = activeSession(st);
  const p = s?.profileId ? st.profiles.find((x) => x.id === s.profileId) : undefined;
  return p?.kind === 'ssh' ? p.ssh.host : '';
}

export function DiagDialog() {
  const [kind, setKind] = useState<Tab>(() => (localStorage.getItem('ct2.diag.tab') === 'vpn' ? 'vpn' : 'ping'));
  const [host, setHost] = useState(() => localStorage.getItem('ct2.diag.host') || sessionHost());
  const [port, setPort] = useState(() => localStorage.getItem('ct2.diag.port') || '22');
  const [count, setCount] = useState('4');
  const [lines, setLines] = useState<string[]>([]);
  const [running, setRunning] = useState<string | null>(null);
  const outRef = useRef<HTMLPreElement>(null);
  const unsub = useRef<(() => void) | null>(null);

  const runningRef = useRef<string | null>(null);
  runningRef.current = running;
  // On close: stop whatever is still running.
  useEffect(() => () => {
    unsub.current?.();
    if (runningRef.current) backend.diagStop(runningRef.current).catch(() => {});
  }, []);
  useEffect(() => {
    const el = outRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const pick = (t: Tab) => {
    setKind(t);
    setLines([]);
    localStorage.setItem('ct2.diag.tab', t === 'vpn' ? 'vpn' : '');
  };
  const start = async () => {
    if (running || kind === 'vpn') return;
    const id = crypto.randomUUID();
    setLines([]);
    if (kind !== 'ifaces') localStorage.setItem('ct2.diag.host', host.trim());
    if (kind === 'port') localStorage.setItem('ct2.diag.port', port);
    unsub.current?.();
    unsub.current = backend.onDiag(id, (e) => {
      if (e.line != null) setLines((l) => (l.length > 2000 ? [...l.slice(-1500), e.line!] : [...l, e.line!]));
      if (e.done) {
        setRunning(null);
        unsub.current?.();
        unsub.current = null;
      }
    });
    setRunning(id);
    try {
      await backend.diagStart(id, kind, { host: host.trim(), port: Number(port) || 0, count: Number(count) || 4 });
    } catch (e) {
      setLines([`Error: ${String(e)}`]);
      setRunning(null);
      unsub.current?.();
      unsub.current = null;
    }
  };
  const stop = () => running && backend.diagStop(running).catch(() => {});
  const tab = TABS.find((t) => t.id === kind);

  return (
    <Modal
      title="Network"
      wide
      className="diag"
      footer={
        <>
          <button className="btn" disabled={!lines.length || kind === 'vpn'} onClick={() => navigator.clipboard.writeText(lines.join('\n')).catch(() => {})}>Copy</button>
          <span className="spacer" />
          <button className="btn" onClick={() => setState({ dialog: null })}>Close</button>
        </>
      }
    >
      <div className="seg" role="tablist">
        {TABS.map((t) => (
          <button key={t.id} role="tab" aria-selected={kind === t.id} className={kind === t.id ? 'on' : ''} disabled={!!running} onClick={() => pick(t.id)}>{t.label}</button>
        ))}
        <button role="tab" aria-selected={kind === 'vpn'} className={kind === 'vpn' ? 'on' : ''} disabled={!!running} onClick={() => pick('vpn')}>VPN</button>
      </div>
      {kind === 'vpn' ? <VpnTab /> : (<>
      <form className="diag-row" onSubmit={(e) => { e.preventDefault(); running ? stop() : start(); }}>
        {kind !== 'ifaces' && (
          <input
            className="diag-host"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            placeholder="Host name or IP address"
            aria-label="Host"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={!!running}
          />
        )}
        {kind === 'port' && <input className="diag-num" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))} aria-label="Port" inputMode="numeric" disabled={!!running} />}
        {kind === 'ping' && (
          <select value={count} onChange={(e) => setCount(e.target.value)} aria-label="Count" disabled={!!running}>
            {['4', '10', '30', '100'].map((c) => <option key={c} value={c}>{c} pings</option>)}
          </select>
        )}
        <button className={`btn ${running ? '' : 'primary'}`} type="submit" disabled={!running && kind !== 'ifaces' && !host.trim()}>{running ? 'Stop' : kind === 'ifaces' ? 'Show' : 'Run'}</button>
      </form>
      <div className="field-note">{tab?.hint}</div>
      <pre ref={outRef} className="diag-out" aria-live="polite">{lines.length ? lines.join('\n') : running ? 'Working…' : ''}</pre>
      </>)}
    </Modal>
  );
}
