import { useEffect, useState } from 'react';
import { backend, type ConnectionInventory, type FsEntry } from '../backend';
import { getState, notify, openSession, setState, useStore } from '../store';
import { openFile } from './EditorPanel';
import { IconFile, IconFolder, IconMonitor, IconPlus, IconSearch, IconSerial, IconTerminal } from '../ui/icons';

export function ConnectionsPanel() {
  const [inv, setInv] = useState<ConnectionInventory | null>(null);
  const [q, setQ] = useState('');
  const sessions = useStore((s) => s.sessions);
  const selected = useStore((s) => s.selectedConn);

  useEffect(() => {
    backend.connections().then(setInv).catch(() => setInv({ ssh: [], serial: [], shell: '' }));
  }, []);

  const live = (kind: string, target: string) =>
    sessions.some((s) => s.kind === kind && (kind === 'local' || s.target === target) && s.state === 'connected');

  const activate = (id: string, kind: 'local' | 'ssh' | 'serial', target: string, label: string) => {
    setState({ selectedConn: id });
    const existing = getState().sessions.find((s) => s.kind === kind && s.target === target && s.state !== 'closed');
    if (existing) setState({ activeSid: existing.sid });
    else if (kind !== 'serial') openSession(kind, target, label);
  };

  const match = (s: string) => s.toLowerCase().includes(q.toLowerCase());
  const ssh = (inv?.ssh ?? []).filter((h) => match(h.alias) || match(h.hostName));
  const serial = (inv?.serial ?? []).filter(match);

  return (
    <div className="panel" style={{ flex: 'none', maxHeight: '46%' }}>
      <div className="panel-head">
        <span className="panel-title">Connections</span>
        <span className="spacer" />
        <button className="iconbtn small" title="New connection (profiles arrive with the Tauri backend)"><IconPlus /></button>
      </div>
      <div className="panel-body">
        <label className="search">
          <IconSearch />
          <input className="conn-search" placeholder="Search connections…" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        {ssh.length > 0 && <div className="group-label">SSH · ~/.ssh/config</div>}
        {ssh.map((h) => (
          <div
            key={h.alias}
            className={`conn ${selected === 'ssh:' + h.alias ? 'selected' : ''}`}
            onDoubleClick={() => activate('ssh:' + h.alias, 'ssh', h.alias, h.alias)}
            onClick={() => setState({ selectedConn: 'ssh:' + h.alias })}
            title={`${h.user ? h.user + '@' : ''}${h.hostName} · double-click to connect`}
          >
            <span className={`dot ${live('ssh', h.alias) ? '' : 'off'}`} />
            <span className="label">{h.alias}</span>
            <span className="chip">SSH</span>
          </div>
        ))}
        <div className="group-label">Workstation</div>
        <div
          className={`conn ${selected === 'local' ? 'selected' : ''}`}
          onClick={() => setState({ selectedConn: 'local' })}
          onDoubleClick={() => activate('local', 'local', '', 'Local')}
          title="Double-click to open a local shell"
        >
          <IconMonitor />
          <span className="label">Local Shell</span>
          <span className="chip">PTY</span>
        </div>
        <div className="group-label">Serial</div>
        {serial.length === 0 && <div className="empty-line">No USB serial adapters detected</div>}
        {serial.map((p) => (
          <div key={p} className={`conn ${selected === 'serial:' + p ? 'selected' : ''}`} onClick={() => setState({ selectedConn: 'serial:' + p })}>
            <IconSerial />
            <span className="label">{p.replace('/dev/', '')}</span>
            <span className="chip">SER</span>
          </div>
        ))}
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
      openFile(entry.path).catch((e) => notify(`Could not open ${entry.path}: ${e?.message ?? e}`));
      return;
    }
    if (!kids) setKids(await backend.readDir(entry.path));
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

export function ProjectPanel() {
  const info = useStore((s) => s.info);
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  useEffect(() => {
    if (info) backend.readDir('.').then(setEntries).catch(() => setEntries([]));
  }, [info]);

  return (
    <div className="panel" style={{ flex: 1 }}>
      <div className="panel-head">
        <span className="panel-title">
          Project: <span className="sub">{info?.projectName ?? '—'}</span>
        </span>
      </div>
      <div className="panel-body tree" style={{ paddingLeft: 4 }}>
        {entries?.map((e) => <TreeNode key={e.path} entry={e} depth={0} />)}
      </div>
    </div>
  );
}

export { IconTerminal };
