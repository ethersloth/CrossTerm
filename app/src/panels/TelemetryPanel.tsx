import { useEffect, useRef, useState } from 'react';
import { backend, type SysSnapshot } from '../backend';
import { activeSession, useStore } from '../store';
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

export function TelemetryPanel() {
  const [snap, setSnap] = useState<SysSnapshot | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const hist = useRef<Hist>({ cpu: [], mem: [], rx: [], tx: [] });
  const prev = useRef<SysSnapshot | null>(null);
  const [net, setNet] = useState({ rx: 0, tx: 0 });
  const session = useStore((s) => activeSession(s));

  useEffect(() => {
    let stop = false;
    let timer: number;
    const tick = async () => {
      if (!document.hidden) {
        try {
          const s = await backend.sys();
          const p = prev.current;
          const push = (a: number[], v: number) => { a.push(v); if (a.length > HISTORY) a.shift(); };
          if (s.cpu) push(hist.current.cpu, s.cpu.total);
          push(hist.current.mem, 100 * (1 - s.mem.available / s.mem.total));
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
        } catch (e: any) {
          setErr(String(e.message ?? e));
        }
      }
      if (!stop) timer = window.setTimeout(tick, INTERVAL);
    };
    tick();
    return () => { stop = true; clearTimeout(timer); };
  }, []);

  const memUsed = snap ? snap.mem.total - snap.mem.available : 0;
  const memPct = snap ? (100 * memUsed) / snap.mem.total : 0;
  const diskUsed = snap ? snap.disk.total - snap.disk.avail : 0;
  const diskPct = snap ? (100 * diskUsed) / snap.disk.total : 0;
  const ifaces = snap?.net.filter((n) => n.name !== 'lo' && (n.state === 'up' || n.addrs.length)) ?? [];
  const stale = snap && Date.now() - snap.ts > INTERVAL * 4;

  return (
    <div className="panel" style={{ flex: 'none' }}>
      <div className="panel-head">
        <span className="panel-title">
          Device Metrics <span className="sub">— {snap?.hostname ?? '…'}</span>
        </span>
        <span className="spacer" />
        <IconBars width={18} height={18} style={{ color: 'var(--good)' }} />
      </div>
      <div className="panel-body" style={{ overflow: 'hidden' }}>
        {err && <div className="note">Telemetry unavailable: {err}</div>}
        {snap && (
          <>
            <div className="kv">
              <span className="k">Status</span>
              <span className={`v ${stale ? '' : 'good'}`}>{stale ? 'Stale' : 'Online'}</span>
              <span className="r chip accent">Local</span>
              <span className="k">Uptime</span>
              <span className="v">{uptime(snap.uptimeSec)}</span>
              <span />
              <span className="k">Kernel</span>
              <span className="v" title={snap.kernel}>{snap.kernel.split('.').slice(0, 3).join('.')} · {snap.arch}</span>
              <span />
              <span className="k">Load</span>
              <span className="v">{snap.load.map((l) => l.toFixed(2)).join('  ')}</span>
              <span />
              {snap.tempC !== null && (
                <>
                  <span className="k">CPU temp</span>
                  <span className="v">{snap.tempC.toFixed(0)} °C</span>
                  <span />
                </>
              )}
            </div>

            <div className="metric">
              <div className="metric-head">
                <span className="k">CPU · {snap.cpu?.cores.length ?? '?'} threads</span>
                <span className="v">{snap.cpu ? `${snap.cpu.total.toFixed(0)}%` : '—'}</span>
              </div>
              <Segs pct={snap.cpu?.total ?? 0} />
              <Spark values={hist.current.cpu} max={Math.max(10, ...hist.current.cpu)} color="var(--good)" />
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
                <span className="k">Rootfs (/)</span>
                <span className="v">{diskPct.toFixed(0)}%</span>
              </div>
              <Segs pct={diskPct} />
              <div className="metric-sub"><span>{gib(diskUsed)} / {gib(snap.disk.total)} GiB</span></div>
            </div>

            <div className="metric">
              <div className="metric-head">
                <span className="k">Net (rx / tx)</span>
                <span className="v">{rate(net.rx)} / {rate(net.tx)}</span>
              </div>
              <Spark values={hist.current.rx.map((v, i) => v + (hist.current.tx[i] ?? 0))} color="var(--accent)" />
              <div className="net-rows">
                {ifaces.slice(0, 4).map((n) => (
                  <FragmentRow key={n.name} name={n.name} addr={n.addrs[0]?.split('/')[0] ?? '—'} up={n.state === 'up'} />
                ))}
              </div>
            </div>
            {session && session.kind !== 'local' && (
              <div className="note" style={{ marginTop: 10 }}>
                {session.label}: remote metrics need the SSH collector (next milestone). Readings above are this workstation.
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
