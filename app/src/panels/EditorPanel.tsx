import { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor/editor/editor.api';
import 'monaco-editor/basic-languages/monaco.contribution';
// editor.api ships without editor features (find, folding, inline suggestions…).
import 'monaco-editor/features/register.all';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import { backend, blankProfile } from '../backend';
import { errText, getState, notify, openSession, sessionProfile, setState, useStore, type OpenFile, type State } from '../store';
import {
  checkRemoteFile, connColour, startDir, focusTerminalFor, linkState, liveSessionFor, reconnectTarget, revealInRemote, selectFile, sessStyle, targetHost, targetLabel,
} from '../session';
import { openMenu, type MenuItem } from '../ui/ContextMenu';
import { chooseProjectFolder } from './Sidebar';
import { IS_ANDROID, numSuffix, reconnect, tabTitle } from '../term/manager';
import { save as saveDialog } from '@tauri-apps/plugin-dialog';
import { IconFile, IconFolder, IconNetwork, IconSerial, IconTerminal } from '../ui/icons';

import { allThemes, isThemeId, monacoTheme, onThemesChanged } from '../theme/themes';
import { fontStack } from '../theme/appearance';
import { playEvent } from '../sound/sounds';

(self as any).MonacoEnvironment = { getWorker: () => new EditorWorker() };

const defineThemes = () => allThemes().forEach((t) => monaco.editor.defineTheme(`ct-${t.id}`, monacoTheme(t)));
defineThemes();
// Custom themes load and change at run time; redefining re-applies the current one.
onThemesChanged(() => {
  defineThemes();
  if (editor) monaco.editor.setTheme(`ct-${editorThemeId(getState())}`);
});

/** The editor follows the app theme, or the connection's own theme for its remote files. */
function editorThemeId(s: ReturnType<typeof getState>) {
  const f = s.files.find((x) => x.key === s.activeFile);
  if (f?.remote) {
    const sess = s.sessions.find((x) => x.remote === f.remote!.target) ?? null;
    const own = sessionProfile(s, sess)?.appearance?.theme;
    if (own && isThemeId(own)) return own;
  }
  return s.theme;
}

const models = new Map<string, monaco.editor.ITextModel>();
let editor: monaco.editor.IStandaloneCodeEditor | null = null;

/**
 * The selection in the active document. `mark` follows that range through
 * later edits, so a proposed replacement lands on the code that was asked about.
 */
export function getEditorSelection(): { path: string; text: string; key: string; mark: string } | null {
  const s = getState();
  if (!editor || !s.activeFile) return null;
  const sel = editor.getSelection();
  const model = editor.getModel();
  if (!sel || !model || sel.isEmpty()) return null;
  const [mark] = model.deltaDecorations([], [{ range: sel, options: { stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges } }]);
  return { path: displayPath(s.files.find((f) => f.key === s.activeFile)), text: model.getValueInRange(sel), key: s.activeFile, mark };
}

/**
 * Opens a review of an AI-proposed change to one document (identified by its
 * key, fixed when the question was asked). `selectionMark` replaces only the
 * selected code; otherwise `text` is the whole new file. Nothing changes until
 * the user applies it, and applying only edits the buffer: saving still goes
 * through the usual checks to the document's own device.
 */
export function proposeEdit(key: string, text: string, selectionMark?: string): string | null {
  const f = getState().files.find((x) => x.key === key);
  const model = models.get(key);
  if (!f || !model) return 'That file is no longer open.';
  let proposed = text.endsWith('\n') || !model.getValue().endsWith('\n') ? text : text + '\n';
  if (selectionMark) {
    const r = model.getDecorationRange(selectionMark);
    if (!r) return 'The selected code is gone from the file.';
    const start = model.getOffsetAt(r.getStartPosition());
    const end = model.getOffsetAt(r.getEndPosition());
    const all = model.getValue();
    proposed = all.slice(0, start) + text + all.slice(end);
  }
  if (proposed === model.getValue()) return 'The proposed text is the same as the file.';
  setState({ review: { key, proposed, source: selectionMark ? 'selection' : 'file' }, activeFile: key });
  return null;
}

/** Side-by-side review of a proposed change: current buffer on the left, proposal on the right. */
function Review() {
  const review = useStore((s) => s.review);
  const f = useStore((s) => (s.review ? s.files.find((x) => x.key === s.review!.key) : undefined));
  const colour = useStore((st) => (f?.remote ? connColour(st, f.remote.target) : ''));
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const model = review && models.get(review.key);
    if (!review || !model || !host.current) return;
    const original = monaco.editor.createModel(model.getValue(), model.getLanguageId());
    const modified = monaco.editor.createModel(review.proposed, model.getLanguageId());
    const diff = monaco.editor.createDiffEditor(host.current, {
      readOnly: true,
      originalEditable: false,
      automaticLayout: true,
      renderSideBySide: (host.current.clientWidth || 0) > 700,
      minimap: { enabled: false },
      fontFamily: fontStack(getState().appearance.type.editorFont),
      fontSize: getState().appearance.type.editorSize,
    });
    diff.setModel({ original, modified });
    return () => {
      diff.dispose();
      original.dispose();
      modified.dispose();
    };
  }, [review]);
  if (!review || !f) return null;
  const close = () => setState({ review: null });
  const apply = () => {
    const model = models.get(review.key);
    if (!model) return close();
    // One undoable edit; Ctrl+Z restores the previous text.
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: review.proposed }], () => null);
    close();
    notify(`Applied to ${displayPath(f)} in the editor. Not saved yet: Ctrl+S saves${f.remote ? ` to ${f.remote.label} (${f.remote.host})` : ''}.`, 'info');
  };
  return (
    <div className="review">
      <div className={`review-head ${f.remote ? 'sess-mark' : ''}`} style={sessStyle(colour)}>
        <span>AI-proposed change to {review.source === 'selection' ? 'the selected code in ' : ''}</span>
        {f.remote ? <span className="sess-label">{f.remote.label}</span> : <span className="chip accent">{IS_ANDROID ? 'This device' : 'This computer'}</span>}
        <b>{f.path}</b>
        {f.remote && <span className="muted">{f.remote.host}</span>}
        <span className="spacer" />
        <button className="btn tiny primary" onClick={apply}>Apply to editor (not saved)</button>
        <button className="btn tiny" onClick={close}>Discard</button>
      </div>
      <div className="review-diff" ref={host} />
    </div>
  );
}

export function displayPath(f?: OpenFile | null) {
  if (!f) return '';
  return f.remote ? `${f.remote.label}:${f.path}` : f.path;
}

export function getActiveFileText(): { path: string; text: string; dirty: boolean; remote: boolean } | null {
  const s = getState();
  const f = s.files.find((x) => x.key === s.activeFile);
  const model = f && models.get(f.key);
  return f && model ? { path: displayPath(f), text: model.getValue(), dirty: f.dirty, remote: !!f.remote } : null;
}

function languageFor(path: string) {
  const ext = '.' + path.split('.').pop()!.toLowerCase();
  const base = path.split('/').pop()!;
  const hit = monaco.languages.getLanguages().find((l) => l.extensions?.includes(ext) || l.filenames?.includes(base));
  if (base === 'CMakeLists.txt') return 'plaintext';
  return hit?.id ?? 'plaintext';
}

function addModel(file: OpenFile, content: string, uri: monaco.Uri) {
  const model = monaco.editor.createModel(content, languageFor(file.path), uri);
  model.onDidChangeContent(() => {
    setState((st) => ({ files: st.files.map((f) => (f.key === file.key && !f.dirty ? { ...f, dirty: true } : f)) }));
  });
  models.set(file.key, model);
  setState((st) => ({ files: [...st.files, file], activeFile: file.key }));
}

/**
 * One open per document at a time: a double-click (or a click during a slow
 * read) joins the read already under way instead of adding the file twice.
 */
const opening = new Map<string, Promise<void>>();
function once(key: string, fn: () => Promise<void>) {
  const busy = opening.get(key);
  if (busy) return busy;
  const p = fn().finally(() => opening.delete(key));
  opening.set(key, p);
  return p;
}

export function openFile(path: string) {
  if (getState().files.some((f) => f.key === path)) {
    setState({ activeFile: path });
    return Promise.resolve();
  }
  return once(path, () => openLocal(path));
}

async function openLocal(path: string) {
  const { content, mtimeMs, readOnly } = await backend.readFile(path);
  addModel({ key: path, path, mtimeMs, readOnly, dirty: false }, content, monaco.Uri.parse(`ct-local:///${encodeURI(path)}`));
}

/**
 * Opens a file from a connection. The document remembers that connection
 * (target), the session it came from and the machine that answered; the same
 * path on two devices is two separate documents.
 */
export function openRemoteFile(target: string, _label: string, path: string, sid?: string | null) {
  const key = `${target}::${path}`;
  if (getState().files.some((f) => f.key === key)) {
    selectFile(key);
    return Promise.resolve();
  }
  return once(key, () => openRemote(target, key, path, sid ?? undefined));
}

/** `sid`: the session whose browser opened it; saves go through that session. */
async function openRemote(target: string, key: string, path: string, sid?: string) {
  const { content, mtimeMs, readOnly, identity } = await backend.remoteRead(target, path);
  const st = getState();
  const label = targetLabel(st, target);
  const host = target.replace(/[^A-Za-z0-9-]/g, '-');
  const remote = {
    target,
    label,
    profileId: target.startsWith('alias:') ? undefined : target,
    sid: liveSessionFor(st, target, sid)?.sid,
    host: targetHost(st, target),
    identity,
  };
  addModel({ key, path, remote, mtimeMs, readOnly, dirty: false }, content, monaco.Uri.parse(`ct-remote://${host}${encodeURI(path)}`));
  if (readOnly) notify(`${label}:${path} is read-only for this login; it opened in view mode.`, 'info');
}

// Renames and deletes in the remote browser move a document's key; its model follows.
window.addEventListener('ct-file-moved', (e) => {
  const { from, to } = (e as CustomEvent<{ from: string; to: string }>).detail;
  const m = models.get(from);
  if (m && !models.has(to)) {
    models.delete(from);
    models.set(to, m);
  }
});

const patchFile = (key: string, p: Partial<OpenFile>) => setState((st) => ({ files: st.files.map((x) => (x.key === key ? { ...x, ...p } : x)) }));

/** Discards the buffer and loads the device's copy again (the caller confirms first when there are edits). */
export async function reloadFile(key: string) {
  const f = getState().files.find((x) => x.key === key);
  const model = f && models.get(key);
  if (!f || !model) return;
  try {
    const d = f.remote ? await backend.remoteRead(f.remote.target, f.path) : await backend.readFile(f.path);
    if (f.remote && f.remote.identity && d.identity && d.identity !== f.remote.identity) {
      patchFile(key, { wrongDevice: d.identity, prompt: undefined });
      notify(`${f.remote.label} now answers as a different device (${shortId(d.identity)}). Nothing was loaded.`);
      return;
    }
    model.setValue(d.content);
    patchFile(key, { mtimeMs: d.mtimeMs, readOnly: d.readOnly, dirty: false, changedOnDevice: false, wrongDevice: undefined, prompt: undefined });
    notify(`Reloaded ${displayPath(f)}`, 'info');
  } catch (e) {
    notify(`Could not reload ${displayPath(f)}: ${errText(e)}`);
  }
}

/** Short form of a device identity for messages: host and MAC. */
export function shortId(id: string) {
  const [h, , mac] = id.split('|');
  return [h, mac].filter(Boolean).join(' · ') || id;
}

/** The session a remote document was opened through, if it still exists. */
export function originSession(st: State, f: OpenFile) {
  return f.remote?.sid ? (st.sessions.find((x) => x.sid === f.remote!.sid) ?? null) : null;
}

/**
 * Whether saving can go through the document's own session. A document is
 * bound to the session it came from: if that session is closed, another
 * session of the same connection is only used after the user chooses it.
 */
function sessionBlock(st: State, f: OpenFile): 'ok' | 'other-live' | 'none-live' {
  if (!f.remote) return 'ok';
  const live = linkState(st, f.remote.target) === 'connected';
  if (!f.remote.sid) return live ? 'ok' : 'none-live';
  if (originSession(st, f)?.state === 'connected') return 'ok';
  return live ? 'other-live' : 'none-live';
}

/** Name of the document's session as shown on its tab: demos #2 (the connection and number). */
export function originName(st: State, f: OpenFile) {
  const o = originSession(st, f);
  return o ? `${f.remote!.label}${numSuffix(o)}` : (f.remote?.label ?? '');
}

/**
 * Binds a document to another open session of the same connection (the user
 * chose it). The next save still checks that the same device answers.
 */
export function rebindDocument(key: string, sid: string) {
  setState((st) => ({ files: st.files.map((x) => (x.key === key && x.remote ? { ...x, remote: { ...x.remote, sid } } : x)) }));
}

/** Writes the editor's text to a file on this computer chosen in a Save dialog. */
export async function saveLocalCopy(key: string) {
  const f = getState().files.find((x) => x.key === key);
  const model = f && models.get(key);
  if (!f || !model) return;
  const name = f.path.split('/').pop() ?? 'copy';
  const dir = await startDir();
  const picked = await saveDialog({ title: `Save a local copy of ${name}`, defaultPath: dir ? `${dir.replace(/[\\/]$/, '')}/${name}` : name });
  if (!picked) return;
  try {
    await backend.saveCopy(picked, model.getValue());
    notify(`Saved a local copy: ${picked}. The document is still bound to ${f.remote?.label ?? 'its file'}.`, 'info');
  } catch (e) {
    notify(`Could not save the copy: ${errText(e)}`);
  }
}

export function copyText(text: string, what: string) {
  navigator.clipboard.writeText(text).then(() => notify(`Copied ${what}`, 'info')).catch(() => notify('Could not copy to the clipboard.'));
}

let pendingClose: string | null = null;
export function closeFile(key: string) {
  const f = getState().files.find((x) => x.key === key);
  if (f?.dirty && pendingClose !== key) {
    pendingClose = key;
    notify(`${displayPath(f)} has unsaved changes. Save with Ctrl+S, or close the tab again to discard them.`, 'info');
    return;
  }
  pendingClose = null;
  const m = models.get(key);
  if (m) backend.copilotClosed(m.uri.toString()).catch(() => {});
  m?.dispose();
  models.delete(key);
  setState((st) => {
    const files = st.files.filter((x) => x.key !== key);
    return { files, activeFile: st.activeFile === key ? (files.at(-1)?.key ?? null) : st.activeFile };
  });
}

const saveActive = () => {
  const k = getState().activeFile;
  if (k) void saveFile(k);
};

/**
 * Saves a document to where it came from. A remote document always goes to its
 * own connection (never the selected terminal), only if the same machine
 * answers, and only over a newer copy when `force` says so.
 */
export async function saveFile(key: string, force = false) {
  const f = getState().files.find((x) => x.key === key);
  const model = f && models.get(f.key);
  if (!f || !model) return;
  if (f.readOnly) {
    notify(`${displayPath(f)} is read-only.`);
    return;
  }
  if (f.wrongDevice) {
    notify(`Not saved: a different device answers for ${f.remote?.label}. Your changes are kept in the editor.`);
    return;
  }
  const block = sessionBlock(getState(), f);
  if (block === 'other-live') {
    patchFile(f.key, { prompt: undefined });
    notify(`Not saved: ${f.path.split('/').pop()} was opened through ${originName(getState(), f)}, which is not connected. Reconnect it, or choose another session of ${f.remote!.label} in the bar above the editor.`);
    return;
  }
  if (block === 'none-live') {
    notify(`Not saved: ${f.remote!.label} is disconnected. Your changes are kept; reconnect and save again, or save a local copy.`);
    return;
  }
  try {
    const { mtimeMs } = f.remote
      ? await backend.remoteWrite(f.remote.target, f.path, model.getValue(), f.mtimeMs, f.remote.identity, force)
      : await backend.writeFile(f.path, model.getValue(), f.mtimeMs);
    patchFile(f.key, { mtimeMs, dirty: false, changedOnDevice: false, prompt: undefined });
    notify(`Saved ${displayPath(f)}${f.remote ? ` on ${f.remote.label} (${f.remote.host})` : ''}`, 'info');
    playEvent('save');
  } catch (e) {
    const msg = errText(e);
    if (msg.startsWith('CONFLICT: ')) {
      patchFile(f.key, { changedOnDevice: true, prompt: 'conflict' });
      notify(`Not saved: ${msg.slice(10)}. Choose what to do in the bar above the editor.`);
    } else if (msg.startsWith('WRONG_DEVICE: ')) {
      const id = await backend.remoteStat(f.remote!.target, '').then((r) => r.identity).catch(() => 'unknown');
      patchFile(f.key, { wrongDevice: id });
      notify(`Not saved: ${msg.slice(14)}.`);
    } else notify(`Not saved: ${msg}`);
  }
}

// ---------- inline AI completion ----------

// Never send likely-secret files to a completion provider.
const SENSITIVE = /(^|\/)(\.env(\..*)?|id_[a-z0-9_]+|.*\.(pem|key|p12|pfx|kdbx)|credentials(\.json)?|\.netrc|shadow|known_hosts|authorized_keys)$/i;

let completionState: 'idle' | 'asking' | 'error' | 'setup' = 'idle';
let completionError = '';
const completionSubs = new Set<() => void>();
function setCompletion(st: typeof completionState, err = '') {
  completionState = st;
  completionError = err;
  completionSubs.forEach((f) => f());
}

// When Copilot's engine is missing, typing doesn't retry it on every key;
// AI accounts (where it is installed) or Alt+\ clear this.
let copilotMissing = false;
window.addEventListener('ct-ai-accounts-changed', () => {
  copilotMissing = false;
  if (completionState === 'setup') setCompletion('idle');
});

// GitHub Copilot through its language server (the engine VS Code uses).
async function copilotItems(model: monaco.editor.ITextModel, position: monaco.Position, explicit: boolean, token: monaco.CancellationToken) {
  // Short pause so a burst of keystrokes makes one request.
  if (copilotMissing && !explicit) return { items: [] };
  await new Promise((r) => setTimeout(r, explicit ? 0 : 250));
  if (token.isCancellationRequested) return { items: [] };
  const opts = model.getOptions();
  setCompletion('asking');
  try {
    const r = await backend.copilotComplete({
      uri: model.uri.toString(),
      languageId: model.getLanguageId(),
      text: model.getValue(),
      line: position.lineNumber - 1,
      character: position.column - 1,
      tabSize: opts.tabSize,
      insertSpaces: opts.insertSpaces,
      explicit,
    });
    copilotMissing = false;
    setCompletion('idle');
    if (token.isCancellationRequested) return { items: [] };
    return {
      items: (r.items ?? []).map((it) => {
        const text = typeof it.insertText === 'string' ? it.insertText : it.insertText.value;
        const range = it.range
          ? new monaco.Range(it.range.start.line + 1, it.range.start.character + 1, it.range.end.line + 1, it.range.end.character + 1)
          : undefined;
        return {
          insertText: text.replace(/\r\n/g, '\n'),
          range,
          command: it.command ? { id: 'ct.copilotAccepted', title: 'Copilot', arguments: [it.command] } : undefined,
        };
      }),
      suppressSuggestions: true,
    };
  } catch (e) {
    const msg = errText(e);
    copilotMissing = /not installed/i.test(msg);
    setCompletion(copilotMissing ? 'setup' : 'error', msg);
    return { items: [] };
  }
}

monaco.editor.registerCommand('ct.copilotAccepted', (_accessor, command: unknown) => {
  backend.copilotAccepted(command).catch(() => {});
});

monaco.languages.registerInlineCompletionsProvider('*', {
  async provideInlineCompletions(model, position, context, token) {
    const s = getState();
    const cfg = s.settings?.completion;
    const f = s.files.find((x) => models.get(x.key) === model);
    if (!cfg || cfg.provider === 'off' || !f || SENSITIVE.test(f.path)) return { items: [] };
    const explicit = context.triggerKind === monaco.languages.InlineCompletionTriggerKind.Explicit;
    // CLI providers are slow: only on request (Alt+\). HTTP endpoints can be automatic.
    // CLI providers are slow: only on request. Copilot and HTTP endpoints can be automatic.
    if (!explicit && (!['openai', 'copilot'].includes(cfg.provider) || !cfg.auto)) return { items: [] };
    if (cfg.provider === 'copilot') return copilotItems(model, position, explicit, token);
    if (!explicit) {
      await new Promise((r) => setTimeout(r, 650));
      if (token.isCancellationRequested) return { items: [] };
    }
    const full = model.getValue();
    const offset = model.getOffsetAt(position);
    setCompletion('asking');
    try {
      const text = await backend.aiComplete(full.slice(0, offset), full.slice(offset), model.getLanguageId(), displayPath(f));
      setCompletion('idle');
      if (token.isCancellationRequested || !text.trim()) return { items: [] };
      // Models often repeat the partial word before the cursor: let the
      // suggestion replace it instead of doubling it ("re" + "return …").
      const word = model.getWordUntilPosition(position);
      const start = word.word && text.startsWith(word.word) ? word.startColumn : position.column;
      return {
        items: [{ insertText: text, range: new monaco.Range(position.lineNumber, start, position.lineNumber, position.column) }],
        suppressSuggestions: true,
      };
    } catch (e) {
      setCompletion('error', errText(e));
      return { items: [] };
    }
  },
  disposeInlineCompletions() {},
} as monaco.languages.InlineCompletionsProvider);

function CompletionStatus() {
  const settings = useStore((s) => s.settings);
  const [, force] = useState(0);
  useEffect(() => {
    const f = () => force((n) => n + 1);
    completionSubs.add(f);
    return () => {
      completionSubs.delete(f);
    };
  }, []);
  const c = settings?.completion;
  if (!c || c.provider === 'off')
    return <a onClick={() => setState({ dialog: { kind: 'settings' } })}>Inline completion off · Settings</a>;
  const name =
    c.provider === 'openai'
      ? `${c.model || 'model?'} @ ${c.baseUrl.replace(/^https?:\/\//, '').split('/')[0]}`
      : c.provider === 'claude' ? 'Claude Code' : c.provider === 'copilot' ? 'GitHub Copilot' : 'Codex';
  if (c.provider === 'copilot' && completionState === 'setup')
    return (
      <span title={completionError}>
        GitHub Copilot isn’t set up: its completion engine is not installed · <a onClick={() => setState({ dialog: { kind: 'ai' } })}>Set up…</a>
      </span>
    );
  return (
    <span title={completionError}>
      {completionState === 'asking' ? 'Thinking… ' : completionState === 'error' ? `Completion failed: ${completionError.slice(0, 80)} · ` : ''}
      {name} · {(c.provider === 'openai' || c.provider === 'copilot') && c.auto ? 'as you type' : <><span className="key">Alt</span>+<span className="key">{'\\'}</span> to ask</>}
    </span>
  );
}

function Launcher() {
  const info = useStore((s) => s.info);
  const profiles = useStore((s) => s.profiles);
  return (
    <div className="launcher">
      <div className="launcher-inner">
        <h1>
          Ready on <span>{info?.hostname ?? 'this workstation'}</span>
        </h1>
        <p>Open a session or a file to start. Nothing connects or runs until you choose it.</p>
        <div className="quick">
          <button onClick={() => openSession('local', '')}>
            <IconTerminal />
            <div><strong>Local shell</strong><span>Open a terminal on this workstation</span></div>
          </button>
          <button onClick={() => setState({ dialog: { kind: 'profile', profile: blankProfile('ssh') } })}>
            <IconNetwork />
            <div><strong>SSH connection</strong><span>System OpenSSH: your keys, agent and known_hosts</span></div>
          </button>
          <button onClick={() => setState({ dialog: { kind: 'profile', profile: blankProfile('serial') } })}>
            <IconSerial />
            <div><strong>Serial console</strong><span>USB / RS-232 adapters, text or hex</span></div>
          </button>
          <button onClick={chooseProjectFolder}>
            <IconFolder />
            <div><strong>Open folder</strong><span>Browse and edit {info?.projectName ?? 'a project'}</span></div>
          </button>
          {profiles.length === 0 && (
            <button onClick={() => setState({ dialog: { kind: 'import' } })}>
              <IconFile />
              <div><strong>Import profiles</strong><span>Bring connections over from CrossTerm 0.x</span></div>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

let remoteDocKey: monaco.editor.IContextKey<boolean> | null = null;

/** Actions on a document; the tab menu and the editor's right-click menu share them. */
function docActions(): { label: string; run: (f: OpenFile) => void; remoteOnly?: boolean; enabled?: (f: OpenFile) => boolean }[] {
  const live = (f: OpenFile) => !!f.remote && linkState(getState(), f.remote.target) === 'connected';
  return [
    { label: 'Focus Associated SSH Terminal', run: (f) => f.remote && focusTerminalFor(f.remote.target, f.remote.sid), remoteOnly: true, enabled: (f) => originSession(getState(), f)?.state === 'connected' || (!f.remote?.sid && live(f)) },
    { label: 'Reveal in Remote Filesystem', run: (f) => revealInRemote(f), remoteOnly: true, enabled: live },
    { label: 'Copy Remote Path', run: (f) => copyText(f.path, 'the remote path'), remoteOnly: true },
    { label: 'Copy Host and Remote Path', run: (f) => f.remote && copyText(`${f.remote.host}:${f.path}`, 'host and path'), remoteOnly: true },
    {
      label: 'Reconnect Associated Session',
      run: (f) => {
        const o = originSession(getState(), f);
        if (o) reconnect(o.sid);
        else if (f.remote) reconnectTarget(f.remote.target);
      },
      remoteOnly: true,
      enabled: (f) => {
        const o = originSession(getState(), f);
        return o ? o.state !== 'connected' && o.state !== 'connecting' : !!f.remote && linkState(getState(), f.remote.target) === 'disconnected';
      },
    },
    { label: 'Save a Local Copy…', run: (f) => void saveLocalCopy(f.key), remoteOnly: true },
    { label: 'Reload File from Remote Host', run: (f) => (f.dirty ? patchFile(f.key, { prompt: 'reload' }) : void reloadFile(f.key)), remoteOnly: true, enabled: live },
  ];
}

function useLink(f: OpenFile) {
  return useStore((st) => (f.remote ? linkState(st, f.remote.target) : 'connected'));
}

function DocTab({ f, active }: { f: OpenFile; active: boolean }) {
  const colour = useStore((st) => (f.remote ? connColour(st, f.remote.target) : ''));
  const via = useStore((st) => (f.remote ? originName(st, f) : ''));
  const viaFull = useStore((st) => {
    const o = originSession(st, f);
    return o ? tabTitle(o) : '';
  });
  const link = useLink(f);
  const off = !!f.remote && link !== 'connected';
  const states = [f.dirty && 'unsaved changes', off && 'disconnected', f.changedOnDevice && 'changed on the device', f.wrongDevice && 'a different device answers'].filter(Boolean);
  const title = f.remote
    ? `${viaFull ? `Opened through ${viaFull}` : f.remote.label} · ${f.remote.host}\n${f.path}${states.length ? `\n${states.join(', ')}` : ''}`
    : `This computer\n${f.path}${f.dirty ? '\nunsaved changes' : ''}`;
  const menu = (e: React.MouseEvent) =>
    openMenu(e, [
      { header: f.remote ? `${f.remote.label} · ${f.path.split('/').pop()}` : f.path.split('/').pop() ?? '' },
      ...docActions()
        .filter((a) => !a.remoteOnly || f.remote)
        .map((a) => ({ label: a.label, onClick: () => a.run(f), disabled: a.enabled ? !a.enabled(f) : false })),
      ...(f.remote ? (['sep'] as MenuItem[]) : []),
      { label: 'Save', onClick: () => void saveFile(f.key), disabled: !f.dirty || f.readOnly },
      { label: 'Close', onClick: () => closeFile(f.key) },
    ]);
  return (
    <div
      className={`tab doc-tab ${active ? 'active' : ''} ${f.remote ? 'remote sess-mark' : ''} ${off ? 'offline' : ''}`}
      style={sessStyle(colour)}
      onClick={() => {
        selectFile(f.key);
        // Typing goes to the document, not to a terminal that following brought up.
        requestAnimationFrame(() => requestAnimationFrame(() => editor?.focus()));
      }}
      onContextMenu={menu}
      title={title}
    >
      {f.remote && <span className="sess-label">{via}</span>}
      <span>{f.path.split('/').pop()}</span>
      {f.wrongDevice ? <span className="chip bad">OTHER DEVICE</span> : f.changedOnDevice ? <span className="chip warn">CHANGED</span> : null}
      {off && <span className="chip" title={`${f.remote!.label} is disconnected; edits are kept`}>OFFLINE</span>}
      {f.dirty && <span className="dirty" aria-label="unsaved">●</span>}
      <span className="close" onClick={(e) => { e.stopPropagation(); closeFile(f.key); }}>✕</span>
    </div>
  );
}

function Crumbs({ f }: { f: OpenFile }) {
  const colour = useStore((st) => (f.remote ? connColour(st, f.remote.target) : ''));
  const via = useStore((st) => (f.remote ? originName(st, f) : ''));
  return (
    <div className={`crumbs ${f.remote ? 'sess-mark' : ''}`} style={sessStyle(colour)} title={f.remote ? `${f.remote.host}:${f.path}` : f.path}>
      <IconFile width={13} height={13} />
      {f.remote ? (
        <span className="sess-chip" title="Saving goes through this session only"><b>SSH: {via}</b> {f.remote.host}</span>
      ) : (
        <span className="chip accent">{IS_ANDROID ? 'This device' : 'This computer'}</span>
      )}
      <span className="path">{f.path.split('/').filter(Boolean).join('  /  ')}</span>
      {f.readOnly && <span className="chip">READ-ONLY</span>}
    </div>
  );
}

/** The document's state and the choices it needs: disconnected, changed on the device, another device, reload over edits. */
function DocBar({ f }: { f: OpenFile }) {
  const link = useLink(f);
  const block = useStore((st) => sessionBlock(st, f));
  const own = useStore((st) => {
    const o = originSession(st, f);
    return o ? `${o.sid}\t${tabTitle(o)}\t${o.state}` : '';
  });
  const others = useStore((st) =>
    f.remote ? st.sessions.filter((x) => x.remote === f.remote!.target && x.state === 'connected' && x.sid !== f.remote!.sid).map((x) => `${x.sid}\t${tabTitle(x)}`).join('\n') : '',
  );
  if (!f.remote) return null;
  const r = f.remote;
  if (block === 'other-live' && !f.wrongDevice && !f.prompt) {
    const [osid, oname] = own ? own.split('\t') : ['', ''];
    const alt = others ? others.split('\n').map((l) => l.split('\t') as [string, string]) : [];
    return (
      <div className="doc-bar warn" role="status">
        <span>
          Opened through <b>{oname || `a ${r.label} session that is now closed`}</b>{oname ? ', which is not connected' : ''}. Saving waits until you reconnect it or choose another session of {r.label}
          {' '}(the same device is checked before writing).{f.dirty ? ' Your changes are kept here.' : ''}
        </span>
        <span className="spacer" />
        {osid && <button className="btn tiny primary" onClick={() => reconnect(osid)}>Reconnect {oname}</button>}
        {alt.slice(0, 3).map(([sid, name]) => (
          <button key={sid} className="btn tiny" title={`Bind this document to ${name} and save through it`} onClick={() => { rebindDocument(f.key, sid); if (f.dirty) void saveFile(f.key); }}>
            {f.dirty ? `Save through ${name}` : `Use ${name}`}
          </button>
        ))}
        <button className="btn tiny" onClick={() => void saveLocalCopy(f.key)}>Save a local copy…</button>
      </div>
    );
  }
  const dismiss = () => patchFile(f.key, { prompt: undefined });
  if (f.wrongDevice)
    return (
      <div className="doc-bar bad" role="alert">
        <span>
          <b>{r.label}</b> now answers as a different device ({shortId(f.wrongDevice)}; this file came from {shortId(r.identity ?? '')}).
          Saving is blocked so nothing lands on the wrong machine. Your edits are kept here.
        </span>
        <span className="spacer" />
        <button className="btn tiny" onClick={() => copyText(models.get(f.key)?.getValue() ?? '', 'your version')}>Copy my version</button>
        <button className="btn tiny" onClick={() => void checkRemoteFile(f.key, true).then(() => getState().files.find((x) => x.key === f.key)?.wrongDevice || notify('The original device answers again.', 'info'))}>Check again</button>
      </div>
    );
  if (f.prompt === 'reload')
    return (
      <div className="doc-bar warn">
        <span>Discard your unsaved changes and load {f.path.split('/').pop()} again from <b>{r.label}</b>?</span>
        <span className="spacer" />
        <button className="btn tiny danger" onClick={() => void reloadFile(f.key)}>Discard and reload</button>
        <button className="btn tiny" onClick={dismiss}>Cancel</button>
      </div>
    );
  if (f.prompt === 'conflict')
    return (
      <div className="doc-bar warn" role="alert">
        <span>The copy on <b>{r.label}</b> ({r.host}) changed since you opened it. Not saved.</span>
        <span className="spacer" />
        <button className="btn tiny danger" onClick={() => void saveFile(f.key, true)}>Overwrite on {r.label}</button>
        <button className="btn tiny" onClick={() => void reloadFile(f.key)}>Load theirs (discard mine)</button>
        <button className="btn tiny" onClick={dismiss}>Decide later</button>
      </div>
    );
  if (link !== 'connected')
    return (
      <div className="doc-bar">
        <span className="dot off" />
        <span><b>{r.label}</b> is {link === 'connecting' ? 'connecting…' : 'disconnected'}.{f.dirty ? ' Your unsaved changes are kept here.' : ''} Saving waits for the connection.</span>
        <span className="spacer" />
        {link === 'disconnected' && <button className="btn tiny primary" onClick={() => { const o = originSession(getState(), f); if (o) reconnect(o.sid); else reconnectTarget(r.target); }}>Reconnect {r.label}</button>}
        <button className="btn tiny" onClick={() => void saveLocalCopy(f.key)}>Save a local copy…</button>
      </div>
    );
  if (f.changedOnDevice)
    return (
      <div className="doc-bar warn">
        <span>{f.path.split('/').pop()} changed on <b>{r.label}</b> after you opened it.</span>
        <span className="spacer" />
        <button className="btn tiny" onClick={() => (f.dirty ? patchFile(f.key, { prompt: 'reload' }) : void reloadFile(f.key))}>Reload</button>
        <button className="btn tiny" onClick={() => patchFile(f.key, { changedOnDevice: false })} title="Saving will still ask before overwriting">Keep mine</button>
      </div>
    );
  return null;
}

export function EditorPanel() {
  const files = useStore((s) => s.files);
  const activeFile = useStore((s) => s.activeFile);
  const theme = useStore(editorThemeId);
  const appTheme = useStore((s) => s.theme);
  const font = useStore((s) => s.appearance.type.editorFont);
  const size = useStore((s) => s.appearance.type.editorSize);
  const host = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const reviewing = useStore((s) => !!s.review);

  useEffect(() => {
    if (!host.current) return;
    editor = monaco.editor.create(host.current, {
      model: null,
      theme: `ct-${editorThemeId(getState())}`,
      fontFamily: fontStack(getState().appearance.type.editorFont),
      fontSize: getState().appearance.type.editorSize,
      lineHeight: Math.round(getState().appearance.type.editorSize * 1.57),
      minimap: { enabled: false },
      automaticLayout: true,
      scrollBeyondLastLine: false,
      renderLineHighlight: 'all',
      smoothScrolling: true,
      padding: { top: 8 },
      inlineSuggest: { enabled: true, suppressSuggestions: true },
      // Word-list popups would steal Tab from the AI ghost text; language suggestions stay.
      wordBasedSuggestions: 'off',
      fontLigatures: false,
    });
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveActive());
    editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.Backslash, () => editor?.trigger('keyboard', 'editor.action.inlineSuggest.trigger', {}));
    // The same actions as the tab menu, in the editor's own right-click menu.
    const act = (id: string, label: string, order: number, run: (f: OpenFile) => void, remoteOnly = true) =>
      editor!.addAction({
        id,
        label,
        contextMenuGroupId: '9_crossterm',
        contextMenuOrder: order,
        precondition: remoteOnly ? 'ctRemoteDoc' : undefined,
        run: () => {
          const st = getState();
          const f = st.files.find((x) => x.key === st.activeFile);
          if (f) run(f);
        },
      });
    remoteDocKey = editor.createContextKey('ctRemoteDoc', false);
    for (const [i, a] of docActions().entries()) act(`ct.doc.${i}`, a.label, i, a.run, a.remoteOnly);
    editor.onDidChangeCursorPosition((e) => setState({ cursor: { line: e.position.lineNumber, col: e.position.column } }));
    setReady(true);
    return () => editor?.dispose();
  }, []);

  const active = files.find((f) => f.key === activeFile);
  useEffect(() => {
    if (!editor) return;
    remoteDocKey?.set(!!active?.remote);
    const model = activeFile ? models.get(activeFile) ?? null : null;
    editor.setModel(model);
    editor.updateOptions({ readOnly: !!active?.readOnly });
    setState({ language: model?.getLanguageId() ?? null });
  }, [activeFile, ready, active?.readOnly]);

  useEffect(() => monaco.editor.setTheme(`ct-${theme}`), [theme]);
  useEffect(() => {
    editor?.updateOptions({ fontFamily: fontStack(font), fontSize: size, lineHeight: Math.round(size * 1.57) });
    monaco.editor.remeasureFonts();
  }, [font, size]);

  return (
    <div className={`panel ${theme !== appTheme ? `theme-${theme}` : ''}`} style={{ flex: 1 }}>
      {files.length > 0 && (
        <div className="tabs">
          {files.map((f) => <DocTab key={f.key} f={f} active={f.key === activeFile} />)}
        </div>
      )}
      {active && <Crumbs f={active} />}
      {active && <DocBar f={active} />}
      <Review />
      <div className="editor-host" ref={host} style={{ display: active && !reviewing ? 'block' : 'none' }} />
      {!active && <div style={{ flex: 1, minHeight: 0 }}><Launcher /></div>}
      {active && (
        <div className="hintbar">
          <span style={{ color: 'var(--accent-2)' }}>✦ INLINE AI</span>
          <span className="key">Tab</span> accept <span className="key">Esc</span> dismiss
          <span className="spacer" />
          <CompletionStatus />
        </div>
      )}
    </div>
  );
}
