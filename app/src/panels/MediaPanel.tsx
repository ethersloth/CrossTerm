import { useEffect, useMemo, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { backend, type MediaPlayer, type Track } from '../backend';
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

function LocalMusic() {
  const musicDir = useStore((s) => s.settings?.musicDir);
  const [tracks, setTracks] = useState<Track[] | null>(null);
  const [q, setQ] = useState('');
  const [cur, setCur] = useState<number>(-1);
  const [playing, setPlaying] = useState(!audio.paused);
  const [time, setTime] = useState({ t: 0, d: 0 });
  const [vol, setVol] = useState(audio.volume);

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
    if (!musicDir || scanned.current === musicDir) return;
    scanned.current = musicDir;
    scan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [musicDir]);

  const list = useMemo(() => (tracks ?? []).map((t, i) => ({ ...t, i })).filter((t) => (t.name + t.folder).toLowerCase().includes(q.toLowerCase())), [tracks, q]);

  const play = (i: number) => {
    if (!tracks?.[i]) return;
    setCur(i);
    audio.src = convertFileSrc(tracks[i].path);
    ctx?.resume();
    audio.play().catch((e) => notify(`Cannot play ${tracks[i].name}: ${errText(e)}`));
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
        <div className="np-title" title={track?.path}>{track ? track.name : 'Local music'}</div>
        <div className="np-sub">{track ? track.folder || '—' : tracks?.length ? `${tracks.length} tracks` : 'Pick a folder with audio files'}</div>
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
      <div className="tree-toolbar">
        <span className="path" title={musicDir ?? ''}>{musicDir ?? 'No folder chosen'}</span>
        <button className="btn tiny" onClick={choose}>Folder…</button>
      </div>
      {(tracks?.length ?? 0) > 8 && (
        <label className="search">
          <IconSearch />
          <input placeholder="Filter tracks…" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      )}
      <div className="tracks">
        {list.map((t) => (
          <div key={t.path} className={`track ${t.i === cur ? 'on' : ''}`} onDoubleClick={() => play(t.i)} onClick={() => t.i !== cur && play(t.i)} title={t.path}>
            <span className="tn">{t.i === cur && playing ? '▶ ' : ''}{t.name}</span>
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
      <div className="subhead">Local music</div>
      <LocalMusic />
    </div>
  );
}
