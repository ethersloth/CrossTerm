// Typed boundary to the Rust backend (src-tauri). The UI never builds shell
// command strings: it names a session kind and a target (profile id / alias),
// and the backend validates both.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

/** A sound pack as stored: its package.json text and audio file names. */
export interface SoundPackFiles {
  id: string;
  manifest: string;
  files: string[];
}

export interface InitInfo {
  hostname: string;
  user: string;
  platform: string;
  arch: string;
  projectRoot: string;
  projectName: string;
  dataDir: string;
}

export interface SshHost {
  alias: string;
  hostName: string;
  user: string;
}
export interface SerialPortInfo {
  path: string;
  description: string;
}
export interface ConnectionInventory {
  ssh: SshHost[];
  serial: SerialPortInfo[];
  shell: string;
}

export type ProfileKind = 'local' | 'ssh' | 'serial';
export interface SavedCommand {
  name: string;
  command: string;
}
export interface Profile {
  id: string;
  name: string;
  kind: ProfileKind;
  folder: string;
  color: string;
  pinned: boolean;
  ssh: { host: string; port: number; user: string; identityFile: string; jumpHost: string };
  serial: {
    port: string;
    baud: number;
    dataBits: number;
    parity: 'none' | 'even' | 'odd';
    stopBits: number;
    flow: 'none' | 'rtscts' | 'xonxoff';
    lineEnding: 'cr' | 'lf' | 'crlf';
    localEcho: boolean;
  };
  local: { shell: string; cwd: string };
  savedCommands: SavedCommand[];
  logEnabled: boolean;
  notes: string;
  /** Per-connection look: theme id ('' = follow the app) and a short label such as PROD. */
  appearance: { theme: string; label: string };
}

export function blankProfile(kind: ProfileKind = 'ssh'): Profile {
  return {
    id: '',
    name: '',
    kind,
    folder: '',
    color: '',
    pinned: false,
    ssh: { host: '', port: 22, user: '', identityFile: '', jumpHost: '' },
    serial: { port: '', baud: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none', lineEnding: 'cr', localEcho: false },
    local: { shell: '', cwd: '' },
    savedCommands: [],
    logEnabled: false,
    notes: '',
    appearance: { theme: '', label: '' },
  };
}

export interface ImportReport {
  source: string | null;
  added: string[];
  skipped: string[];
  dryRun: boolean;
}

export interface ProfileImportReport {
  source: string;
  added: string[];
  replaced: string[];
  skipped: string[];
  warnings: string[];
  dryRun: boolean;
}
export type ImportMode = 'skip' | 'replace' | 'copy';

export interface FsEntry {
  name: string;
  path: string;
  dir: boolean;
}
export interface FileData {
  content: string;
  mtimeMs: number;
  readOnly: boolean;
  /** Remote files: `host|machine-id|mac` of the machine that answered. */
  identity?: string;
}
export interface RemoteStat {
  identity: string;
  exists: boolean;
  mtimeMs: number;
}
export type RemoteOp = 'mkdir' | 'touch' | 'rename' | 'delete';
export type DiagKind = 'ping' | 'trace' | 'dns' | 'port' | 'ifaces';

export interface VpnEntry {
  id: string;
  name: string;
  source: 'crossterm' | 'networkmanager';
  active: boolean;
  needsAuth: boolean;
  needsKeyPass: boolean;
  user: string;
  hasPassword: boolean;
}
export interface VpnListing {
  profiles: VpnEntry[];
  method: 'android' | 'nm' | 'system' | 'none';
  note: string;
}
export interface VpnStatus {
  state: string;
  detail: string;
  profile: string;
  ip: string;
  log: string[];
}

export interface RemoteListing {
  dir: string;
  entries: FsEntry[];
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
  source: 'local' | 'remote';
  hostname: string;
  kernel: string;
  arch: string;
  uptimeSec: number;
  load: number[];
  cpu: { total: number; cores: number[] } | null;
  cpuModel: string;
  threads: number;
  mem: { total: number; available: number; swapTotal: number; swapFree: number };
  disk: { total: number; avail: number };
  diskLabel: string;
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
  chat: boolean;
  completion: boolean;
}

export interface Settings {
  projectRoot: string | null;
  completion: { provider: 'off' | 'openai' | 'claude' | 'codex' | 'copilot'; baseUrl: string; model: string; auto: boolean };
  chatModel: string;
  downloadDir: string | null;
  logDir: string | null;
  musicDir: string | null;
  /** SSH target (profile id or alias:NAME) whose Codex/Claude Code/Copilot the assistant uses; null = this device. */
  aiHost?: string | null;
}

export interface Opened {
  label: string;
  binary: boolean;
  logging: string | null;
}

/** One entry a download would copy (see download.rs). */
export interface DownloadPlanItem {
  /** Path below the destination folder. */
  rel: string;
  remote: string;
  size: number;
  dir: boolean;
  /** A file with this name is already in the destination. */
  exists: boolean;
}
export interface DownloadPlan {
  items: DownloadPlanItem[];
  skipped: string[];
  total: number;
  files: number;
}
export type DownloadMode = 'new' | 'overwrite' | 'rename' | 'skip';
export interface DownloadResult {
  done: string[];
  skipped: string[];
  failed: string[];
  cancelled: boolean;
  bytes: number;
}

/** Progress of one upload or download job (one file at a time). */
export interface UploadEvent {
  job: string;
  file: string;
  index: number;
  count: number;
  /** Bytes of this file confirmed on the device, and its size. */
  done: number;
  total: number;
  state: 'sending' | 'finishing' | 'file-done' | 'skipped';
}

export interface XferEvent {
  state: 'receiving' | 'sending' | 'upload-request' | 'done' | 'failed';
  detail: string;
}

export interface MediaPlayer {
  bus: string;
  name: string;
  status: string;
  title: string;
  artist: string;
  album: string;
  artUrl: string;
  lengthUs: number;
  positionUs: number;
}
export interface SpotifyStatus {
  clientId: string;
  redirectUri: string;
  connected: boolean;
  user: string;
  remembered: boolean;
}
export interface SmbSource {
  host: string;
  share: string;
  folder: string;
  user: string;
  domain: string;
}
export interface SmbStatus {
  source: SmbSource | null;
  active: boolean;
  hasPassword: boolean;
}
export interface Track {
  path: string;
  name: string;
  folder: string;
}

/** `local` = default shell, `profile` = saved profile id, `alias` = ~/.ssh/config host. */
export type OpenKind = 'local' | 'profile' | 'alias' | 'setup';

export interface AiAccount {
  id: string;
  name: string;
  plan: string;
  package: string;
  version: string | null;
  signedIn: boolean | null;
}

export interface CopilotStatus {
  installed: boolean;
  running: boolean;
  /** NotInstalled | Starting | Normal | Error (not signed in) | Warning | Inactive | Stopped */
  kind: string;
  message: string;
}

export interface CopilotSignIn {
  userCode: string | null;
  verificationUri: string | null;
  signedIn: boolean;
  user: string | null;
}

export interface CopilotCompleteReq {
  uri: string;
  languageId: string;
  text: string;
  line: number;
  character: number;
  tabSize: number;
  insertSpaces: boolean;
  explicit: boolean;
}

export interface CopilotItem {
  insertText: string | { value: string };
  range?: { start: { line: number; character: number }; end: { line: number; character: number } };
  command?: unknown;
}

export interface AiAccounts {
  clis: AiAccount[];
  npm: string | null;
  hasKey: boolean;
}

function sub<T>(event: string, cb: (payload: T) => void): () => void {
  let un: (() => void) | null = null;
  let cancelled = false;
  listen<T>(event, (e) => cb(e.payload)).then((u) => {
    if (cancelled) u();
    else un = u;
  });
  return () => {
    cancelled = true;
    un?.();
  };
}

export const backend = {
  reset: () => invoke<void>('ct_reset'),
  init: () => invoke<InitInfo>('ct_init'),
  connections: () => invoke<ConnectionInventory>('ct_connections'),

  profiles: () => invoke<Profile[]>('ct_profiles_list'),
  saveProfile: (profile: Profile) => invoke<Profile>('ct_profile_save', { profile }),
  deleteProfile: (id: string) => invoke<void>('ct_profile_delete', { id }),
  legacyImport: (dryRun: boolean, path?: string) => invoke<ImportReport>('ct_legacy_import', { dryRun, path: path ?? null }),
  /** All profiles when `ids` is omitted. Writes to `dest` (desktop) or Download (Android); always returns the text. */
  profilesExport: (ids?: string[], dest?: string) => invoke<{ text: string; count: number; path: string | null }>('ct_profiles_export', { ids: ids ?? null, dest: dest ?? null }),
  profilesImport: (text: string, mode: ImportMode, dryRun: boolean) => invoke<ProfileImportReport>('ct_profiles_import', { text, mode, dryRun }),
  /** Keys that saved profiles point at but this device does not have. */
  keysMissing: () => invoke<{ name: string; profiles: string[] }[]>('ct_keys_missing'),
  /** Store a picked private key as ~/.ssh/<name> (0600) and relink profiles expecting it. */
  keysAdd: (name: string, text: string) => invoke<{ path: string; relinked: string[] }>('ct_keys_add', { name, text }),

  settings: () => invoke<Settings>('ct_settings_get'),
  saveSettings: (settings: Settings) => invoke<Settings>('ct_settings_set', { settings }),
  setProjectRoot: (dir: string) => invoke<string>('ct_set_project_root', { dir }),

  readDir: (dir: string) => invoke<FsEntry[]>('ct_read_dir', { dir }),
  readFile: (file: string) => invoke<FileData>('ct_read_file', { file }),
  writeFile: (file: string, content: string, expectMtimeMs: number) =>
    invoke<{ mtimeMs: number }>('ct_write_file', { file, content, expectMtimeMs }),
  remoteList: (target: string, dir: string) => invoke<RemoteListing>('ct_remote_list', { target, dir }),
  remoteRead: (target: string, file: string) => invoke<FileData>('ct_remote_read', { target, file }),
  remoteWrite: (target: string, file: string, content: string, expectMtimeMs: number, expectIdentity?: string, force = false) =>
    invoke<{ mtimeMs: number }>('ct_remote_write', { target, file, content, expectMtimeMs, expectIdentity: expectIdentity || null, force }),
  /** Who answers for the connection, and a file's mtime (pass '' for no file). */
  remoteStat: (target: string, file: string) => invoke<RemoteStat>('ct_remote_stat', { target, file }),
  remoteOp: (target: string, op: RemoteOp, path: string, to?: string) => invoke<void>('ct_remote_op', { target, op, path, to: to ?? null }),
  remoteUpload: (job: string, target: string, dir: string, files: string[]) => invoke<string[]>('ct_remote_upload', { job, target, dir, files }),
  uploadCancel: (job: string) => invoke<void>('ct_transfer_cancel', { job }),
  onTransfer: (cb: (e: UploadEvent) => void) => sub<UploadEvent>('transfer-progress', cb),
  downloadPlan: (target: string, paths: string[], dest: string, rename?: string) =>
    invoke<DownloadPlan>('ct_download_plan', { target, paths, dest, rename: rename ?? null }),
  download: (job: string, target: string, dest: string, items: { rel: string; remote: string; dir: boolean; mode: DownloadMode }[]) =>
    invoke<DownloadResult>('ct_download', { job, target, dest, items }),
  openDownload: (path: string) => invoke<void>('ct_open_download', { path }),
  revealPath: (path: string) => invoke<void>('ct_reveal_path', { path }),
  localList: (dir: string) => invoke<RemoteListing>('ct_local_list', { dir }),
  saveCopy: (path: string, content: string) => invoke<void>('ct_save_copy', { path, content }),
  git: () => invoke<GitInfo | null>('ct_git'),

  sys: () => invoke<SysSnapshot>('ct_sys'),
  remoteSys: (target: string) => invoke<SysSnapshot>('ct_remote_sys', { target }),

  sshPrewarm: (kind: OpenKind, target: string) => invoke<boolean>('ct_ssh_prewarm', { kind, target }),
  open: (sid: string, kind: OpenKind, target: string, cols: number, rows: number) =>
    invoke<Opened>('ct_session_open', { req: { sid, kind, target, cols, rows } }),
  write: (sid: string, data: string) => invoke<void>('ct_session_write', { sid, data }),
  writeBytes: (sid: string, bytes: Uint8Array) => {
    let bin = '';
    bytes.forEach((b) => (bin += String.fromCharCode(b)));
    return invoke<void>('ct_session_write_bytes', { sid, b64: btoa(bin) });
  },
  resize: (sid: string, cols: number, rows: number) => invoke<void>('ct_session_resize', { sid, cols, rows }),
  close: (sid: string) => invoke<void>('ct_session_close', { sid }),
  /** Local shells only: their working directory, from the system. */
  sessionCwd: (sid: string) => invoke<string | null>('ct_session_cwd', { sid }),
  serialSignal: (sid: string, signal: 'dtr' | 'rts' | 'break', on: boolean) =>
    invoke<void>('ct_serial_signal', { sid, signal, on }),
  zmodemSend: (sid: string, files: string[]) => invoke<void>('ct_zmodem_send', { sid, files }),
  zmodemCancel: (sid: string) => invoke<void>('ct_zmodem_cancel', { sid }),
  onData: (sid: string, cb: (d: string) => void) => sub<string>(`pty-data-${sid}`, cb),
  onBinary: (sid: string, cb: (b64: string) => void) => sub<string>(`serial-data-${sid}`, cb),
  onExit: (sid: string, cb: (code: number) => void) => sub<number>(`pty-exit-${sid}`, cb),
  onXfer: (sid: string, cb: (e: XferEvent) => void) => sub<XferEvent>(`xfer-${sid}`, cb),
  diagStart: (id: string, kind: DiagKind, opts: { host: string; port?: number; count?: number; maxHops?: number }) => invoke<void>('ct_diag_start', { id, kind, opts }),
  diagStop: (id: string) => invoke<void>('ct_diag_stop', { id }),
  vpnList: () => invoke<VpnListing>('ct_vpn_list'),
  vpnImport: (name: string, text: string) => invoke<VpnEntry>('ct_vpn_import', { name, text }),
  vpnDelete: (id: string) => invoke<void>('ct_vpn_delete', { id }),
  vpnConnect: (id: string, creds: { user: string; password: string; keyPass: string; remember: boolean }) => invoke<void>('ct_vpn_connect', { id, creds }),
  vpnDisconnect: (id: string) => invoke<void>('ct_vpn_disconnect', { id }),
  vpnStatus: () => invoke<VpnStatus>('ct_vpn_status'),
  onDiag: (id: string, cb: (e: { line: string | null; done: boolean }) => void) => sub<{ line: string | null; done: boolean }>(`diag-${id}`, cb),

  aiProviders: () => invoke<AiProvider[]>('ct_ai_providers'),
  aiAccounts: () => invoke<AiAccounts>('ct_ai_accounts'),
  copilotStatus: () => invoke<CopilotStatus>('ct_copilot_status'),
  copilotSignIn: () => invoke<CopilotSignIn>('ct_copilot_sign_in'),
  copilotFinishSignIn: () => invoke<void>('ct_copilot_finish_sign_in'),
  copilotSignOut: () => invoke<void>('ct_copilot_sign_out'),
  copilotComplete: (req: CopilotCompleteReq) => invoke<{ items?: CopilotItem[] }>('ct_copilot_complete', { req }),
  copilotAccepted: (command: unknown) => invoke<void>('ct_copilot_accepted', { command }),
  copilotClosed: (uri: string) => invoke<void>('ct_copilot_closed', { uri }),
  customThemesLoad: () => invoke<string>('ct_custom_themes_load'),
  customThemesSave: (json: string) => invoke<void>('ct_custom_themes_save', { json }),
  themeFileRead: (path: string) => invoke<string>('ct_theme_file_read', { path }),
  themeFileWrite: (path: string, json: string) => invoke<void>('ct_theme_file_write', { path, json }),
  soundPacks: () => invoke<SoundPackFiles[]>('ct_sound_packs'),
  soundPackImport: (path: string) => invoke<string[]>('ct_sound_pack_import', { path }),
  soundPackRemove: (id: string) => invoke<void>('ct_sound_pack_remove', { id }),
  soundRead: (id: string, file: string) => invoke<ArrayBuffer>('ct_sound_read', { id, file }),
  onCopilotStatus: (f: (s: CopilotStatus) => void) => listen<CopilotStatus>('copilot-status', (e) => f(e.payload)),
  aiModels: () => invoke<string[]>('ct_ai_models'),
  aiTest: () => invoke<string>('ct_ai_test'),
  aiAsk: (rid: string, provider: string, prompt: string) => invoke<void>('ct_ai_ask', { rid, provider, prompt }),
  aiCancel: (rid: string) => invoke<void>('ct_ai_cancel', { rid }),
  aiComplete: (prefix: string, suffix: string, language: string, path: string) =>
    invoke<string>('ct_ai_complete', { prefix, suffix, language, path }),
  aiSetKey: (key: string) => invoke<boolean>('ct_ai_set_key', { key }),
  onAiData: (rid: string, cb: (c: string) => void) => sub<string>(`ai-data-${rid}`, cb),
  onAiDone: (rid: string, cb: (r: { code: number | null; error: string | null }) => void) =>
    sub<{ code: number | null; error: string | null }>(`ai-done-${rid}`, cb),

  mediaPlayers: () => invoke<MediaPlayer[]>('ct_media_players'),
  mediaControl: (bus: string, action: string) => invoke<void>('ct_media_control', { bus, action }),
  mediaScan: (dir?: string) => invoke<Track[]>('ct_media_scan', { dir: dir ?? null }),
  smbStatus: () => invoke<SmbStatus>('ct_smb_status'),
  smbShares: (source: SmbSource, password: string) => invoke<string[]>('ct_smb_shares', { source, password }),
  smbSave: (source: SmbSource, password: string) => invoke<SmbStatus>('ct_smb_save', { source, password }),
  smbUse: (active: boolean) => invoke<SmbStatus>('ct_smb_use', { active }),
  smbForget: () => invoke<SmbStatus>('ct_smb_forget'),
  smbScan: () => invoke<Track[]>('ct_smb_scan'),
  /** Copies a song from the NAS into the local cache; returns its local path. */
  smbFetch: (url: string) => invoke<string>('ct_smb_fetch', { url }),
  spotifyStatus: () => invoke<SpotifyStatus>('ct_spotify_status'),
  spotifySetClient: (clientId: string) => invoke<SpotifyStatus>('ct_spotify_set_client', { clientId }),
  spotifyLogin: () => invoke<SpotifyStatus>('ct_spotify_login'),
  spotifyLoginCancel: () => invoke<void>('ct_spotify_login_cancel'),
  spotifyLogout: () => invoke<SpotifyStatus>('ct_spotify_logout'),
  spotifyOpenDashboard: () => invoke<void>('ct_spotify_open_dashboard'),
  spotifyOpenApp: () => invoke<void>('ct_spotify_open_app'),
  /** A Web API call by method and path (e.g. GET /me/player); the backend holds the token. */
  spotifyCall: <T = unknown>(method: 'GET' | 'PUT' | 'POST', path: string, query?: Record<string, string | number | boolean>, body?: unknown) =>
    invoke<T>('ct_spotify_call', {
      method,
      path,
      query: query ? Object.entries(query).map(([k, v]) => [k, String(v)]) : null,
      body: body ?? null,
    }),
};

export type Backend = typeof backend;
