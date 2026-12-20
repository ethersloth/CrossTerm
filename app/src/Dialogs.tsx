import { useEffect, useState } from 'react';
import { DiagDialog } from './DiagDialog';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { backend, type AiAccount, type AiAccounts, type CopilotSignIn, type CopilotStatus, type ImportMode, type ImportReport, type Profile, type ProfileImportReport, type Settings } from './backend';
import { errText, getState, notify, openSession, setAppearance, setState, useStore } from './store';
import { chooseProjectFolder, reloadProfiles } from './panels/Sidebar';
import { CATEGORIES, allThemes } from './theme/themes';
import { AppearanceDialog } from './AppearanceDialog';
import { IS_ANDROID } from './term/manager';

const BAUDS = [300, 1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600];

export function Modal({ title, children, footer, wide, className }: { title: string; children: React.ReactNode; footer: React.ReactNode; wide?: boolean; className?: string }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setState({ dialog: null });
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && setState({ dialog: null })}>
      <div className={`modal ${wide ? 'wide' : ''} ${className ?? ''}`} role="dialog" aria-label={title}>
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

/** Theme picker grouped by collection. `extra` adds options before the themes (e.g. "Same as app"). */
export function ThemeSelect({ value, onChange, extra, id }: { value: string; onChange: (id: string) => void; extra?: { value: string; label: string }[]; id?: string }) {
  const themes = allThemes();
  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
      {extra?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      {CATEGORIES.map((c) => {
        const list = themes.filter((t) => t.category === c.id);
        return list.length ? (
          <optgroup key={c.id} label={c.name}>
            {list.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </optgroup>
        ) : null;
      })}
    </select>
  );
}

export function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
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
  // Android's picker hands out content:// links ssh cannot open, so the key is
  // read by the page and stored in the app's own ~/.ssh instead.
  const pickKeyFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > 64 * 1024) return setErr('That file is too large to be an SSH key.');
    f.text()
      .then((t) => backend.keysAdd(f.name, t))
      .then((r) => { ssh({ identityFile: r.path }); notify(`Key saved as ${r.path}`, 'info'); })
      .catch((x) => setErr(errText(x)));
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
              <span className="row"><input value={p.ssh.identityFile} onChange={(e) => ssh({ identityFile: e.target.value })} spellCheck={false} />{IS_ANDROID ? <label className="btn tiny file-btn">Choose key…<input type="file" onChange={pickKeyFile} /></label> : <button className="btn tiny" onClick={pickKey}>Browse…</button>}</span>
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

      <div className="subhead">Appearance <span className="muted">· optional, for this connection only</span></div>
      <div className="form-grid">
        <Field label="Theme" hint="Colours this connection's terminal, tab and remote files. The rest of the app keeps its theme.">
          <ThemeSelect value={p.appearance?.theme ?? ''} extra={[{ value: '', label: 'Same as the app' }]} onChange={(id) => set({ appearance: { ...(p.appearance ?? { theme: '', label: '' }), theme: id } })} />
        </Field>
        <Field label="Label" hint="Shown on tabs and in the list, e.g. PROD, LAB, DEV. Uses the colour above as a marker.">
          <input value={p.appearance?.label ?? ''} maxLength={24} placeholder="none" onChange={(e) => set({ appearance: { ...(p.appearance ?? { theme: '', label: '' }), label: e.target.value.replace(/[\u0000-\u001f]/g, '') } })} />
        </Field>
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
  const crt = useStore((s) => s.appearance.crt.enabled);
  const auto = useStore((s) => s.appearance.auto.mode);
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
      // The AI host is chosen in AI accounts, which can change it while this dialog is open.
      const saved = await backend.saveSettings({ ...st, aiHost: getState().settings?.aiHost ?? null });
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
      notify('API key removed', 'info');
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
        <Field label="Theme" hint={auto !== 'manual' ? 'Automatic switching is on: this choice lasts until the next switch.' : undefined}>
          <ThemeSelect value={theme} onChange={(id) => setAppearance(auto === 'manual' ? { theme: id } : { override: id })} />
        </Field>
        <Field label="CRT effects"><input type="checkbox" checked={crt} onChange={(e) => setAppearance((a) => ({ crt: { ...a.crt, enabled: e.target.checked } }))} /></Field>
        <div className="field-note">
          <button className="btn" onClick={() => setState({ dialog: { kind: 'appearance' } })}>Appearance…</button>{' '}
          Theme browser and preview, CRT effects, fonts and density, automatic light/dark switching, custom themes.
        </div>
      </div>

      <div className="subhead">Workspace</div>
      <div className="form-grid">
        <Field label="Project folder">
          <span className="row"><input value={info?.projectRoot ?? ''} readOnly /><button className="btn tiny" onClick={chooseProjectFolder}>Open Folder…</button></span>
        </Field>
        {dir('downloadDir', 'ZModem downloads', '~/Downloads')}
        {dir('logDir', 'Session logs', `${info?.dataDir ?? ''}/logs`)}
        {dir('musicDir', 'Music folder', '~/Music')}
        <Field
          label="Follow active session"
          hint="Selecting a remote file, terminal tab or connection brings the others along: its terminal, its folder in Remote, the connection list. Turn off to keep panels independent when working on several devices; files still save only to their own device."
        >
          <FollowToggle />
        </Field>
      </div>

      <div className="subhead">AI</div>
      <div className="row" style={{ marginBottom: 8 }}>
        <button className="btn primary" onClick={() => setState({ dialog: { kind: 'ai' } })}>AI accounts…</button>
        <span className="field-note">{IS_ANDROID ? 'Use Codex, Claude Code or Copilot on a computer you SSH into, or connect an API key.' : 'Sign in to ChatGPT, Claude or Copilot, or connect an API key, in a few clicks.'}</span>
      </div>
      <div className="form-grid">
        <Field label="Inline completion">
          <select value={st.completion.provider} onChange={(e) => comp({ provider: e.target.value as Settings['completion']['provider'] })}>
            <option value="off">Off</option>
            <option value="copilot">GitHub Copilot (as you type)</option>
            <option value="openai">OpenAI-compatible API (fast, as you type)</option>
            <option value="claude">Claude Code CLI (on request, Alt+\)</option>
            <option value="codex">Codex CLI (on request, Alt+\)</option>
          </select>
        </Field>
      </div>
      <details className="advanced">
        <summary>Advanced endpoint settings</summary>
      <div className="form-grid">
        <Field label="Endpoint" hint="OpenAI, or a local Ollama / LM Studio (http only for local addresses).">
          <input value={st.completion.baseUrl} onChange={(e) => comp({ baseUrl: e.target.value.trim() })} placeholder="https://api.openai.com/v1" spellCheck={false} />
        </Field>
        <Field label="Completion model"><input value={st.completion.model} onChange={(e) => comp({ model: e.target.value.trim() })} placeholder="gpt-4.1-mini, qwen2.5-coder:7b…" spellCheck={false} /></Field>
        <Field label="Chat model" hint="Enables the API card in the assistant."><input value={st.chatModel} onChange={(e) => setSt({ ...st, chatModel: e.target.value.trim() })} spellCheck={false} /></Field>
        <Field label="Suggest as you type"><input type="checkbox" checked={st.completion.auto} onChange={(e) => comp({ auto: e.target.checked })} /></Field>
        <Field label="API key" hint={`Stored ${IS_ANDROID ? 'in CrossTerm’s private storage' : 'in the OS keyring'}, not in settings files.`}>
          <span className="row">
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="leave empty to keep the current key" autoComplete="off" />
            <button className="btn tiny" onClick={clearKey}>Remove</button>
          </span>
        </Field>
      </div>
      </details>
      <div className="field-note">
        Completion sends the code around your cursor (and the file path) to the chosen provider. Files that look like secrets (.env, keys, certificates) are never sent.
      </div>

      <div className="subhead">Profiles</div>
      <button className="btn" onClick={() => setState({ dialog: { kind: 'import' } })}>Import from CrossTerm 0.x…</button>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// AI accounts: subscriptions (CLI install + sign-in) and pay-per-use API keys.

const PRESETS = [
  { id: 'anthropic', name: 'Anthropic (Claude)', url: 'https://api.anthropic.com', key: true, hint: 'Create a key at platform.claude.com → API keys.' },
  { id: 'openai', name: 'OpenAI', url: 'https://api.openai.com/v1', key: true, hint: 'Create a key at platform.openai.com → API keys.' },
  { id: 'openrouter', name: 'OpenRouter (many models, one key)', url: 'https://openrouter.ai/api/v1', key: true, hint: 'Create a key at openrouter.ai → Keys.' },
  { id: 'ollama', name: 'Ollama on this computer (free, local)', url: 'http://127.0.0.1:11434/v1', key: false, hint: 'Install Ollama and pull a model first, e.g. ollama pull qwen2.5-coder.' },
  { id: 'custom', name: 'Other OpenAI-compatible service', url: '', key: true, hint: 'LM Studio, vLLM, a company gateway… http only for local addresses.' },
] as const;

function presetFor(url: string) {
  return PRESETS.find((p) => p.url && p.url === url)?.id ?? (url ? 'custom' : 'openai');
}

function pickModel(models: string[], current: string, prefer: RegExp) {
  if (current && models.includes(current)) return current;
  return models.find((m) => prefer.test(m)) ?? models[0] ?? '';
}

function AccountCard({ a, npm }: { a: AiAccount; npm: string | null }) {
  const run = (verb: 'install' | 'login') => {
    setState({ dialog: null, workspace: 'developer' });
    openSession('setup', `${a.id}-${verb}`);
  };
  const state = !a.version ? 'missing' : a.signedIn === false ? 'signin' : a.signedIn ? 'ready' : 'unknown';
  return (
    <div className={`acct ${state}`}>
      <div className="acct-head">
        <span className={`dot ${state === 'ready' ? '' : state === 'unknown' ? 'warn' : 'off'}`} />
        <span className="acct-name">{a.name}</span>
        <span className="spacer" />
        <span className="chip">{{ missing: 'Not installed', signin: 'Not signed in', ready: 'Ready', unknown: 'Installed' }[state]}</span>
      </div>
      <div className="acct-plan">{a.plan}</div>
      <div className="acct-actions">
        {state === 'missing' && (
          <button className="btn primary" disabled={!npm} title={npm ? `npm install -g ${a.package}` : 'Needs Node.js (npm)'} onClick={() => run('install')}>Install</button>
        )}
        {state === 'signin' && <button className="btn primary" onClick={() => run('login')}>Sign in</button>}
        {state === 'unknown' && <button className="btn" onClick={() => run('login')}>Sign in</button>}
        {state === 'ready' && <button className="btn tiny" onClick={() => run('login')}>Sign in again</button>}
        <span className="acct-note">
          {state === 'missing' && (npm ? 'Installs with npm in a terminal tab.' : 'Install Node.js first (it provides npm).')}
          {state === 'signin' && 'Opens the sign-in in a terminal tab; your browser does the rest.'}
          {state === 'unknown' && 'Ready if you have signed in before.'}
          {state === 'ready' && a.version}
        </span>
      </div>
    </div>
  );
}

/** Copilot ghost-text completions through GitHub's Copilot language server. */
function CopilotCompletions({ npm }: { npm: string | null }) {
  const provider = useStore((s) => s.settings?.completion.provider);
  const [st, setSt] = useState<CopilotStatus | null>(null);
  const [code, setCode] = useState<CopilotSignIn | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const refresh = () => backend.copilotStatus().then(setSt).catch((e) => setErr(errText(e)));
  useEffect(() => {
    refresh();
    const un = backend.onCopilotStatus((s) => {
      setSt(s);
      if (s.kind === 'Normal') setCode(null);
    });
    window.addEventListener('ct-ai-accounts-changed', refresh);
    return () => {
      un.then((f) => f());
      window.removeEventListener('ct-ai-accounts-changed', refresh);
    };
  }, []);
  const signIn = async () => {
    setErr(null);
    try {
      const r = await backend.copilotSignIn();
      if (r.signedIn || !r.userCode) refresh();
      else setCode(r);
    } catch (e) {
      setErr(errText(e));
    }
  };
  const openGitHub = async () => {
    if (!code?.userCode) return;
    try {
      await navigator.clipboard.writeText(code.userCode);
      setCopied(true);
    } catch {
      setCopied(false);
    }
    backend.copilotFinishSignIn().catch((e) => setErr(errText(e)));
  };
  const use = async () => {
    const s = getState().settings!;
    try {
      const saved = await backend.saveSettings({ ...s, completion: { ...s.completion, provider: 'copilot', auto: true } });
      setState({ settings: saved });
      notify('Copilot now suggests code as you type', 'info');
    } catch (e) {
      setErr(errText(e));
    }
  };
  const kind = st?.kind ?? 'Checking';
  const ready = kind === 'Normal';
  const state = kind === 'NotInstalled' ? 'missing' : ready ? 'ready' : kind === 'Error' ? 'signin' : 'unknown';
  return (
    <div className={`acct wide ${state}`}>
      <div className="acct-head">
        <span className={`dot ${ready ? '' : state === 'unknown' ? 'warn' : 'off'}`} />
        <span className="acct-name">GitHub Copilot code completion</span>
        <span className="spacer" />
        <span className="chip">
          {{ NotInstalled: 'Not installed', Error: 'Not signed in', Normal: provider === 'copilot' ? 'In use' : 'Ready', Starting: 'Starting…', Checking: 'Checking…' }[kind] ?? kind}
        </span>
      </div>
      <div className="acct-plan">Ghost-text suggestions as you type, from the same engine VS Code uses. Needs a Copilot plan (Free works).</div>
      {code?.userCode && !ready && (
        <div className="device-code">
          <span>Your code:</span>
          <b>{code.userCode}</b>
          <button className="btn primary" onClick={openGitHub}>Copy code &amp; open GitHub</button>
          <span className="acct-note">{copied ? 'Copied. ' : ''}Paste it on the GitHub page and approve; this updates by itself.</span>
        </div>
      )}
      <div className="acct-actions">
        {state === 'missing' && (
          <button className="btn primary" disabled={!npm} onClick={() => { setState({ dialog: null, workspace: 'developer' }); openSession('setup', 'copilot-lsinstall'); }}>
            Install
          </button>
        )}
        {state === 'signin' && !code && <button className="btn primary" onClick={signIn}>Sign in with GitHub</button>}
        {ready && provider !== 'copilot' && <button className="btn primary" onClick={use}>Use for code completion</button>}
        {ready && <button className="btn tiny" onClick={() => backend.copilotSignOut().then(refresh).catch((e) => setErr(errText(e)))}>Sign out</button>}
        <span className="acct-note">
          {state === 'missing' && (npm ? 'Installs GitHub’s Copilot language server with npm.' : 'Install Node.js first (it provides npm).')}
          {state === 'signin' && !code && 'A one-time GitHub sign-in in your browser. Separate from the Copilot chat CLI above.'}
          {state === 'unknown' && (st?.message || '')}
          {err && <span className="err">{err}</span>}
        </span>
      </div>
    </div>
  );
}

/** Where Codex, Claude Code and Copilot run: this device or an SSH host signed in to them. */
function AiHostPicker({ onChanged }: { onChanged: () => void }) {
  const settings = useStore((s) => s.settings);
  const profiles = useStore((s) => s.profiles);
  const inventory = useStore((s) => s.inventory);
  const providers = useStore((s) => s.providers);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const host = settings?.aiHost ?? '';
  const sshProfiles = profiles.filter((p) => p.kind === 'ssh');
  const aliases = (inventory?.ssh ?? []).filter((h) => !sshProfiles.some((p) => p.ssh.host === h.alias));
  const choose = async (v: string) => {
    setBusy(true);
    setErr('');
    try {
      const saved = await backend.saveSettings({ ...getState().settings!, aiHost: v || null });
      setState({ settings: saved });
      // Checking the host's CLIs takes an SSH round trip.
      const list = await backend.aiProviders();
      setState({ providers: list });
      onChanged();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const clis = providers.filter((p) => p.id !== 'openai');
  return (
    <>
      <div className="subhead">Run Codex, Claude Code and Copilot on</div>
      <div className="field-note">
        {IS_ANDROID
          ? 'They cannot run on Android itself. Pick a computer you SSH into where they are installed and signed in: your subscription there answers, with the same read-only limits.'
          : 'This computer, or a machine you SSH into where they are installed and signed in. Answers then come from the subscription signed in there, with the same read-only limits.'}
      </div>
      <div className="form-grid">
        <Field label="Run on" hint="Uses an open terminal's connection to that host when there is one; otherwise it needs a key login.">
          <select value={host} disabled={busy} onChange={(e) => choose(e.target.value)}>
            <option value="">{IS_ANDROID ? 'This device (API key only)' : 'This computer'}</option>
            {sshProfiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            {aliases.map((h) => <option key={h.alias} value={`alias:${h.alias}`}>{h.alias} (ssh config)</option>)}
          </select>
        </Field>
      </div>
      {busy && <div className="note">Checking that host…</div>}
      {err && <div className="note bad">{err}</div>}
      {!busy && host && (
        // One SSH problem affects all three: say it once.
        clis.every((p) => !p.available && p.detail === clis[0]?.detail) && clis[0]?.detail && !clis[0].detail.startsWith('not installed') ? (
          <div className="note bad">{clis[0].detail}</div>
        ) : (
          <div className="note">
            {clis.map((p) => (
              <div key={p.id}>{p.available ? '✓' : '✗'} {p.name}: {p.available ? `ready ${p.detail}` : p.detail}</div>
            ))}
          </div>
        )
      )}
    </>
  );
}

function AiDialog() {
  const current = useStore((s) => s.settings);
  const [acc, setAcc] = useState<AiAccounts | null>(null);
  // Nothing set up yet (the default URL, no key): start on the first service, Claude.
  const fresh = !getState().providers.find((x) => x.id === 'openai')?.available && (current?.completion.baseUrl ?? '') === 'https://api.openai.com/v1';
  const [preset, setPreset] = useState<string>(fresh ? PRESETS[0].id : presetFor(current?.completion.baseUrl ?? ''));
  const [url, setUrl] = useState(fresh ? PRESETS[0].url : current?.completion.baseUrl || PRESETS[0].url);
  const [key, setKey] = useState('');
  const [models, setModels] = useState<string[] | null>(null);
  const [chat, setChat] = useState(current?.chatModel ?? '');
  const [code, setCode] = useState(current?.completion.model ?? '');
  const [auto, setAuto] = useState(current?.completion.auto ?? true);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const p = PRESETS.find((x) => x.id === preset) ?? PRESETS[PRESETS.length - 1];
  const aiHostSet = !!current?.aiHost;

  const refresh = () => backend.aiAccounts().then(setAcc).catch(() => {});
  useEffect(() => {
    refresh();
    window.addEventListener('ct-ai-accounts-changed', refresh);
    return () => window.removeEventListener('ct-ai-accounts-changed', refresh);
  }, []);

  const saveEndpoint = async (patch: Omit<Partial<Settings>, 'completion'> & { completion?: Partial<Settings['completion']> }) => {
    const st = getState().settings!;
    const next: Settings = { ...st, ...patch, completion: { ...st.completion, ...(patch.completion ?? {}) } };
    const saved = await backend.saveSettings(next);
    setState({ settings: saved });
    return saved;
  };

  const connect = async () => {
    setBusy('connect');
    setMsg(null);
    try {
      if (p.key && key.trim()) await backend.aiSetKey(key.trim());
      // Hosted services need a key; local/custom endpoints often do not.
      if ((preset === 'anthropic' || preset === 'openai' || preset === 'openrouter') && !key.trim() && !acc?.hasKey) throw new Error('Paste your API key first.');
      await saveEndpoint({ completion: { baseUrl: url.trim() } });
      const list = await backend.aiModels();
      if (!list.length) throw new Error('Connected, but the service lists no models.');
      setModels(list);
      setChat(pickModel(list, chat, preset === 'anthropic' ? /^claude-opus-5-5$/ : /gpt-5|gpt-4|claude|sonnet|llama|qwen/i));
      setCode(pickModel(list, code, preset === 'anthropic' ? /^claude-opus-5-5$/ : /mini|coder|flash|haiku|small/i));
      setKey('');
      setMsg({ ok: true, text: `Connected: ${list.length} models available. Pick models below, then Save & test.` });
      refresh();
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(null);
    }
  };

  const saveAndTest = async () => {
    setBusy('test');
    setMsg(null);
    try {
      const st = getState().settings!;
      await saveEndpoint({
        chatModel: chat,
        completion: { baseUrl: url.trim(), model: code, auto, provider: auto ? 'openai' : st.completion.provider === 'off' ? 'openai' : st.completion.provider },
      });
      const reply = await backend.aiTest();
      setMsg({ ok: true, text: `Working: ${chat} replied “${reply}”. The ${preset === 'anthropic' ? 'Claude' : 'OpenAI'} API card is ready in the assistant.` });
      backend.aiProviders().then((providers) => setState({ providers })).catch(() => {});
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal
      title="AI accounts"
      wide
      footer={
        <>
          <button className="btn tiny" onClick={() => { refresh(); backend.aiProviders().then((providers) => setState({ providers })).catch(() => {}); }}>Check again</button>
          <span className="spacer" />
          <button className="btn primary" onClick={() => setState({ dialog: null })}>Done</button>
        </>
      }
    >
      <AiHostPicker onChanged={refresh} />

      {!IS_ANDROID && (
        <>
          <div className="subhead">Use a subscription you already pay for{aiHostSet ? ' · on this computer' : ''}</div>
          <div className="field-note">No API key needed: CrossTerm runs the provider's own app, signed in to your account, in read-only mode.</div>
          <div className="acct-grid">
            {!acc && <div className="note">Checking what is installed…</div>}
            {acc?.clis.map((a) => <AccountCard key={a.id} a={a} npm={acc.npm} />)}
            {acc && <CopilotCompletions npm={acc.npm} />}
          </div>
        </>
      )}

      <div className="subhead">{IS_ANDROID ? 'Or use an API key' : 'Or pay per use with an API key'}</div>
      {IS_ANDROID && <div className="field-note">Or pay per use: an API key works on this device without another computer.</div>}
      <div className="form-grid">
        <Field label="Service" hint={p.hint}>
          <select
            value={preset}
            onChange={(e) => {
              const np = PRESETS.find((x) => x.id === e.target.value)!;
              setPreset(np.id);
              if (np.url) setUrl(np.url);
              setModels(null);
              setMsg(null);
            }}
          >
            {PRESETS.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        </Field>
        {preset === 'custom' && (
          <Field label="Endpoint URL"><input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/v1" spellCheck={false} /></Field>
        )}
        {p.key && (
          <Field label="API key" hint={acc?.hasKey ? `A key is saved ${IS_ANDROID ? 'in CrossTerm’s private storage' : 'in the OS keyring'}; paste a new one to replace it.` : `Kept ${IS_ANDROID ? 'in CrossTerm’s private storage' : 'in the OS keyring'}, never in settings files.`}>
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={acc?.hasKey ? '•••••• saved' : preset === 'custom' ? 'optional for local services' : 'paste your key'} autoComplete="off" />
          </Field>
        )}
      </div>
      <div className="row" style={{ margin: '8px 0' }}>
        <button className="btn primary" disabled={busy !== null || !url.trim()} onClick={connect}>{busy === 'connect' ? 'Connecting…' : 'Connect'}</button>
      </div>
      {models && (
        <div className="form-grid">
          <Field label="Chat model">
            <select value={chat} onChange={(e) => setChat(e.target.value)}>{models.map((m) => <option key={m}>{m}</option>)}</select>
          </Field>
          <Field label="Code completion model" hint={preset === 'anthropic' ? 'Asked at low effort, so replies come quickly.' : 'A small, fast model works best.'}>
            <select value={code} onChange={(e) => setCode(e.target.value)}>{models.map((m) => <option key={m}>{m}</option>)}</select>
          </Field>
          <Field label="Suggest code as you type"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /></Field>
          <Field label="">
            <button className="btn primary" disabled={busy !== null || !chat} onClick={saveAndTest}>{busy === 'test' ? 'Testing…' : 'Save & test'}</button>
          </Field>
        </div>
      )}
      {msg && <div className={`note ${msg.ok ? 'ok' : 'bad'}`}>{msg.text}</div>}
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
    // Android's picker returns a content:// link the backend cannot open as a
    // path; the Import tab reads the chosen file in the page and also takes
    // CrossTerm 0.x files.
    if (IS_ANDROID) return setState({ dialog: { kind: 'profiles-io', tab: 'import' } });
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
  if (d.kind === 'ai') return <AiDialog />;
  if (d.kind === 'diag') return <DiagDialog />;
  if (d.kind === 'appearance') return <AppearanceDialog section={d.section} />;
  // Nothing to export yet (a new install): start where the user is headed.
  if (d.kind === 'profiles-io') return <ProfilesIoDialog initialTab={d.tab} />;
  return <ImportDialog />;
}

/** Applies at once (it is a view preference, not part of the saved settings file). */
function FollowToggle() {
  const on = useStore((s) => s.followSession);
  return <input type="checkbox" checked={on} onChange={(e) => setState({ followSession: e.target.checked })} />;
}

/**
 * Moving profiles between devices (PC ⇄ phone). Profiles hold no passwords,
 * so an export carries names, addresses, users, key paths and saved commands.
 */
type IoTab = 'export' | 'import' | 'keys';
function ProfilesIoDialog({ initialTab }: { initialTab?: IoTab }) {
  const [tab, setTab] = useState<IoTab>(initialTab ?? (getState().profiles.length ? 'export' : 'import'));
  const [missing, setMissing] = useState(0);
  // Missing keys are the usual reason an imported profile cannot log in: open there.
  useEffect(() => {
    backend.keysMissing().then((l) => {
      setMissing(l.length);
      if (l.length && !initialTab) setTab('keys');
    }).catch(() => {});
  }, []);
  return (
    <Modal
      title="Import / export profiles"
      className="profiles-io"
      footer={
        <>
          <button className="btn" onClick={() => setState({ dialog: { kind: 'import' } })} title="Find and import a CrossTerm 0.x profile file on this device">From CrossTerm 0.x…</button>
          <span className="spacer" />
          <button className="btn" onClick={() => setState({ dialog: null })}>Close</button>
        </>
      }
    >
      <div className="seg" role="tablist">
        <button role="tab" aria-selected={tab === 'export'} className={tab === 'export' ? 'on' : ''} onClick={() => setTab('export')}>Export</button>
        <button role="tab" aria-selected={tab === 'import'} className={tab === 'import' ? 'on' : ''} onClick={() => setTab('import')}>Import</button>
        <button role="tab" aria-selected={tab === 'keys'} className={tab === 'keys' ? 'on' : ''} onClick={() => setTab('keys')}>Keys{missing ? ` (${missing} missing)` : ''}</button>
      </div>
      {tab === 'export' ? <ExportProfiles /> : tab === 'import' ? <ImportProfiles onKeysChanged={() => backend.keysMissing().then((l) => setMissing(l.length)).catch(() => {})} /> : <MissingKeys tick={0} onChange={setMissing} />}
    </Modal>
  );
}

const exportName = () => `crossterm-profiles-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.json`;

function ExportProfiles() {
  const profiles = useStore((s) => s.profiles);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(getState().profiles.map((p) => p.id)));
  const [result, setResult] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const ids = profiles.filter((p) => picked.has(p.id)).map((p) => p.id);
  const all = ids.length === profiles.length;
  const toggle = (id: string) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const keys = profiles.filter((p) => picked.has(p.id) && p.kind === 'ssh' && p.ssh.identityFile).length;

  const save = async () => {
    setErr(null);
    try {
      if (IS_ANDROID) {
        const r = await backend.profilesExport(ids);
        setResult(r.path ? `Saved ${r.count} profile(s) to ${r.path}` : 'No Download folder here: use Copy instead.');
        return;
      }
      const dest = await saveDialog({ defaultPath: exportName(), filters: [{ name: 'CrossTerm profiles', extensions: ['json'] }] });
      if (!dest) return;
      const r = await backend.profilesExport(ids, dest.endsWith('.json') ? dest : `${dest}.json`);
      setResult(`Saved ${r.count} profile(s) to ${r.path}`);
    } catch (e) {
      setErr(errText(e));
    }
  };
  const copy = async () => {
    setErr(null);
    try {
      const r = await backend.profilesExport(ids, undefined);
      await navigator.clipboard.writeText(r.text);
      setResult(`Copied ${r.count} profile(s) to the clipboard`);
    } catch (e) {
      setErr(errText(e));
    }
  };
  if (!profiles.length) return <div className="pio"><div className="note">No saved profiles to export yet.</div></div>;
  return (
    <div className="pio">
      <div className="field-note">
        No passwords are included (CrossTerm never stores them). Key files are not copied, only their paths: copy the key files over separately, then add them on the other device in the Keys tab.
      </div>
      <label className="pio-all">
        <input type="checkbox" checked={all} onChange={() => setPicked(all ? new Set() : new Set(profiles.map((p) => p.id)))} /> All profiles ({profiles.length})
      </label>
      <ul className="pio-list">
        {profiles.map((p) => (
          <li key={p.id}>
            <label>
              <input type="checkbox" checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
              <span className="name">{p.name}</span>
              <span className="muted">{p.kind === 'ssh' ? `${p.ssh.user ? p.ssh.user + '@' : ''}${p.ssh.host}` : p.kind === 'serial' ? p.serial.port : 'local shell'}</span>
            </label>
          </li>
        ))}
      </ul>
      {keys > 0 && <div className="field-note">{keys} of these use a key file; copy the keys separately.</div>}
      <div className="pio-actions">
        <button className="btn primary" disabled={!ids.length} onClick={save}>{IS_ANDROID ? 'Save to Download' : 'Save to file…'}</button>
        <button className="btn" disabled={!ids.length} onClick={copy}>Copy to clipboard</button>
      </div>
      {result && <div className="note ok">{result}</div>}
      {err && <div className="note bad">{err}</div>}
    </div>
  );
}

function ImportProfiles({ onKeysChanged }: { onKeysChanged: () => void }) {
  const [text, setText] = useState('');
  const [from, setFrom] = useState('');
  const [mode, setMode] = useState<ImportMode>('skip');
  const [report, setReport] = useState<ProfileImportReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    setDone(false);
    if (!text.trim()) return setReport(null);
    backend.profilesImport(text, mode, true).then((r) => { setReport(r); setErr(null); }).catch((e) => { setReport(null); setErr(errText(e)); });
  }, [text, mode]);

  // The system file picker works on desktop and Android alike; the page reads the file.
  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > 8 * 1024 * 1024) return setErr('That file is too large for a profile list.');
    f.text().then((t) => { setText(t); setFrom(f.name); }).catch((x) => setErr(errText(x)));
  };
  const run = async () => {
    try {
      const r = await backend.profilesImport(text, mode, false);
      setReport(r);
      setDone(true);
      await reloadProfiles();
      onKeysChanged();
      notify(`Imported ${r.added.length + r.replaced.length} profile(s)`, 'info');
    } catch (e) {
      setErr(errText(e));
    }
  };
  const n = report ? report.added.length + report.replaced.length : 0;
  return (
    <div className="pio">
      <div className="pio-actions">
        <label className="btn primary file-btn">
          Choose file…
          <input type="file" onChange={pick} />
        </label>
        {!IS_ANDROID && (
          <button className="btn" onClick={() => navigator.clipboard.readText().then((t) => { setText(t); setFrom('clipboard'); }).catch(() => setErr('Could not read the clipboard; paste below instead.'))}>Paste from clipboard</button>
        )}
      </div>
      <textarea className="pio-text" spellCheck={false} placeholder={IS_ANDROID ? "…or long-press here and Paste an export" : "…or paste an export here"} value={text} onChange={(e) => { setText(e.target.value); setFrom('pasted text'); }} />
      <fieldset className="pio-mode">
        <legend>Profiles you already have</legend>
        {([['skip', 'Keep mine'], ['replace', 'Replace with imported'], ['copy', 'Add as copies']] as [ImportMode, string][]).map(([m, l]) => (
          <label key={m}><input type="radio" name="pio-mode" checked={mode === m} onChange={() => setMode(m)} /> {l}</label>
        ))}
      </fieldset>
      {report && (
        <div className="pio-report">
          <div className="field-note">{report.source}{from ? ` · ${from}` : ''}</div>
          {report.added.length > 0 && <><div className="subhead">{done ? 'Added' : 'Will add'} ({report.added.length})</div><ul className="import-list">{report.added.map((a, i) => <li key={i}>{a}</li>)}</ul></>}
          {report.replaced.length > 0 && <><div className="subhead">{done ? 'Replaced' : 'Will replace'} ({report.replaced.length})</div><ul className="import-list">{report.replaced.map((a, i) => <li key={i}>{a}</li>)}</ul></>}
          {report.skipped.length > 0 && <><div className="subhead">Skipped ({report.skipped.length})</div><ul className="import-list muted">{report.skipped.map((a, i) => <li key={i}>{a}</li>)}</ul></>}
          {report.warnings.length > 0 && <><div className="subhead">Check</div><ul className="import-list warn">{report.warnings.map((a, i) => <li key={i}>{a}</li>)}</ul></>}
        </div>
      )}
      {err && <div className="note bad">{err}</div>}
      <div className="pio-actions">
        {done ? <span className="note ok">Done. The previous list is kept as profiles.json.bak.</span> : <button className="btn primary" disabled={!n} onClick={run}>Import {n}</button>}
      </div>
    </div>
  );
}

/** Keys saved profiles point at that are not on this device. Exports never
 * carry private keys, so each one is picked here from wherever the user
 * copied it (Download, a USB stick…) and stored in this device's ~/.ssh. */
function MissingKeys({ tick, onChange }: { tick: number; onChange: (missing: number) => void }) {
  const [list, setList] = useState<{ name: string; profiles: string[] }[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const refresh = () => backend.keysMissing().then((l) => { setList(l); onChange(l.length); }).catch(() => setList([]));
  useEffect(() => { refresh(); }, [tick]);
  // name: the file name profiles expect; null keeps the picked file's own name.
  const pick = (name: string | null) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > 64 * 1024) return setErr('That file is too large to be an SSH key.');
    f.text()
      .then((t) => backend.keysAdd(name ?? f.name, t))
      .then(async (r) => {
        setErr(null);
        notify(r.relinked.length ? `Saved ${r.path}; ${r.relinked.length} profile(s) now use it` : `Saved ${r.path}`, 'info');
        await reloadProfiles();
        refresh();
      })
      .catch((x) => setErr(`${name}: ${errText(x)}`));
  };
  return (
    <div className="pio-keys">
      <div className="subhead">Keys this device needs ({list.length})</div>
      <div className="field-note">Exports never include private keys. Copy each key file to this device, then choose it here; it is stored in CrossTerm's own ~/.ssh, readable only by CrossTerm. Profiles without a key use id_ed25519, id_ecdsa or id_rsa from there.</div>
      {list.length === 0 && <div className="field-note">Every key your profiles name is on this device.</div>}
      <ul className="import-list warn">
        {list.map((k) => (
          <li key={k.name} className="pio-key">
            <span><b>{k.name}</b> · {k.profiles.join(', ')}</span>
            <label className="btn tiny file-btn">Choose key file…<input type="file" onChange={pick(k.name)} /></label>
          </li>
        ))}
      </ul>
      <div className="pio-actions">
        <label className="btn tiny file-btn">Add another key file…<input type="file" onChange={pick(null)} /></label>
      </div>
      {err && <div className="note bad">{err}</div>}
    </div>
  );
}
