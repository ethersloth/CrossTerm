// Uploads and downloads: progress bars next to the connection they belong to
// (Remote browser, SSH terminal) and the Transfers list in the title bar,
// which keeps every transfer, running or finished, across workspaces.
import { useEffect, useRef } from 'react';
import { backend } from '../backend';
import { errText, notify, setState, useStore, type TransferJob } from '../store';
import { canRetry, cancelTransfer, clearFinishedTransfers, dismissTransfer, ENDED, retryTransfer } from '../session';
import { IconDownload, IconTransfer, IconUpload } from '../ui/icons';

const units = ['B', 'KB', 'MB', 'GB', 'TB'];
export function bytes(n: number) {
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}
function clock(sec: number) {
  if (!isFinite(sec) || sec < 0) return '';
  const s = Math.round(sec);
  return s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

const PHASE: Record<TransferJob['phase'], string> = {
  queued: 'waiting for your decision',
  preparing: 'preparing…',
  sending: 'transferring',
  finishing: 'checking…',
  done: 'complete',
  failed: 'failed',
  cancelled: 'cancelled',
};

/** Numbers for one job: percent, bytes, speed (needs 2 s of data) and time left. */
function figures(j: TransferJob) {
  const whole = j.grand !== undefined && j.grand > 0;
  const doneAll = j.before + j.done;
  const pct = j.phase === 'done' ? 100 : whole ? Math.min(100, (doneAll / j.grand!) * 100) : j.total ? Math.min(100, (j.done / j.total) * 100) : 0;
  const moving = j.samples.filter((x) => x.b > 0);
  const first = moving[0];
  const last = moving[moving.length - 1];
  const rate = first && last && last.t - first.t >= 2000 ? ((last.b - first.b) * 1000) / (last.t - first.t) : 0;
  const remaining = whole ? j.grand! - doneAll : j.total - j.done;
  const left = rate > 0 ? clock(remaining / rate) : '';
  const shown = whole ? `${bytes(doneAll)} / ${bytes(j.grand!)}` : `${bytes(j.done)} / ${j.total ? bytes(j.total) : '…'}`;
  return { pct, rate, left, shown };
}

function Actions({ j }: { j: TransferJob }) {
  const ended = ENDED.includes(j.phase);
  const one = j.results?.length === 1 ? j.results[0] : null;
  const folder = j.direction === 'down' ? (one ?? j.to) : null;
  const run = (p: Promise<void>) => p.catch((e) => notify(errText(e)));
  if (!ended) return <button className="btn tiny" disabled={j.cancelling} onClick={() => cancelTransfer(j.job)}>{j.cancelling ? 'Cancelling…' : 'Cancel'}</button>;
  return (
    <>
      {one && j.phase === 'done' && <button className="btn tiny" onClick={() => run(backend.openDownload(one))}>Open File</button>}
      {folder && (j.results?.length ?? 0) > 0 && <button className="btn tiny" onClick={() => run(backend.revealPath(folder))}>Show in Folder</button>}
      {j.phase !== 'done' && canRetry(j.job) && <button className="btn tiny primary" onClick={() => retryTransfer(j.job)}>Retry</button>}
      <button className="btn tiny" onClick={() => dismissTransfer(j.job)} title="Remove from the list">Dismiss</button>
    </>
  );
}

/** One transfer. `full` adds source, destination and session (the Transfers list). */
export function TransferRow({ j, full }: { j: TransferJob; full?: boolean }) {
  const ended = ENDED.includes(j.phase);
  const f = figures(j);
  const down = j.direction === 'down';
  const via = `${j.label}${j.session && j.session !== j.label ? ` · ${j.session}` : ''}`;
  return (
    <div className={`xfer-bar upload ${j.phase} ${full ? 'full' : ''}`} role="status">
      <span className="chip accent" title={down ? 'Download to this computer' : 'Upload to the device'}>
        {down ? <IconDownload width={12} height={12} /> : <IconUpload width={12} height={12} />} {down ? 'DOWNLOAD' : 'UPLOAD'}
      </span>
      <div className="upload-main">
        <div className="upload-line">
          {ended && !full ? (
            <span className="upload-detail" title={j.detail}>{j.detail}</span>
          ) : (
            <>
              <code>{j.file || '…'}</code>
              {j.count > 1 && <span className="muted"> ({j.index}/{j.count})</span>}
              {!full && <span className="muted"> {down ? `← ${via}` : `→ ${j.to}`}</span>}
            </>
          )}
        </div>
        {full && (
          <div className="upload-line muted xfer-route" title={`${j.from}\n→ ${j.to}`}>
            <span>{down ? via : 'This computer'}</span> → <span>{down ? 'This computer' : via}</span>
            <div className="xfer-paths"><bdi>{j.from}</bdi> → <bdi>{j.to}</bdi></div>
          </div>
        )}
        {!ended && (
          <div className="upload-line">
            <div className="upload-track"><div className={`upload-fill ${j.phase === 'preparing' || j.phase === 'queued' ? 'waiting' : ''}`} style={{ width: `${f.pct}%` }} /></div>
            <span className="upload-stats">
              {j.cancelling
                ? 'cancelling: removing the partial copy…'
                : j.phase === 'sending' || j.phase === 'finishing'
                ? j.phase === 'finishing' && j.done >= j.total
                  ? 'checking…'
                  : `${Math.floor(f.pct)}% · ${f.shown}${f.rate > 0 ? ` · ${bytes(f.rate)}/s` : ''}${f.left ? ` · ETA ${f.left}` : ''}`
                : PHASE[j.phase]}
            </span>
          </div>
        )}
        {full && ended && <div className="upload-line upload-detail" title={j.detail}>{j.phase === 'done' ? '✓ ' : j.phase === 'failed' ? '✕ ' : ''}{j.detail ?? PHASE[j.phase]}</div>}
      </div>
      <span className="xfer-actions"><Actions j={j} /></span>
    </div>
  );
}

/** Bars for one connection's transfers (finished ones fade out after a few seconds). */
export function TransferBars({ target }: { target: string | null | undefined }) {
  const jobs = useStore((s) => s.transfers);
  const mine = target ? jobs.filter((j) => j.target === target && !j.quiet) : [];
  if (!mine.length) return null;
  return <>{mine.map((j) => <TransferRow key={j.job} j={j} />)}</>;
}

/** Title-bar button: count of running transfers; opens the Transfers list. */
export function TransfersButton() {
  const jobs = useStore((s) => s.transfers);
  const open = useStore((s) => s.transfersOpen);
  const running = jobs.filter((j) => !ENDED.includes(j.phase));
  const failed = jobs.some((j) => j.phase === 'failed');
  if (!jobs.length && !open) return null;
  const pct = running.length ? Math.round(running.reduce((a, j) => a + figures(j).pct, 0) / running.length) : null;
  return (
    <button
      className={`iconbtn transfers-btn ${running.length ? 'busy' : ''} ${failed ? 'bad' : ''}`}
      title={`Transfers: ${running.length} running, ${jobs.length - running.length} finished`}
      aria-pressed={open}
      onClick={() => setState({ transfersOpen: !open })}
    >
      <IconTransfer />
      {running.length > 0 && <span className="xfer-count">{running.length > 1 ? running.length : `${pct}%`}</span>}
    </button>
  );
}

/** The Transfers list: every upload and download of this run, with their actions. */
export function TransfersPanel() {
  const open = useStore((s) => s.transfersOpen);
  const jobs = useStore((s) => s.transfers);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setState({ transfersOpen: false });
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [open]);
  if (!open) return null;
  const list = [...jobs].reverse();
  return (
    <div className="transfers-panel" ref={box} role="dialog" aria-label="File transfers">
      <div className="panel-head">
        <span className="panel-title">File transfers</span>
        <span className="spacer" />
        <button className="btn tiny" disabled={!jobs.some((j) => ENDED.includes(j.phase))} onClick={clearFinishedTransfers}>Clear finished</button>
        <button className="iconbtn small" title="Close (Esc)" onClick={() => setState({ transfersOpen: false })}>✕</button>
      </div>
      <div className="transfers-list">
        {list.length === 0 && <div className="empty-line">No transfers yet. Right-click a remote file → Download to Local Machine, or drop files on an SSH terminal to upload.</div>}
        {list.map((j) => <TransferRow key={j.job} j={j} full />)}
      </div>
    </div>
  );
}
