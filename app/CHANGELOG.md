# Changelog (CrossTerm 2.0, Tauri app)

## Unreleased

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

### Tests
- `npm run check:session`: session colours on all 26 themes (3:1 on the panel,
  first four clearly apart).
- Rust: file operation scripts quote paths, refuse overwrites and recursive
  deletes; the identity guard is run under `sh` (same machine passes, another
  stops with WRONG_DEVICE).
