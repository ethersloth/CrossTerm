# Sessions, remote documents and Follow Active Session

CrossTerm keeps two identities apart:

| Identity | What it is | Lives |
|---|---|---|
| **Connection** (target) | a saved profile id, or `alias:<host>` from `~/.ssh/config` | as long as the profile |
| **Session** (sid) | one SSH transport (a terminal plus its shared OpenSSH master) | until it closes |

Remote documents, the Remote browser state and the connection colour belong to
the **connection**, so they survive a reconnect. The terminal tab belongs to the
**session**.

## Where a remote document saves

A remote document records, when it opens:

- the connection (profile id or alias) and its name;
- the session it came from;
- `user@host[:port]` as configured;
- the identity of the machine that answered: `host name | machine-id | lowest MAC`
  (MACs tell apart devices cloned from one image, which often share the rest).

Ctrl+S always writes through that connection. The selected terminal, the
selected profile and the Remote browser are never consulted. The write is one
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

## Follow Active Session

On by default (Settings → Workspace, or FOLLOW in the Remote header).

| You click | With Follow on |
|---|---|
| a remote editor tab | its connection is selected, its folder shown in Remote with the file selected, its terminal brought forward (keyboard stays in the editor) |
| a terminal tab | its connection is selected and Remote shows its folder as you left it |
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
