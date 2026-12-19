// Audio feedback. Plays short sounds for typing and app events, from the
// built-in synthesiser or from an imported sound pack (package.json with
// keydown / keystroke / command definitions, the format keyboard-sound packs
// use). Everything is off until the user turns it on in Appearance → Sounds.
// Nothing is recorded or sent anywhere; files are read from CrossTerm's config
// folder and decoded with WebAudio.

import { backend, type SoundPackFiles } from '../backend';
import { getState, subscribe } from '../store';
import type { SoundEvent, SoundPrefs } from '../theme/appearance';

export interface SoundPack {
  id: string;
  name: string;
  description: string;
  files: string[];
  keydown: Record<string, string[]>;
  keystroke: Record<string, string[]>;
  command: Record<string, string[]>;
}

/** Pack command names for CrossTerm events (core:* are the usual editor names). */
export const EVENT_COMMANDS: Record<Exclude<SoundEvent, 'key' | 'enter'>, string> = {
  paste: 'core:paste',
  save: 'core:save',
  connect: 'crossterm:connect',
  disconnect: 'crossterm:disconnect',
  bell: 'crossterm:bell',
  error: 'crossterm:error',
  dialog: 'crossterm:dialog',
  theme: 'crossterm:theme',
};

export const EVENT_LABELS: Record<SoundEvent, string> = {
  key: 'Key press',
  enter: 'Enter',
  paste: 'Paste',
  save: 'File saved',
  connect: 'Session connected',
  disconnect: 'Session ended',
  bell: 'Terminal bell',
  error: 'Error',
  dialog: 'Dialog opened',
  theme: 'Theme changed',
};

const TYPING: SoundEvent[] = ['key', 'enter'];

// ------------------------------------------------------------------ packs

let packs: SoundPack[] = [];
const packSubs = new Set<() => void>();

const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 200) : []);

/** Reads a pack's package.json; unknown parts are ignored. */
export function parsePack(p: SoundPackFiles): SoundPack {
  const out: SoundPack = { id: p.id, name: p.id, description: '', files: p.files, keydown: {}, keystroke: {}, command: {} };
  try {
    const m = JSON.parse(p.manifest);
    if (typeof m.name === 'string') out.name = m.name.slice(0, 64);
    if (typeof m.description === 'string') out.description = m.description.slice(0, 200);
    for (const d of Array.isArray(m.definitions) ? m.definitions : []) {
      const kind: unknown = d?.type;
      if ((kind !== 'keydown' && kind !== 'keystroke' && kind !== 'command') || typeof d.events !== 'object' || !d.events) continue;
      for (const [k, v] of Object.entries(d.events)) {
        const key = kind === 'keystroke' ? normCombo(k) : k;
        if (key) out[kind][key] = strList(v);
      }
    }
  } catch {
    /* listed with no definitions */
  }
  return out;
}

export async function loadPacks() {
  try {
    packs = (await backend.soundPacks()).map(parsePack);
  } catch {
    packs = [];
  }
  packSubs.forEach((f) => f());
}
export const soundPacks = () => packs;
export function onPacksChanged(f: () => void) {
  packSubs.add(f);
  return () => void packSubs.delete(f);
}

/** "Ctrl-Shift-V" or "cmd-s" → "ctrl-shift-v" / "meta-s" (fixed modifier order). */
export function normCombo(s: string): string {
  const parts = s.toLowerCase().split('-').filter(Boolean);
  if (!parts.length) return '';
  const key = parts.pop()!;
  const mods = new Set(parts.map((m) => (m === 'cmd' || m === 'super' || m === 'win' ? 'meta' : m === 'control' ? 'ctrl' : m === 'option' ? 'alt' : m)));
  return [...['ctrl', 'alt', 'shift', 'meta'].filter((m) => mods.has(m)), key].join('-');
}

function comboOf(e: KeyboardEvent): string | null {
  if (!e.ctrlKey && !e.altKey && !e.metaKey) return null;
  const key = /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : /^Digit\d$/.test(e.code) ? e.code.slice(5) : e.key.toLowerCase();
  if (['control', 'alt', 'shift', 'meta'].includes(key)) return null;
  return [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift', e.metaKey && 'meta', key].filter(Boolean).join('-');
}

/** "Keypress_12.wav" → "Keypress"; null when the name has no number. */
const groupOf = (f: string) => f.match(/^(.*?)[_ -]?\d+\.[a-z0-9]+$/i)?.[1] ?? null;

/** File-name groups such as Keypress_1…Keypress_34 → "Keypress" (34). */
export function fileGroups(files: string[]): { prefix: string; count: number }[] {
  const m = new Map<string, number>();
  for (const f of files) {
    const g = groupOf(f);
    if (g) m.set(g, (m.get(g) ?? 0) + 1);
  }
  return [...m].filter(([, n]) => n > 1).map(([prefix, count]) => ({ prefix, count }));
}

// ------------------------------------------------------------------ playback

let ctx: AudioContext | null = null;
let master: GainNode | null = null;
let failed = '';
let voices = 0;
const buffers = new Map<string, Promise<AudioBuffer | null>>();
const lastAt: Partial<Record<SoundEvent, number>> = {};

export interface LastSound {
  event: SoundEvent | 'combo';
  source: string;
  error?: string;
}
let recent: LastSound[] = [];
const lastSubs = new Set<() => void>();
/** The last few sounds, newest first. */
export const recentSounds = () => recent;
export function onLastSound(f: () => void) {
  lastSubs.add(f);
  return () => void lastSubs.delete(f);
}
function report(l: LastSound) {
  recent = [l, ...recent].slice(0, 5);
  lastSubs.forEach((f) => f());
}

function audio(): AudioContext | null {
  if (ctx) return ctx;
  try {
    ctx = new AudioContext({ latencyHint: 'interactive' });
    master = ctx.createGain();
    master.connect(ctx.destination);
  } catch (e) {
    failed = `audio output unavailable (${e instanceof Error ? e.message : String(e)})`;
    ctx = null;
  }
  return ctx;
}

function decode(pack: string, file: string): Promise<AudioBuffer | null> {
  const k = `${pack}/${file}`;
  let p = buffers.get(k);
  if (!p) {
    p = backend
      .soundRead(pack, file)
      .then((bytes) => audio()!.decodeAudioData(bytes))
      .catch((e) => {
        report({ event: 'key', source: file, error: `could not play ${file}: ${e instanceof Error ? e.message : String(e)}` });
        return null;
      });
    if (buffers.size > 300) buffers.delete(buffers.keys().next().value!);
    buffers.set(k, p);
  }
  return p;
}

const pick = <T,>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];

async function playFile(pack: SoundPack, file: string, gain: number) {
  if (!pack.files.includes(file)) return; // e.g. a "Silent.wav" placeholder: silence on purpose
  const c = audio();
  if (!c || !master) return;
  const buf = await decode(pack.id, file);
  if (!buf || voices >= 6) return;
  const src = c.createBufferSource();
  const g = c.createGain();
  g.gain.value = gain;
  src.buffer = buf;
  src.connect(g).connect(master);
  voices++;
  src.onended = () => voices--;
  src.start();
}

// ------------------------------------------------------------ synthesiser

function tone(c: AudioContext, out: AudioNode, t: number, freq: number, dur: number, type: OscillatorType, level: number, to?: number) {
  const o = c.createOscillator();
  const g = c.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (to) o.frequency.exponentialRampToValueAtTime(to, t + dur);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(level, t + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(out);
  o.start(t);
  o.stop(t + dur + 0.02);
}

function click(c: AudioContext, out: AudioNode, t: number, level: number) {
  const n = Math.floor(c.sampleRate * 0.018);
  const b = c.createBuffer(1, n, c.sampleRate);
  const d = b.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 4);
  const s = c.createBufferSource();
  const f = c.createBiquadFilter();
  const g = c.createGain();
  s.buffer = b;
  f.type = 'bandpass';
  f.frequency.value = 1800 + Math.random() * 2200;
  f.Q.value = 1.2;
  g.gain.value = level;
  s.connect(f).connect(g).connect(out);
  s.start(t);
}

/** CrossTerm's own sounds, generated on the fly (no audio files). */
export function synth(ev: SoundEvent, gain: number) {
  const c = audio();
  if (!c || !master) return;
  const out = c.createGain();
  out.gain.value = gain;
  out.connect(master);
  const t = c.currentTime + 0.005;
  switch (ev) {
    case 'key': click(c, out, t, 0.9); break;
    case 'enter': tone(c, out, t, 880, 0.05, 'square', 0.08); tone(c, out, t + 0.06, 660, 0.07, 'square', 0.07); break;
    case 'paste': click(c, out, t, 0.8); click(c, out, t + 0.045, 0.7); break;
    case 'save': tone(c, out, t, 520, 0.14, 'sine', 0.3, 1040); break;
    case 'connect': [523, 659, 784].forEach((f, i) => tone(c, out, t + i * 0.075, f, 0.11, 'triangle', 0.28)); break;
    case 'disconnect': [784, 659, 523].forEach((f, i) => tone(c, out, t + i * 0.075, f, 0.11, 'triangle', 0.24)); break;
    case 'bell': tone(c, out, t, 1320, 0.22, 'sine', 0.22); break;
    case 'error': tone(c, out, t, 150, 0.24, 'sawtooth', 0.12); tone(c, out, t + 0.02, 155, 0.22, 'square', 0.05); break;
    case 'dialog': tone(c, out, t, 1180, 0.04, 'sine', 0.18); break;
    case 'theme': tone(c, out, t, 300, 0.22, 'triangle', 0.22, 1200); break;
  }
}

// ------------------------------------------------------------ resolution

/** What the pack itself plays for an event (file names, possibly empty). */
export function packDefault(p: SoundPack, ev: SoundEvent, keyCode?: number): string[] | null {
  if (ev === 'key') return (keyCode !== undefined && p.keydown[String(keyCode)]) || p.keydown.default || null;
  if (ev === 'enter') return p.keydown['13'] ?? p.keydown.default ?? null;
  return p.command[EVENT_COMMANDS[ev]] ?? null;
}

type Plan = { kind: 'synth' } | { kind: 'files'; pack: SoundPack; files: string[] } | null;

function plan(prefs: SoundPrefs, ev: SoundEvent, keyCode?: number): Plan {
  const p = packs.find((x) => x.id === prefs.pack);
  if (!p) return prefs.pack === 'synth' || !prefs.pack ? { kind: 'synth' } : null;
  const choice = prefs.map[p.id]?.[ev];
  if (choice === 'off') return null;
  if (choice === 'synth') return { kind: 'synth' };
  if (choice?.startsWith('file:')) return { kind: 'files', pack: p, files: [choice.slice(5)] };
  if (choice?.startsWith('group:')) {
    const pre = choice.slice(6);
    return { kind: 'files', pack: p, files: p.files.filter((f) => groupOf(f) === pre) };
  }
  const files = packDefault(p, ev, keyCode);
  return files ? { kind: 'files', pack: p, files } : null;
}

const MIN_GAP: Partial<Record<SoundEvent, number>> = { key: 25, theme: 150, error: 400, dialog: 120, bell: 120 };

/** Plays the sound for an event, if sounds are on and the event's group is on. */
export function playEvent(ev: SoundEvent, opts: { keyCode?: number; test?: boolean } = {}) {
  const prefs = getState().appearance.sound;
  if (!opts.test && (!prefs.enabled || !(TYPING.includes(ev) ? prefs.typing : prefs.events))) return;
  const now = performance.now();
  if (!opts.test && now - (lastAt[ev] ?? 0) < (MIN_GAP[ev] ?? 0)) return;
  lastAt[ev] = now;
  const pl = plan(prefs, ev, opts.keyCode);
  const gain = prefs.volume * (ev === 'key' ? 0.7 : 1);
  if (!pl) return report({ event: ev, source: 'silent' });
  if (!audio()) return report({ event: ev, source: '', error: failed });
  if (ctx?.state === 'suspended') ctx.resume().catch(() => {});
  if (pl.kind === 'synth') {
    synth(ev, gain);
    return report({ event: ev, source: 'built-in' });
  }
  const file = pl.files.length ? pick(pl.files) : '';
  if (!file || !pl.pack.files.includes(file)) return report({ event: ev, source: file ? `${file} (not in pack: silent)` : 'silent' });
  void playFile(pl.pack, file, gain);
  report({ event: ev, source: file });
}

function onKeyDown(e: KeyboardEvent) {
  const prefs = getState().appearance.sound;
  if (!prefs.enabled || !prefs.typing || e.repeat) return;
  const combo = comboOf(e);
  if (combo) {
    // Shortcuts make no typing sound; a pack may give some of them one.
    const p = packs.find((x) => x.id === prefs.pack);
    const files = p?.keystroke[combo];
    if (p && files?.length) {
      const f = pick(files);
      if (p.files.includes(f)) void playFile(p, f, prefs.volume);
      report({ event: 'combo', source: `${combo} → ${f}` });
    }
    return;
  }
  if (['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(e.key)) return;
  playEvent(e.key === 'Enter' ? 'enter' : 'key', { keyCode: e.keyCode });
}

// App events, from state changes: sessions, dialogs, error notices, theme.
const seen = new Map<string, string>();
let prevDialog: unknown = null;
let prevNotice: unknown = null;
let prevTheme = '';
function watch() {
  const s = getState();
  const live = new Set<string>();
  for (const x of s.sessions) {
    live.add(x.sid);
    const was = seen.get(x.sid);
    if (was === x.state) continue;
    seen.set(x.sid, x.state);
    if (x.state === 'connected' && was === 'connecting') playEvent('connect');
    else if (x.state === 'closed' && was === 'connected') playEvent('disconnect');
    else if (x.state === 'error' && was) playEvent('error');
  }
  for (const [sid, st] of seen) {
    if (live.has(sid)) continue;
    seen.delete(sid);
    if (st === 'connected') playEvent('disconnect'); // tab closed while connected
  }
  if (s.dialog && !prevDialog) playEvent('dialog');
  prevDialog = s.dialog;
  if (s.notice && s.notice !== prevNotice && s.notice.kind === 'error') playEvent('error');
  prevNotice = s.notice;
  if (prevTheme && s.theme !== prevTheme) playEvent('theme');
  prevTheme = s.theme;
}

let installed = false;
/** Listeners for keys, paste and app events; call once. */
export function installSounds() {
  if (installed) return;
  installed = true;
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('paste', () => playEvent('paste'), true);
  prevTheme = getState().theme;
  subscribe(watch);
  void loadPacks();
}
