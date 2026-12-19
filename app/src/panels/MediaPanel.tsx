import { useEffect, useMemo, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { backend, type MediaPlayer, type SmbSource, type SmbStatus, type Track } from '../backend';
import { errText, notify, setState, useStore } from '../store';
import { IconSearch } from '../ui/icons';
import { SpotifySection } from './SpotifyPanel';

// One audio element for the app lifetime: music keeps playing when the panel
// is hidden or the workspace changes.
const audio = new Audio();
audio.preload = 'metadata';
// The asset protocol answers with Access-Control-Allow-Origin, so the
// analyser may read samples (a tainted source would play silence).
audio.crossOrigin = 'anonymous';
let ctx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
function ensureAnalyser() {
  if (analyser) return analyser;
  try {
    ctx = new AudioContext();
    const src = ctx.createMediaElementSource(audio);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 64;
    src.connect(analyser);
    analyser.connect(ctx.destination);
  } catch {
    analyser = null;
  }
  return analyser;
}

const fmtTime = (s: number) => (isFinite(s) ? `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '--:--');

function Visualizer({ playing }: { playing: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!playing) return;
    const a = ensureAnalyser();
    if (!a || !canvas.current) return;
    const c = canvas.current;
    const g = c.getContext('2d')!;
    const data = new Uint8Array(a.frequencyBinCount);
    let raf = 0;
    let frame = 0;
    let accent = '';
    const draw = () => {
      // Re-read the theme colour now and then so a theme switch recolours it.
      if (frame++ % 30 === 0) accent = getComputedStyle(c).getPropertyValue('color') || accent;
      a.getByteFrequencyData(data);
      const bars = 24;
      const w = c.width / bars;
      g.clearRect(0, 0, c.width, c.height);
      g.fillStyle = accent;
      for (let i = 0; i < bars; i++) {
        const v = data[Math.floor((i / bars) * data.length * 0.8)] / 255;
        const segs = Math.round(v * 10);
        for (let k = 0; k < segs; k++) g.fillRect(i * w + 1, c.height - (k + 1) * (c.height / 10) + 1, w - 2, c.height / 10 - 2);
      }
      raf = requestAnimationFrame(draw);
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [playing]);
  return <canvas ref={canvas} className="viz" width={240} height={48} />;
}

function Players() {
  const [players, setPlayers] = useState<MediaPlayer[] | null>(null);
  useEffect(() => {
    let stop = false;
    let t: number;
    const tick = async () => {
      if (!document.hidden) setPlayers(await backend.mediaPlayers().catch(() => []));
      if (!stop) t = window.setTimeout(tick, 2500);
    };
    tick();
    return () => { stop = true; clearTimeout(t); };
  }, []);
  const control = (bus: string, action: string) =>
    backend.mediaControl(bus, action).then(() => backend.mediaPlayers().then(setPlayers)).catch((e) => notify(errText(e)));
  if (players === null) return <div className="note">Looking for media players…</div>;
  if (!players.length) return <div className="empty-line">No desktop players running. Players such as the Spotify app, VLC or a browser playing media appear here.</div>;
  return (
    <>
      {players.map((p) => (
        <div key={p.bus} className="player">
          {p.artUrl.startsWith('https://') ? <img src={p.artUrl} alt="" /> : <div className="art-ph">♪</div>}
          <div className="meta">
            <div className="pname">{p.name} <span className="muted">· {p.status || 'idle'}</span></div>
            <div className="ptitle" title={p.title}>{p.title || 'Nothing playing'}</div>
            <div className="partist">{p.artist}</div>
          </div>
          <div className="pbtns">
            <button className="iconbtn small" title="Previous" onClick={() => control(p.bus, 'Previous')}>⏮</button>
            <button className="iconbtn small" title={p.status === 'Playing' ? 'Pause' : 'Play'} onClick={() => control(p.bus, 'PlayPause')}>{p.status === 'Playing' ? '⏸' : '▶'}</button>
            <button className="iconbtn small" title="Next" onClick={() => control(p.bus, 'Next')}>⏭</button>
          </div>
        </div>
      ))}
    </>
  );
}

const emptySource: SmbSource = { host: '', share: '', folder: '', user: '', domain: '' };

/** Where the network music lives: server, login, share and folder. */
function SmbForm({ status, onSaved, onCancel }: { status: SmbStatus | null; onSaved: (s: SmbStatus) => void; onCancel: () => void }) {
  const [src, setSrc] = useState<SmbSource>(status?.source ?? emptySource);
  const [pw, setPw] = useState('');
  const [shares, setShares] = useState<string[] | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const set = (p: Partial<SmbSource>) => setSrc((s) => ({ ...s, ...p }));
  const find = () => {
    setBusy('Looking for shares…');
    setError('');
    backend
      .smbShares(src, pw)
      .then((l) => { setShares(l); if (!src.share && l.length === 1) set({ share: l[0] }); if (!l.length) setError('No shares found; type the share name.'); })
      .catch((e) => setError(errText(e)))
      .finally(() => setBusy(''));
  };
  const save = () => {
    setBusy('Checking the folder…');
    setError('');
    backend
      .smbSave(src, pw)
      .then(onSaved)
      .catch((e) => setError(errText(e)))
      .finally(() => setBusy(''));
  };
  const savedPw = !!status?.hasPassword && status.source?.host === src.host && status.source?.user === src.user;
  return (
    <div className="smb-form">
      <label>Server<input value={src.host} placeholder="nas.local or 192.168.1.20" spellCheck={false} onChange={(e) => set({ host: e.target.value.trim() })} /></label>
      <label>User name<input value={src.user} placeholder="blank for guest" spellCheck={false} autoComplete="off" onChange={(e) => set({ user: e.target.value })} /></label>
      <label>Password<input type="password" value={pw} placeholder={savedPw ? 'saved (leave blank to keep)' : ''} autoComplete="off" onChange={(e) => setPw(e.target.value)} /></label>
      <label>
        Share
        <span className="smb-share">
          {shares?.length ? (
            <select value={src.share} onChange={(e) => set({ share: e.target.value })}>
              <option value="">Choose…</option>
              {shares.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
          ) : (
            <input value={src.share} placeholder="Music" spellCheck={false} onChange={(e) => set({ share: e.target.value })} />
          )}
          <button className="btn tiny" disabled={!src.host || !!busy} onClick={find}>Find shares</button>
        </span>
      </label>
      <label>Folder<input value={src.folder} placeholder="optional, such as Music/Albums" spellCheck={false} onChange={(e) => set({ folder: e.target.value })} /></label>
      {error && <div className="sp-err">{error}</div>}
      {busy && <div className="note">{busy}</div>}
      <div className="smb-btns">
        <button className="btn tiny primary" disabled={!src.host || !src.share || !!busy} onClick={save}>Save and scan</button>
        <button className="btn tiny" onClick={onCancel}>Cancel</button>
      </div>
      <div className="note">Songs are copied to a local cache (up to 2 GB) as they play. The password stays in the system keyring.</div>
    </div>
  );
}

function LocalMusic() {
  const musicDir = useStore((s) => s.settings?.musicDir);
  const [tracks, setTracks] = useState<Track[] | null>(null);
  const [q, setQ] = useState('');
  const [cur, setCur] = useState<number>(-1);
  const [playing, setPlaying] = useState(!audio.paused);
  const [time, setTime] = useState({ t: 0, d: 0 });
  const [vol, setVol] = useState(audio.volume);
  const [smb, setSmb] = useState<SmbStatus | null>(null);
  const [editingSmb, setEditingSmb] = useState(false);
  const [fetching, setFetching] = useState(-1);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const playSeq = useRef(0);
  const onNas = !!smb?.active && !!smb.source;

  const scanSmb = () => {
    setScanning(true);
    setScanError('');
    return backend
      .smbScan()
      .then((t) => { setTracks(t); setCur(-1); })
      .catch((e) => { setTracks([]); setScanError(errText(e)); })
      .finally(() => setScanning(false));
  };
  useEffect(() => {
    backend.smbStatus().then((st) => { setSmb(st); if (st.active && st.source) { scanned.current = 'smb'; void scanSmb(); } }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const useLocal = () => backend.smbUse(false).then((st) => { setSmb(st); scanned.current = null; scan(); }).catch((e) => notify(errText(e)));
  const useNas = () => backend.smbUse(true).then((st) => { setSmb(st); void scanSmb(); }).catch((e) => notify(errText(e)));

  const scan = (dir?: string) =>
    backend
      .mediaScan(dir)
      .then((t) => {
        setTracks(t);
        setCur(-1);
        // The backend remembers the folder; keep the UI's copy in step.
        backend.settings().then((settings) => { scanned.current = settings.musicDir; setState({ settings }); }).catch(() => {});
      })
      .catch((e) => { setTracks([]); if (dir) notify(errText(e)); });
  // Settings load after the panel may mount: scan once a folder is known.
  const scanned = useRef<string | null>(null);
  useEffect(() => {
    if (!musicDir || scanned.current === musicDir || scanned.current === 'smb') return;
    scanned.current = musicDir;
    scan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [musicDir]);

  const list = useMemo(() => (tracks ?? []).map((t, i) => ({ ...t, i })).filter((t) => (t.name + t.folder).toLowerCase().includes(q.toLowerCase())), [tracks, q]);

  const play = async (i: number) => {
    const t = tracks?.[i];
    if (!t) return;
    const seq = ++playSeq.current;
    setCur(i);
    let file = t.path;
    if (file.startsWith('smb://')) {
      audio.pause();
      setFetching(i);
      try {
        file = await backend.smbFetch(t.path);
      } catch (e) {
        if (seq === playSeq.current) { setFetching(-1); notify(`Cannot fetch ${t.name}: ${errText(e)}`); }
        return;
      }
      if (seq !== playSeq.current) return; // another song was chosen meanwhile
      setFetching(-1);
      // Fetch the next song ahead so it starts without a pause.
      const next = tracks?.[i + 1];
      if (next?.path.startsWith('smb://')) backend.smbFetch(next.path).catch(() => {});
    }
    audio.src = convertFileSrc(file);
    ctx?.resume();
    audio.play().catch((e) => notify(`Cannot play ${t.name}: ${errText(e)}`));
  };
  useEffect(() => {
    const on = () => setPlaying(!audio.paused);
    const tu = () => setTime({ t: audio.currentTime, d: audio.duration });
    const ended = () => setCur((c) => {
      if (tracks && c + 1 < tracks.length) setTimeout(() => play(c + 1));
      return c;
    });
    audio.addEventListener('play', on);
    audio.addEventListener('pause', on);
    audio.addEventListener('timeupdate', tu);
    audio.addEventListener('ended', ended);
    return () => {
      audio.removeEventListener('play', on);
      audio.removeEventListener('pause', on);
      audio.removeEventListener('timeupdate', tu);
      audio.removeEventListener('ended', ended);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tracks]);

  const choose = async () => {
    const d = await openDialog({ directory: true, multiple: false, title: 'Choose your music folder' });
    if (typeof d === 'string') scan(d);
  };
  const track = tracks?.[cur];

  return (
    <div className="local-music">
      <div className="np">
        <div className="np-title" title={track?.path}>{track ? track.name : onNas ? 'Music on the NAS' : 'Music on this computer'}</div>
        <div className="np-sub">
          {fetching >= 0 ? 'Fetching from the NAS…' : track ? track.folder || '—' : scanning ? 'Scanning the NAS…' : onNas && scanError ? 'Could not read the NAS' : tracks?.length ? `${tracks.length} tracks` : onNas ? 'No songs found in that folder' : 'Pick a folder with audio files'}
        </div>
        <Visualizer playing={playing} />
        <div className="np-controls">
          <button className="iconbtn small" title="Previous" disabled={cur <= 0} onClick={() => play(cur - 1)}>⏮</button>
          <button className="iconbtn small" title={playing ? 'Pause' : 'Play'} disabled={!tracks?.length} onClick={() => (cur < 0 ? play(0) : audio.paused ? audio.play() : audio.pause())}>{playing ? '⏸' : '▶'}</button>
          <button className="iconbtn small" title="Next" disabled={!tracks || cur + 1 >= tracks.length} onClick={() => play(cur + 1)}>⏭</button>
          <input
            className="seek"
            type="range"
            min={0}
            max={time.d || 0}
            step={0.5}
            value={time.t}
            onChange={(e) => (audio.currentTime = Number(e.target.value))}
            aria-label="Seek"
          />
          <span className="tm">{fmtTime(time.t)} / {fmtTime(time.d)}</span>
          <input className="vol" type="range" min={0} max={1} step={0.05} value={vol} onChange={(e) => { audio.volume = Number(e.target.value); setVol(audio.volume); }} aria-label="Volume" />
        </div>
      </div>
      {onNas && scanError && !scanning && <div className="sp-err">{scanError}</div>}
      {smb?.source && (
        <div className="seg small music-src">
          <button className={onNas ? '' : 'on'} onClick={() => onNas && useLocal()}>This computer</button>
          <button className={onNas ? 'on' : ''} onClick={() => !onNas && useNas()}>NAS</button>
        </div>
      )}
      <div className="tree-toolbar">
        {onNas && smb?.source ? (
          <>
            <span className="path" title={`smb://${smb.source.host}/${smb.source.share}/${smb.source.folder}`}>
              <bdi>{smb.source.host}/{smb.source.share}{smb.source.folder ? `/${smb.source.folder}` : ''}</bdi>
            </span>
            <button className="btn tiny" disabled={scanning} onClick={() => void scanSmb()}>Rescan</button>
          </>
        ) : (
          <>
            <span className="path" title={musicDir ?? ''}><bdi>{musicDir ?? 'No folder chosen'}</bdi></span>
            <button className="btn tiny" onClick={() => { if (smb?.active) void backend.smbUse(false).then(setSmb); choose(); }}>Folder…</button>
          </>
        )}
        <button className="btn tiny" title="Play music from a NAS or other SMB share" onClick={() => setEditingSmb((v) => !v)}>NAS…</button>
      </div>
      {editingSmb && (
        <SmbForm
          status={smb}
          onSaved={(st) => { setSmb(st); setEditingSmb(false); scanned.current = 'smb'; void scanSmb(); }}
          onCancel={() => setEditingSmb(false)}
        />
      )}
      {(tracks?.length ?? 0) > 8 && (
        <label className="search">
          <IconSearch />
          <input placeholder="Filter tracks…" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      )}
      <div className="tracks">
        {list.map((t) => (
          <div key={t.path} className={`track ${t.i === cur ? 'on' : ''}`} onDoubleClick={() => play(t.i)} onClick={() => t.i !== cur && play(t.i)} title={t.path}>
            <span className="tn">{t.i === fetching ? '… ' : t.i === cur && playing ? '▶ ' : ''}{t.name}</span>
            <span className="tf">{t.folder}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function MediaPanel() {
  return (
    <div className="panel-body media">
      <div className="subhead">Spotify</div>
      <SpotifySection />
      <div className="subhead">Desktop players</div>
      <Players />
      <div className="subhead">Music</div>
      <LocalMusic />
    </div>
  );
}
