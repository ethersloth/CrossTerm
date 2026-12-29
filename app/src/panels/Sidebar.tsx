import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { UploadBars } from './TerminalPanel';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { backend, blankProfile, type FsEntry, type Profile, type RemoteListing } from '../backend';
import { activeSession, errText, getState, notify, openSession, sessionProfile, setState, useStore } from '../store';
import { sendToSession } from '../term/manager';
import {
  connColour, linkState, loadRemote, reconnectTarget, remoteOp, remoteUpload, selectConnection, selectRemoteEntry, selectSession, sessStyle, sessionsFor, targetHost, targetLabel,
} from '../session';
import { openMenu, type MenuItem } from '../ui/ContextMenu';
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
  if (existing && open !== 'local') selectSession(existing.sid);
  else {
    const sid = openSession(open, target);
    if (sid) selectSession(sid);
  }
}

/** Open the profile dialog filled in from a ~/.ssh/config host. The host stays the alias, so OpenSSH
 *  still applies that block's key, port, user and jump settings; once saved, the profile replaces the row. */
function saveAliasAsProfile(alias: string) {
  const p = blankProfile('ssh');
  p.name = alias;
  p.ssh.host = alias;
  setState({ dialog: { kind: 'profile', profile: p } });
}

function ProfileRow({ p, live }: { p: Profile; live: boolean }) {
  const selected = useStore((s) => s.selectedConn === 'profile:' + p.id);
  // Colour marks a connection that is open somewhere (terminal or documents).
  const colour = useStore((s) => (s.sessions.some((x) => x.profileId === p.id) || s.files.some((f) => f.remote?.target === p.id) ? connColour(s, p.id) : ''));
  // While open, the profile colour can give way to keep connections apart.
  const shown = colour || p.color;
  const moved = p.color && colour && colour.toLowerCase() !== p.color.toLowerCase() ? ' (shown in another colour while open: another open connection already uses one like it)' : '';
  const detail =
    p.kind === 'ssh'
      ? `${p.ssh.user ? p.ssh.user + '@' : ''}${p.ssh.host}${p.ssh.port && p.ssh.port !== 22 ? ':' + p.ssh.port : ''}`
      : p.kind === 'serial'
        ? `${p.serial.port} · ${p.serial.baud}`
        : p.local.shell || 'default shell';
  return (
    <div
      className={`conn ${selected ? 'selected' : ''} ${colour ? 'sess-mark' : ''}`}
      style={sessStyle(colour)}
      onClick={() => selectConnection('profile:' + p.id)}
      onDoubleClick={() => connect('profile', p.id)}
      title={`${detail} · ${live ? 'connected' : 'disconnected'} · double-click to ${live ? 'show its terminal' : 'connect'}`}
    >
      {p.kind === 'serial' ? <IconSerial /> : p.kind === 'local' ? <IconMonitor /> : <span className={`dot ${live ? '' : 'off'}`} />}
      <span className="label">{p.name}</span>
      {p.appearance?.label && (
        <span className="env-badge" style={shown ? ({ '--badge': shown } as React.CSSProperties) : undefined} title={`Connection label${moved}`}>{p.appearance.label}</span>
      )}
      {p.color && !p.appearance?.label && <span className="swatch" style={{ background: shown }} title={`Profile colour${moved}`} />}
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

  // Colours of ssh-config hosts that are open (a string, so unrelated changes don't redraw the list).
  const aliasColours = useStore((x) =>
    JSON.stringify(Object.fromEntries(x.sessions.filter((v) => v.remote?.startsWith('alias:')).map((v) => [v.remote!.slice(6), connColour(x, v.remote!)]))),
  );
  const aliasColour = (a: string): string => JSON.parse(aliasColours)[a] ?? '';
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
        <button className="iconbtn small" title="Import or export profiles" onClick={() => setState({ dialog: { kind: 'profiles-io' } })}>⇅</button>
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
            <a onClick={() => setState({ dialog: { kind: 'profiles-io', tab: 'import' } })}>import profiles</a> (an export from another device, or CrossTerm 0.x).
          </div>
        )}
        {ssh.length > 0 &&
          group(
            'SSH · ~/.ssh/config',
            ssh.map((h) => (
              <div
                key={h.alias}
                className={`conn ${selected === 'alias:' + h.alias ? 'selected' : ''} ${aliasColour(h.alias) ? 'sess-mark' : ''}`}
                style={sessStyle(aliasColour(h.alias))}
                onClick={() => selectConnection('alias:' + h.alias)}
                onDoubleClick={() => connect('alias', h.alias)}
                onContextMenu={(e) =>
                  openMenu(e, [
                    { header: h.alias },
                    { label: 'Connect', onClick: () => connect('alias', h.alias) },
                    { label: 'Save as Profile…', onClick: () => saveAliasAsProfile(h.alias) },
                  ])
                }
                title={`${h.user ? h.user + '@' : ''}${h.hostName} · from ~/.ssh/config · double-click to connect, Save as profile to edit or move it`}
              >
                <span className={`dot ${liveTarget('alias', h.alias) ? '' : 'off'}`} />
                <span className="label">{h.alias}</span>
                <span className="row-actions">
                  <button className="iconbtn tiny" title="Connect" onClick={(e) => { e.stopPropagation(); connect('alias', h.alias); }}><IconPlay /></button>
                  <button className="iconbtn tiny" title="Save as profile (to edit, move or pin it)" onClick={(e) => { e.stopPropagation(); saveAliasAsProfile(h.alias); }}><IconPlus /></button>
                </span>
                <span className="chip">SSH</span>
              </div>
            )),
          )}
        {group(
          'Workstation',
          <div
            className={`conn ${selected === 'local' ? 'selected' : ''}`}
            onClick={() => selectConnection('local')}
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

const fmtClock = (t: number) => new Date(t).toTimeString().slice(0, 8);
const parentDir = (p: string) => (p === '/' ? '/' : p.replace(/\/[^/]+$/, '') || '/');
const joinPath = (dir: string, name: string) => (name.startsWith('/') ? name : `${dir === '/' ? '' : dir}/${name}`);
/** Scroll position per connection and folder, so switching back lands where you were. */
const remoteScroll = new Map<string, number>();

type Edit = { kind: 'touch' | 'mkdir' | 'rename'; path?: string; value: string } | { kind: 'delete'; path: string; dir: boolean };

/**
 * Files on one SSH connection. Which connection is a persistent target (kept
 * through reconnects), each with its own folder, listing and selection, so
 * replies for one connection can never show under another.
 */
function RemoteBrowser() {
  const sessions = useStore((s) => s.sessions);
  const chosen = useStore((s) => s.remoteTarget);
  const active = useStore((s) => activeSession(s));
  const follow = useStore((s) => s.followSession);
  // Connections with a terminal (open or closed) or open documents.
  const targets = useStore((s) => {
    const t = new Set<string>();
    s.sessions.forEach((x) => x.kind === 'ssh' && x.remote && t.add(x.remote));
    s.files.forEach((f) => f.remote && t.add(f.remote.target));
    return [...t].join('\n');
  }).split('\n').filter(Boolean);
  const target =
    (chosen && targets.includes(chosen) ? chosen : null) ??
    (active?.kind === 'ssh' && active.remote ? active.remote : null) ??
    sessions.find((x) => x.kind === 'ssh' && x.state === 'connected')?.remote ??
    targets[0] ?? null;
  const nav = useStore((s) => (target ? s.remoteNav[target] : undefined));
  const link = useStore((s) => (target ? linkState(s, target) : 'disconnected'));
  const label = useStore((s) => (target ? targetLabel(s, target) : ''));
  const host = useStore((s) => (target ? targetHost(s, target) : ''));
  const colour = useStore((s) => (target ? connColour(s, target) : ''));
  const activeFile = useStore((s) => s.activeFile);
  const [path, setPath] = useState('');
  const [edit, setEdit] = useState<Edit | null>(null);
  const [, tick] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef(false);

  // First look at a connection, or it came back: list it.
  useEffect(() => {
    if (target && link === 'connected' && !nav?.listing && !nav?.loading) void loadRemote(target, nav?.dir ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target, link]);
  // The path box shows the folder on display unless the user is typing.
  useEffect(() => {
    if (!typed.current) setPath(nav?.dir ?? '');
  }, [nav?.dir, target]);
  useEffect(() => setEdit(null), [target]);
  // Restore the scroll position for this connection and folder.
  const scrollKey = `${target}::${nav?.listing?.dir ?? ''}`;
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = remoteScroll.get(scrollKey) ?? 0;
  }, [scrollKey]);
  // "Refreshed 20 s ago" stays roughly current.
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15000);
    return () => clearInterval(t);
  }, []);

  if (!target) {
    return (
      <div className="panel-body">
        <div className="empty-line">Connect an SSH session to browse its files. CrossTerm reuses that session's login; nothing is stored.</div>
      </div>
    );
  }
  const live = link === 'connected';
  const dir = nav?.listing?.dir ?? nav?.dir ?? '';
  const go = (d: string) => {
    typed.current = false;
    if (list.current) remoteScroll.set(scrollKey, list.current.scrollTop);
    void loadRemote(target, d, null);
  };
  const refresh = () => {
    if (list.current) remoteScroll.set(scrollKey, list.current.scrollTop);
    void loadRemote(target, dir);
  };
  const upload = async () => {
    const picked = await openDialog({ multiple: true, directory: false, title: `Upload to ${label}:${dir}` });
    const files = Array.isArray(picked) ? picked : picked ? [picked] : [];
    if (files.length) await remoteUpload(target, dir, files);
  };
  const folderItems: MenuItem[] = [
    { label: 'Refresh Directory', onClick: refresh, disabled: !live },
    'sep',
    { label: 'New File…', onClick: () => setEdit({ kind: 'touch', value: '' }), disabled: !live || !dir },
    { label: 'New Folder…', onClick: () => setEdit({ kind: 'mkdir', value: '' }), disabled: !live || !dir },
    { label: 'Upload Files Here…', onClick: () => void upload(), disabled: !live || !dir },
    'sep',
    { label: 'Copy Folder Path', onClick: () => void navigator.clipboard.writeText(dir) },
  ];
  const entryMenu = (e: React.MouseEvent, en: { path: string; name: string; dir: boolean }) => {
    selectRemoteEntry(target, en.path);
    openMenu(e, [
      { header: `${label}: ${en.name}` },
      en.dir
        ? { label: 'Open Folder', onClick: () => go(en.path), disabled: !live }
        : { label: 'Open in Editor', onClick: () => openEntry(en.path), disabled: !live },
      { label: 'Rename or Move…', onClick: () => setEdit({ kind: 'rename', path: en.path, value: en.path }), disabled: !live },
      { label: en.dir ? 'Delete Empty Folder…' : 'Delete…', danger: true, onClick: () => setEdit({ kind: 'delete', path: en.path, dir: en.dir }), disabled: !live },
      { label: 'Copy Remote Path', onClick: () => void navigator.clipboard.writeText(en.path) },
      { label: 'Copy Host and Remote Path', onClick: () => void navigator.clipboard.writeText(`${host}:${en.path}`) },
      'sep',
      ...folderItems,
    ]);
  };
  const openEntry = (p: string) => openRemoteFile(target, label, p).catch((x) => notify(`Could not open ${label}:${p}: ${errText(x)}`));
  const submitEdit = async () => {
    if (!edit || edit.kind === 'delete') return;
    const v = edit.value.trim();
    if (!v || v.includes('\0')) return;
    const ok =
      edit.kind === 'rename'
        ? await remoteOp(target, 'rename', edit.path!, joinPath(parentDir(edit.path!), v))
        : await remoteOp(target, edit.kind, joinPath(dir, v));
    if (ok) setEdit(null);
  };
  const others = targets.filter((t) => t !== target);
  const switchTo = (t: string) => setState(follow ? { remoteTarget: t, selectedConn: t.startsWith('alias:') ? t : `profile:${t}` } : { remoteTarget: t });

  return (
    <div className="panel-body tree remote-browser" style={{ paddingLeft: 4 }} data-drop-remote={target} data-drop-dir={dir} data-drop-live={live ? '1' : '0'} onContextMenu={(e) => openMenu(e, [{ header: `${label}: ${dir || '…'}` }, ...folderItems])}>
      <div className="remote-head sess-mark" style={sessStyle(colour)} title={`${label} · ${host}${nav?.listing ? '' : ''}`}>
        <span className={`dot ${live ? '' : link === 'connecting' ? 'warn' : 'off'}`} />
        {others.length ? (
          <select value={target} onChange={(e) => switchTo(e.target.value)} aria-label="Connection to browse">
            {targets.map((t) => <option key={t} value={t}>{targetLabel(getState(), t)}{linkState(getState(), t) === 'connected' ? '' : ' (disconnected)'}</option>)}
          </select>
        ) : (
          <strong className="sess-label">{label}</strong>
        )}
        <span className="remote-host">{host}</span>
        <button
          className={`chip follow ${follow ? 'on' : ''}`}
          title={follow ? 'Follow Active Session is on: editor, terminal and this browser follow each other. Click to turn off.' : 'Follow Active Session is off: panels stay independent. Click to turn on.'}
          aria-pressed={follow}
          onClick={() => setState({ followSession: !follow })}
        >FOLLOW</button>
      </div>
      <form className="remote-path" onSubmit={(e) => { e.preventDefault(); go(path); }}>
        <input value={path} onChange={(e) => { typed.current = true; setPath(e.target.value); }} spellCheck={false} aria-label="Remote folder" />
        <button className="btn tiny" disabled={!live}>Go</button>
        <button type="button" className={`iconbtn small refresh ${nav?.loading ? 'spinning' : ''}`} title={`Refresh ${dir || 'this folder'} (no reconnect)`} aria-label="Refresh" disabled={!live || !dir} onClick={refresh}>⟳</button>
      </form>
      <div className="remote-status">
        {!live ? (
          <>
            <span>{link === 'connecting' ? `${label} is connecting…` : `${label} is disconnected${nav?.listing ? '; showing the last listing' : ''}.`}</span>
            {link === 'disconnected' && <button className="btn tiny primary" onClick={() => reconnectTarget(target)}>Reconnect</button>}
          </>
        ) : nav?.loading ? (
          <span>Refreshing…</span>
        ) : nav?.refreshedAt ? (
          <span title={new Date(nav.refreshedAt).toString()}>Refreshed {fmtClock(nav.refreshedAt)}</span>
        ) : null}
        {sessionsFor(getState(), target).length === 0 && <span className="muted">no terminal open</span>}
      </div>
      {nav?.error && live && <div className="note bad-note">{nav.error}</div>}
      {edit && edit.kind !== 'delete' && (
        <form className="remote-edit" onSubmit={(e) => { e.preventDefault(); void submitEdit(); }}>
          <span>{edit.kind === 'touch' ? 'New file in' : edit.kind === 'mkdir' ? 'New folder in' : 'Rename or move'} {edit.kind === 'rename' ? '' : dir}</span>
          <input
            autoFocus
            value={edit.value}
            spellCheck={false}
            placeholder={edit.kind === 'rename' ? 'new name, or a full path to move' : 'name'}
            onChange={(e) => setEdit({ ...edit, value: e.target.value })}
            onKeyDown={(e) => e.key === 'Escape' && setEdit(null)}
          />
          <button className="btn tiny primary">{edit.kind === 'rename' ? 'Rename' : 'Create'}</button>
          <button type="button" className="btn tiny" onClick={() => setEdit(null)}>Cancel</button>
        </form>
      )}
      {edit?.kind === 'delete' && (
        <div className="remote-edit danger">
          <span>Delete {edit.dir ? 'the empty folder' : ''} <b>{edit.path}</b> on <b>{label}</b>?</span>
          <button className="btn tiny danger" autoFocus onClick={() => void remoteOp(target, 'delete', edit.path).then((ok) => ok && setEdit(null))}>Delete on {label}</button>
          <button className="btn tiny" onClick={() => setEdit(null)}>Cancel</button>
        </div>
      )}
      <UploadBars target={target} />
      <div className={`remote-list ${live ? '' : 'stale'}`} ref={list} onScroll={(e) => remoteScroll.set(scrollKey, e.currentTarget.scrollTop)}>
        {nav?.listing && (
          <>
            {nav.listing.dir !== '/' && (
              <div className="tree-row" onClick={() => live && go(parentDir(nav.listing!.dir))}>
                <span className="twisty" />
                <IconFolder className="ico-folder" />
                <span className="name">..</span>
              </div>
            )}
            {nav.listing.entries.map((e) => (
              <div
                key={e.path}
                className={`tree-row ${activeFile === `${target}::${e.path}` ? 'active' : ''} ${nav.selected === e.path ? 'picked' : ''}`}
                onClick={() => {
                  selectRemoteEntry(target, e.path);
                  if (!live) return;
                  if (e.dir) go(e.path);
                  else openEntry(e.path);
                }}
                onContextMenu={(ev) => entryMenu(ev, e)}
                title={`${label}:${e.path}`}
              >
                <span className="twisty" />
                {e.dir ? <IconFolder className="ico-folder" /> : <IconFile className="ico-file" />}
                <span className="name">{e.name}</span>
              </div>
            ))}
            {nav.listing.entries.length === 0 && <div className="empty-line">Empty folder</div>}
          </>
        )}
      </div>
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
