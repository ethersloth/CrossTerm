// Spotify through the Web API: what's playing on any of the user's Spotify
// devices, playback control, device choice, search, playlists, liked songs and
// recently played. The backend holds the tokens and allows only these calls.
import { useCallback, useEffect, useRef, useState } from 'react';
import { backend, type SpotifyStatus } from '../backend';
import { errText, notify } from '../store';
import { IconSearch } from '../ui/icons';

type Img = { url: string; width?: number | null };
type Artist = { name: string };
type STrack = { uri: string; name: string; duration_ms: number; artists?: Artist[]; album?: { name: string; images?: Img[] } };
type Device = { id: string | null; name: string; type: string; is_active: boolean; volume_percent: number | null; supports_volume?: boolean };
type PlayState = {
  device: Device;
  is_playing: boolean;
  shuffle_state: boolean;
  repeat_state: 'off' | 'context' | 'track';
  progress_ms: number | null;
  item: STrack | null;
  currently_playing_type?: string;
};
type Playlist = { id: string; uri: string; name: string; owner?: { display_name?: string }; images?: Img[] | null; items?: { total?: number }; tracks?: { total?: number } };
type Album = { uri: string; name: string; artists?: Artist[]; images?: Img[] };

const call = backend.spotifyCall;
const artists = (t?: { artists?: Artist[] } | null) => (t?.artists ?? []).map((a) => a.name).join(', ');
const fmt = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`;
/** The smallest image at least `min` px wide (lists are largest first). */
const pic = (imgs: Img[] | null | undefined, min = 64) => {
  const l = (imgs ?? []).filter((i) => i?.url);
  return ([...l].reverse().find((i) => (i.width ?? 640) >= min) ?? l[0])?.url ?? '';
};
const safeImg = (u: string) => (/^https:\/\/[a-z0-9.-]+\.(scdn\.co|spotifycdn\.com)\//i.test(u) || u.startsWith('data:image/') ? u : '');

function Art({ url, size }: { url: string; size: number }) {
  const u = safeImg(url);
  return u ? <img className="sp-art" src={u} alt="" style={{ width: size, height: size }} /> : <div className="sp-art ph" style={{ width: size, height: size }}>♪</div>;
}

// ---- setup ----

function Setup({ st, onChange }: { st: SpotifyStatus; onChange: (s: SpotifyStatus) => void }) {
  const [id, setId] = useState(st.clientId);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const save = () =>
    backend
      .spotifySetClient(id)
      .then((s) => { setError(''); onChange(s); })
      .catch((e) => setError(errText(e)));
  const copy = () =>
    navigator.clipboard.writeText(st.redirectUri).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => setError('Could not copy; select the address and copy it by hand.'));
  return (
    <div className="sp-setup">
      <div className="note">
        Spotify needs a free developer app of your own; it takes about two minutes. Controlling playback needs Spotify Premium.
      </div>
      <ol>
        <li>
          Open the Spotify developer dashboard, sign in and choose <b>Create app</b>.{' '}
          <button className="btn tiny" onClick={() => backend.spotifyOpenDashboard().catch((e) => setError(errText(e)))}>Open dashboard</button>
        </li>
        <li>
          Give it any name and description. Add this <b>Redirect URI</b>:
          <div className="sp-uri">
            <code>{st.redirectUri}</code>
            <button className="btn tiny" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
          </div>
          Tick <b>Web API</b>, accept the terms and save.
        </li>
        <li>
          Open the app's <b>Settings</b> and paste its <b>Client ID</b> here (not the client secret: CrossTerm doesn't need it).
          <div className="sp-uri">
            <input value={id} placeholder="Client ID (32 characters)" spellCheck={false} onChange={(e) => setId(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} />
            <button className="btn tiny primary" disabled={!id.trim()} onClick={save}>Save</button>
          </div>
        </li>
      </ol>
      <div className="note">
        Spotify lets an app in development mode serve up to five accounts. To use another account, add it under <b>User Management</b> in the dashboard.
      </div>
      {error && <div className="sp-err">{error}</div>}
    </div>
  );
}

// ---- now playing ----

function NowPlaying({ ps, devices, refresh, setError }: { ps: PlayState | null; devices: Device[]; refresh: (delay?: number) => void; setError: (e: string) => void }) {
  const [progress, setProgress] = useState(ps?.progress_ms ?? 0);
  const [vol, setVol] = useState<number | null>(null);
  const volTimer = useRef<number>(0);
  useEffect(() => setProgress(ps?.progress_ms ?? 0), [ps]);
  useEffect(() => {
    if (!ps?.is_playing) return;
    const t = window.setInterval(() => setProgress((p) => Math.min(p + 1000, ps.item?.duration_ms ?? p)), 1000);
    return () => clearInterval(t);
  }, [ps]);
  const act = (method: 'PUT' | 'POST', path: string, query?: Record<string, string | number | boolean>, body?: unknown) =>
    call(method, path, query, body).then(() => { setError(''); refresh(350); }).catch((e) => setError(errText(e)));
  const target = devices.find((d) => d.is_active) ?? devices[0];
  const play = () => act('PUT', '/me/player/play', !ps && target?.id ? { device_id: target.id } : undefined);
  const t = ps?.item;
  const dur = t?.duration_ms ?? 0;
  const nextRepeat = { off: 'context', context: 'track', track: 'off' } as const;
  const device = ps?.device;
  const volume = vol ?? device?.volume_percent ?? null;

  return (
    <div className="np sp-np">
      <div className="sp-now">
        <Art url={pic(t?.album?.images, 64)} size={56} />
        <div className="meta">
          <div className="np-title" title={t?.name}>{t ? t.name : ps?.currently_playing_type === 'ad' ? 'Advertisement' : 'Nothing playing'}</div>
          <div className="np-sub" title={artists(t)}>{t ? artists(t) : device ? `on ${device.name}` : 'Start Spotify somewhere, or pick a device below'}</div>
          {t?.album?.name && <div className="np-sub sp-album" title={t.album.name}>{t.album.name}</div>}
        </div>
      </div>
      <div className="np-controls">
        <button className={`iconbtn small ${ps?.shuffle_state ? 'on' : ''}`} title={ps?.shuffle_state ? 'Shuffle on' : 'Shuffle off'} disabled={!ps} onClick={() => act('PUT', '/me/player/shuffle', { state: !ps?.shuffle_state })}>⤮</button>
        <button className="iconbtn small" title="Previous" disabled={!ps} onClick={() => act('POST', '/me/player/previous')}>⏮</button>
        <button className="iconbtn small" title={ps?.is_playing ? 'Pause' : 'Play'} disabled={!ps && !target} onClick={() => (ps?.is_playing ? act('PUT', '/me/player/pause') : play())}>{ps?.is_playing ? '⏸' : '▶'}</button>
        <button className="iconbtn small" title="Next" disabled={!ps} onClick={() => act('POST', '/me/player/next')}>⏭</button>
        <button
          className={`iconbtn small ${ps && ps.repeat_state !== 'off' ? 'on' : ''}`}
          title={`Repeat: ${ps?.repeat_state === 'track' ? 'this song' : ps?.repeat_state === 'context' ? 'on' : 'off'}`}
          disabled={!ps}
          onClick={() => ps && act('PUT', '/me/player/repeat', { state: nextRepeat[ps.repeat_state] ?? 'off' })}
        >
          {ps?.repeat_state === 'track' ? '↻1' : '↻'}
        </button>
        <input
          className="seek"
          type="range"
          min={0}
          max={dur || 1}
          step={1000}
          value={Math.min(progress, dur || 1)}
          disabled={!t}
          onChange={(e) => setProgress(Number(e.target.value))}
          onMouseUp={(e) => act('PUT', '/me/player/seek', { position_ms: Math.round(Number((e.target as HTMLInputElement).value)) })}
          onKeyUp={(e) => act('PUT', '/me/player/seek', { position_ms: Math.round(Number((e.target as HTMLInputElement).value)) })}
          aria-label="Seek"
        />
        <span className="tm">{t ? `${fmt(progress)} / ${fmt(dur)}` : '--:--'}</span>
      </div>
      <div className="sp-devrow">
        <select
          value={device?.id ?? ''}
          onChange={(e) => e.target.value && act('PUT', '/me/player', undefined, { device_ids: [e.target.value], play: !!ps?.is_playing })}
          title="Play on"
          aria-label="Spotify device"
        >
          {!device && <option value="">{devices.length ? 'Choose a device…' : 'No devices: open Spotify somewhere'}</option>}
          {devices.filter((d) => d.id).map((d) => (
            <option key={d.id!} value={d.id!}>{d.name} · {d.type.toLowerCase()}</option>
          ))}
        </select>
        {volume !== null && device?.supports_volume !== false && (
          <input
            className="vol"
            type="range"
            min={0}
            max={100}
            step={5}
            value={volume}
            title={`Volume ${volume}%`}
            aria-label="Spotify volume"
            onChange={(e) => {
              const v = Number(e.target.value);
              setVol(v);
              clearTimeout(volTimer.current);
              volTimer.current = window.setTimeout(() => act('PUT', '/me/player/volume', { volume_percent: v }).then(() => setVol(null)), 300);
            }}
          />
        )}
      </div>
    </div>
  );
}

// ---- browsing ----

type Row = { key: string; title: string; sub: string; img?: string; play: () => void; queue?: string; open?: () => void };

function Rows({ rows, empty }: { rows: Row[] | null; empty: string }) {
  if (rows === null) return <div className="note">Loading…</div>;
  if (!rows.length) return <div className="empty-line">{empty}</div>;
  return (
    <div className="sp-rows">
      {rows.map((r) => (
        <div key={r.key} className="sp-row" title={`${r.title}${r.sub ? ` · ${r.sub}` : ''}`}>
          {r.img !== undefined && <Art url={r.img} size={32} />}
          <button className="sp-rowmain" onClick={r.open ?? r.play}>
            <span className="tn">{r.title}</span>
            <span className="tf">{r.sub}</span>
          </button>
          {r.open && <button className="iconbtn small" title="Play" onClick={r.play}>▶</button>}
          {r.queue && (
            <button className="iconbtn small" title="Add to queue" onClick={() => call('POST', '/me/player/queue', { uri: r.queue! }).then(() => notify('Added to the Spotify queue')).catch((e) => notify(errText(e)))}>
              +
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

type Tab = 'search' | 'playlists' | 'liked' | 'recent';

function Browse({ playOn, setError }: { playOn: (body: unknown) => void; setError: (e: string) => void }) {
  const [tab, setTab] = useState<Tab>('playlists');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [open, setOpen] = useState<Playlist | null>(null);

  const trackRow = (t: STrack, play: () => void, key: string): Row => ({ key, title: t.name, sub: artists(t), img: pic(t.album?.images, 32), play, queue: t.uri });

  const load = useCallback(async () => {
    setRows(null);
    try {
      if (tab === 'playlists' && open) {
        const r = await call<{ items: { item?: STrack | null; track?: STrack | null }[] }>('GET', `/playlists/${open.id}/items`, { limit: 50 });
        setRows(
          r.items
            .map((it) => it.item ?? it.track)
            .filter((t): t is STrack => !!t?.uri)
            .map((t, i) => trackRow(t, () => playOn({ context_uri: open.uri, offset: { uri: t.uri } }), `${i}${t.uri}`)),
        );
      } else if (tab === 'playlists') {
        const r = await call<{ items: Playlist[] }>('GET', '/me/playlists', { limit: 50 });
        setRows(
          r.items.filter(Boolean).map((p) => ({
            key: p.id,
            title: p.name,
            sub: [p.owner?.display_name, (p.items?.total ?? p.tracks?.total) !== undefined ? `${p.items?.total ?? p.tracks?.total} songs` : ''].filter(Boolean).join(' · '),
            img: pic(p.images, 32),
            play: () => playOn({ context_uri: p.uri }),
            open: () => setOpen(p),
          })),
        );
      } else if (tab === 'liked') {
        const r = await call<{ items: { track: STrack }[] }>('GET', '/me/tracks', { limit: 50 });
        const uris = r.items.map((i) => i.track?.uri).filter(Boolean);
        setRows(r.items.filter((i) => i.track?.uri).map((i, n) => trackRow(i.track, () => playOn({ uris, offset: { uri: i.track.uri } }), `${n}${i.track.uri}`)));
      } else if (tab === 'recent') {
        const r = await call<{ items: { track: STrack; played_at: string }[] }>('GET', '/me/player/recently-played', { limit: 30 });
        setRows(r.items.filter((i) => i.track?.uri).map((i) => trackRow(i.track, () => playOn({ uris: [i.track.uri] }), i.played_at + i.track.uri)));
      } else if (tab === 'search') {
        if (!q.trim()) return setRows([]);
        const r = await call<{ tracks?: { items: STrack[] }; playlists?: { items: (Playlist | null)[] }; albums?: { items: Album[] } }>('GET', '/search', {
          q: q.trim().slice(0, 200),
          type: 'track,album,playlist',
          limit: 10,
        });
        const out: Row[] = [];
        (r.tracks?.items ?? []).filter((t) => t?.uri).forEach((t) => out.push(trackRow(t, () => playOn({ uris: [t.uri] }), `t${t.uri}`)));
        (r.albums?.items ?? []).filter((a) => a?.uri).forEach((a) => out.push({ key: `a${a.uri}`, title: a.name, sub: `Album · ${artists(a)}`, img: pic(a.images, 32), play: () => playOn({ context_uri: a.uri }) }));
        (r.playlists?.items ?? []).filter((p): p is Playlist => !!p?.uri).forEach((p) =>
          out.push({ key: `p${p.uri}`, title: p.name, sub: `Playlist · ${p.owner?.display_name ?? ''}`, img: pic(p.images, 32), play: () => playOn({ context_uri: p.uri }) }),
        );
        setRows(out);
      }
      setError('');
    } catch (e) {
      setRows([]);
      setError(errText(e));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, open, q]);

  useEffect(() => { if (tab !== 'search') void load(); }, [tab, open, load]);

  return (
    <div className="sp-browse">
      <div className="seg small">
        {(['playlists', 'liked', 'recent', 'search'] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? 'on' : ''} onClick={() => { setTab(t); setOpen(null); if (t === 'search') setRows([]); }}>
            {{ playlists: 'Playlists', liked: 'Liked', recent: 'Recent', search: 'Search' }[t]}
          </button>
        ))}
      </div>
      {tab === 'search' && (
        <label className="search">
          <IconSearch />
          <input placeholder="Songs, albums, playlists… (Enter)" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void load()} />
        </label>
      )}
      {tab === 'playlists' && open && (
        <div className="tree-toolbar">
          <button className="btn tiny" onClick={() => setOpen(null)}>‹ Playlists</button>
          <span className="path" title={open.name}><bdi>{open.name}</bdi></span>
          <button className="btn tiny" onClick={() => playOn({ context_uri: open.uri })}>Play all</button>
        </div>
      )}
      <Rows
        rows={rows}
        empty={
          tab === 'search'
            ? q.trim() ? 'No results.' : 'Type and press Enter.'
            : tab === 'playlists' && open ? 'Spotify shows the songs of your own playlists only.' : 'Nothing here yet.'
        }
      />
    </div>
  );
}

// ---- section ----

export function SpotifySection() {
  const [st, setSt] = useState<SpotifyStatus | null>(null);
  const [editing, setEditing] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState('');
  const [ps, setPs] = useState<PlayState | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const timer = useRef<number>(0);
  const busy = useRef(false);

  useEffect(() => { backend.spotifyStatus().then(setSt).catch((e) => setError(errText(e))); }, []);

  const poll = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const [p, d] = await Promise.all([call<PlayState | null>('GET', '/me/player'), call<{ devices: Device[] }>('GET', '/me/player/devices')]);
      setPs(p && p.device ? p : null);
      setDevices(d?.devices ?? []);
      setError('');
    } catch (e) {
      const m = errText(e);
      setError(m);
      if (/connect again|not connected/i.test(m)) backend.spotifyStatus().then(setSt).catch(() => {});
    } finally {
      busy.current = false;
    }
  }, []);

  const refresh = useCallback((delay = 0) => { window.setTimeout(() => void poll(), delay); }, [poll]);

  useEffect(() => {
    if (!st?.connected) return;
    let stop = false;
    const tick = async () => {
      if (!document.hidden) await poll();
      if (!stop) timer.current = window.setTimeout(tick, 4000);
    };
    void tick();
    return () => { stop = true; clearTimeout(timer.current); };
  }, [st?.connected, poll]);

  const connect = () => {
    setWaiting(true);
    setError('');
    backend
      .spotifyLogin()
      .then((s) => { setSt(s); notify(`Connected to Spotify${s.user ? ` as ${s.user}` : ''}`); })
      .catch((e) => setError(errText(e)))
      .finally(() => setWaiting(false));
  };

  const playOn = (body: unknown) => {
    const target = ps?.device?.id ? null : (devices.find((d) => d.is_active) ?? devices[0])?.id;
    call('PUT', '/me/player/play', target ? { device_id: target } : undefined, body)
      .then(() => { setError(''); refresh(500); })
      .catch((e) => setError(errText(e)));
  };

  if (!st) return error ? <div className="sp-err">{error}</div> : <div className="note">Checking Spotify…</div>;
  if (!st.clientId || editing)
    return (
      <>
        <Setup st={st} onChange={(s) => { setSt(s); setEditing(false); }} />
        {editing && <button className="btn tiny" onClick={() => setEditing(false)}>Cancel</button>}
      </>
    );
  if (!st.connected)
    return (
      <div className="sp-connect">
        {waiting ? (
          <>
            <div className="note">Finish signing in to Spotify in your web browser…</div>
            <button className="btn tiny" onClick={() => backend.spotifyLoginCancel()}>Cancel</button>
          </>
        ) : (
          <>
            <button className="btn primary" onClick={connect}>Connect to Spotify</button>
            <button className="btn tiny" onClick={() => setEditing(true)}>Change Client ID</button>
          </>
        )}
        {error && <div className="sp-err">{error}</div>}
      </div>
    );
  return (
    <div className="sp">
      <NowPlaying ps={ps} devices={devices} refresh={refresh} setError={setError} />
      {error && <div className="sp-err">{error}</div>}
      <Browse playOn={playOn} setError={setError} />
      <div className="sp-foot">
        <span className="muted">Connected{st.user ? ` as ${st.user}` : ''}{st.remembered ? '' : ' · for this session only (no keyring)'}</span>
        <button
          className="btn tiny"
          title="Start Spotify on this device so it appears in the device list"
          onClick={() => backend.spotifyOpenApp().then(() => { refresh(3000); refresh(8000); }).catch((e) => setError(errText(e)))}
        >
          Open Spotify app
        </button>
        <button className="btn tiny" onClick={() => backend.spotifyLogout().then((s) => { setSt(s); setPs(null); setDevices([]); }).catch((e) => notify(errText(e)))}>Disconnect</button>
      </div>
    </div>
  );
}
