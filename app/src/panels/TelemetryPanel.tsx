import { useEffect, useRef, useState } from 'react';
import { backend, type SysSnapshot } from '../backend';
import { activeSession, errText, getState, useStore } from '../store';
import { IconBars } from '../ui/icons';

const HISTORY = 48;
const INTERVAL = 1500;

const gib = (b: number) => (b / 1024 ** 3).toFixed(b >= 100 * 1024 ** 3 ? 0 : 2);
function rate(bps: number) {
  const bits = bps * 8;
  if (bits >= 1e9) return `${(bits / 1e9).toFixed(1)} Gb/s`;
  if (bits >= 1e6) return `${(bits / 1e6).toFixed(1)} Mb/s`;
  if (bits >= 1e3) return `${(bits / 1e3).toFixed(1)} kb/s`;
  return `${bits.toFixed(0)} b/s`;
}
function uptime(sec: number) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `${d ? d + 'd ' : ''}${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function Segs({ pct }: { pct: number }) {
  const on = Math.round((pct / 100) * 16);
  return (
    <div className="segs">
      {Array.from({ length: 16 }, (_, i) => (
        <i key={i} className={i < on ? `on ${i >= 13 ? 'hot' : ''}` : ''} />
      ))}
    </div>
  );
}

function Spark({ values, max, color }: { values: number[]; max?: number; color: string }) {
  const m = max ?? Math.max(1, ...values);
  const w = 100 / HISTORY;
  return (
    <svg className="spark" viewBox="0 0 100 34" preserveAspectRatio="none">
      {[8.5, 17, 25.5].map((y) => (
        <line key={y} x1="0" x2="100" y1={y} y2={y} stroke="var(--line)" strokeWidth="0.4" />
      ))}
      {values.map((v, i) => {
        const h = Math.max(0.6, (v / m) * 32);
        return <rect key={i} x={(HISTORY - values.length + i) * w + 0.2} y={34 - h} width={w - 0.5} height={h} fill={color} opacity={0.85} />;
      })}
    </svg>
  );
}

interface Hist {
  cpu: number[];
  mem: number[];
  rx: number[];
  tx: number[];
}

/** Which machine the panel shows: the active SSH session's device, else this workstation. */
/**
 * One device, one polling loop: every session of a connection shares it, and
 * it stays on the device while any of them is connected (a second session
 * that is still connecting does not switch the panel away).
 */
function remoteOf(s: ReturnType<typeof getState>) {
  const a = activeSession(s);
  if (a?.kind !== 'ssh' || !a.remote) return null;
  return s.sessions.some((x) => x.remote === a.remote && x.state === 'connected') ? a.remote : null;
}
function sourceOf(): { key: string; remote?: string; label: string } {
  const s = getState();
  const r = remoteOf(s);
  if (r) return { key: r, remote: r, label: activeSession(s)!.label };
  return { key: 'local', label: s.info?.hostname ?? 'local' };
}

/** Last readings per device, so switching between sessions does not start the graphs over. */
const cache = new Map<string, { hist: Hist; prev: SysSnapshot | null; snap: SysSnapshot | null }>();

export function TelemetryPanel() {
  const [snap, setSnap] = useState<SysSnapshot | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const hist = useRef<Hist>({ cpu: [], mem: [], rx: [], tx: [] });
  const prev = useRef<SysSnapshot | null>(null);
  const srcKey = useRef('');
  const [net, setNet] = useState({ rx: 0, tx: 0 });
  const session = useStore((s) => activeSession(s));
  const sourceKey = useStore((s) => remoteOf(s) ?? 'local');

  useEffect(() => {
    let stop = false;
    let timer: number;
    const tick = async () => {
      const src = sourceOf();
      if (src.key !== srcKey.current) {
        if (srcKey.current) cache.set(srcKey.current, { hist: hist.current, prev: prev.current, snap: prev.current });
        srcKey.current = src.key;
        const c = cache.get(src.key);
        hist.current = c?.hist ?? { cpu: [], mem: [], rx: [], tx: [] };
        prev.current = c?.prev ?? null;
        setSnap(c?.snap ?? null);
        setErr(null);
        setNet({ rx: 0, tx: 0 });
      }
      if (!document.hidden) {
        try {
          const s = src.remote ? await backend.remoteSys(src.remote) : await backend.sys();
          if (stop || srcKey.current !== src.key) return;
          const p = prev.current;
          const push = (a: number[], v: number) => { a.push(v); if (a.length > HISTORY) a.shift(); };
          if (s.cpu) push(hist.current.cpu, s.cpu.total);
          if (s.mem.total) push(hist.current.mem, 100 * (1 - s.mem.available / s.mem.total));
          if (p) {
            const dt = (s.ts - p.ts) / 1000;
            const sum = (x: SysSnapshot, k: 'rxBytes' | 'txBytes') => x.net.filter((n) => n.name !== 'lo').reduce((a, n) => a + n[k], 0);
            const rx = Math.max(0, (sum(s, 'rxBytes') - sum(p, 'rxBytes')) / dt);
            const tx = Math.max(0, (sum(s, 'txBytes') - sum(p, 'txBytes')) / dt);
            push(hist.current.rx, rx);
            push(hist.current.tx, tx);
            setNet({ rx, tx });
          }
          prev.current = s;
          setSnap(s);
          setErr(null);
        } catch (e) {
          if (!stop && srcKey.current === src.key) setErr(errText(e));
        }
      }
      // Remote polling is a round trip over SSH: keep it gentler.
      if (!stop) timer = window.setTimeout(tick, src.remote ? INTERVAL * 2 : INTERVAL);
    };
    tick();
    return () => { stop = true; clearTimeout(timer); };
  }, [sourceKey]);

  const memUsed = snap ? snap.mem.total - snap.mem.available : 0;
  const memPct = snap && snap.mem.total ? (100 * memUsed) / snap.mem.total : 0;
  const diskUsed = snap ? snap.disk.total - snap.disk.avail : 0;
  const diskPct = snap && snap.disk.total ? (100 * diskUsed) / snap.disk.total : 0;
  const ifaces = snap?.net.filter((n) => n.name !== 'lo' && (n.state === 'up' || n.addrs.length)) ?? [];
  const stale = snap && Date.now() - snap.ts > INTERVAL * 4;

  return (
    <div className="panel telemetry">
      <div className="panel-head">
        <span className="panel-title">
          Device Metrics{(snap ? snap.hostname : '…') && <span className="sub"> — {snap ? snap.hostname : '…'}</span>}
        </span>
        <span className="spacer" />
        <IconBars width={18} height={18} style={{ color: 'var(--good)' }} />
      </div>
      <div className="panel-body">
        {err && <div className="note">Telemetry unavailable: {err}</div>}
        {!snap && !err && <div className="note">Reading {sourceKey === 'local' ? 'this workstation' : session?.label}…</div>}
        {snap && (
          <>
            <div className="kv">
              <span className="k">Status</span>
              <span className={`v ${stale ? '' : 'good'}`}>{stale ? 'Stale' : 'Online'}</span>
              <span className={`r chip ${snap.source === 'remote' ? 'warn' : 'accent'}`}>{snap.source === 'remote' ? 'Remote · SSH' : 'Local'}</span>
              <span className="k">Uptime</span>
              <span className="v">{uptime(snap.uptimeSec)}</span>
              <span />
              <span className="k">Kernel</span>
              <span className="v" title={snap.kernel}>{[snap.kernel.split('-')[0], snap.arch].filter(Boolean).join(' · ')}</span>
              <span />
              {/* Windows has no load average. */}
              {!snap.kernel.startsWith('Windows') && (
                <>
                  <span className="k">Load</span>
                  <span className="v">{snap.load.map((l) => l.toFixed(2)).join('  ')}</span>
                  <span />
                </>
              )}
              {snap.tempC != null && (
                <>
                  <span className="k">CPU temp</span>
                  <span className="v">{snap.tempC.toFixed(0)} °C</span>
                  <span />
                </>
              )}
            </div>

            <div className="metric">
              <div className="metric-head">
                <span className="k" title={snap.cpuModel}>CPU · {snap.cpu?.cores.length || snap.threads || '?'} threads</span>
                <span className="v" title={snap.cpu ? undefined : 'This system does not let apps read CPU usage'}>{snap.cpu ? `${snap.cpu.total.toFixed(0)}%` : 'n/a'}</span>
              </div>
              {snap.cpu && <Segs pct={snap.cpu.total} />}
              {snap.cpu && <Spark values={hist.current.cpu} max={Math.max(10, ...hist.current.cpu)} color="var(--chart-cpu)" />}
            </div>

            <div className="metric">
              <div className="metric-head">
                <span className="k">Memory</span>
                <span className="v">{memPct.toFixed(0)}%</span>
              </div>
              <Segs pct={memPct} />
              <div className="metric-sub"><span>{gib(memUsed)} / {gib(snap.mem.total)} GiB</span><span>swap {gib(snap.mem.swapTotal - snap.mem.swapFree)} GiB</span></div>
            </div>

            <div className="metric">
              <div className="metric-head">
                <span className="k">{snap.diskLabel === '/' || !snap.diskLabel ? 'Rootfs (/)' : snap.diskLabel}</span>
                <span className="v">{diskPct.toFixed(0)}%</span>
              </div>
              <Segs pct={diskPct} />
              <div className="metric-sub"><span>{gib(diskUsed)} / {gib(snap.disk.total)} GiB</span></div>
            </div>

            <div className="metric">
              <div className="metric-head">
                <span className="k">Net (rx / tx)</span>
                <span className="v" title={snap.net.length ? undefined : 'This system does not let apps read network counters'}>{snap.net.length ? `${rate(net.rx)} / ${rate(net.tx)}` : 'n/a'}</span>
              </div>
              {snap.net.length > 0 && <Spark values={hist.current.rx.map((v, i) => v + (hist.current.tx[i] ?? 0))} color="var(--chart-net)" />}
              <div className="net-rows">
                {ifaces.slice(0, 4).map((n) => (
                  <FragmentRow key={n.name} name={n.name} addr={n.addrs[0]?.split('/')[0] ?? '—'} up={n.state === 'up'} />
                ))}
              </div>
            </div>
            {session && session.kind === 'serial' && (
              <div className="note" style={{ marginTop: 10 }}>
                {session.label} is a serial console; readings above are this workstation.
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function FragmentRow({ name, addr, up }: { name: string; addr: string; up: boolean }) {
  return (
    <>
      <span className="n">{name}</span>
      <span className="a">{addr}</span>
      <span style={{ color: up ? 'var(--good)' : 'var(--muted)' }}>{up ? 'UP' : 'DOWN'}</span>
    </>
  );
}
