import { useEffect, useMemo, useRef, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { backend, blankProfile, type FsEntry, type Profile, type RemoteListing } from '../backend';
import { activeSession, errText, getState, notify, openSession, sessionProfile, setState, useStore } from '../store';
import { sendToSession } from '../term/manager';
import { openFile, openRemoteFile } from './EditorPanel';
import { IconFile, IconFolder, IconGear, IconMonitor, IconPlay, IconPlus, IconSearch, IconSerial, IconTerminal } from '../ui/icons';

export async function reloadProfiles() {
  const profiles = await backend.profiles();
  setState({ profiles });
  return profiles;
}

export async function reloadInventory() {
  const inventory = await backend.connections();
  setState({ inventory });
}

/** Focus an existing live session for this target, or open a new one. */
function connect(open: 'local' | 'profile' | 'alias', target: string) {
  const existing = getState().sessions.find((s) => s.open === open && s.target === target && s.state === 'connected');
  if (existing && open !== 'local') setState({ activeSid: existing.sid });
  else openSession(open, target);
}

function ProfileRow({ p, live }: { p: Profile; live: boolean }) {
  const selected = useStore((s) => s.selectedConn === 'profile:' + p.id);
  const detail =
    p.kind === 'ssh'
      ? `${p.ssh.user ? p.ssh.user + '@' : ''}${p.ssh.host}${p.ssh.port && p.ssh.port !== 22 ? ':' + p.ssh.port : ''}`
      : p.kind === 'serial'
        ? `${p.serial.port} · ${p.serial.baud}`
        : p.local.shell || 'default shell';
  return (
    <div
      className={`conn ${selected ? 'selected' : ''}`}
      onClick={() => setState({ selectedConn: 'profile:' + p.id })}
      onDoubleClick={() => connect('profile', p.id)}
      title={`${detail} · double-click to connect`}
    >
      {p.kind === 'serial' ? <IconSerial /> : p.kind === 'local' ? <IconMonitor /> : <span className={`dot ${live ? '' : 'off'}`} />}
      <span className="label">{p.name}</span>
      {p.appearance?.label && (
        <span className="env-badge" style={p.color ? ({ '--badge': p.color } as React.CSSProperties) : undefined} title="Connection label">{p.appearance.label}</span>
      )}
      {p.color && !p.appearance?.label && <span className="swatch" style={{ background: p.color }} />}
      <span className="row-actions">
        <button className="iconbtn tiny" title="Connect" onClick={(e) => { e.stopPropagation(); connect('profile', p.id); }}><IconPlay /></button>
        <button className="iconbtn tiny" title="Edit profile" onClick={(e) => { e.stopPropagation(); setState({ dialog: { kind: 'profile', profile: structuredClone(p) } }); }}><IconGear /></button>
      </span>
      <span className="chip">{p.kind === 'ssh' ? 'SSH' : p.kind === 'serial' ? 'SER' : 'PTY'}</span>
    </div>
  );
}

export function ConnectionsPanel({ grow }: { grow?: boolean }) {
  const inv = useStore((s) => s.inventory);
  const profiles = useStore((s) => s.profiles);
  const sessions = useStore((s) => s.sessions);
  const selected = useStore((s) => s.selectedConn);
  const [q, setQ] = useState('');
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  useEffect(() => {
    // Serial adapters come and go; refresh the list now and then.
    const t = setInterval(() => !document.hidden && reloadInventory().catch(() => {}), 5000);
    return () => clearInterval(t);
  }, []);

  const liveTarget = (open: string, target: string) => sessions.some((s) => s.open === open && s.target === target && s.state === 'connected');
  const m = (s: string) => s.toLowerCase().includes(q.toLowerCase());
  const shown = profiles.filter((p) => m(p.name) || m(p.ssh.host) || m(p.serial.port) || m(p.folder));
  const groups = useMemo(() => {
    const g = new Map<string, Profile[]>();
    const pinned = shown.filter((p) => p.pinned);
    if (pinned.length) g.set('★ Pinned', pinned);
    for (const p of shown.filter((x) => !x.pinned)) {
      const k = p.folder || 'Profiles';
      g.set(k, [...(g.get(k) ?? []), p]);
    }
    return [...g.entries()].sort(([a], [b]) => (a.startsWith('★') ? -1 : b.startsWith('★') ? 1 : a.localeCompare(b)));
  }, [shown]);
  const profiledHosts = new Set(profiles.filter((p) => p.kind === 'ssh').map((p) => p.ssh.host));
  const ssh = (inv?.ssh ?? []).filter((h) => !profiledHosts.has(h.alias) && (m(h.alias) || m(h.hostName)));
  const profiledPorts = new Set(profiles.filter((p) => p.kind === 'serial').map((p) => p.serial.port));
  const serial = (inv?.serial ?? []).filter((p) => m(p.path) || m(p.description));

  const group = (name: string, body: React.ReactNode) => (
    <div key={name}>
      <div className="group-label clickable" onClick={() => setCollapsed((c) => ({ ...c, [name]: !c[name] }))}>
        <span className="twisty">{collapsed[name] ? '▶' : '▼'}</span> {name}
      </div>
      {!collapsed[name] && body}
    </div>
  );

  const newSerial = (port: string) => {
    const p = blankProfile('serial');
    p.name = port.replace('/dev/', '');
    p.serial.port = port;
    setState({ dialog: { kind: 'profile', profile: p } });
  };

  return (
    <div className="panel" style={grow ? { flex: 1 } : { flex: 'none', maxHeight: '48%' }}>
      <div className="panel-head">
        <span className="panel-title">Connections</span>
        <span className="spacer" />
        <button className="iconbtn small" title="Import CrossTerm 0.x profiles" onClick={() => setState({ dialog: { kind: 'import' } })}>⇪</button>
        <button className="iconbtn small" title="New connection profile" onClick={() => setState({ dialog: { kind: 'profile', profile: blankProfile('ssh') } })}><IconPlus /></button>
      </div>
      <div className="panel-body">
        <label className="search">
          <IconSearch />
          <input className="conn-search" placeholder="Search connections…" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        {groups.map(([name, list]) =>
          group(name, list.map((p) => <ProfileRow key={p.id} p={p} live={liveTarget('profile', p.id)} />)),
        )}
        {profiles.length === 0 && (
          <div className="empty-line">
            No saved profiles yet. <a onClick={() => setState({ dialog: { kind: 'profile', profile: blankProfile('ssh') } })}>Create one</a> or{' '}
            <a onClick={() => setState({ dialog: { kind: 'import' } })}>import from CrossTerm 0.x</a>.
          </div>
        )}
        {ssh.length > 0 &&
          group(
            'SSH · ~/.ssh/config',
            ssh.map((h) => (
              <div
                key={h.alias}
                className={`conn ${selected === 'alias:' + h.alias ? 'selected' : ''}`}
                onClick={() => setState({ selectedConn: 'alias:' + h.alias })}
                onDoubleClick={() => connect('alias', h.alias)}
                title={`${h.user ? h.user + '@' : ''}${h.hostName} · double-click to connect`}
              >
                <span className={`dot ${liveTarget('alias', h.alias) ? '' : 'off'}`} />
                <span className="label">{h.alias}</span>
                <span className="chip">SSH</span>
              </div>
            )),
          )}
        {group(
          'Workstation',
          <div
            className={`conn ${selected === 'local' ? 'selected' : ''}`}
            onClick={() => setState({ selectedConn: 'local' })}
            onDoubleClick={() => openSession('local', '')}
            title="Double-click to open a local shell"
          >
            <IconMonitor />
            <span className="label">Local Shell</span>
            <span className="chip">PTY</span>
          </div>,
        )}
        {group(
          'Serial ports',
          <>
            {serial.length === 0 && <div className="empty-line">No serial adapters detected</div>}
            {serial.map((p) => (
              <div
                key={p.path}
                className={`conn ${selected === 'serial:' + p.path ? 'selected' : ''}`}
                onClick={() => setState({ selectedConn: 'serial:' + p.path })}
                onDoubleClick={() => {
                  const prof = getState().profiles.find((x) => x.kind === 'serial' && x.serial.port === p.path);
                  if (prof) connect('profile', prof.id);
                  else newSerial(p.path);
                }}
                title={`${p.description} · double-click to ${profiledPorts.has(p.path) ? 'connect' : 'set up'}`}
              >
                <IconSerial />
                <span className="label">{p.path.replace('/dev/', '')}</span>
                <span className="desc">{p.description}</span>
                <span className="chip">SER</span>
              </div>
            ))}
          </>,
        )}
      </div>
    </div>
  );
}

function TreeNode({ entry, depth }: { entry: FsEntry; depth: number }) {
  const [open, setOpen] = useState(false);
  const [kids, setKids] = useState<FsEntry[] | null>(null);
  const activeFile = useStore((s) => s.activeFile);

  const toggle = async () => {
    if (!entry.dir) {
      openFile(entry.path).catch((e) => notify(`Could not open ${entry.path}: ${errText(e)}`));
      return;
    }
    if (!kids) {
      try {
        setKids(await backend.readDir(entry.path));
      } catch (e) {
        notify(`Could not list ${entry.path}: ${errText(e)}`);
        return;
      }
    }
    setOpen(!open);
  };

  return (
    <>
      <div className={`tree-row ${activeFile === entry.path ? 'active' : ''}`} style={{ paddingLeft: 4 + depth * 16 }} onClick={toggle} title={entry.path}>
        <span className="twisty">{entry.dir ? (open ? '▼' : '▶') : ''}</span>
        {entry.dir ? <IconFolder className="ico-folder" /> : <IconFile className="ico-file" />}
        <span className="name">{entry.name}</span>
      </div>
      {open && kids?.map((k) => <TreeNode key={k.path} entry={k} depth={depth + 1} />)}
    </>
  );
}

export async function chooseProjectFolder() {
  const dir = await openDialog({ directory: true, multiple: false, title: 'Open project folder' });
  if (typeof dir !== 'string') return;
  try {
    await backend.setProjectRoot(dir);
    const info = await backend.init();
    setState({ info, git: await backend.git().catch(() => null) });
    notify(`Project folder: ${info.projectRoot}`, 'info');
  } catch (e) {
    notify(`Could not open folder: ${errText(e)}`);
  }
}

function ProjectTree() {
  const info = useStore((s) => s.info);
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  useEffect(() => {
    if (info) backend.readDir('.').then(setEntries).catch(() => setEntries([]));
  }, [info]);
  return (
    <div className="panel-body tree" style={{ paddingLeft: 4 }}>
      <div className="tree-toolbar">
        <span className="path" title={info?.projectRoot}><bdi>{info?.projectRoot}</bdi></span>
        <button className="btn tiny" onClick={chooseProjectFolder}>Open Folder…</button>
      </div>
      {entries?.map((e) => <TreeNode key={e.path} entry={e} depth={0} />)}
      {entries?.length === 0 && <div className="empty-line">Empty folder</div>}
    </div>
  );
}

function RemoteBrowser() {
  const session = useStore((s) => activeSession(s));
  const allSessions = useStore((s) => s.sessions);
  const sshSessions = allSessions.filter((x) => x.kind === 'ssh' && x.state === 'connected');
  const [pick, setPick] = useState<string | null>(null);
  const target = sshSessions.find((x) => x.sid === pick) ?? (session?.kind === 'ssh' && session.state === 'connected' ? session : sshSessions[0]);
  const [listing, setListing] = useState<RemoteListing | null>(null);
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const activeFile = useStore((s) => s.activeFile);
  const edits = useRef(0);

  const go = async (dir: string) => {
    if (!target?.remote) return;
    setBusy(true);
    const before = edits.current;
    try {
      const l = await backend.remoteList(target.remote, dir);
      setListing(l);
      // Don't overwrite what the user is typing while a listing loads.
      if (edits.current === before) setPath(l.dir);
      setErr(null);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    setListing(null);
    if (target?.remote) go('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.sid]);

  if (!target) {
    return (
      <div className="panel-body">
        <div className="empty-line">Connect an SSH session to browse its files. CrossTerm reuses that session's login; nothing is stored.</div>
      </div>
    );
  }
  const up = listing ? (listing.dir === '/' ? '/' : listing.dir.replace(/\/[^/]+$/, '') || '/') : '/';
  return (
    <div className="panel-body tree" style={{ paddingLeft: 4 }}>
      <div className="tree-toolbar">
        <span className="chip warn">REMOTE</span>
        {sshSessions.length > 1 ? (
          <select value={target.sid} onChange={(e) => setPick(e.target.value)}>
            {sshSessions.map((s) => <option key={s.sid} value={s.sid}>{s.label}</option>)}
          </select>
        ) : (
          <strong>{target.label}</strong>
        )}
      </div>
      <form className="remote-path" onSubmit={(e) => { e.preventDefault(); edits.current = 0; go(path); }}>
        <input value={path} onChange={(e) => { edits.current++; setPath(e.target.value); }} spellCheck={false} aria-label="Remote folder" />
        <button className="btn tiny" disabled={busy}>Go</button>
      </form>
      {err && <div className="note">{err}</div>}
      {listing && (
        <>
          {listing.dir !== '/' && (
            <div className="tree-row" onClick={() => go(up)}>
              <span className="twisty" />
              <IconFolder className="ico-folder" />
              <span className="name">..</span>
            </div>
          )}
          {listing.entries.map((e) => (
            <div
              key={e.path}
              className={`tree-row ${activeFile === `${target.remote}::${e.path}` ? 'active' : ''}`}
              onClick={() =>
                e.dir ? go(e.path) : openRemoteFile(target.remote!, target.label, e.path).catch((x) => notify(`Could not open ${e.path}: ${errText(x)}`))
              }
              title={e.path}
            >
              <span className="twisty" />
              {e.dir ? <IconFolder className="ico-folder" /> : <IconFile className="ico-file" />}
              <span className="name">{e.name}</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

export function SavedCommands() {
  const session = useStore((s) => activeSession(s));
  const profile = useStore((s) => sessionProfile(s, activeSession(s)));
  const [armed, setArmed] = useState<number | null>(null);
  const [q, setQ] = useState('');
  useEffect(() => setArmed(null), [session?.sid]);

  if (!session) return <div className="panel-body"><div className="empty-line">Saved commands belong to a connection profile. Open a session first.</div></div>;
  if (!profile)
    return (
      <div className="panel-body">
        <div className="empty-line">
          {session.label} has no profile. Save it as a profile to keep commands for it.
        </div>
      </div>
    );
  const list = profile.savedCommands.map((c, i) => ({ ...c, i })).filter((c) => (c.name + c.command).toLowerCase().includes(q.toLowerCase()));
  const live = session.state === 'connected';
  return (
    <div className="panel-body">
      <div className="tree-toolbar">
        <span>Target: <strong>{session.label}</strong></span>
        <span className="spacer" />
        <button className="btn tiny" onClick={() => setState({ dialog: { kind: 'profile', profile: structuredClone(profile) } })}>Edit…</button>
      </div>
      {profile.savedCommands.length > 6 && (
        <label className="search">
          <IconSearch />
          <input placeholder="Filter commands…" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
      )}
      {profile.savedCommands.length === 0 && <div className="empty-line">No saved commands. Add them in the profile editor.</div>}
      {list.map((c) => (
        <div key={c.i} className="cmd-row" title={c.command}>
          <IconTerminal />
          <div className="cmd-text">
            <span className="cmd-name">{c.name || c.command}</span>
            {c.name && <code>{c.command}</code>}
          </div>
          <button className="btn tiny" disabled={!live} title="Type it into the terminal without pressing Enter" onClick={() => sendToSession(session.sid, c.command)}>Insert</button>
          {armed === c.i ? (
            <button className="btn tiny danger" onClick={() => { setArmed(null); sendToSession(session.sid, c.command + '\r'); }}>Run on {session.label}?</button>
          ) : (
            <button className="btn tiny" disabled={!live} onClick={() => setArmed(c.i)}>Run</button>
          )}
        </div>
      ))}
    </div>
  );
}

export function ProjectPanel() {
  const info = useStore((s) => s.info);
  const tab = useStore((s) => s.leftTab);
  const [view, setView] = useState<'files' | 'commands'>('files');
  return (
    <div className="panel" style={{ flex: 1 }}>
      <div className="panel-head tabs-head">
        <button className={`ptab ${view === 'files' && tab === 'project' ? 'on' : ''}`} onClick={() => { setView('files'); setState({ leftTab: 'project' }); }}>
          <span title={info?.projectRoot}>{info?.projectName ?? 'Project'}</span>
        </button>
        <button className={`ptab ${view === 'files' && tab === 'remote' ? 'on' : ''}`} onClick={() => { setView('files'); setState({ leftTab: 'remote' }); }}>Remote</button>
        <button className={`ptab ${view === 'commands' ? 'on' : ''}`} onClick={() => setView('commands')}>Commands</button>
      </div>
      {view === 'commands' ? <SavedCommands /> : tab === 'remote' ? <RemoteBrowser /> : <ProjectTree />}
    </div>
  );
}

export function CommandsPanel() {
  return (
    <div className="panel" style={{ flex: 1 }}>
      <div className="panel-head"><span className="panel-title">Saved Commands</span></div>
      <SavedCommands />
    </div>
  );
}
