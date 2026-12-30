# CrossTerm 2.0 (Tauri)

CrossTerm 2.0 on Tauri 2 + React/TypeScript, xterm.js and Monaco, with a Rust
backend. The legacy Qt app in the repository root is untouched.

## Build and run (Linux)

Needs Rust (rustup), Node 20+, `webkit2gtk4.1-devel libsoup3-devel librsvg2-devel`,
and at run time `openssh-clients`; `lrzsz` for ZModem.

```sh
cd app
npm install
npm run tauri dev     # Vite + native window, hot reload
scripts/build-linux.sh  # AppImage, .deb and .rpm in src-tauri/target/release/bundle/
                        # (bundles the GStreamer audio plugins; needs patchelf)
```

The webview only calls typed `ct_*` commands; every PTY, serial port, file,
network request and child process lives in `src-tauri/src/`:

| Module        | Owns |
|---------------|------|
| `sessions.rs` | local PTY, SSH (system OpenSSH in a PTY), serial ports, logging, ZModem |
| `profiles.rs` | saved connections, `~/.ssh/config` hosts, serial port list, legacy import |
| `files.rs`    | project tree, local editing, remote list/read/write, file operations, device identity checks over SSH, git |
| `telemetry.rs`| local metrics (/proc, /sys) and the same parsers over SSH |
| `ai.rs`       | Codex / Claude Code / Copilot CLIs, the Claude API (Anthropic SDK) and OpenAI-compatible endpoints |
| `media.rs`    | MPRIS players over D-Bus, local music folder scan |
| `diag.rs`     | network diagnostics: ICMP ping/traceroute, DNS, TCP port check, interfaces |
| `vpn.rs`      | OpenVPN profiles: built-in client on Android (`CtVpnService.kt`), NetworkManager on Linux |
| `smb.rs`      | music from an SMB share (NAS) via `smbclient` or `smb_native.rs`, local song cache |
| `smb_native.rs` | built-in SMB2/3 client (Android, or no smbclient): share list, folder walk, file copy |
| `secrets.rs`  | OS keyring on desktops; a 0600 file in the app's private folder on Android |
| `spotify.rs`  | Spotify Web API: PKCE sign-in, stored refresh token, allow-listed calls |
| `settings.rs` | `settings.json` in the config dir; API key in the OS keyring |

## Android

The same app builds as an APK (Android 8.0+, arm64 phones and x86_64
emulators). Below 760 px wide (phones in portrait) it switches to a compact
layout: one panel at a time with tabs at the bottom (Hosts, Files, Term, Edit,
AI, Media) and a key row above the terminal (Ctrl for the next key, Esc, Tab,
arrows, `| ~ / -`). Tablets and landscape use the desktop layout.

With a Bluetooth keyboard (or scrcpy), the keyboard button in the title bar
switches to hardware-keyboard mode: the on-screen keyboard stays hidden
everywhere in CrossTerm while typing still works. Tap it again to get the
on-screen keyboard back; the choice is remembered on the device.

SSH uses a bundled OpenSSH 10.6 client (static OpenSSL 3.5), so everything
works as on the desktop: host-key prompts, ControlMaster sessions, the Remote
browser and safe saves. Its home is the app's private folder: put keys in
`~/.ssh` (`id_ed25519`, `id_ecdsa`, `id_rsa` are used automatically) and
optionally `~/.ssh/config`; known_hosts is kept there too. The local shell is
Android's `/system/bin/sh` with `ssh` and `ssh-keygen` on its PATH, so
`ssh-keygen -t ed25519` creates a key in place.

To move your saved connections between this PC and the phone, use the ⇅
button in the Connections panel: **Export** saves a `crossterm-profiles-*.json`
(on Android, into Download) or copies it to the clipboard, and **Import** reads
one back with a preview first. Profiles you already have are kept, replaced or
added as copies (your choice). No passwords are involved, since CrossTerm never
stores them. Exports never carry private keys: copy each key file to the other
device yourself (USB, a cable, a file share), then pick it in the **Keys**
tab, which lists every key a saved profile points at that
is missing here. CrossTerm stores it as `~/.ssh/<name>` in its own folder (mode
0600, never replacing a different key of the same name) and repoints those
profiles. On Android the profile editor's **Choose key…** does the same for one
profile. A key path from the other device is pointed at `~/.ssh/<same name>`
when that exists. Back on Android closes a dialog, then returns to Hosts, then puts the
app in the background with its sessions still running.

Not on Android: serial ports, desktop media players (MPRIS), the local
Codex/Claude/Copilot CLIs and inline completion through Copilot (API providers
work), NAS music (needs `smbclient`), and this device's own metrics (Android
blocks them; remote metrics work).

Build (needs the Android SDK and NDK r26+, JDK 17+, Rust targets
`aarch64-linux-android` and `x86_64-linux-android`):

```sh
export ANDROID_HOME=… NDK_HOME=…/ndk/<version>
scripts/build-android-ssh.sh          # OpenSSH + OpenSSL into jniLibs (once per version)
scripts/build-android-openvpn.sh      # OpenVPN 2.7 (needs the OpenSSL from the line above)
npx tauri android build --apk --target aarch64 x86_64
```

Release signing reads `src-tauri/gen/android/keystore.properties`
(`storeFile`, `keyAlias`, `password`; never committed). Without it the release
APK is unsigned. The source tarballs for the OpenSSH and OpenVPN builds go in
`../../crossterm-android-build/src` (see the script header for versions and how
they were verified).

## Features

- **Connections**: saved profiles (SSH, serial, local shell) with folders, pins,
  colours, notes and per-profile saved commands; `~/.ssh/config` hosts and
  detected serial ports appear without a profile.
- **SSH**: the system `ssh` binary, so keys, agent, `known_hosts` and host-key
  checks stay with OpenSSH. Port, user, identity file and jump host per profile.
  A ControlMaster socket (`$XDG_RUNTIME_DIR/ct2-ssh`, mode 0700) lets file and
  telemetry requests reuse the authenticated terminal connection; nothing
  connects on its own.
- **Serial**: baud, data bits, parity, stop bits, flow control, Enter (CR, LF,
  CRLF), local echo. The Serial Diagnostics workspace has a timestamped ASCII/HEX
  monitor, a text or hex send bar with history, DTR/RTS/Break, RX/TX rates and an
  event log.
- **Command Center**: a 2×2 grid; each cell picks an open session or connects one.
- **Saved commands**: *Insert* types the command without Enter; *Run* needs a
  second click naming the target.
- **Project and remote files**: Open Folder, Monaco editing with Ctrl+S (atomic
  write, refuses when the file changed on disk). The Remote tab browses and edits
  files over an open SSH session: ⟳ refreshes the folder without reconnecting
  (it also refreshes itself after every change made from CrossTerm), and a
  right-click menu has New File, New Folder, Upload Files Here, Rename or Move,
  Delete (files, and folders only when empty), Copy Path and Refresh Directory.
  Each connection keeps its own folder, selection and scroll position.
- **Session identity** (see [docs/SESSIONS.md](docs/SESSIONS.md)): every open
  connection gets an accent colour from the current theme (or the profile's own
  colour, unless another open connection already shows one like it), shown as a thin mark next to its name on terminal tabs, editor tabs
  (`[GregDebNas] config.json`), the connection list, the Remote header,
  breadcrumbs, the title bar and the AI assistant. A remote document always
  saves to the connection it came from, never to the selected terminal; the
  same path on two devices is two documents. Before saving, CrossTerm checks
  that the same machine answers (host name, machine-id, MAC) and that the file
  has not changed; if not, it asks (overwrite, load theirs, decide later) or,
  for a different machine, refuses. Edits survive a disconnect; the tab shows
  OFFLINE with a Reconnect button. Right-click an editor tab for Focus
  Associated SSH Terminal, Reveal in Remote Filesystem, Copy Remote Path, Copy
  Host and Remote Path, Reconnect Associated Session and Reload File from
  Remote Host.
- **Follow active session** (on by default; Settings → Workspace, or FOLLOW in
  the Remote header): clicking a remote editor tab selects its connection,
  terminal and folder; clicking a terminal tab or a connection shows that
  connection's files. Turn it off to keep panels independent; files still save
  only to their own device.
- **Device metrics** follow the active SSH session (one `ssh` command per poll)
  or show the workstation; every reading is labelled with its source.
- **AI accounts** (Settings → AI accounts…, or click a provider in the
  assistant): ChatGPT Codex, Claude Code and GitHub Copilot show Not installed /
  Not signed in / Ready, with one button that runs the official install
  (`npm install -g …`) or sign-in in a visible terminal tab. Pay-per-use: pick
  OpenAI, OpenRouter, local Ollama or another OpenAI-compatible service, paste
  the key, choose models from the service's own list, then Save & test.
- **Appearance** (right-click the palette button, or Settings → Appearance…):
  26 built-in themes in four groups (the 7 originals, Retro-Futuristic,
  Sci-Fi & Cyberpunk, Professional) with search, thumbnails and a live
  preview; Cancel puts everything back. Switching never restarts the app or
  touches open sessions.
  - CRT effects, off by default and independent of the theme: scanlines, glow,
    curvature, vignette, noise, flicker (off by default), phosphor persistence,
    terminal-only or whole-app scope, and a reduced-motion switch.
  - Fonts and layout: terminal and editor fonts and sizes, line height, letter
    spacing, cursor style and blink, accent colour, terminal opacity, a separate
    terminal colour scheme, compact / standard / cinematic density.
  - Automatic switching: follow the OS, or a light/dark schedule; picking a
    theme by hand overrides it until the next switch.
  - Custom themes: start from any theme, edit every colour (UI, ANSI 16, syntax,
    editor, CRT defaults), duplicate, rename, import and export `.json`. Files
    are versioned and validated; anything invalid falls back to the base theme.
    Saved in `themes.json` in the config folder. Built-ins are read-only.
  - Per connection: a profile can carry its own theme and a short label
    (PROD, LAB…) shown on its tab, in the list and in the title bar.
  See `docs/APPEARANCE.md` for the format and `THIRD_PARTY_THEMES.md` for credits.
- **Sounds** (Appearance → Sounds, off by default): short sounds for typing,
  Enter, key combinations, paste, save, session connect/end, terminal bell,
  errors, dialogs and theme changes. Built-in sounds are synthesised (no audio
  files). Import a sound pack (.zip or folder with `package.json` and its audio
  files, the keydown / keystroke / command format keyboard-sound packs use); each
  event can use the pack's own choice, one file, any file of a numbered group,
  the built-in sound, or nothing. Packs are copied to `sounds/` in the config
  folder; CrossTerm ships none.
- **AI assistant**: Codex (`exec --sandbox read-only`), Claude Code (Read/Grep/Glob
  tools only), Copilot CLI (shell and write tools denied), or an
  OpenAI-compatible endpoint (http only for local/private hosts). The context box
  shows exactly what is sent; terminal output is never sent. The assistant shows
  the terminal, the open file and the Remote browser target separately (and warns
  when they are on different machines), and the terminal's folder: read from the
  system for local shells, or as reported by the remote shell (OSC 7 or a
  `user@host: dir` title; otherwise "unknown"). Each answer keeps the target it
  was asked for. Command blocks offer Copy, *Insert into <that terminal>* (typed
  without Enter) and *Run…*, which first shows the terminal, host, folder and
  command and runs only when you confirm. Sending to another terminal takes an
  explicit switch. Proposed file changes (whole file, or only the selected code)
  open as a diff in the editor; *Apply* changes the editor buffer only (one
  Ctrl+Z undoes it), and saving still goes through the device checks above. The
  assistant itself never runs commands or writes files.
- **Inline completion** in the editor: GitHub Copilot as you type (through
  GitHub's Copilot language server, the engine VS Code uses; install and a
  one-time GitHub device sign-in are in AI accounts), an OpenAI-compatible
  endpoint as you type (opt-in), or any provider on Alt+\. Tab accepts, Esc dismisses. Files such as
  `.env`, keys and `known_hosts` never get completions.
- **Media**: a music player with a spectrum visualiser that stays at the top of
  the Media tab; only the song list scrolls (drawn on demand, so tens of
  thousands of songs stay quick), with the source switch, folder, Rescan, NAS…
  and the filter always in view. Spotify and desktop players (MPRIS: Spotify
  app, browsers, VLC…) fold into one row underneath. Music, the selected song
  and the list position survive switching to the AI Assistant.
- **Music from a NAS** (Media → Music → NAS…): server, user name, password,
  share (Find shares lists them) and an optional folder. CrossTerm lists the
  share with Samba's `smbclient` (Fedora: `samba-client`) when it is
  installed and otherwise, and always on Android, with a built-in SMB2/3
  client (signing and encryption supported), so nothing is mounted and no
  root is needed; each song is copied into a 2 GB cache under
  the data folder as it plays, and the next one is fetched ahead. The password
  is kept in the OS keyring (Android: CrossTerm's private storage) and handed
  to smbclient in a mode-0600 credentials file that is deleted straight
  after. `CT2_SMB_NATIVE=1` forces the built-in client on a desktop. Switch between This computer and NAS
  above the track list. On Windows, a `\\server\share` folder works as a
  local folder.
- **Spotify** (Media tab): now playing, play/pause/next/previous, shuffle,
  repeat, seek, volume and device choice for any of your Spotify devices, plus
  your playlists, liked songs, recently played and search. Each user registers
  a free Spotify developer app and pastes its Client ID (Spotify limits
  development-mode apps to five accounts and playback control to Premium, so
  CrossTerm cannot ship a shared one). Sign-in is the PKCE flow in the browser,
  back to `http://127.0.0.1:43821/callback`; the refresh token is kept in the
  OS keyring and never reaches the webview, which may only make the read and
  playback calls listed in `spotify.rs` (nothing that edits your library).
  On Android it controls the Spotify app on the phone or tablet like any
  other Spotify Connect device: Open Spotify app starts it so it shows up in
  the device list.
- **Network diagnostics** (pulse button in the title bar; Android: top bar):
  ping, traceroute, DNS lookup, TCP port check and this device's addresses,
  streamed as they come in, with Copy. Linux and Android use the kernel's
  unprivileged ICMP sockets (no root, no setuid tool; IP_RECVERR for the
  routers along the way); macOS and Windows run the system ping and
  traceroute / tracert. The first target is the active SSH session's host.
- **VPN** (VPN tab of the same dialog): import OpenVPN `.ovpn` profiles
  (certificates and keys inline) and connect or disconnect them. Android uses
  CrossTerm's built-in OpenVPN 2.7 client: Android asks once for VPN
  permission, then the app's VpnService owns the tunnel; user name and
  password are asked at connect time and can be remembered in the app's
  private storage. Directives that run scripts or write files are disabled in
  the copy the client runs; TAP profiles are refused (Android is TUN only).
  On Linux, profiles go through NetworkManager (`nmcli connection import`,
  needs NetworkManager-openvpn), which also lists your existing VPN
  connections and asks for their passwords itself; on macOS and Windows,
  Connect hands the profile to the installed OpenVPN client.
- **Session logging** per profile to the log folder (files are mode 0600).
- **ZModem**: `sz` on the remote saves into the download folder; `rz` on the
  remote asks which files to send. A stalled transfer ends after 15 s of silence.
- **Legacy import** from CrossTerm 1 `profiles.json` (read-only; a dry run comes
  first). Passwords are never imported: use keys or the SSH agent.

`CT2_XFER_TRACE=/some/dir` writes the raw ZModem byte streams there for debugging.

## Windows

`npx tauri build --bundles nsis` makes the exe and installer (CI:
`tauri-windows.yml`). Differences from Linux:

- **SSH** uses a built-in client (`winssh.rs`), because Windows' OpenSSH cannot
  share one login between the terminal, files, metrics and the AI host. It
  reads the effective `~/.ssh/config` through `ssh -G` and uses `known_hosts`,
  key files, the OpenSSH agent and jump hosts. Connections that need
  ProxyCommand, port or agent forwarding, certificates, PKCS#11 or GSSAPI run
  Windows' `ssh.exe` instead: the terminal works, files and metrics do not.
- **ZModem** is built in (`zmodem.rs`) and works in SSH sessions.
- **Local metrics** have no load average or CPU temperature.

## Not yet

- macOS builds are untested; local metrics there are not read.
- Telnet profiles from CrossTerm 1 are skipped on import.
- Drag-and-drop panel docking.
