// Files dragged in from the desktop (file manager, editor tabs...).
//
// Tauri delivers OS file drops as webview events with real local paths, so the
// browser's own drag-and-drop never sees them. Where the pointer is decides
// what happens:
//   - SSH terminal: upload to the folder the shell last reported, after a
//     confirm that names the connection and folder (the shell might be inside
//     a nested ssh/sudo, so the user checks the destination first);
//   - Remote file browser: upload to the folder it shows;
//   - local terminal: type the shell-quoted paths at the prompt (no Enter);
//   - serial terminal: send with ZModem only when the device is waiting (rz).
// Uploads never overwrite: the backend refuses names that already exist.
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { backend } from './backend';
import { remoteUpload, targetLabel } from './session';
import { errText, getState, notify, setState, type Session } from './store';
import { sendToSession } from './term/manager';
import { shellQuote, sshDropDir } from './util/parse';

type Action =
  | { kind: 'upload-remote'; target: string; dir: string; label: string }
  | { kind: 'upload-ssh'; s: Session; dir: string; display: string }
  | { kind: 'paste-local'; s: Session }
  | { kind: 'zmodem'; s: Session }
  | { kind: 'none'; why: string };

function actionAt(x: number, y: number): { el: HTMLElement | null; act: Action } {
  const hit = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-drop-sid], [data-drop-remote]') ?? null;
  if (!hit) return { el: null, act: { kind: 'none', why: '' } };
  const st = getState();
  if (hit.dataset.dropRemote) {
    const dir = hit.dataset.dropDir ?? '';
    if (!dir) return { el: hit, act: { kind: 'none', why: 'Open a folder first' } };
    if (hit.dataset.dropLive !== '1') return { el: hit, act: { kind: 'none', why: 'Not connected' } };
    return { el: hit, act: { kind: 'upload-remote', target: hit.dataset.dropRemote, dir, label: targetLabel(st, hit.dataset.dropRemote) } };
  }
  const s = st.sessions.find((x) => x.sid === hit.dataset.dropSid);
  if (!s || s.state !== 'connected') return { el: hit, act: { kind: 'none', why: 'This session is not connected' } };
  if (s.kind === 'local') return { el: hit, act: { kind: 'paste-local', s } };
  if (s.kind === 'serial') {
    return s.xfer?.state === 'upload-request'
      ? { el: hit, act: { kind: 'zmodem', s } }
      : { el: hit, act: { kind: 'none', why: 'Serial: start rz on the device first, then drop (ZModem)' } };
  }
  if (!s.remote) return { el: hit, act: { kind: 'none', why: 'No file access for this session' } };
  const { dir, display } = sshDropDir(s.cwd?.path);
  return { el: hit, act: { kind: 'upload-ssh', s, dir, display } };
}

function hint(act: Action, n: number) {
  const files = n === 1 ? '1 file' : `${n} files`;
  switch (act.kind) {
    case 'upload-remote': return `Upload ${files} to ${act.label}:${act.dir}`;
    case 'upload-ssh': return `Upload ${files} to ${act.s.label}:${act.display}`;
    case 'paste-local': return n === 1 ? 'Insert the path' : `Insert ${n} paths`;
    case 'zmodem': return `Send ${files} with ZModem`;
    case 'none': return act.why;
  }
}

let armed: HTMLElement | null = null;
function arm(el: HTMLElement | null, text: string, ok: boolean) {
  if (armed && armed !== el) {
    armed.classList.remove('drop-armed', 'drop-refused');
    delete armed.dataset.dropHint;
  }
  armed = el;
  if (!el) return;
  el.classList.toggle('drop-armed', ok);
  el.classList.toggle('drop-refused', !ok);
  el.dataset.dropHint = text;
}

async function perform(act: Action, paths: string[]) {
  switch (act.kind) {
    case 'upload-remote':
      notify(`Uploading ${paths.length} file(s) to ${act.label}:${act.dir}…`, 'info');
      await remoteUpload(act.target, act.dir, paths);
      return;
    case 'upload-ssh':
      setState({
        dropPrompt: { sid: act.s.sid, target: act.s.remote!, label: act.s.label, dir: act.dir, display: act.display, files: paths },
      });
      return;
    case 'paste-local':
      await sendToSession(act.s.sid, paths.map(shellQuote).join(' ') + ' ');
      return;
    case 'zmodem':
      await backend.zmodemSend(act.s.sid, paths).catch((e) => notify(errText(e)));
      return;
    case 'none':
      if (act.why) notify(act.why, 'info');
  }
}

/** Confirmed from the prompt bar. */
export async function confirmDrop() {
  const p = getState().dropPrompt;
  if (!p) return;
  setState({ dropPrompt: null });
  notify(`Uploading ${p.files.length} file(s) to ${p.label}:${p.display}…`, 'info');
  await remoteUpload(p.target, p.dir, p.files);
}

export function cancelDrop() {
  setState({ dropPrompt: null });
}

/** Starts listening for desktop file drops (desktop Tauri builds only). */
export function installFileDrop(): () => void {
  if (!('__TAURI_INTERNALS__' in window)) return () => {};
  let paths: string[] = [];
  let off: (() => void) | null = null;
  let disposed = false;
  getCurrentWebview()
    .onDragDropEvent((e) => {
      const ev = e.payload;
      if (ev.type === 'leave') {
        arm(null, '', false);
        return;
      }
      if (ev.type === 'enter') paths = ev.paths;
      // Positions are physical pixels relative to the webview.
      const r = window.devicePixelRatio || 1;
      const { el, act } = actionAt(ev.position.x / r, ev.position.y / r);
      if (ev.type === 'drop') {
        arm(null, '', false);
        const dropped = ev.paths.length ? ev.paths : paths;
        paths = [];
        if (dropped.length) void perform(act, dropped);
        return;
      }
      arm(el, hint(act, paths.length || 1), act.kind !== 'none');
    })
    .then((u) => (disposed ? u() : (off = u)))
    .catch(() => {});
  return () => {
    disposed = true;
    off?.();
  };
}
