import { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor/editor/editor.api';
import 'monaco-editor/basic-languages/monaco.contribution';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import { backend } from '../backend';
import { getState, notify, openSession, setState, useStore, type Theme } from '../store';
import { IconFile, IconFolder, IconNetwork, IconSerial, IconTerminal } from '../ui/icons';

(self as any).MonacoEnvironment = { getWorker: () => new EditorWorker() };

const syntax: Record<Theme, monaco.editor.IStandaloneThemeData> = {
  vapor: {
    base: 'vs-dark', inherit: true,
    rules: [
      { token: 'keyword', foreground: 'e070ff' },
      { token: 'string', foreground: 'ffc77a' },
      { token: 'comment', foreground: '7f78a8', fontStyle: 'italic' },
      { token: 'number', foreground: '8cffb4' },
      { token: 'type', foreground: '6ff2ea' },
      { token: 'identifier', foreground: 'e6e1ff' },
      { token: 'delimiter', foreground: 'b9b0e0' },
    ],
    colors: {
      'editor.background': '#0b0a1a', 'editor.foreground': '#e6e1ff',
      'editorLineNumber.foreground': '#5d5688', 'editorLineNumber.activeForeground': '#6ff2ea',
      'editor.lineHighlightBackground': '#1a153333', 'editor.selectionBackground': '#e070ff40',
      'editorCursor.foreground': '#6ff2ea', 'editorGhostText.foreground': '#8b84b8',
      'editorIndentGuide.background1': '#221c3c', 'editorWidget.background': '#120f26', 'editorWidget.border': '#7d3fb0',
      'scrollbarSlider.background': '#3a2a5c88',
    },
  },
  phosphor: {
    base: 'vs-dark', inherit: true,
    rules: [
      { token: 'keyword', foreground: 'd7b4d9' },
      { token: 'string', foreground: 'e7c58e' },
      { token: 'comment', foreground: '6e8f78', fontStyle: 'italic' },
      { token: 'number', foreground: 'b9ffcb' },
      { token: 'type', foreground: '9fe6d6' },
      { token: 'identifier', foreground: 'e3eed8' },
    ],
    colors: {
      'editor.background': '#09130e', 'editor.foreground': '#e3eed8',
      'editorLineNumber.foreground': '#4b6a55', 'editorLineNumber.activeForeground': '#8ff0a8',
      'editor.lineHighlightBackground': '#14302233', 'editor.selectionBackground': '#8ff0a833',
      'editorCursor.foreground': '#8ff0a8', 'editorGhostText.foreground': '#6e8f78',
      'editorWidget.background': '#0b1510', 'editorWidget.border': '#3e7a55',
      'scrollbarSlider.background': '#23402f88',
    },
  },
};
monaco.editor.defineTheme('ct-vapor', syntax.vapor);
monaco.editor.defineTheme('ct-phosphor', syntax.phosphor);

const models = new Map<string, monaco.editor.ITextModel>();
let editor: monaco.editor.IStandaloneCodeEditor | null = null;

export function getEditorSelection(): { path: string; text: string } | null {
  const s = getState();
  if (!editor || !s.activeFile) return null;
  const sel = editor.getSelection();
  const model = editor.getModel();
  if (!sel || !model || sel.isEmpty()) return null;
  return { path: s.activeFile, text: model.getValueInRange(sel) };
}

export function getActiveFileText(): { path: string; text: string; dirty: boolean } | null {
  const s = getState();
  const f = s.files.find((x) => x.path === s.activeFile);
  const model = f && models.get(f.path);
  return f && model ? { path: f.path, text: model.getValue(), dirty: f.dirty } : null;
}

function languageFor(path: string) {
  const ext = '.' + path.split('.').pop()!.toLowerCase();
  const base = path.split('/').pop()!;
  const hit = monaco.languages.getLanguages().find((l) => l.extensions?.includes(ext) || l.filenames?.includes(base));
  if (base === 'CMakeLists.txt') return 'plaintext';
  return hit?.id ?? 'plaintext';
}

export async function openFile(path: string) {
  const s = getState();
  if (s.files.some((f) => f.path === path)) {
    setState({ activeFile: path });
    return;
  }
  const { content, mtimeMs } = await backend.readFile(path);
  const model = monaco.editor.createModel(content, languageFor(path), monaco.Uri.parse(`ct-local:///${path}`));
  model.onDidChangeContent(() => {
    setState((st) => ({ files: st.files.map((f) => (f.path === path ? { ...f, dirty: true } : f)) }));
  });
  models.set(path, model);
  setState((st) => ({ files: [...st.files, { path, mtimeMs, dirty: false }], activeFile: path }));
}

let pendingClose: string | null = null;
export function closeFile(path: string) {
  const f = getState().files.find((x) => x.path === path);
  if (f?.dirty && pendingClose !== path) {
    pendingClose = path;
    notify(`${path} has unsaved changes. Save with Ctrl+S, or close the tab again to discard them.`, 'info');
    return;
  }
  pendingClose = null;
  models.get(path)?.dispose();
  models.delete(path);
  setState((st) => {
    const files = st.files.filter((x) => x.path !== path);
    return { files, activeFile: st.activeFile === path ? (files.at(-1)?.path ?? null) : st.activeFile };
  });
}

async function saveActive() {
  const s = getState();
  const f = s.files.find((x) => x.path === s.activeFile);
  const model = f && models.get(f.path);
  if (!f || !model) return;
  try {
    const { mtimeMs } = await backend.writeFile(f.path, model.getValue(), f.mtimeMs);
    setState((st) => ({ files: st.files.map((x) => (x.path === f.path ? { ...x, mtimeMs, dirty: false } : x)) }));
    notify(`Saved ${f.path}`, 'info');
  } catch (e: any) {
    notify(`Not saved: ${e?.message ?? e}`);
  }
}

function Launcher() {
  const info = useStore((s) => s.info);
  return (
    <div className="launcher">
      <div className="launcher-inner">
        <h1>
          Ready on <span>{info?.hostname ?? 'this workstation'}</span>
        </h1>
        <p>Open a session or a file to start. Nothing connects or runs until you choose it.</p>
        <div className="quick">
          <button onClick={() => openSession('local', '', 'Local')}>
            <IconTerminal />
            <div><strong>Local shell</strong><span>Open a terminal on this workstation</span></div>
          </button>
          <button onClick={() => document.querySelector<HTMLInputElement>('.conn-search')?.focus()}>
            <IconNetwork />
            <div><strong>SSH connection</strong><span>Hosts from your ~/.ssh/config, host keys checked by OpenSSH</span></div>
          </button>
          <button onClick={() => document.querySelector<HTMLElement>('.tree-row')?.click()}>
            <IconFolder />
            <div><strong>Project files</strong><span>Browse and edit {info?.projectName ?? 'the project'}</span></div>
          </button>
          <button disabled title="Serial sessions are the next milestone">
            <IconSerial />
            <div><strong>Serial console</strong><span>USB / RS-232 adapters (next milestone)</span></div>
          </button>
        </div>
      </div>
    </div>
  );
}

export function EditorPanel() {
  const files = useStore((s) => s.files);
  const activeFile = useStore((s) => s.activeFile);
  const theme = useStore((s) => s.theme);
  const providers = useStore((s) => s.providers);
  const provider = useStore((s) => s.provider);
  const host = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!host.current) return;
    editor = monaco.editor.create(host.current, {
      model: null,
      theme: `ct-${getState().theme}`,
      fontFamily: "'IBM Plex Mono', monospace",
      fontSize: 14,
      lineHeight: 22,
      minimap: { enabled: false },
      automaticLayout: true,
      scrollBeyondLastLine: false,
      renderLineHighlight: 'all',
      smoothScrolling: true,
      padding: { top: 8 },
      inlineSuggest: { enabled: true },
      fontLigatures: false,
    });
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveActive());
    editor.onDidChangeCursorPosition((e) => setState({ cursor: { line: e.position.lineNumber, col: e.position.column } }));
    setReady(true);
    return () => editor?.dispose();
  }, []);

  useEffect(() => {
    if (!editor) return;
    const model = activeFile ? models.get(activeFile) ?? null : null;
    editor.setModel(model);
    setState({ language: model?.getLanguageId() ?? null });
  }, [activeFile, ready]);

  useEffect(() => monaco.editor.setTheme(`ct-${theme}`), [theme]);

  const active = files.find((f) => f.path === activeFile);
  const prov = providers.find((p) => p.id === provider);

  return (
    <div className="panel" style={{ flex: 1 }}>
      {files.length > 0 && (
        <div className="tabs">
          {files.map((f) => (
            <div key={f.path} className={`tab ${f.path === activeFile ? 'active' : ''}`} onClick={() => setState({ activeFile: f.path })} title={f.path}>
              <span>{f.path.split('/').pop()}</span>
              {f.dirty && <span className="dirty">●</span>}
              <span className="close" onClick={(e) => { e.stopPropagation(); closeFile(f.path); }}>✕</span>
            </div>
          ))}
        </div>
      )}
      {active && (
        <div className="crumbs">
          <IconFile width={13} height={13} />
          <span className="path">{active.path.split('/').join('  /  ')}</span>
          <span className="chip accent">Local</span>
        </div>
      )}
      <div className="editor-host" ref={host} style={{ display: active ? 'block' : 'none' }} />
      {!active && <div style={{ flex: 1, minHeight: 0 }}><Launcher /></div>}
      {active && (
        <div className="hintbar">
          <span style={{ color: 'var(--accent-2)' }}>✦ INLINE AI</span>
          <span className="key">Tab</span> accept <span className="key">Esc</span> dismiss
          <span className="spacer" />
          <span>{prov ? `Completion: not wired yet · chat via ${prov.name}` : 'No AI provider selected'}</span>
        </div>
      )}
    </div>
  );
}
