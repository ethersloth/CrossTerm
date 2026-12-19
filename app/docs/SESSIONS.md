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
its colour between runs unless another open connection holds it. Colour is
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

The assistant panel lists the terminal, file and Remote browser targets
separately and says when the file and terminal are on different machines. Each
answer is labelled with the target it was asked for; its command blocks can be
copied or typed (without Enter) into that terminal. Typing into a different
terminal needs a second click that names both. The assistant never runs
commands or edits files.
