// Typed boundary between the UI and whatever owns real I/O.
// - Tauri build: Rust commands (src-tauri) via invoke/events.
// - Browser preview: the dev bridge (dev-bridge/plugin.mjs) over a token-gated WebSocket.
// The UI never builds shell command strings; it names a session kind and target.

export type SessionKind = 'local' | 'ssh' | 'serial';

export interface InitInfo {
  hostname: string;
  user: string;
  platform: string;
  arch: string;
  projectRoot: string;
  projectName: string;
}

export interface SshHost {
  alias: string;
  hostName: string;
  user: string;
}

export interface ConnectionInventory {
  ssh: SshHost[];
  serial: string[];
  shell: string;
}

export interface FsEntry {
  name: string;
  path: string;
  dir: boolean;
}

export interface NetIface {
  name: string;
  rxBytes: number;
  txBytes: number;
  state: string;
  addrs: string[];
}

export interface SysSnapshot {
  ts: number;
  hostname: string;
  kernel: string;
  arch: string;
  uptimeSec: number;
  load: number[];
  cpu: { total: number; cores: number[] } | null;
  cpuModel: string;
  mem: { total: number; available: number; swapTotal: number; swapFree: number };
  disk: { total: number; avail: number };
  net: NetIface[];
  tempC: number | null;
}

export interface GitInfo {
  branch: string;
  changed: number;
}

export interface AiProvider {
  id: string;
  name: string;
  detail: string | null;
  available: boolean;
}

export interface Backend {
  readonly mode: 'tauri' | 'bridge';
  init(): Promise<InitInfo>;
  connections(): Promise<ConnectionInventory>;
  readDir(dir: string): Promise<FsEntry[]>;
  readFile(file: string): Promise<{ content: string; mtimeMs: number }>;
  writeFile(file: string, content: string, expectMtimeMs: number): Promise<{ mtimeMs: number }>;
  sys(): Promise<SysSnapshot>;
  git(): Promise<GitInfo | null>;
  aiProviders(): Promise<AiProvider[]>;
  spawn(sid: string, kind: SessionKind, target: string, cols: number, rows: number): Promise<void>;
  write(sid: string, data: string): Promise<void>;
  resize(sid: string, cols: number, rows: number): Promise<void>;
  kill(sid: string): Promise<void>;
  onPtyData(sid: string, cb: (data: string) => void): () => void;
  onPtyExit(sid: string, cb: (code: number) => void): () => void;
  aiAsk(rid: string, provider: string, prompt: string): Promise<void>;
  aiCancel(rid: string): Promise<void>;
  onAiData(rid: string, cb: (chunk: string) => void): () => void;
  onAiDone(rid: string, cb: (r: { code: number | null; error: string | null }) => void): () => void;
}

type Listener = (payload: any) => void;

class BridgeBackend implements Backend {
  readonly mode = 'bridge' as const;
  private ws: WebSocket;
  private ready: Promise<void>;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private listeners = new Map<string, Set<Listener>>();

  constructor(token: string) {
    const url = `ws://${location.host}/__crossterm?token=${encodeURIComponent(token)}`;
    this.ws = new WebSocket(url);
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', () => reject(new Error('dev bridge unavailable')), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p?.reject(new Error(msg.error));
        else p?.resolve(msg.result);
      } else if (msg.event) {
        this.listeners.get(`${msg.event}:${msg.sid}`)?.forEach((l) => l(msg));
      }
    });
  }

  private async call<T>(method: string, params?: object): Promise<T> {
    await this.ready;
    const id = ++this.seq;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private on(key: string, l: Listener) {
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key)!.add(l);
    return () => this.listeners.get(key)?.delete(l);
  }

  init = () => this.call<InitInfo>('init');
  connections = () => this.call<ConnectionInventory>('connections');
  readDir = (dir: string) => this.call<FsEntry[]>('readDir', { dir });
  readFile = (file: string) => this.call<{ content: string; mtimeMs: number }>('readFile', { file });
  writeFile = (file: string, content: string, expectMtimeMs: number) =>
    this.call<{ mtimeMs: number }>('writeFile', { file, content, expectMtimeMs });
  sys = () => this.call<SysSnapshot>('sys');
  git = () => this.call<GitInfo | null>('git');
  aiProviders = () => this.call<AiProvider[]>('aiProviders');
  spawn = async (sid: string, kind: SessionKind, target: string, cols: number, rows: number) => {
    await this.call('spawn', { sid, kind, target, cols, rows });
  };
  write = async (sid: string, data: string) => {
    await this.call('write', { sid, data });
  };
  resize = async (sid: string, cols: number, rows: number) => {
    await this.call('resize', { sid, cols, rows });
  };
  kill = async (sid: string) => {
    await this.call('kill', { sid });
  };
  onPtyData = (sid: string, cb: (d: string) => void) => this.on(`pty.data:${sid}`, (m) => cb(m.data));
  onPtyExit = (sid: string, cb: (c: number) => void) => this.on(`pty.exit:${sid}`, (m) => cb(m.exitCode));
  aiAsk = async (rid: string, provider: string, prompt: string) => {
    await this.call('aiAsk', { rid, provider, prompt });
  };
  aiCancel = async (rid: string) => {
    await this.call('aiCancel', { rid });
  };
  onAiData = (rid: string, cb: (c: string) => void) => this.on(`ai.data:${rid}`, (m) => cb(m.data));
  onAiDone = (rid: string, cb: (r: { code: number | null; error: string | null }) => void) =>
    this.on(`ai.done:${rid}`, (m) => cb({ code: m.code, error: m.error }));
}

class TauriBackend implements Backend {
  readonly mode = 'tauri' as const;
  private core = import('@tauri-apps/api/core');
  private event = import('@tauri-apps/api/event');

  private async call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    return (await this.core).invoke<T>(cmd, args);
  }
  private listen(name: string, cb: (p: any) => void) {
    let un: (() => void) | null = null;
    let cancelled = false;
    this.event.then((e) =>
      e.listen(name, (ev) => cb(ev.payload)).then((u) => {
        if (cancelled) u();
        else un = u;
      }),
    );
    return () => {
      cancelled = true;
      un?.();
    };
  }

  init = async () => {
    await this.call<void>('ct_reset');
    return this.call<InitInfo>('ct_init');
  };
  connections = () => this.call<ConnectionInventory>('ct_connections');
  readDir = (dir: string) => this.call<FsEntry[]>('ct_read_dir', { dir });
  readFile = (file: string) => this.call<{ content: string; mtimeMs: number }>('ct_read_file', { file });
  writeFile = (file: string, content: string, expectMtimeMs: number) =>
    this.call<{ mtimeMs: number }>('ct_write_file', { file, content, expectMtimeMs });
  sys = () => this.call<SysSnapshot>('ct_sys');
  git = () => this.call<GitInfo | null>('ct_git');
  aiProviders = () => this.call<AiProvider[]>('ct_ai_providers');
  spawn = (sid: string, kind: SessionKind, target: string, cols: number, rows: number) =>
    this.call<void>('ct_pty_spawn', { sid, kind, target, cols, rows });
  write = (sid: string, data: string) => this.call<void>('ct_pty_write', { sid, data });
  resize = (sid: string, cols: number, rows: number) => this.call<void>('ct_pty_resize', { sid, cols, rows });
  kill = (sid: string) => this.call<void>('ct_pty_kill', { sid });
  onPtyData = (sid: string, cb: (d: string) => void) => this.listen(`pty-data-${sid}`, cb);
  onPtyExit = (sid: string, cb: (c: number) => void) => this.listen(`pty-exit-${sid}`, cb);
  aiAsk = (rid: string, provider: string, prompt: string) => this.call<void>('ct_ai_ask', { rid, provider, prompt });
  aiCancel = (rid: string) => this.call<void>('ct_ai_cancel', { rid });
  onAiData = (rid: string, cb: (c: string) => void) => this.listen(`ai-data-${rid}`, cb);
  onAiDone = (rid: string, cb: (r: { code: number | null; error: string | null }) => void) => this.listen(`ai-done-${rid}`, cb);
}

function create(): Backend {
  if ((window as any).__TAURI_INTERNALS__) return new TauriBackend();
  const token = document.querySelector<HTMLMetaElement>('meta[name="ct-bridge-token"]')?.content;
  if (!token) throw new Error('No backend: run inside Tauri or via `npm run dev`.');
  return new BridgeBackend(token);
}

export const backend: Backend = create();
