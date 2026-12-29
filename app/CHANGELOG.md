# Changelog (CrossTerm 2.0, Tauri app)

## Unreleased

### Download remote files and folders
- Right-click in the Remote browser (Ctrl/Shift-click for several) →
  **Download to Local Machine…**. One file: Save As; otherwise a folder
  dialog. Starts in the last folder that worked, else Downloads.
- Existing names: Overwrite / Rename (`name (1).ext`) / Skip / Cancel, with
  *apply to all*.
- Streamed over the shared SSH connection (`cat`; no SFTP needed, so BusyBox
  devices work) into a temporary `.ct2part` file that is renamed only when
  complete; cancel, failures and 60 s stalls leave nothing behind.
- Folders are copied recursively; links inside are not followed; pipes,
  devices and unreadable files are reported as not copied; names that would
  leave the chosen folder are refused. Disk full, permission and read-only
  errors are named.

### Transfer manager
- Uploads and downloads share one list (⇅ in the title bar, with a count or
  overall %): direction, connection and session, source and destination,
  progress, speed, time left; Cancel, Retry, Open File, Show in Folder,
  Dismiss, Clear finished. Bars also show above the terminal and in the
  browser and fade from there 8 s after a transfer ends.

### Several sessions per connection
- Independent sessions of one profile or ssh-config host, numbered #1, #2, …;
  rename tabs (double-click). New session from **+**, the connection menu or
  **Duplicate Session**. Double-clicking a connection brings back its most
  recent session instead of opening another.
- Connection menu: Show Active Terminal, Open New Terminal Tab, Browse Remote
  Files, its sessions, Disconnect All Sessions. Tab menu: Duplicate, Rename,
  Browse Session Files, Show in / Move to Command Center, Move Left/Right,
  Reconnect, Close, Close Other Tabs, Disconnect. Connection rows show how many
  sessions are open.
- Closing or disconnecting asks first when it would affect unsaved documents
  or running transfers.
- A remote document stays bound to the session it was opened through. If that
  session is gone, saving asks: Reconnect, save through another session of the
  same device, or save a local copy; it never switches silently.
- Fix: closing the tab that opened a connection (or `exit` in it) no longer
  drops the connection's other tabs and transfers when the host is reached
  through ProxyJump/ProxyCommand. The shared connection is now started in the
  background before the first terminal (keys/agent only; hosts that need a
  password keep the previous behaviour).
- Device metrics keep one poll per device; switching between sessions of the
  same device keeps its graphs.

### Command Center file browsing
- A folder button on every pane header (before Switch) shows that pane's
  session in the bottom-left browser, pinned to it: the device's files for SSH,
  this computer's for a local shell. Disabled for empty and serial panes.
- The browser keeps a folder per session, shows which session and pane it is
  on, and has PINNED / FOLLOW. The left panel tabs are [project] [Remote or
  Local] [Commands] in both workspaces.

### Drag and drop files from the desktop
- Drop files on an **SSH terminal** to upload them to the folder the shell
  last reported (OSC 7 or the `user@host: dir` title; the home folder if it
  never said). A bar names the connection and folder before anything is
  copied, since the shell may be inside a nested ssh or sudo.
- Drop on the **Remote** file browser to upload into the folder it shows.
- Drop on a **local terminal** to type the shell-quoted paths at the prompt
  (no Enter).
- **Serial**: dropped files go out with ZModem when the device is waiting (rz).
- Uploads never overwrite existing names; folders, pipes and devices are
  skipped (files only). The drop target is outlined with what will happen
  while you drag. Desktop builds only.

### Upload progress
- Uploads (drag and drop, or Upload Files Here… in Remote) show a progress
  bar above the terminal and in the Remote browser: file, n of m, bytes
  confirmed on the device, speed, time left, and Cancel.
- Files are streamed instead of read into memory; the limit is now 4 GiB.
- No fixed time limit any more (slow links used to time out partway): an
  upload stops only when no data moves for 60 s.
- A file only gets its real name when exactly the right number of bytes
  arrived; a cancelled, stalled or dropped upload leaves nothing behind.

### Network diagnostics
- New dialog (pulse button): ping, traceroute, DNS lookup, TCP port check and
  the device's addresses, on every platform. Linux and Android use
  unprivileged ICMP sockets; macOS and Windows stream the system tools.
- VPN tab: import OpenVPN profiles, connect and disconnect. Android has a
  built-in OpenVPN 2.7.10 client (VpnService; scripts disabled, TUN only);
  Linux uses NetworkManager and lists its VPN connections too; macOS and
  Windows open the profile in the installed OpenVPN client.

### Profile import / export
- ⇅ in the Connections panel: export all or chosen profiles to a JSON file
  (Download on Android) or the clipboard; import from a file, the clipboard
  or pasted text with a preview. Existing profiles (same id, or same kind,
  name and address) are kept, replaced (keeping their id) or added as copies.
  Accepts CrossTerm exports, a CrossTerm 2 profiles.json and CrossTerm 0.x
  files. Imported profiles are validated like edited ones; key paths from
  another device map to `~/.ssh/<name>` when that file exists here, else the
  preview says which keys to copy. profiles.json.bak keeps the previous list.
- Keys tab (opens first while any key is missing): lists keys that saved profiles point at
  but this device lacks; choosing the file stores it as `~/.ssh/<name>` (0600,
  OpenSSH/PEM private keys only, never overwriting a different key) and
  repoints those profiles. Android's profile editor gets the same Choose key…
  (the system picker's content:// links can't be used as key paths). Exports
  still never include private keys.

### Android
- Hardware-keyboard toggle (keyboard button in the title bar): keeps the
  on-screen keyboard hidden while a Bluetooth keyboard or scrcpy types
  (window flag FLAG_ALT_FOCUSABLE_IM plus inputmode="none"); remembered.
- Launcher icon is the CrossTerm logo (was the Tauri template icon); the
  phone top bar shows the logo too.
- AI panel lists only the API provider (the subscription CLIs do not run on
  Android) and starts its setup on Claude; the Claude API now counts as set up
  only once it has a key.
- Secrets (AI API key, NAS password, Spotify sign-in) are kept in a mode-0600
  file in the app's private folder, since Android has no OS keyring; app
  backups are off so they don't leave the device.
- AI: Anthropic (Claude) API key accounts (also on desktops), through
  Anthropic's Rust SDK; the subscription CLIs are hidden on Android.
- Music from a NAS over a built-in SMB2/3 client (also used on desktops
  without smbclient); the share list uses NDR32 srvsvc so Samba NASes answer.
- Spotify: Open Spotify app button, so the device's own Spotify app can be
  played on and controlled; desktop players (MPRIS) are hidden.
- APK build (Android 8.0+, arm64 + x86_64) with a compact phone layout: bottom
  tabs, one panel at a time, a terminal key row (Ctrl/Esc/Tab/arrows), sized
  around the on-screen keyboard.
- Bundled OpenSSH 10.6p2 client and ssh-keygen (OpenSSL 3.5.10, built by
  `scripts/build-android-ssh.sh`; ControlMaster patched to rename instead of
  hard-linking its socket, which Android forbids). Keys, config and
  known_hosts live in the app's private `~/.ssh`.
- Back button: closes a dialog, then returns to Hosts, then backgrounds the
  app (sessions keep running) instead of quitting it.
- Links open through Android intents; the terminal uses xterm's DOM renderer
  and turns off keyboard suggestions on Android.

### Media
- The music player, its controls, source switch (This computer / NAS), folder,
  Rescan, NAS… and the song filter stay fixed at the top of the Media tab; only
  the song list scrolls, filling the space left. Rows are drawn on demand, so
  libraries of tens of thousands of songs scroll smoothly.
- Spotify and desktop players fold into one row at the bottom (one open at a time).
- The Media tab stays mounted while hidden: the selected song and list position
  survive switching to the AI Assistant. The seek bar redraws on its own, so
  playback no longer redraws the list.

### Remote files
- Refresh button (⟳) beside Go; refreshes the folder over the open session
  without reconnecting. Shows the last refresh time, a spinner while loading,
  and a Reconnect button when the connection is down (keeping the last listing).
- Right-click menu: Refresh Directory, New File, New Folder, Upload Files Here,
  Rename or Move, Delete, Copy Remote Path, Copy Host and Remote Path. The folder
  refreshes after each. Nothing is ever overwritten; folders are only removed
  when empty.
- Each connection keeps its own folder, selection and scroll position; a reply
  can only update the connection that asked for it, and repeated refreshes of
  the same folder share one request.

### Session identity and safety
- Every open connection has an accent colour derived from the theme (or the
  profile colour), shown beside its name on terminal and editor tabs, the
  connection list, the Remote header, breadcrumbs, the title bar, Command Center
  cells and the AI assistant.
- Remote documents record their connection, originating session, user@host and
  the identity of the machine that served them (host name, machine-id, lowest
  MAC). Saves go only there. Before writing, the device must report the same
  identity (checked on the device, in the same command as the write), and the
  file must be unchanged unless you choose Overwrite.
- Document states: unsaved, OFFLINE (edits kept, Reconnect), CHANGED (Reload /
  Keep mine), conflict on save (Overwrite / Load theirs / Decide later), OTHER
  DEVICE (saving blocked; Copy my version / Check again). Open documents are
  checked again whenever their connection comes back.
- Editor tab and editor right-click actions: Focus Associated SSH Terminal,
  Reveal in Remote Filesystem, Copy Remote Path, Copy Host and Remote Path,
  Reconnect Associated Session, Reload File from Remote Host (asks first when
  there are unsaved changes).
- Follow Active Session (default on; Settings → Workspace or FOLLOW in the Remote
  header). Following happens only on clicks, never in a loop, and never takes
  the keyboard away from the editor.

### AI assistant
- Shows the terminal, file and Remote browser targets separately, with a warning
  when the file and terminal are on different machines; the same is stated in
  the context sent to the provider.
- Each answer records the target it was asked for. Command blocks have Copy and
  Insert into <that terminal> (typed, never run); using another terminal needs
  a second click that names both.

### Later in this release
- AI assistant: proposed file changes. An answer's ```` ```file ```` block (whole
  new file) or ```` ```selection ```` block (replacement for the code selected when
  asking) opens as a diff over the editor, labelled with the document's device.
  *Apply to editor* changes only the buffer (one undo step); Ctrl+S saves to the
  document's own device with the usual checks. The selection is tracked, so
  edits made meanwhile do not misplace it.
- AI assistant: *Run…* on command blocks. It shows the terminal, host, folder
  and exact command first; nothing runs without the second click. Switching an
  answer to another terminal is a separate, explicit step.
- Terminal folder: local shells are read from the system (Linux); SSH shells
  are taken from OSC 7 or a `user@host: dir` window title. Shown in the AI panel
  and sent with questions ("unknown" when the shell reports nothing).
- Session colours: open connections never share a colour at a glance. A profile
  colour is kept unless an earlier open connection already shows a similar one;
  then that connection takes the theme colour furthest from those in use (the
  profile row's swatch shows the colour in use, with a note).
- Fixes: opening the same file twice at once (double-click) no longer fails
  with "model already exists"; the AI panel stays at the bottom when switching
  terminals; the connection picker's arrow no longer covers its text.

### Tests
- `npm run check:session`: session colours on all 26 themes (3:1 on the panel,
  first four clearly apart).
- Rust: file operation scripts quote paths, refuse overwrites and recursive
  deletes; the identity guard is run under `sh` (same machine passes, another
  stops with WRONG_DEVICE).
