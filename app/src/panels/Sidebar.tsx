import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { TransferBars } from './Transfers';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { backend, blankProfile, type FsEntry, type Profile, type RemoteListing } from '../backend';
import { activeSession, errText, getState, notify, sessionProfile, setState, useStore, type LeftTab, type Session } from '../store';
import { sendToSession, tabTitle } from '../term/manager';
import {
  browseContext, browseSession, browseTargets, connColour, disconnectAll, downloadRemote, ensureBrowsed, linkState, loadRemote, navKey, openNewSession, recent, reconnectTarget, remoteOp, remoteUpload,
  selectConnection, selectRemoteEntry, selectSession, sessStyle, sessionsFor, showConnection, siblings, targetHost, targetLabel, unpinBrowser, type BrowseCtx,
} from '../session';
import { openMenu, type MenuItem } from '../ui/ContextMenu';
import { openFile, openRemoteFile } from './EditorPanel';
import { IconDownload, IconFile, IconFolder, IconGear, IconMonitor, IconPlay, IconPlus, IconSearch, IconSerial, IconTerminal } from '../ui/icons';

export async function reloadProfiles() {
  const profiles = await backend.profiles();
  setState({ profiles });
  return profiles;
}

export async function reloadInventory() {
  const inventory = await backend.connections();
  setState({ inventory });
}

/** Double-click / Connect: the most recently used session of this connection, or a new one. */
const connect = showConnection;

/** Open sessions of a connection (connected or connecting): the count beside its name. */
function useLiveCount(open: Session['open'], target: string) {
  return useStore((s) => siblings(s, { open, target }).filter((x) => x.state === 'connected' || x.state === 'connecting').length);
}

/** Right-click menu of a connection: its sessions and what to do with them. */
function connectionMenu(e: React.MouseEvent, open: 'profile' | 'alias' | 'local', target: string, name: string, edit: MenuItem | null) {
  const st = getState();
  const list = siblings(st, { open, target });
  const live = list.filter((x) => x.state === 'connected' || x.state === 'connecting');
  const connected = recent(list.filter((x) => x.state === 'connected'));
  const files = open === 'local' || (open === 'alias' ? true : st.profiles.find((p) => p.id === target)?.kind === 'ssh');
  openMenu(e, [
    { header: `${name} · ${live.length} active session${live.length === 1 ? '' : 's'}` },
    { label: 'Show Active Terminal', onClick: () => connect(open, target), disabled: !list.length },
    { label: 'Open New Terminal Tab', onClick: () => openNewSession(open, target) },
    {
      label: open === 'local' ? 'Browse Local Files' : 'Browse Remote Files',
      onClick: () => connected && void browseSession(connected.sid),
      disabled: !files || !connected,
      hint: connected ? `Files of ${tabTitle(connected)}` : 'Connect first',
    },
    ...(list.length > 1
      ? (['sep', { header: 'Sessions' }, ...list.map((x) => ({ label: `${tabTitle(x)}${x.state === 'connected' ? '' : x.state === 'connecting' ? ' (connecting)' : ' (disconnected)'}`, onClick: () => selectSession(x.sid) }))] as MenuItem[])
      : []),
    'sep',
    ...(edit ? [edit] : []),
    ...(open === 'local'
      ? []
      : [{ label: 'Disconnect All Sessions', danger: true, onClick: () => disconnectAll(open, target), disabled: !live.length } as MenuItem]),
  ]);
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
  const count = useLiveCount('profile', p.id);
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
      onContextMenu={(e) => connectionMenu(e, 'profile', p.id, p.name, { label: 'Edit Connection…', onClick: () => setState({ dialog: { kind: 'profile', profile: structuredClone(p) } }) })}
      title={`${detail} · ${count ? `${count} active session${count === 1 ? '' : 's'}` : 'disconnected'} · double-click to ${live ? 'show its most recent terminal' : 'connect'}; right-click for sessions`}
    >
      {p.kind === 'serial' ? <IconSerial /> : p.kind === 'local' ? <IconMonitor /> : <span className={`dot ${live ? '' : 'off'}`} />}
      <span className="label">{p.name}</span>
      {p.appearance?.label && (
        <span className="env-badge" style={shown ? ({ '--badge': shown } as React.CSSProperties) : undefined} title={`Connection label${moved}`}>{p.appearance.label}</span>
      )}
      {p.color && !p.appearance?.label && <span className="swatch" style={{ background: shown }} title={`Profile colour${moved}`} />}
      <span className="row-actions">
        <button className="iconbtn tiny" title={count ? 'Open another terminal of this connection' : 'Connect'} onClick={(e) => { e.stopPropagation(); if (count) openNewSession('profile', p.id); else connect('profile', p.id); }}>{count ? <IconPlus /> : <IconPlay />}</button>
        <button className="iconbtn tiny" title="Edit profile" onClick={(e) => { e.stopPropagation(); setState({ dialog: { kind: 'profile', profile: structuredClone(p) } }); }}><IconGear /></button>
      </span>
      {count > 0 && <span className="sess-count" title={`${count} active session${count === 1 ? '' : 's'}`}>{count}</span>}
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
                onContextMenu={(e) => connectionMenu(e, 'alias', h.alias, h.alias, { label: 'Save as Profile…', onClick: () => saveAliasAsProfile(h.alias), hint: 'To edit, move or pin it' })}
                title={`${h.user ? h.user + '@' : ''}${h.hostName} · from ~/.ssh/config · double-click to connect, Save as profile to edit or move it`}
              >
                <span className={`dot ${liveTarget('alias', h.alias) ? '' : 'off'}`} />
                <span className="label">{h.alias}</span>
                <span className="row-actions">
                  <button className="iconbtn tiny" title="Connect" onClick={(e) => { e.stopPropagation(); connect('alias', h.alias); }}><IconPlay /></button>
                  <button className="iconbtn tiny" title="Save as profile (to edit, move or pin it)" onClick={(e) => { e.stopPropagation(); saveAliasAsProfile(h.alias); }}><IconPlus /></button>
                </span>
                <AliasCount alias={h.alias} />
                <span className="chip">SSH</span>
              </div>
            )),
          )}
        {group(
          'Workstation',
          <div
            className={`conn ${selected === 'local' ? 'selected' : ''}`}
            onClick={() => selectConnection('local')}
            onDoubleClick={() => connect('local', '')}
            onContextMenu={(e) => connectionMenu(e, 'local', '', 'Local Shell', null)}
            title="Double-click to show the most recent local shell (or open one); right-click for more"
          >
            <IconMonitor />
            <span className="label">Local Shell</span>
            <LocalCount />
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

function AliasCount({ alias }: { alias: string }) {
  const n = useLiveCount('alias', alias);
  return n ? <span className="sess-count" title={`${n} active session${n === 1 ? '' : 's'}`}>{n}</span> : null;
}
function LocalCount() {
  const n = useLiveCount('local', '');
  return n ? <span className="sess-count" title={`${n} local shell${n === 1 ? '' : 's'}`}>{n}</span> : null;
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

/** The browser's context as a stable object (selected as a string so unrelated changes don't redraw). */
function useBrowseCtx(): BrowseCtx | null {
  const sig = useStore((s) => {
    const c = browseContext(s);
    return c ? [c.target, c.sid ?? '', c.local ? '1' : '', c.pinned ? '1' : ''].join('\n') : '';
  });
  return useMemo(() => {
    if (!sig) return null;
    const [target, sid, local, pinned] = sig.split('\n');
    return { target, sid: sid || null, key: navKey(target, sid || null), local: !!local, pinned: !!pinned };
  }, [sig]);
}

/** Choices for the browser's session menu: every session with files, and connections known only from documents. */
function useBrowseChoices() {
  const sig = useStore((s) => {
    const withSession = new Set<string>();
    const rows = s.sessions
      .filter((x) => x.open !== 'setup' && (x.kind === 'local' || (x.kind === 'ssh' && x.remote)))
      .map((x) => {
        if (x.remote) withSession.add(x.remote);
        return `sid:${x.sid}\t${tabTitle(x)}${x.kind === 'ssh' && x.state !== 'connected' ? ' (disconnected)' : ''}`;
      });
    for (const t of browseTargets(s)) if (!withSession.has(t)) rows.push(`t:${t}\t${targetLabel(s, t)} (no terminal)`);
    return rows.join('\n');
  });
  return sig ? sig.split('\n').map((r) => r.split('\t') as [string, string]) : [];
}

/**
 * Files of one session: a remote connection's (over its shared login) or this
 * computer's for a local terminal. Each session keeps its own folder,
 * listing and selection, so replies for one can never show under another.
 */
function RemoteBrowser() {
  const ctx = useBrowseCtx();
  const choices = useBrowseChoices();
  const follow = useStore((s) => s.followSession);
  const target = ctx?.target ?? null;
  const key = ctx?.key ?? '';
  const nav = useStore((s) => (key ? s.remoteNav[key] : undefined));
  const link = useStore((s) => (target ? linkState(s, target) : 'disconnected'));
  const label = useStore((s) => (target ? targetLabel(s, target) : ''));
  const host = useStore((s) => (target ? targetHost(s, target) : ''));
  const colour = useStore((s) => (target && !ctx?.local ? connColour(s, target) : ''));
  const sessTitle = useStore((s) => {
    const x = ctx?.sid ? s.sessions.find((v) => v.sid === ctx.sid) : null;
    return x ? tabTitle(x) : '';
  });
  const pane = useStore((s) => (ctx?.sid ? s.grid.indexOf(ctx.sid) : -1));
  const projectRoot = useStore((s) => s.info?.projectRoot ?? '');
  const activeFile = useStore((s) => s.activeFile);
  const [path, setPath] = useState('');
  const [edit, setEdit] = useState<Edit | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [, tick] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef(false);
  const anchor = useRef<string | null>(null);

  // First look at a session, or it came back: list it.
  useEffect(() => {
    if (ctx && link === 'connected') ensureBrowsed(ctx);
  }, [ctx, link]);
  // The path box shows the folder on display unless the user is typing.
  useEffect(() => {
    if (!typed.current) setPath(nav?.dir ?? '');
  }, [nav?.dir, key]);
  useEffect(() => setEdit(null), [key]);
  // Multi-selection belongs to one folder of one session.
  useEffect(() => setPicked(new Set()), [key, nav?.listing?.dir]);
  // Restore the scroll position for this session and folder.
  const scrollKey = `${key}::${nav?.listing?.dir ?? ''}`;
  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = remoteScroll.get(scrollKey) ?? 0;
  }, [scrollKey]);
  // "Refreshed 20 s ago" stays roughly current.
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15000);
    return () => clearInterval(t);
  }, []);

  if (!ctx || !target) {
    return (
      <div className="panel-body">
        <div className="empty-line">Connect an SSH session to browse its files, or use a terminal's folder button. CrossTerm reuses that session's login; nothing is stored.</div>
      </div>
    );
  }
  const local = ctx.local;
  const live = link === 'connected';
  const dir = nav?.listing?.dir ?? nav?.dir ?? '';
  const entries = nav?.listing?.entries ?? [];
  const go = (d: string) => {
    typed.current = false;
    if (list.current) remoteScroll.set(scrollKey, list.current.scrollTop);
    void loadRemote(target, d, null, key);
  };
  const refresh = () => {
    if (list.current) remoteScroll.set(scrollKey, list.current.scrollTop);
    void loadRemote(target, dir, undefined, key);
  };
  const upload = async () => {
    const chosen = await openDialog({ multiple: true, directory: false, title: `Upload to ${label}:${dir}` });
    const files = Array.isArray(chosen) ? chosen : chosen ? [chosen] : [];
    if (files.length) await remoteUpload(target, dir, files, dir, ctx.sid ?? undefined);
  };
  const download = (sel: { path: string; dir: boolean }[]) => void downloadRemote(target, ctx.sid, sel.map((e) => ({ path: e.path, dir: e.dir })));
  const inProject = (p: string) => !!projectRoot && p.startsWith(projectRoot.replace(/\/$/, '') + '/');
  const openEntry = (p: string) => {
    if (local) {
      if (!inProject(p)) return notify(`${p} is outside the project folder (${projectRoot}). The editor opens files from the project folder; use Open Folder… to change it.`, 'info');
      return void openFile(p.slice(projectRoot.replace(/\/$/, '').length + 1)).catch((x) => notify(`Could not open ${p}: ${errText(x)}`));
    }
    openRemoteFile(target, label, p, ctx.sid).catch((x) => notify(`Could not open ${label}:${p}: ${errText(x)}`));
  };
  const reveal = (p: string) => backend.revealPath(p).catch((e) => notify(errText(e)));
  const folderItems: MenuItem[] = local
    ? [
        { label: 'Refresh Directory', onClick: refresh },
        { label: 'Show in File Manager', onClick: () => void reveal(dir), disabled: !dir },
        'sep',
        { label: 'Copy Folder Path', onClick: () => void navigator.clipboard.writeText(dir) },
      ]
    : [
        { label: 'Refresh Directory', onClick: refresh, disabled: !live },
        'sep',
        { label: 'New File…', onClick: () => setEdit({ kind: 'touch', value: '' }), disabled: !live || !dir },
        { label: 'New Folder…', onClick: () => setEdit({ kind: 'mkdir', value: '' }), disabled: !live || !dir },
        { label: 'Upload Files Here…', onClick: () => void upload(), disabled: !live || !dir },
        'sep',
        { label: 'Copy Folder Path', onClick: () => void navigator.clipboard.writeText(dir) },
      ];
  const entryMenu = (e: React.MouseEvent, en: { path: string; name: string; dir: boolean }) => {
    const many = picked.has(en.path) && picked.size > 1 ? entries.filter((x) => picked.has(x.path)) : null;
    if (!many) {
      selectRemoteEntry(key, en.path);
      setPicked(new Set());
    }
    if (many) {
      openMenu(e, [
        { header: `${label}: ${many.length} selected` },
        { label: `Download ${many.length} Items to Local Machine…`, onClick: () => download(many), disabled: local || !live, icon: <IconDownload width={14} height={14} /> },
        'sep',
        { label: local ? 'Copy Paths' : 'Copy Remote Paths', onClick: () => void navigator.clipboard.writeText(many.map((x) => x.path).join('\n')) },
        ...(local ? [] : [{ label: 'Copy Host and Remote Paths', onClick: () => void navigator.clipboard.writeText(many.map((x) => `${host}:${x.path}`).join('\n')) } as MenuItem]),
        'sep',
        { label: 'Clear Selection', onClick: () => setPicked(new Set()) },
      ]);
      return;
    }
    if (local) {
      openMenu(e, [
        { header: `${label}: ${en.name}` },
        en.dir ? { label: 'Open Folder', onClick: () => go(en.path) } : { label: 'Open in Editor', onClick: () => openEntry(en.path), disabled: !inProject(en.path), hint: inProject(en.path) ? undefined : 'Only files in the project folder open in the editor' },
        { label: 'Show in File Manager', onClick: () => void reveal(en.path) },
        'sep',
        { label: 'Copy Path', onClick: () => void navigator.clipboard.writeText(en.path) },
        'sep',
        ...folderItems,
      ]);
      return;
    }
    openMenu(e, [
      { header: `${label}: ${en.name}` },
      en.dir ? { label: 'Open Folder', onClick: () => go(en.path), disabled: !live } : { label: 'Open in Editor', onClick: () => openEntry(en.path), disabled: !live },
      { label: en.dir ? 'Download Folder to Local Machine…' : 'Download to Local Machine…', onClick: () => download([en]), disabled: !live, icon: <IconDownload width={14} height={14} /> },
      'sep',
      { label: 'Rename or Move…', onClick: () => setEdit({ kind: 'rename', path: en.path, value: en.path }), disabled: !live },
      { label: en.dir ? 'Delete Empty Folder…' : 'Delete…', danger: true, onClick: () => setEdit({ kind: 'delete', path: en.path, dir: en.dir }), disabled: !live },
      'sep',
      { label: 'Copy Remote Path', onClick: () => void navigator.clipboard.writeText(en.path) },
      { label: 'Copy Host and Remote Path', onClick: () => void navigator.clipboard.writeText(`${host}:${en.path}`) },
      'sep',
      ...folderItems,
    ]);
  };
  const clickEntry = (ev: React.MouseEvent, e: { path: string; dir: boolean }) => {
    // Ctrl/Cmd-click picks several; Shift-click picks a range. A plain click opens.
    if (ev.ctrlKey || ev.metaKey || ev.shiftKey) {
      ev.preventDefault();
      const next = new Set(picked);
      if (ev.shiftKey && anchor.current) {
        const i = entries.findIndex((x) => x.path === anchor.current);
        const j = entries.findIndex((x) => x.path === e.path);
        if (i >= 0 && j >= 0) entries.slice(Math.min(i, j), Math.max(i, j) + 1).forEach((x) => next.add(x.path));
      } else {
        if (next.has(e.path)) next.delete(e.path);
        else next.add(e.path);
        anchor.current = e.path;
      }
      if (nav?.selected && !next.size) selectRemoteEntry(key, null);
      setPicked(next);
      return;
    }
    setPicked(new Set());
    anchor.current = e.path;
    selectRemoteEntry(key, e.path);
    if (!live) return;
    if (e.dir) go(e.path);
    else openEntry(e.path);
  };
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
  const choose = (v: string) => {
    if (v.startsWith('sid:')) void browseSession(v.slice(4));
    else setState(follow ? { fsPin: null, remoteTarget: v.slice(2), selectedConn: v.slice(2).startsWith('alias:') ? v.slice(2) : `profile:${v.slice(2)}` } : { fsPin: null, remoteTarget: v.slice(2) });
  };
  const current = ctx.sid ? `sid:${ctx.sid}` : `t:${target}`;
  const shownName = sessTitle || label;

  return (
    <div
      className={`panel-body tree remote-browser ${local ? 'local' : ''}`}
      style={{ paddingLeft: 4 }}
      {...(local ? {} : { 'data-drop-remote': target, 'data-drop-dir': dir, 'data-drop-live': live ? '1' : '0', 'data-drop-session': ctx.sid ?? '' })}
      onContextMenu={(e) => openMenu(e, [{ header: `${label}: ${dir || '…'}` }, ...folderItems])}
    >
      <div className={`remote-head ${colour ? 'sess-mark' : ''}`} style={sessStyle(colour)} title={`${local ? 'Local files' : 'Remote files'} · ${shownName}${host ? ` · ${host}` : ''}${pane >= 0 ? ` · Pane ${pane + 1}` : ''}`}>
        <span className={`dot ${live ? '' : link === 'connecting' ? 'warn' : 'off'}`} />
        {choices.length > 1 ? (
          <select value={current} onChange={(e) => choose(e.target.value)} aria-label="Session whose files are shown">
            {!choices.some(([v]) => v === current) && <option value={current}>{shownName}</option>}
            {choices.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          </select>
        ) : (
          <strong className="sess-label">{shownName}</strong>
        )}
        {pane >= 0 && <span className="chip" title="Command Center pane">P{pane + 1}</span>}
        <span className="remote-host">{host}</span>
        {ctx.pinned ? (
          <button className="chip follow on pinned" title="Pinned to this session: focusing other terminals does not change this browser. Click to unpin." aria-pressed onClick={unpinBrowser}>PINNED</button>
        ) : (
          <button
            className={`chip follow ${follow ? 'on' : ''}`}
            title={follow ? 'Follow Active Session is on: editor, terminal and this browser follow each other. Click to turn off.' : 'Follow Active Session is off: panels stay independent. Click to turn on.'}
            aria-pressed={follow}
            onClick={() => setState({ followSession: !follow })}
          >FOLLOW</button>
        )}
      </div>
      <form className="remote-path" onSubmit={(e) => { e.preventDefault(); go(path); }}>
        <input value={path} onChange={(e) => { typed.current = true; setPath(e.target.value); }} spellCheck={false} aria-label={local ? 'Local folder' : 'Remote folder'} />
        <button className="btn tiny" disabled={!live}>Go</button>
        <button type="button" className={`iconbtn small refresh ${nav?.loading ? 'spinning' : ''}`} title={`Refresh ${dir || 'this folder'} (no reconnect)`} aria-label="Refresh" disabled={!live || !dir} onClick={refresh}>⟳</button>
      </form>
      <div className="remote-status">
        {!live ? (
          <>
            <span>{link === 'connecting' ? `${shownName} is connecting…` : `${shownName} is disconnected${nav?.listing ? '; showing the last listing' : ''}.`}</span>
            {link === 'disconnected' && <button className="btn tiny primary" onClick={() => reconnectTarget(target)}>Reconnect</button>}
          </>
        ) : nav?.loading ? (
          <span>Refreshing…</span>
        ) : nav?.refreshedAt ? (
          <span title={new Date(nav.refreshedAt).toString()}>Refreshed {fmtClock(nav.refreshedAt)}</span>
        ) : null}
        {picked.size > 1 && <span className="chip accent" title="Right-click a selected item to download them">{picked.size} selected</span>}
        {!local && sessionsFor(getState(), target).length === 0 && <span className="muted">no terminal open</span>}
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
      {!local && <TransferBars target={target} />}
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
            {entries.map((e) => (
              <div
                key={e.path}
                className={`tree-row ${activeFile === `${target}::${e.path}` ? 'active' : ''} ${nav.selected === e.path || picked.has(e.path) ? 'picked' : ''}`}
                onClick={(ev) => clickEntry(ev, e)}
                onContextMenu={(ev) => entryMenu(ev, e)}
                title={`${label}:${e.path}${local ? '' : '\nCtrl-click to select several (to download them)'}`}
                aria-selected={picked.has(e.path) || nav.selected === e.path}
              >
                <span className="twisty" />
                {e.dir ? <IconFolder className="ico-folder" /> : <IconFile className="ico-file" />}
                <span className="name">{e.name}</span>
              </div>
            ))}
            {entries.length === 0 && <div className="empty-line">Empty folder</div>}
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

/** Bottom-left panel: project files, the browsed session's files, saved commands. Developer Workspace and Command Center keep their own tab. */
export function ProjectPanel() {
  const info = useStore((s) => s.info);
  const cc = useStore((s) => s.workspace === 'command-center');
  const tab = useStore((s) => (s.workspace === 'command-center' ? s.ccLeftTab : s.leftTab));
  const local = useStore((s) => !!browseContext(s)?.local);
  const set = (t: LeftTab) => setState(cc ? { ccLeftTab: t } : { leftTab: t });
  return (
    <div className="panel" style={{ flex: 1 }}>
      <div className="panel-head tabs-head">
        <button className={`ptab ${tab === 'project' ? 'on' : ''}`} onClick={() => set('project')}>
          <span title={info?.projectRoot}>{info?.projectName ?? 'Project'}</span>
        </button>
        <button className={`ptab ${tab === 'remote' ? 'on' : ''}`} onClick={() => set('remote')} title={local ? 'Files of the local terminal this panel is showing' : 'Files of the SSH session this panel is showing'}>{local ? 'Local' : 'Remote'}</button>
        <button className={`ptab ${tab === 'commands' ? 'on' : ''}`} onClick={() => set('commands')}>Commands</button>
      </div>
      {tab === 'commands' ? <SavedCommands /> : tab === 'remote' ? <RemoteBrowser /> : <ProjectTree />}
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
