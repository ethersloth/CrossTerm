# Sessions, remote documents and Follow Active Session

CrossTerm keeps two identities apart:

| Identity | What it is | Lives |
|---|---|---|
| **Connection** (target) | a saved profile id, or `alias:<host>` from `~/.ssh/config` | as long as the profile |
| **Session** (sid) | one terminal on that connection: its own shell, folder and history, numbered #1, #2, … per connection | until its tab closes |

The connection colour belongs to the **connection**. A terminal tab, its
browser folder and the documents opened through it belong to the **session**;
they survive a Disconnect / Reconnect of that tab.

## Several sessions per connection

Double-click a connection to bring its most recent session forward (or open
one). For another independent shell on the same device use **+ → New Session:
<name>**, the connection's right-click menu (**Open New Terminal Tab**), or a
tab's **Duplicate Session**. Sessions are numbered #1, #2, … within their
connection; a closed number is reused by the next session. Double-click a tab
(or **Rename Tab…**) to give it your own name (Esc cancels; an empty name restores
the default).

| Menu | Items |
|---|---|
| Connection (right-click in Connections) | Show Active Terminal · Open New Terminal Tab · Browse Remote Files · the list of its sessions · Edit / Save as Profile · Disconnect All Sessions |
| Terminal tab | Duplicate Session · Rename Tab… · Browse Session Files · Show in (or Move to) Command Center · Move Tab Left / Right · Reconnect Session · Close Tab · Close Other Tabs · Disconnect Session |

A connection row shows how many sessions are open. **Disconnect** ends the
remote shell but keeps the tab (and its scrollback) for Reconnect; **Close**
removes it. Both ask first when the session has documents with unsaved changes
or transfers it started, and say what happens to them.

### How sessions share one SSH connection

All sessions of a connection share one authenticated OpenSSH connection
(`ControlMaster`, kept 60 s after the last user), each on its own channel:
you log in once, and opening #2 is instant. File listing, opening, saving,
uploads, downloads and metrics are separate short channels on the same
connection, so they never type into a terminal.

The shared connection is started in the background before the first terminal
(non-interactively: keys and agent only). That way closing the tab that opened
it, or typing `exit` there, does not cut off the other tabs, even through a
ProxyJump or ProxyCommand helper. If the host needs a password, a key
passphrase or a host-key answer, the first terminal opens the connection
interactively as before; it then carries the shared connection, and closing
it ends the others (the same is true of OpenSSH outside CrossTerm).

Device metrics poll one device at a time: the one the active session is on,
over the shared connection. Two sessions of one device share the same loop and
graphs; switching between them does not start a second poll.

## Where a remote document saves

A remote document records, when it opens:

- the connection (profile id or alias) and its name;
- the session it came from;
- `user@host[:port]` as configured;
- the identity of the machine that answered: `host name | machine-id | lowest MAC`
  (MACs tell apart devices cloned from one image, which often share the rest).

Ctrl+S writes through that session. The selected terminal, the selected
profile and the Remote browser are never consulted. If the session is no longer
connected, nothing is written silently through another one: the bar above the
editor offers **Reconnect #n**, **Save through <other session of the same
connection>** (the document is then bound to that session; the device identity
check below still applies), and **Save a local copy…** (writes the buffer to a
file on this computer; the document stays bound to its device). The write is one
`sh` command on the device that first checks the identity, then (unless you
chose Overwrite) the modification time, then writes a temp file with the same
mode and renames it over the original.

| State | Shown as | What you can do |
|---|---|---|
| Unsaved | ● on the tab | Ctrl+S |
| Disconnected | OFFLINE on the tab, bar above the editor | edits are kept; Reconnect |
| Changed on the device | CHANGED | Reload (asks if you have edits) / Keep mine |
| Save conflict | bar | Overwrite on <device> / Load theirs / Decide later |
| Different device answers | OTHER DEVICE, red bar | saving is blocked; Copy my version / Check again |

OpenSSH still verifies host keys from `known_hosts`; CrossTerm never accepts a
changed host key. The identity check is an extra guard for the cases where the
key matches but the machine differs (an address reassigned, cloned images).

## Colours

Each open connection gets one of eight accent colours generated from the active
theme's accent (or the profile's own colour if you set one). A connection keeps
its colour between runs unless another open connection holds it. Open
connections never look alike: if two profiles are set to the same (or a very
similar) colour, the one opened first keeps it and the other takes the theme
colour furthest from those in use while both are open; its profile row says so. Colour is
always paired with the connection's name. `npm run check:session` checks every
built-in theme.

## File browser (Remote / Local)

The panel at the bottom left has three tabs: the project folder, **Remote** (or
**Local**, when it shows this computer) and **Commands**. Each session keeps
its own folder there. The header names the session (drop-down to pick
another), its pane in the Command Center (P1–P4) and FOLLOW or PINNED.

- **Folder button** on every Command Center pane header (before Switch): shows
  that pane's session in the browser, pinned to it. SSH panes list the
  device; local panes list this computer. Disabled for empty and serial
  panes; a disconnected SSH session shows its last listing with Reconnect.
- **PINNED**: the browser stays on that session while you click around. Click
  the chip to follow the active session again.
- In the Local view, files inside the project folder open in the editor;
  elsewhere use Show in File Manager.

## Downloads and the transfer manager

Right-click a remote file or folder (Ctrl/Shift-click to select several) →
**Download to Local Machine…**. One file opens a Save As dialog; anything else
asks for a folder. The dialog starts in the last folder that worked, else
Downloads. Existing names ask **Overwrite / Rename / Skip / Cancel** (with
*apply to all*); Rename keeps both as `name (1).ext`.

- Files stream to `<name>.<random>.ct2part` and get their real name only when
  the byte count matches; a cancelled, failed or stalled download (no data for
  60 s) leaves nothing behind.
- Folders are copied recursively with their structure. Symbolic links inside
  are not followed (a selected link to a file downloads its contents), and
  pipes, devices and unreadable files are listed as not copied. Names that
  would escape the chosen folder (`..`, `/`, `\`, NUL, and on Windows the
  characters it forbids) are refused.
- Uploads and downloads share one list: the ⇅ button in the title bar (count
  or overall %) opens it. Each row shows direction, connection and session,
  source and destination, progress, speed and time left; finished rows offer
  Open File / Show in Folder (downloads), Retry (failed or cancelled) and
  Dismiss. A transfer keeps running when you switch workspaces or close a
  different tab of the same connection.

## Follow Active Session

On by default (Settings → Workspace, or FOLLOW in the Remote header).

| You click | With Follow on |
|---|---|
| a remote editor tab | its connection is selected, its folder shown in Remote with the file selected, its terminal brought forward (keyboard stays in the editor) |
| a terminal tab | its connection is selected and Remote shows that session's folder as you left it |
| a connection | its open terminal comes forward and Remote shows its files |

Following only happens in response to a click, so panels cannot trigger each
other. With Follow off every panel stays where you put it; identity marks and
the save rules are the same.

## AI assistant

The assistant panel lists the terminal (with its folder), file and Remote
browser targets separately and says when the file and terminal are on different
machines. Each answer is labelled with the target it was asked for.

| Block in the answer | Actions |
|---|---|
| ```` ```file ```` | *Review change to [Conn] name*: a diff of the whole file |
| ```` ```selection ```` | *Review change to selection in…*: only the code selected when you asked (tracked through later edits) |
| anything else | Copy · Insert into <terminal> (no Enter) · Run… (shows terminal, host, folder and command; runs on the second click) |

Applying a reviewed change edits the editor buffer only; Ctrl+S then saves to
the document's own device with the identity and conflict checks. Using another
terminal for an answer's commands is a separate step that names both. The
assistant never runs commands or writes files on its own.

### Terminal folder

| Session | Source |
|---|---|
| Local shell (Linux) | read from the system (`/proc/<pid>/cwd`), exact |
| SSH | what the remote shell reports: OSC 7 (`file://host/path`, sent by many shell setups) or a `user@host: dir` window title (Debian/Ubuntu/Fedora defaults); shown with "(as reported by the shell)" |
| Serial, or a shell that reports nothing | "unknown" |
