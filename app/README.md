# CrossTerm 2.0 — Tauri spike

Visual and architectural spike for CrossTerm 2.0 on Tauri 2 + React/TypeScript,
xterm.js and Monaco. The legacy Qt app in the repository root is untouched.

## Run the browser preview

```sh
cd app
npm install
npm run dev        # http://127.0.0.1:5173
```

The preview uses `dev-bridge/plugin.mjs`, a dev-server-only bridge that gives the
page a real local PTY, real project files (the repository root, or
`CROSSTERM_PROJECT=/path`), real local telemetry from /proc, and the assistant.
The bridge accepts only same-origin WebSocket connections carrying a per-run
token, and binds to 127.0.0.1.

## What is real in the spike

- Local shell in xterm.js (node-pty in the preview; Rust `portable-pty` in Tauri).
- SSH sessions for hosts in `~/.ssh/config`, using the system OpenSSH binary, so
  host-key checks stay with OpenSSH.
- Project explorer and Monaco editor on local files: open, edit, Ctrl+S with an
  atomic write and a changed-on-disk check.
- Device metrics: CPU, memory, rootfs, network rate, load, uptime and temperature
  from /proc, /sys and statfs. Remote metrics are not collected yet.
- AI assistant: drives the user's own `claude` (tools limited to Read/Grep/Glob)
  or `codex exec --sandbox read-only`. Context (target, file, selection) is shown
  and sent only when the context box is ticked. Terminal output is never sent.
- Splash: each line is a real startup step; nothing pads the duration.

## Not yet

- Native Tauri shell (`src-tauri`): needs `webkit2gtk4.1-devel` and friends.
- Serial sessions, saved profiles/legacy import, SFTP and remote editing.
- Inline ghost-text completion (Copilot language server / OpenAI / local model).
- Drag-and-drop docking and the 2×2 Command Center split.

Screenshots: `../docs/screenshots/tauri-spike/`.
