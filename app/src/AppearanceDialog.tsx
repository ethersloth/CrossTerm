// Appearance settings: theme browser with live preview, CRT effects,
// typography and density, automatic light/dark switching, and the custom
// theme editor. Every change previews live across the whole app; Cancel (or
// Escape) restores what was there, Save persists it.

import { useEffect, useMemo, useRef, useState } from 'react';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import { backend } from './backend';
import { Field, Modal, ThemeSelect } from './Dialogs';
import { errText, getState, notify, saveAppearance, setAppearance, setPreviewing, setState, useStore } from './store';
import {
  ANSI_NAMES, CATEGORIES, UI_KEYS, allThemes, customThemes, isBuiltIn, setCustomThemes, themeById,
  type CrtLevels, type EditorColours, type Syntax, type ThemeDef,
} from './theme/themes';
import { FONTS, SOUND_EVENTS, crtLevels, crtVars, fontInstalled, type Appearance, type CursorStyle, type Density, type SoundEvent, type SoundPrefs } from './theme/appearance';
import { EVENT_LABELS, fileGroups, loadPacks, onLastSound, onPacksChanged, packDefault, playEvent, recentSounds, soundPacks, type SoundPack } from './sound/sounds';
import { duplicate, exportJson, importJson, newCustomId, toStore } from './theme/custom';
import { hex6, isColour } from './theme/colour';
import { CrtFx } from './ui/CrtFx';

type Section = 'themes' | 'effects' | 'type' | 'auto' | 'custom' | 'sounds';
const SECTIONS: { id: Section; label: string }[] = [
  { id: 'themes', label: 'Themes' },
  { id: 'effects', label: 'CRT effects' },
  { id: 'type', label: 'Fonts & layout' },
  { id: 'auto', label: 'Automatic switching' },
  { id: 'custom', label: 'Custom themes' },
  { id: 'sounds', label: 'Sounds' },
];

const CRT_SLIDERS: { key: keyof CrtLevels; label: string }[] = [
  { key: 'scanlines', label: 'Scanlines' },
  { key: 'glow', label: 'Phosphor glow' },
  { key: 'curvature', label: 'Screen curvature' },
  { key: 'vignette', label: 'Vignette' },
  { key: 'noise', label: 'Screen noise' },
];

/** Theme tokens as inline CSS variables, so a preview shows that theme whatever the app uses. */
const vars = (t: ThemeDef) => ({ ...t.ui } as React.CSSProperties);

// ---------------------------------------------------------------- sounds

function describeDefault(p: SoundPack, ev: SoundEvent) {
  const files = packDefault(p, ev);
  if (!files || !files.length) return 'none';
  const present = files.filter((f) => p.files.includes(f));
  if (!present.length) return 'silent';
  return present.length === 1 ? present[0] : `${present.length} sounds`;
}

function SoundsSection({ prefs, set }: { prefs: SoundPrefs; set: (p: Partial<SoundPrefs>) => void }) {
  const [packs, setPacks] = useState(soundPacks());
  useEffect(() => onPacksChanged(() => setPacks(soundPacks())), []);
  const [recent, setRecent] = useState(recentSounds());
  useEffect(() => onLastSound(() => setRecent(recentSounds())), []);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const pack = packs.find((p) => p.id === prefs.pack) ?? null;
  const choices = (pack && prefs.map[pack.id]) || {};
  const groups = pack ? fileGroups(pack.files) : [];
  const combos = pack ? Object.keys(pack.keystroke) : [];

  const setChoice = (ev: SoundEvent, v: string) => {
    if (!pack) return;
    const next = { ...choices };
    if (v) next[ev] = v;
    else delete next[ev];
    set({ map: { ...prefs.map, [pack.id]: next } });
  };
  const importPack = async (directory: boolean) => {
    setMsg(null);
    const path = await openDialog(directory ? { multiple: false, directory: true } : { multiple: false, directory: false, filters: [{ name: 'Sound pack (.zip or package.json)', extensions: ['zip', 'json'] }] });
    if (typeof path !== 'string') return;
    setBusy(true);
    try {
      const names = await backend.soundPackImport(path);
      await loadPacks();
      const first = soundPacks().find((p) => p.name === names[0]);
      if (first) set({ pack: first.id, enabled: true });
      setMsg(`Imported ${names.map((n) => `“${n}”`).join(', ')}`);
    } catch (e) {
      setMsg(`Import failed: ${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const removePack = async () => {
    if (!pack) return;
    try {
      await backend.soundPackRemove(pack.id);
      const { [pack.id]: _gone, ...rest } = prefs.map;
      set({ pack: 'synth', map: rest });
      setConfirm(false);
      await loadPacks();
      setMsg(`Removed “${pack.name}”`);
    } catch (e) {
      setMsg(`Not removed: ${errText(e)}`);
    }
  };

  return (
    <>
      <label className="switch-row">
        <input type="checkbox" checked={prefs.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
        <span><b>Sound feedback</b> <span className="muted">· short sounds for typing and app events; nothing is recorded</span></span>
      </label>
      <fieldset className="ap-group" disabled={!prefs.enabled}>
        <label className="slider-row">
          <span>Volume</span>
          <input type="range" min={0} max={1} step={0.05} value={prefs.volume} onChange={(e) => set({ volume: Number(e.target.value) })} />
          <span className="slider-val">{Math.round(prefs.volume * 100)}%</span>
        </label>
        <label className="switch-row"><input type="checkbox" checked={prefs.typing} onChange={(e) => set({ typing: e.target.checked })} /><span>Typing <span className="muted">· keys, Enter and key combinations</span></span></label>
        <label className="switch-row"><input type="checkbox" checked={prefs.events} onChange={(e) => set({ events: e.target.checked })} /><span>App events <span className="muted">· paste, save, connect, session end, bell, errors, dialogs, theme changes</span></span></label>

        <div className="subhead">Sound pack</div>
        <div className="custom-bar">
          <select value={pack ? pack.id : 'synth'} onChange={(e) => { setConfirm(false); set({ pack: e.target.value }); }} aria-label="Sound pack">
            <option value="synth">Built-in (synthesised)</option>
            {packs.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button className="btn" disabled={busy} onClick={() => importPack(false)}>Import .zip…</button>
          <button className="btn" disabled={busy} onClick={() => importPack(true)}>Import folder…</button>
          <span className="spacer" />
          {pack && (confirm ? (
            <>
              <span className="muted small">Remove “{pack.name}”?</span>
              <button className="btn danger" onClick={removePack}>Remove</button>
              <button className="btn" onClick={() => setConfirm(false)}>Keep</button>
            </>
          ) : <button className="btn danger" onClick={() => setConfirm(true)}>Remove…</button>)}
        </div>
        {msg && <div className={`field-note ${msg.startsWith('Import failed') || msg.startsWith('Not removed') ? 'err' : ''}`}>{msg}</div>}
        <div className="field-note">
          {pack
            ? <>{pack.description || pack.name} · {pack.files.length} sounds{combos.length ? ` · also plays on ${combos.slice(0, 6).join(', ')}${combos.length > 6 ? '…' : ''}` : ''}</>
            : 'CrossTerm’s own sounds, generated as they play. Import a sound pack (a .zip or folder with package.json and its audio files) to use recorded sounds.'}
        </div>

        <div className="subhead">Events</div>
        <div className="sound-rows">
          {SOUND_EVENTS.map((ev) => (
            <div key={ev} className="sound-row">
              <span>{EVENT_LABELS[ev]}</span>
              {pack ? (
                <select value={choices[ev] ?? ''} onChange={(e) => setChoice(ev, e.target.value)} aria-label={`Sound for ${EVENT_LABELS[ev]}`}>
                  <option value="">Pack’s own ({describeDefault(pack, ev)})</option>
                  <option value="off">Off</option>
                  <option value="synth">Built-in sound</option>
                  {groups.length > 0 && <optgroup label="Any of">{groups.map((g) => <option key={g.prefix} value={`group:${g.prefix}`}>{g.prefix} ({g.count})</option>)}</optgroup>}
                  <optgroup label="One sound">{pack.files.map((f) => <option key={f} value={`file:${f}`}>{f}</option>)}</optgroup>
                </select>
              ) : <span className="muted small">Built-in</span>}
              <button className="btn tiny" onClick={() => playEvent(ev, { test: true })} aria-label={`Play ${EVENT_LABELS[ev]}`}>Play</button>
            </div>
          ))}
        </div>
        <div className="field-note" aria-live="polite">
          Recent sounds: {recent.length ? recent.map((l, i) => (
            <span key={i} className="sound-recent">{l.event === 'combo' ? 'Key combination' : EVENT_LABELS[l.event]} → {l.error ? <span className="err">{l.error}</span> : l.source}</span>
          )) : 'none yet'}
        </div>
        <div className="field-note">Imported packs are copied into CrossTerm’s config folder and stay on this computer. Besides keydown, keystroke and core:save, a pack’s package.json can name sounds for the commands crossterm:connect, crossterm:disconnect, crossterm:bell, crossterm:error, crossterm:dialog, crossterm:theme and core:paste.</div>
      </fieldset>
    </>
  );
}

// ---------------------------------------------------------------- thumbnails

function Thumb({ t }: { t: ThemeDef }) {
  const a = t.term;
  return (
    <div className="thumb" style={{ background: t.ui['--bg'], borderColor: t.ui['--frame'] }} aria-hidden="true">
      <div className="thumb-bar" style={{ background: t.ui['--panel-raised'], borderColor: t.ui['--frame-dim'] }}>
        <i style={{ background: t.ui['--accent'] }} />
        <i style={{ background: t.ui['--accent-2'], width: '18%' }} />
      </div>
      <div className="thumb-body">
        <div className="thumb-side" style={{ background: t.ui['--panel'], borderColor: t.ui['--frame-dim'] }}>
          {[t.ui['--ink'], t.ui['--muted'], t.ui['--muted']].map((c, i) => <i key={i} style={{ background: c }} />)}
        </div>
        <div className="thumb-term" style={{ background: a.background }}>
          <i style={{ background: a.green, width: '40%' }} />
          <i style={{ background: a.blue, width: '62%' }} />
          <i style={{ background: a.foreground, width: '48%' }} />
          <i style={{ background: a.red, width: '30%' }} />
          <i style={{ background: a.yellow, width: '54%' }} />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- live preview

const CODE: [string, keyof Syntax | 'plain'][][] = [
  [['// poll the device every second', 'comment']],
  [['export', 'keyword'], [' ', 'plain'], ['async', 'keyword'], [' ', 'plain'], ['function', 'keyword'], [' poll', 'ident'], ['(', 'delimiter'], ['host', 'ident'], [': ', 'delimiter'], ['string', 'type'], [') {', 'delimiter']],
  [['  ', 'plain'], ['const', 'keyword'], [' rate', 'ident'], [' = ', 'delimiter'], ['1000', 'number'], [';', 'delimiter']],
  [['  ', 'plain'], ['return', 'keyword'], [' fetch', 'ident'], ['(', 'delimiter'], ['`https://${host}/stats`', 'string'], [');', 'delimiter']],
  [['}', 'delimiter']],
];

export function ThemePreview({ t, a }: { t: ThemeDef; a: Appearance }) {
  const term = t.term;
  const lv = crtLevels(a, t);
  const crt = a.crt.enabled && Object.values(lv).some((v) => v > 0);
  const fx = crt ? crtVars(lv, t.ui['--accent']) : {};
  const ansi = (k: string) => ({ color: term[k] });
  return (
    <div className={`preview theme-${t.id} ${crt ? 'crt-on' : ''}`} style={{ ...vars(t), ...fx, fontFamily: 'var(--mono)' } as React.CSSProperties} aria-label={`Preview of ${t.name}`}>
      <div className="pv-title">
        <span className="pv-word">CROSSTERM</span>
        <span className="spacer" />
        <span className="target-pill"><span className="dot" />SSH: lab-router</span>
        <span className="env-badge" style={{ '--badge': t.ui['--accent-2'] } as React.CSSProperties}>LAB</span>
      </div>
      <div className="pv-main">
        <div className="pv-side panel">
          <div className="conn selected"><span className="dot" /><span className="label">lab-router</span><span className="chip">SSH</span></div>
          <div className="conn"><span className="dot warn" /><span className="label">plc-07</span><span className="chip">SER</span></div>
          <div className="conn"><span className="dot off" /><span className="label">staging</span><span className="chip">SSH</span></div>
          <div className="pv-metrics">
            <div className="pv-row"><span>CPU</span><span className="pv-val">38%</span></div>
            <div className="segs">{Array.from({ length: 16 }, (_, i) => <i key={i} className={i < 6 ? 'on' : ''} />)}</div>
            <div className="pv-row"><span>Memory</span><span className="pv-val">86%</span></div>
            <div className="segs">{Array.from({ length: 16 }, (_, i) => <i key={i} className={i < 14 ? `on ${i >= 13 ? 'hot' : ''}` : ''} />)}</div>
            <svg className="spark" viewBox="0 0 100 20" preserveAspectRatio="none">
              {[3, 6, 4, 9, 12, 7, 5, 11, 15, 10, 8, 13, 17, 12, 9, 14].map((h, i) => <rect key={i} x={i * 6.25 + 0.3} y={20 - h} width={5.6} height={h} fill="var(--chart-net)" opacity={0.85} />)}
            </svg>
          </div>
        </div>
        <div className="pv-center">
          <pre className="pv-term" style={{ background: term.background, color: term.foreground }}>
            <span style={ansi('green')}>admin@lab-router</span>:<span style={ansi('blue')}>~/config</span>$ ls -l{'\n'}
            <span style={ansi('blue')}>backups</span>  <span style={ansi('green')}>deploy.sh</span>  <span style={ansi('cyan')}>current -&gt; v4.30</span>  notes.txt{'\n'}
            <span style={ansi('yellow')}>warning:</span> link eth1 renegotiated at 100 Mb/s{'\n'}
            <span style={ansi('red')}>error:</span> tftp 10.0.0.9 timed out <span style={ansi('magenta')}>(3 retries)</span>{'\n'}
            {a.crt.scope === 'terminal' && <CrtFx />}
            <span className="pv-ansi">{ANSI_NAMES.filter((_, i) => i % 2 === 0).concat(ANSI_NAMES.filter((_, i) => i % 2 === 1)).map((k) => <i key={k} style={{ background: term[k] }} title={k} />)}</span>
          </pre>
          <pre className="pv-code" style={{ background: t.editor.bg, color: t.editor.fg }}>
            {CODE.map((line, i) => (
              <div key={i} style={i === 2 ? { background: t.editor.lineHi } : undefined}>
                <span className="pv-ln" style={{ color: i === 2 ? t.editor.lineNoActive : t.editor.lineNo }}>{i + 1}</span>
                {line.map(([text, k], j) => <span key={j} style={k === 'plain' ? undefined : { color: t.syntax[k], fontStyle: k === 'comment' ? 'italic' : undefined }}>{text}</span>)}
                {i === 2 && <span style={{ color: t.editor.ghost }}> // ghost suggestion</span>}
              </div>
            ))}
          </pre>
          <div className="pv-controls">
            <button className="btn primary" tabIndex={-1}>Connect</button>
            <button className="btn" tabIndex={-1}>Cancel</button>
            <button className="btn danger" tabIndex={-1}>Delete</button>
            <input tabIndex={-1} readOnly value="10.0.0.5" aria-label="sample input" />
            <label className="pv-check"><input type="checkbox" tabIndex={-1} readOnly checked /> Log</label>
          </div>
          <div className="pv-controls">
            <span className="chip good">✓ online</span>
            <span className="chip warn">! degraded</span>
            <span className="chip bad">✕ offline</span>
            <span className="chip info">i syncing</span>
          </div>
        </div>
      </div>
      {a.crt.scope === 'app' && <CrtFx />}
    </div>
  );
}

// ---------------------------------------------------------------- theme browser

function ThemeBrowser({ selected, onPick, list }: { selected: string; onPick: (id: string) => void; list: ThemeDef[] }) {
  const [q, setQ] = useState('');
  const grid = useRef<HTMLDivElement>(null);
  const needle = q.trim().toLowerCase();
  const shown = list.filter((t) => !needle || `${t.name} ${t.description} ${CATEGORIES.find((c) => c.id === t.category)?.name} ${t.light ? 'light' : 'dark'}`.toLowerCase().includes(needle));
  const move = (e: React.KeyboardEvent) => {
    const i = shown.findIndex((t) => t.id === selected);
    const cols = Math.max(1, Math.round((grid.current?.clientWidth ?? 600) / 168));
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols, Home: -1e9, End: 1e9 }[e.key];
    if (step === undefined || !shown.length) return;
    e.preventDefault();
    const next = shown[Math.min(shown.length - 1, Math.max(0, (i < 0 ? 0 : i) + step))];
    onPick(next.id);
    requestAnimationFrame(() => grid.current?.querySelector<HTMLElement>(`[data-id="${next.id}"]`)?.focus());
  };
  return (
    <>
      <input className="theme-search" placeholder={`Search ${list.length} themes… (name, mood, light, dark)`} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search themes" />
      <div ref={grid} role="listbox" aria-label="Themes" onKeyDown={move}>
        {CATEGORIES.map((c) => {
          const items = shown.filter((t) => t.category === c.id);
          if (!items.length) return null;
          return (
            <div key={c.id}>
              <div className="subhead">{c.name} <span className="muted">· {items.length}</span></div>
              <div className="theme-grid">
                {items.map((t) => (
                  <div
                    key={t.id}
                    data-id={t.id}
                    role="option"
                    aria-selected={t.id === selected}
                    tabIndex={t.id === selected || (!shown.some((x) => x.id === selected) && t === shown[0]) ? 0 : -1}
                    className={`theme-card ${t.id === selected ? 'on' : ''}`}
                    onClick={() => onPick(t.id)}
                    title={t.description}
                  >
                    <Thumb t={t} />
                    <div className="theme-name">{t.name}</div>
                    <div className="theme-meta">{t.light ? 'Light' : 'Dark'}{t.credit ? ` · ${t.credit.replace('Palette: ', '')}` : ''}</div>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
        {!shown.length && <div className="empty-line">No theme matches “{q}”.</div>}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- custom theme editor

function ColourRow({ label, value, base, onChange }: { label: string; value: string; base: string; onChange: (v: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const h = hex6(value);
  const alpha = /^#[0-9a-f]{8}$/i.test(value) ? value.slice(7) : '';
  const commit = () => (isColour(text.trim()) ? onChange(text.trim()) : setText(value));
  return (
    <div className="colour-row">
      <span className="cr-label" title={label}>{label}</span>
      <input type="color" value={h ?? '#000000'} disabled={!h} onChange={(e) => onChange(e.target.value + alpha)} aria-label={`${label} colour`} />
      <input
        className={`cr-hex ${isColour(text.trim()) ? '' : 'invalid'}`}
        value={text}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && commit()}
        aria-label={`${label} value`}
      />
      <button className="iconbtn tiny" title={`Reset to ${base}`} disabled={value === base} onClick={() => onChange(base)} aria-label={`Reset ${label}`}>↺</button>
    </div>
  );
}

const TERM_KEYS = ['background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground', ...ANSI_NAMES];
const SYNTAX_KEYS: (keyof Syntax)[] = ['keyword', 'string', 'comment', 'number', 'type', 'ident', 'delimiter'];
const EDITOR_KEYS: (keyof EditorColours)[] = ['bg', 'fg', 'lineNo', 'lineNoActive', 'lineHi', 'selection', 'cursor', 'ghost', 'widget', 'widgetBorder', 'scroll'];

function CustomEditor({ t, onChange }: { t: ThemeDef; onChange: (t: ThemeDef) => void }) {
  const base = themeById(t.basedOn ?? 'vapor');
  const [tab, setTab] = useState<'ui' | 'term' | 'syntax' | 'editor' | 'crt'>('ui');
  const set = <K extends 'ui' | 'term' | 'syntax' | 'editor'>(group: K, key: string, v: string) => onChange({ ...t, [group]: { ...t[group], [key]: v } });
  return (
    <div className="custom-editor">
      <div className="form-grid">
        <Field label="Name"><input value={t.name} maxLength={60} onChange={(e) => onChange({ ...t, name: e.target.value })} /></Field>
        <Field label="Light theme"><input type="checkbox" checked={t.light} onChange={(e) => onChange({ ...t, light: e.target.checked })} /></Field>
        <Field label="Description"><input value={t.description} maxLength={200} onChange={(e) => onChange({ ...t, description: e.target.value })} /></Field>
        <Field label="Based on"><span className="muted">{base.name} <button className="btn tiny" onClick={() => onChange({ ...structuredClone(base), id: t.id, name: t.name, description: t.description, category: 'custom', credit: undefined, basedOn: base.id })}>Reset all</button></span></Field>
      </div>
      <div className="seg small" role="tablist">
        {(['ui', 'term', 'syntax', 'editor', 'crt'] as const).map((k) => (
          <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>
            {{ ui: 'Interface', term: 'Terminal (ANSI)', syntax: 'Syntax', editor: 'Editor', crt: 'CRT defaults' }[k]}
          </button>
        ))}
      </div>
      <div className="colour-grid">
        {tab === 'ui' && UI_KEYS.map((k) => <ColourRow key={k} label={k.slice(2)} value={t.ui[k]} base={base.ui[k]} onChange={(v) => set('ui', k, v)} />)}
        {tab === 'term' && TERM_KEYS.map((k) => <ColourRow key={k} label={k} value={t.term[k]} base={base.term[k]} onChange={(v) => set('term', k, v)} />)}
        {tab === 'syntax' && SYNTAX_KEYS.map((k) => <ColourRow key={k} label={k} value={t.syntax[k]} base={base.syntax[k]} onChange={(v) => set('syntax', k, v)} />)}
        {tab === 'editor' && EDITOR_KEYS.map((k) => <ColourRow key={k} label={k} value={t.editor[k]} base={base.editor[k]} onChange={(v) => set('editor', k, v)} />)}
        {tab === 'crt' && CRT_SLIDERS.map(({ key, label }) => (
          <label key={key} className="slider-row">
            <span>{label}</span>
            <input type="range" min={0} max={1} step={0.05} value={t.crt[key]} onChange={(e) => onChange({ ...t, crt: { ...t.crt, [key]: Number(e.target.value) } })} />
            <span className="slider-val">{Math.round(t.crt[key] * 100)}%</span>
          </label>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- dialog

export function AppearanceDialog({ section: initial }: { section?: string }) {
  const appearance = useStore((s) => s.appearance);
  const theme = useStore((s) => s.theme);
  const [section, setSection] = useState<Section>((SECTIONS.find((s) => s.id === initial)?.id ?? 'themes'));
  const [customs, setCustoms] = useState<ThemeDef[]>(() => structuredClone(customThemes()));
  const [editing, setEditing] = useState<string | null>(() => customThemes()[0]?.id ?? null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // What to restore on Cancel.
  const snapshot = useRef({ appearance: structuredClone(getState().appearance), customs: structuredClone(customThemes()), saved: false });
  const installed = useMemo(() => Object.fromEntries(FONTS.map((f) => [f.name, f.note?.startsWith('bundled') || fontInstalled(f.name)])), []);

  useEffect(() => {
    setPreviewing(true);
    return () => {
      setPreviewing(false);
      if (!snapshot.current.saved) {
        setCustomThemes(snapshot.current.customs);
        setState({ appearance: snapshot.current.appearance });
      }
    };
  }, []);

  // Custom theme edits preview live everywhere.
  useEffect(() => setCustomThemes(customs), [customs]);

  const list = [...allThemes().filter((t) => isBuiltIn(t.id)), ...customs];
  const auto = appearance.auto.mode !== 'manual';
  const pick = (id: string) => setAppearance(auto ? { override: id } : { theme: id });
  const crt = appearance.crt;
  const setCrt = (patch: Partial<Appearance['crt']>) => setAppearance((a) => ({ crt: { ...a.crt, ...patch } }));
  const setLevel = (key: keyof CrtLevels, v: number) =>
    setAppearance((a) => ({ crt: { ...a.crt, ...(a.crt.follow ? themeById(getState().theme).crt : {}), follow: false, [key]: v } }));
  const typ = appearance.type;
  const setType = (patch: Partial<Appearance['type']>) => setAppearance((a) => ({ type: { ...a.type, ...patch } }));
  const levels = crtLevels(appearance, themeById(theme));
  const current = themeById(theme);
  const editingTheme = customs.find((t) => t.id === editing) ?? null;
  const preview = section === 'custom' && editingTheme ? editingTheme : current;

  const save = async () => {
    try {
      await backend.customThemesSave(toStore(customs));
      localStorage.setItem('ct2.customThemes', toStore(customs));
      snapshot.current.saved = true;
      setPreviewing(false);
      saveAppearance();
      setState({ dialog: null });
      notify('Appearance saved', 'info');
    } catch (e) {
      setErr(errText(e));
    }
  };

  const addCustom = (t: ThemeDef) => {
    setCustoms((c) => [...c, t]);
    setEditing(t.id);
  };
  const taken = () => [...list.map((t) => t.id)];
  const removeCustom = (id: string) => {
    const t = customs.find((x) => x.id === id);
    const fallback = t?.basedOn && isBuiltIn(t.basedOn) ? t.basedOn : 'vapor';
    setCustoms((c) => c.filter((x) => x.id !== id));
    setEditing(customs.find((x) => x.id !== id)?.id ?? null);
    setConfirmDelete(null);
    // Anything that pointed at it falls back to the theme it came from.
    setAppearance((a) => ({
      theme: a.theme === id ? fallback : a.theme,
      termTheme: a.termTheme === id ? '' : a.termTheme,
      override: a.override === id ? null : a.override,
      auto: { ...a.auto, light: a.auto.light === id ? 'daylight' : a.auto.light, dark: a.auto.dark === id ? fallback : a.auto.dark },
    }));
  };
  const importTheme = async () => {
    setErr(null);
    const path = await openDialog({ multiple: false, directory: false, filters: [{ name: 'CrossTerm theme', extensions: ['json'] }] });
    if (typeof path !== 'string') return;
    try {
      const v = importJson(await backend.themeFileRead(path), newCustomId('imported', taken()));
      if (!v.theme) return setErr(`Import failed: ${v.error}`);
      const t = { ...v.theme, id: newCustomId(v.theme.name, taken()) };
      addCustom(t);
      notify(v.warnings.length ? `Imported “${t.name}” with ${v.warnings.length} fix(es): ${v.warnings.slice(0, 3).join('; ')}` : `Imported “${t.name}”`, v.warnings.length ? 'error' : 'info');
    } catch (e) {
      setErr(`Import failed: ${errText(e)}`);
    }
  };
  const exportTheme = async (t: ThemeDef) => {
    setErr(null);
    const path = await saveDialog({ defaultPath: `${t.name.replace(/[^\w .-]+/g, '').trim() || 'theme'}.json`, filters: [{ name: 'CrossTerm theme', extensions: ['json'] }] });
    if (!path) return;
    try {
      await backend.themeFileWrite(path.endsWith('.json') ? path : `${path}.json`, exportJson(t));
      notify(`Exported “${t.name}”`, 'info');
    } catch (e) {
      setErr(`Export failed: ${errText(e)}`);
    }
  };

  return (
    <Modal
      title="Appearance"
      className="appearance"
      footer={
        <>
          <span className="err">{err}</span>
          <span className="spacer" />
          <span className="muted small">Changes preview live.</span>
          <button className="btn" onClick={() => setState({ dialog: null })}>Cancel</button>
          <button className="btn primary" onClick={save}>Save</button>
        </>
      }
    >
      <div className="ap-layout">
        <nav className="ap-nav" role="tablist" aria-label="Appearance sections" aria-orientation="vertical"
          onKeyDown={(e) => {
            const i = SECTIONS.findIndex((s) => s.id === section);
            const d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
            if (!d) return;
            e.preventDefault();
            const n = SECTIONS[(i + d + SECTIONS.length) % SECTIONS.length];
            setSection(n.id);
            requestAnimationFrame(() => document.getElementById(`ap-tab-${n.id}`)?.focus());
          }}
        >
          {SECTIONS.map((s) => (
            <button key={s.id} id={`ap-tab-${s.id}`} role="tab" aria-selected={section === s.id} tabIndex={section === s.id ? 0 : -1} className={section === s.id ? 'on' : ''} onClick={() => setSection(s.id)}>{s.label}</button>
          ))}
        </nav>

        <div className="ap-content">
          {section === 'themes' && (
            <>
              {auto && (
                <div className="field-note">
                  Automatic switching is on ({appearance.auto.mode === 'system' ? 'following the OS' : 'on a schedule'}). Picking a theme here overrides it until the next switch.
                  {appearance.override && <> <button className="btn tiny" onClick={() => setAppearance({ override: null })}>Clear override</button></>}
                </div>
              )}
              <ThemeBrowser selected={theme} onPick={pick} list={list} />
              <div className="subhead">Terminal colours</div>
              <div className="form-grid">
                <Field label="Terminal scheme" hint="Use a different palette for terminals than for the app.">
                  <ThemeSelect value={appearance.termTheme} extra={[{ value: '', label: 'Same as the app' }]} onChange={(id) => setAppearance({ termTheme: id })} />
                </Field>
              </div>
            </>
          )}

          {section === 'effects' && (
            <>
              <label className="switch-row">
                <input type="checkbox" checked={crt.enabled} onChange={(e) => setCrt({ enabled: e.target.checked })} />
                <span><b>CRT effects</b> <span className="muted">· for any theme; colours are not affected</span></span>
              </label>
              <fieldset className="ap-group" disabled={!crt.enabled}>
                <div className="subhead">
                  Levels <span className="muted">· {crt.follow ? `${current.name} defaults` : 'your own'}</span>
                  <span className="spacer" />
                  <button className="btn tiny" disabled={crt.follow} onClick={() => setCrt({ follow: true })}>Use theme defaults</button>
                </div>
                {CRT_SLIDERS.map(({ key, label }) => (
                  <label key={key} className="slider-row">
                    <span>{label}</span>
                    <input type="range" min={0} max={1} step={0.05} value={levels[key]} onChange={(e) => setLevel(key, Number(e.target.value))} />
                    <span className="slider-val">{Math.round(levels[key] * 100)}%</span>
                  </label>
                ))}
                <div className="subhead">Motion</div>
                <label className="switch-row"><input type="checkbox" checked={crt.reduceMotion} onChange={(e) => setCrt({ reduceMotion: e.target.checked })} /><span>Reduce motion <span className="muted">· turns off flicker and persistence (defaults to your OS setting)</span></span></label>
                <label className="switch-row"><input type="checkbox" checked={crt.flicker} disabled={crt.reduceMotion} onChange={(e) => setCrt({ flicker: e.target.checked })} /><span>Flicker <span className="muted">· a slow, faint brightness drift (under 3% at 0.3 Hz, no flashing)</span></span></label>
                <label className="switch-row"><input type="checkbox" checked={crt.persistence} disabled={crt.reduceMotion} onChange={(e) => setCrt({ persistence: e.target.checked })} /><span>Phosphor persistence <span className="muted">· changed text fades out over about half a second</span></span></label>
                <div className="subhead">Scope</div>
                <div className="seg">
                  <button className={crt.scope === 'terminal' ? 'on' : ''} onClick={() => setCrt({ scope: 'terminal' })}>Terminals only</button>
                  <button className={crt.scope === 'app' ? 'on' : ''} onClick={() => setCrt({ scope: 'app' })}>Entire application</button>
                </div>
                <div className="field-note">Effects are static overlays that ignore the mouse, so text selection and typing work as usual. Glow is drawn by the GPU. Professional and light themes default to no effects.</div>
              </fieldset>
            </>
          )}

          {section === 'type' && (
            <>
              <div className="subhead">Terminal</div>
              <div className="form-grid">
                <Field label="Font">
                  <select value={typ.termFont} onChange={(e) => setType({ termFont: e.target.value })}>
                    {FONTS.map((f) => <option key={f.name} value={f.name} disabled={!installed[f.name]}>{f.name}{f.note ? ` (${f.note})` : installed[f.name] ? '' : ' (not installed)'}</option>)}
                  </select>
                </Field>
                <Field label="Size"><input type="number" min={8} max={32} value={typ.termSize} onChange={(e) => setType({ termSize: Math.min(32, Math.max(8, Number(e.target.value) || 14)) })} /></Field>
                <Field label="Line height"><input type="number" min={1} max={2} step={0.05} value={typ.lineHeight} onChange={(e) => setType({ lineHeight: Math.min(2, Math.max(1, Number(e.target.value) || 1.15)) })} /></Field>
                <Field label="Letter spacing"><input type="number" min={-2} max={4} step={0.5} value={typ.letterSpacing} onChange={(e) => setType({ letterSpacing: Math.min(4, Math.max(-2, Number(e.target.value) || 0)) })} /></Field>
                <Field label="Cursor">
                  <div className="seg small">
                    {(['block', 'underline', 'bar'] as CursorStyle[]).map((c) => <button key={c} className={typ.cursorStyle === c ? 'on' : ''} onClick={() => setType({ cursorStyle: c })}>{c === 'bar' ? 'Beam' : c[0].toUpperCase() + c.slice(1)}</button>)}
                  </div>
                </Field>
                <Field label="Blinking cursor"><input type="checkbox" checked={typ.cursorBlink} onChange={(e) => setType({ cursorBlink: e.target.checked })} /></Field>
                <Field label="Background" hint="Opacity of the terminal background.">
                  <span className="row"><input type="range" min={0.5} max={1} step={0.05} value={typ.termOpacity} onChange={(e) => setType({ termOpacity: Number(e.target.value) })} /><span className="slider-val">{Math.round(typ.termOpacity * 100)}%</span></span>
                </Field>
              </div>
              <div className="subhead">Editor</div>
              <div className="form-grid">
                <Field label="Font">
                  <select value={typ.editorFont} onChange={(e) => setType({ editorFont: e.target.value })}>
                    {FONTS.map((f) => <option key={f.name} value={f.name} disabled={!installed[f.name]}>{f.name}{f.note ? ` (${f.note})` : installed[f.name] ? '' : ' (not installed)'}</option>)}
                  </select>
                </Field>
                <Field label="Size"><input type="number" min={8} max={32} value={typ.editorSize} onChange={(e) => setType({ editorSize: Math.min(32, Math.max(8, Number(e.target.value) || 14)) })} /></Field>
              </div>
              <div className="subhead">Interface</div>
              <div className="form-grid">
                <Field label="Accent colour">
                  <span className="row">
                    <label className="pv-check"><input type="checkbox" checked={!typ.accent} onChange={(e) => setType({ accent: e.target.checked ? '' : hex6(current.ui['--accent']) ?? '#6ff2ea' })} /> Theme's</label>
                    {typ.accent && <input type="color" value={typ.accent} onChange={(e) => setType({ accent: e.target.value })} aria-label="Accent colour" />}
                  </span>
                </Field>
                <Field label="Density">
                  <div className="seg small">
                    {(['compact', 'standard', 'cinematic'] as Density[]).map((d) => <button key={d} className={typ.density === d ? 'on' : ''} onClick={() => setType({ density: d })}>{d[0].toUpperCase() + d.slice(1)}</button>)}
                  </div>
                </Field>
              </div>
              <div className="field-note">Fonts that are not installed are greyed out. CrossTerm bundles IBM Plex Mono and VT323 (SIL Open Font License); install others through your system to use them.</div>
            </>
          )}

          {section === 'auto' && (
            <>
              <div className="seg">
                {([['manual', 'Manual'], ['system', 'Follow the OS'], ['schedule', 'Schedule']] as const).map(([m, l]) => (
                  <button key={m} className={appearance.auto.mode === m ? 'on' : ''} onClick={() => setAppearance((a) => ({ auto: { ...a.auto, mode: m }, override: null }))}>{l}</button>
                ))}
              </div>
              <div className="form-grid">
                <Field label="Light theme"><ThemeSelect value={appearance.auto.light} onChange={(id) => setAppearance((a) => ({ auto: { ...a.auto, light: id } }))} /></Field>
                <Field label="Dark theme"><ThemeSelect value={appearance.auto.dark} onChange={(id) => setAppearance((a) => ({ auto: { ...a.auto, dark: id } }))} /></Field>
                {appearance.auto.mode === 'schedule' && (
                  <>
                    <Field label="Light from"><input type="time" value={appearance.auto.lightAt} onChange={(e) => e.target.value && setAppearance((a) => ({ auto: { ...a.auto, lightAt: e.target.value } }))} /></Field>
                    <Field label="Dark from"><input type="time" value={appearance.auto.darkAt} onChange={(e) => e.target.value && setAppearance((a) => ({ auto: { ...a.auto, darkAt: e.target.value } }))} /></Field>
                  </>
                )}
              </div>
              <div className="field-note">
                {appearance.auto.mode === 'manual' && 'The theme you pick stays until you change it.'}
                {appearance.auto.mode === 'system' && `Your OS currently prefers ${matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'}. CrossTerm switches when it changes.`}
                {appearance.auto.mode === 'schedule' && 'Checked every 30 seconds.'}
                {auto && ' Picking a theme by hand (palette button or Themes) overrides it until the next switch.'}
                {appearance.override && <> Override: {themeById(appearance.override).name}. <button className="btn tiny" onClick={() => setAppearance({ override: null })}>Clear</button></>}
              </div>
            </>
          )}

          {section === 'sounds' && <SoundsSection prefs={appearance.sound} set={(p) => setAppearance((a) => ({ sound: { ...a.sound, ...p } }))} />}

          {section === 'custom' && (
            <>
              <div className="custom-bar">
                <select value={editing ?? ''} onChange={(e) => setEditing(e.target.value || null)} aria-label="Custom theme to edit">
                  {!customs.length && <option value="">No custom themes yet</option>}
                  {customs.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
                <button className="btn" onClick={() => addCustom(duplicate(current, taken(), `${current.name} custom`))} title={`Start from ${current.name}`}>New from {current.name}</button>
                {editingTheme && <button className="btn" onClick={() => addCustom(duplicate(editingTheme, taken()))}>Duplicate</button>}
                <button className="btn" onClick={importTheme}>Import…</button>
                <button className="btn" onClick={() => exportTheme(editingTheme ?? current)}>Export {editingTheme ? '' : `${current.name} `}…</button>
              </div>
              {editingTheme ? (
                <>
                  <div className="custom-bar">
                    <button className="btn primary" onClick={() => pick(editingTheme.id)} disabled={theme === editingTheme.id}>{theme === editingTheme.id ? 'In use' : 'Use this theme'}</button>
                    <span className="spacer" />
                    {confirmDelete === editingTheme.id ? (
                      <>
                        <span className="muted small">Delete “{editingTheme.name}”?</span>
                        <button className="btn danger" onClick={() => removeCustom(editingTheme.id)}>Delete</button>
                        <button className="btn" onClick={() => setConfirmDelete(null)}>Keep</button>
                      </>
                    ) : (
                      <button className="btn danger" onClick={() => setConfirmDelete(editingTheme.id)}>Delete…</button>
                    )}
                  </div>
                  <CustomEditor t={editingTheme} onChange={(t) => setCustoms((c) => c.map((x) => (x.id === t.id ? t : x)))} />
                </>
              ) : (
                <div className="field-note">Built-in themes are read-only. Start a custom theme from the current one, or import a .json theme file. Custom themes are saved in CrossTerm's config folder.</div>
              )}
            </>
          )}
        </div>

        <aside className="ap-preview">
          <div className="subhead">Preview <span className="muted">· {preview.name}</span></div>
          <ThemePreview t={preview} a={appearance} />
          <div className="field-note">{preview.description}{preview.credit ? ` ${preview.credit}.` : ''}</div>
        </aside>
      </div>
    </Modal>
  );
}
