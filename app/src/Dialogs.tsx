import { useEffect, useState } from 'react';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { backend, type ImportReport, type Profile, type Settings } from './backend';
import { errText, getState, notify, openSession, setState, useStore, type Theme } from './store';
import { chooseProjectFolder, reloadProfiles } from './panels/Sidebar';

const BAUDS = [300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

function Modal({ title, children, footer, wide }: { title: string; children: React.ReactNode; footer: React.ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setState({ dialog: null });
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && setState({ dialog: null })}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-label={title}>
        <div className="modal-head">
          <span className="panel-title">{title}</span>
          <span className="spacer" />
          <button className="iconbtn small" title="Close" onClick={() => setState({ dialog: null })}>✕</button>
        </div>
        <div className="modal-body">{children}</div>
        <div className="modal-foot">{footer}</div>
      </div>
    </div>
  );
}

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span className="fl">{label}</span>
      <span className="fc">{children}</span>
      {hint && <span className="fh">{hint}</span>}
    </label>
  );
}

function ProfileDialog({ initial }: { initial: Profile }) {
  const [p, setP] = useState<Profile>(initial);
  const [err, setErr] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const inv = useStore((s) => s.inventory);
  const folders = [...new Set(useStore((s) => s.profiles).map((x) => x.folder).filter(Boolean))];
  const set = (patch: Partial<Profile>) => setP((x) => ({ ...x, ...patch }));
  const ssh = (patch: Partial<Profile['ssh']>) => setP((x) => ({ ...x, ssh: { ...x.ssh, ...patch } }));
  const ser = (patch: Partial<Profile['serial']>) => setP((x) => ({ ...x, serial: { ...x.serial, ...patch } }));
  const loc = (patch: Partial<Profile['local']>) => setP((x) => ({ ...x, local: { ...x.local, ...patch } }));
  const cmds = p.savedCommands;
  const setCmd = (i: number, patch: Partial<{ name: string; command: string }>) =>
    set({ savedCommands: cmds.map((c, j) => (j === i ? { ...c, ...patch } : c)) });

  const save = async (andConnect: boolean) => {
    try {
      const clean = { ...p, savedCommands: p.savedCommands.filter((c) => c.command.trim()) };
      const saved = await backend.saveProfile(clean);
      await reloadProfiles();
      setState({ dialog: null, selectedConn: 'profile:' + saved.id });
      if (andConnect) openSession('profile', saved.id);
      else notify(`Saved ${saved.name}`, 'info');
    } catch (e) {
      setErr(errText(e));
    }
  };
  const del = async () => {
    if (!confirmDelete) return setConfirmDelete(true);
    try {
      await backend.deleteProfile(p.id);
      await reloadProfiles();
      setState({ dialog: null });
      notify(`Deleted ${p.name}`, 'info');
    } catch (e) {
      setErr(errText(e));
    }
  };
  const pickKey = async () => {
    const f = await openDialog({ multiple: false, directory: false, title: 'Choose an SSH private key', defaultPath: '~/.ssh' });
    if (typeof f === 'string') ssh({ identityFile: f });
  };

  return (
    <Modal
      title={p.id ? `Edit ${initial.name}` : 'New connection'}
      wide
      footer={
        <>
          {p.id && (
            <button className={`btn ${confirmDelete ? 'danger' : ''}`} onClick={del}>{confirmDelete ? 'Really delete?' : 'Delete'}</button>
          )}
          <span className="err">{err}</span>
          <span className="spacer" />
          <button className="btn" onClick={() => setState({ dialog: null })}>Cancel</button>
          <button className="btn" onClick={() => save(false)}>Save</button>
          <button className="btn primary" onClick={() => save(true)}>Save &amp; connect</button>
        </>
      }
    >
      <div className="seg">
        {(['ssh', 'serial', 'local'] as const).map((k) => (
          <button key={k} className={p.kind === k ? 'on' : ''} onClick={() => set({ kind: k })}>
            {k === 'ssh' ? 'SSH' : k === 'serial' ? 'Serial' : 'Local shell'}
          </button>
        ))}
      </div>
      <div className="form-grid">
        <Field label="Name"><input autoFocus value={p.name} onChange={(e) => set({ name: e.target.value })} placeholder="FlexEdge DA70N" /></Field>
        <Field label="Folder">
          <input list="ct-folders" value={p.folder} onChange={(e) => set({ folder: e.target.value })} placeholder="Production, Lab…" />
          <datalist id="ct-folders">{folders.map((f) => <option key={f} value={f} />)}</datalist>
        </Field>

        {p.kind === 'ssh' && (
          <>
            <Field label="Host"><input value={p.ssh.host} onChange={(e) => ssh({ host: e.target.value.trim() })} placeholder="10.0.0.5 or ssh-config alias" spellCheck={false} /></Field>
            <Field label="Port"><input type="number" min={1} max={65535} value={p.ssh.port || 22} onChange={(e) => ssh({ port: Number(e.target.value) })} /></Field>
            <Field label="User"><input value={p.ssh.user} onChange={(e) => ssh({ user: e.target.value.trim() })} placeholder="from ssh config if empty" spellCheck={false} /></Field>
            <Field label="Key file" hint="Optional. Your agent and ~/.ssh/config are used as usual.">
              <span className="row"><input value={p.ssh.identityFile} onChange={(e) => ssh({ identityFile: e.target.value })} spellCheck={false} /><button className="btn tiny" onClick={pickKey}>Browse…</button></span>
            </Field>
            <Field label="Jump host"><input value={p.ssh.jumpHost} onChange={(e) => ssh({ jumpHost: e.target.value.trim() })} placeholder="user@bastion (optional)" spellCheck={false} /></Field>
            <div className="field-note">Passwords are typed in the terminal when OpenSSH asks; CrossTerm never stores them. Host keys are checked by OpenSSH against your known_hosts.</div>
          </>
        )}

        {p.kind === 'serial' && (
          <>
            <Field label="Port">
              <input list="ct-ports" value={p.serial.port} onChange={(e) => ser({ port: e.target.value.trim() })} placeholder="/dev/ttyUSB0" spellCheck={false} />
              <datalist id="ct-ports">{inv?.serial.map((s) => <option key={s.path} value={s.path}>{s.description}</option>)}</datalist>
            </Field>
            <Field label="Baud rate">
              <input list="ct-bauds" type="number" value={p.serial.baud} onChange={(e) => ser({ baud: Number(e.target.value) })} />
              <datalist id="ct-bauds">{BAUDS.map((b) => <option key={b} value={b} />)}</datalist>
            </Field>
            <Field label="Data bits">
              <select value={p.serial.dataBits} onChange={(e) => ser({ dataBits: Number(e.target.value) })}>{[8, 7, 6, 5].map((d) => <option key={d}>{d}</option>)}</select>
            </Field>
            <Field label="Parity">
              <select value={p.serial.parity} onChange={(e) => ser({ parity: e.target.value as Profile['serial']['parity'] })}>
                <option value="none">None</option><option value="even">Even</option><option value="odd">Odd</option>
              </select>
            </Field>
            <Field label="Stop bits">
              <select value={p.serial.stopBits} onChange={(e) => ser({ stopBits: Number(e.target.value) })}><option>1</option><option>2</option></select>
            </Field>
            <Field label="Flow control">
              <select value={p.serial.flow} onChange={(e) => ser({ flow: e.target.value as Profile['serial']['flow'] })}>
                <option value="none">None</option><option value="rtscts">RTS/CTS</option><option value="xonxoff">XON/XOFF</option>
              </select>
            </Field>
            <Field label="Enter sends">
              <select value={p.serial.lineEnding} onChange={(e) => ser({ lineEnding: e.target.value as Profile['serial']['lineEnding'] })}>
                <option value="cr">CR</option><option value="lf">LF</option><option value="crlf">CR+LF</option>
              </select>
            </Field>
            <Field label="Local echo"><input type="checkbox" checked={p.serial.localEcho} onChange={(e) => ser({ localEcho: e.target.checked })} /></Field>
          </>
        )}

        {p.kind === 'local' && (
          <>
            <Field label="Shell"><input value={p.local.shell} onChange={(e) => loc({ shell: e.target.value })} placeholder={getState().inventory?.shell || 'default'} spellCheck={false} /></Field>
            <Field label="Start in"><input value={p.local.cwd} onChange={(e) => loc({ cwd: e.target.value })} placeholder="project folder" spellCheck={false} /></Field>
          </>
        )}

        <Field label="Pinned"><input type="checkbox" checked={p.pinned} onChange={(e) => set({ pinned: e.target.checked })} /></Field>
        <Field label="Log session" hint="Raw output to the log folder (Settings)."><input type="checkbox" checked={p.logEnabled} onChange={(e) => set({ logEnabled: e.target.checked })} /></Field>
        <Field label="Colour"><input type="color" value={p.color || '#6ff2ea'} onChange={(e) => set({ color: e.target.value })} /></Field>
      </div>

      {p.notes && <div className="field-note">{p.notes}</div>}

      <div className="subhead">
        Saved commands <span className="muted">· inserted into the terminal on click; Run needs a second click</span>
        <span className="spacer" />
        <button className="btn tiny" onClick={() => set({ savedCommands: [...cmds, { name: '', command: '' }] })}>Add</button>
      </div>
      {cmds.length === 0 && <div className="empty-line">None yet.</div>}
      {cmds.map((c, i) => (
        <div key={i} className="cmd-edit">
          <input value={c.name} placeholder="Name" onChange={(e) => setCmd(i, { name: e.target.value })} />
          <input value={c.command} placeholder="Command" spellCheck={false} onChange={(e) => setCmd(i, { command: e.target.value })} />
          <button className="iconbtn tiny" title="Move up" disabled={i === 0} onClick={() => { const n = [...cmds]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; set({ savedCommands: n }); }}>↑</button>
          <button className="iconbtn tiny" title="Remove" onClick={() => set({ savedCommands: cmds.filter((_, j) => j !== i) })}>✕</button>
        </div>
      ))}
    </Modal>
  );
}

function SettingsDialog() {
  const current = useStore((s) => s.settings);
  const theme = useStore((s) => s.theme);
  const crt = useStore((s) => s.crt);
  const info = useStore((s) => s.info);
  const [st, setSt] = useState<Settings | null>(current);
  const [key, setKey] = useState('');
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => setSt(current), [current]);
  if (!st) return null;
  const comp = (patch: Partial<Settings['completion']>) => setSt({ ...st, completion: { ...st.completion, ...patch } });
  const pickDir = async (k: 'downloadDir' | 'logDir' | 'musicDir') => {
    const d = await openDialog({ directory: true, multiple: false });
    if (typeof d === 'string') setSt({ ...st, [k]: d });
  };
  const save = async () => {
    try {
      if (key.trim()) await backend.aiSetKey(key.trim());
      const saved = await backend.saveSettings(st);
      setState({ settings: saved, dialog: null });
      backend.aiProviders().then((providers) => setState({ providers })).catch(() => {});
      notify('Settings saved', 'info');
    } catch (e) {
      setErr(errText(e));
    }
  };
  const clearKey = async () => {
    try {
      await backend.aiSetKey('');
      notify('API key removed from the OS keyring', 'info');
      backend.aiProviders().then((providers) => setState({ providers })).catch(() => {});
    } catch (e) {
      setErr(errText(e));
    }
  };
  const dir = (k: 'downloadDir' | 'logDir' | 'musicDir', label: string, placeholder: string) => (
    <Field label={label}>
      <span className="row">
        <input value={st[k] ?? ''} placeholder={placeholder} onChange={(e) => setSt({ ...st, [k]: e.target.value || null })} spellCheck={false} />
        <button className="btn tiny" onClick={() => pickDir(k)}>Browse…</button>
      </span>
    </Field>
  );
  return (
    <Modal
      title="Settings"
      wide
      footer={
        <>
          <span className="err">{err}</span>
          <span className="spacer" />
          <button className="btn" onClick={() => setState({ dialog: null })}>Cancel</button>
          <button className="btn primary" onClick={save}>Save</button>
        </>
      }
    >
      <div className="subhead">Appearance</div>
      <div className="form-grid">
        <Field label="Theme">
          <select value={theme} onChange={(e) => setState({ theme: e.target.value as Theme })}>
            <option value="vapor">Vaporwave</option>
            <option value="phosphor">Phosphor</option>
          </select>
        </Field>
        <Field label="CRT scanlines"><input type="checkbox" checked={crt} onChange={(e) => setState({ crt: e.target.checked })} /></Field>
      </div>

      <div className="subhead">Workspace</div>
      <div className="form-grid">
        <Field label="Project folder">
          <span className="row"><input value={info?.projectRoot ?? ''} readOnly /><button className="btn tiny" onClick={chooseProjectFolder}>Open Folder…</button></span>
        </Field>
        {dir('downloadDir', 'ZModem downloads', '~/Downloads')}
        {dir('logDir', 'Session logs', `${info?.dataDir ?? ''}/logs`)}
        {dir('musicDir', 'Music folder', '~/Music')}
      </div>

      <div className="subhead">AI</div>
      <div className="form-grid">
        <Field label="Inline completion">
          <select value={st.completion.provider} onChange={(e) => comp({ provider: e.target.value as Settings['completion']['provider'] })}>
            <option value="off">Off</option>
            <option value="openai">OpenAI-compatible API (fast, as you type)</option>
            <option value="claude">Claude Code CLI (on request, Alt+\)</option>
            <option value="codex">Codex CLI (on request, Alt+\)</option>
          </select>
        </Field>
        <Field label="Endpoint" hint="OpenAI, or a local Ollama / LM Studio (http only for local addresses).">
          <input value={st.completion.baseUrl} onChange={(e) => comp({ baseUrl: e.target.value.trim() })} placeholder="https://api.openai.com/v1" spellCheck={false} />
        </Field>
        <Field label="Completion model"><input value={st.completion.model} onChange={(e) => comp({ model: e.target.value.trim() })} placeholder="gpt-4.1-mini, qwen2.5-coder:7b…" spellCheck={false} /></Field>
        <Field label="Chat model" hint="Enables the OpenAI API card in the assistant."><input value={st.chatModel} onChange={(e) => setSt({ ...st, chatModel: e.target.value.trim() })} spellCheck={false} /></Field>
        <Field label="Suggest as you type"><input type="checkbox" checked={st.completion.auto} onChange={(e) => comp({ auto: e.target.checked })} /></Field>
        <Field label="API key" hint="Stored in the OS keyring, not in settings files.">
          <span className="row">
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="leave empty to keep the current key" autoComplete="off" />
            <button className="btn tiny" onClick={clearKey}>Remove</button>
          </span>
        </Field>
      </div>
      <div className="field-note">
        Completion sends the code around your cursor (and the file path) to the chosen provider. Files that look like secrets (.env, keys, certificates) are never sent.
      </div>

      <div className="subhead">Profiles</div>
      <button className="btn" onClick={() => setState({ dialog: { kind: 'import' } })}>Import from CrossTerm 0.x…</button>
    </Modal>
  );
}

function ImportDialog() {
  const [report, setReport] = useState<ImportReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const preview = (path?: string) =>
    backend.legacyImport(true, path).then(setReport).catch((e) => setErr(errText(e)));
  useEffect(() => {
    preview();
  }, []);
  const run = async () => {
    try {
      const r = await backend.legacyImport(false, report?.source ?? undefined);
      setReport(r);
      setDone(true);
      await reloadProfiles();
      notify(`Imported ${r.added.length} profile(s)`, 'info');
    } catch (e) {
      setErr(errText(e));
    }
  };
  const browse = async () => {
    const f = await openDialog({ multiple: false, directory: false, filters: [{ name: 'CrossTerm profiles', extensions: ['json'] }] });
    if (typeof f === 'string') preview(f);
  };
  return (
    <Modal
      title="Import CrossTerm 0.x profiles"
      footer={
        <>
          <span className="err">{err}</span>
          <span className="spacer" />
          <button className="btn" onClick={browse}>Choose file…</button>
          <button className="btn" onClick={() => setState({ dialog: null })}>{done ? 'Close' : 'Cancel'}</button>
          {!done && <button className="btn primary" disabled={!report?.added.length} onClick={run}>Import {report?.added.length ?? 0}</button>}
        </>
      }
    >
      {!report && !err && <div className="note">Looking for CrossTerm 0.x profiles…</div>}
      {report && !report.source && <div className="note">No CrossTerm 0.x profile file found. Use “Choose file…” to pick one.</div>}
      {report?.source && (
        <>
          <div className="field-note">
            Source: <code>{report.source}</code> (read only, never changed). Saved passwords are not imported: OpenSSH asks for them when you connect.
          </div>
          <div className="subhead">{done ? 'Imported' : 'Will import'} ({report.added.length})</div>
          <ul className="import-list">{report.added.map((a, i) => <li key={i}>{a}</li>)}</ul>
          {report.skipped.length > 0 && (
            <>
              <div className="subhead">Skipped ({report.skipped.length})</div>
              <ul className="import-list muted">{report.skipped.map((a, i) => <li key={i}>{a}</li>)}</ul>
            </>
          )}
        </>
      )}
    </Modal>
  );
}

export function Dialogs() {
  const d = useStore((s) => s.dialog);
  if (!d) return null;
  if (d.kind === 'profile') return <ProfileDialog key={d.profile.id || 'new'} initial={d.profile} />;
  if (d.kind === 'settings') return <SettingsDialog />;
  return <ImportDialog />;
}
