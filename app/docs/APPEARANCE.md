# CrossTerm 2.0 appearance system

Status: implemented on `cross-term-2-tauri` (2026-12-18). This file is the plan
written before the work, kept as the design record, with the theme file format.

## Audit (before)

- `src/theme/themes.ts`: registry of 7 themes (xterm palette, Monaco syntax,
  editor chrome). Vaporwave and Phosphor kept their UI tokens in `theme.css`.
- `src/theme/theme.css`: components already use CSS variables. Hard-coded
  colours were left only in the splash (fixed brand artwork, kept as is) and the
  modal backdrop.
- Theme switch: `state.theme` sets a `theme-<id>` class on `body` and `.app`,
  sets the xterm theme for every terminal (`setTerminalTheme`) and the Monaco
  theme (`ct-<id>`). Persisted in `localStorage['ct2.prefs'].theme`.
- CRT: one boolean (`state.crt`): a scanline overlay on `.term-host`.
- Terminal and editor fonts were hard-coded (IBM Plex Mono 14). The terminal
  uses the WebGL renderer, so text effects must work on the canvas.
- Profiles (`profiles.rs` / `Profile`) deserialize with defaults, so new fields
  are backward compatible.

## Design

| Piece | File |
|---|---|
| Colour math, derivation of a full token set from 5 colours, contrast helpers | `src/theme/colour.ts` |
| Registry: 26 built-ins with id, name, description, category, light/dark, UI tokens, ANSI 16, cursor/selection, syntax, editor chrome, chart and semantic colours, CRT defaults | `src/theme/themes.ts` |
| Custom themes: schema v1, validation with safe fallback, import/export | `src/theme/custom.ts` |
| Appearance preferences, effective theme (manual / OS / schedule / override), CSS variable output | `src/theme/appearance.ts` |
| Appearance dialog: browser, preview, effects, typography, automatic switching, custom theme editor | `src/AppearanceDialog.tsx` |
| Custom theme storage and theme file read/write | `src-tauri/src/appearance.rs` (`<config dir>/themes.json`) |
| Per-connection appearance (`appearance.theme`, `appearance.label`) | `profiles.rs`, `backend/index.ts`, profile dialog |

Rules:

- Stable ids. The 7 original ids are unchanged, so saved preferences keep
  working. Built-ins are read-only; custom ids are `custom-…`.
- Every theme emits one `.theme-<id>` block of CSS variables. Components use
  only variables. New variables: `--info`, `--focus`, `--chart-cpu`,
  `--chart-net`, `--chart-rx`, `--chart-tx`, `--meter`, `--meter-hot`.
- Switching sets classes and xterm/Monaco options in place: no reload, sessions
  and editor models untouched.
- Per-connection themes scope by class (`.term-host.theme-<id>`, tab) and set
  that session's xterm theme; Monaco follows the active file's connection.
- CRT effects are independent of colours: master switch, scanlines, glow,
  curvature, vignette, noise, flicker (off by default), phosphor persistence
  (off by default), scope (terminal or whole app), reduced motion (defaults to
  the OS setting). All overlays are static CSS layers with
  `pointer-events: none`, so selection and input are unaffected. Glow is a GPU
  `drop-shadow` on the terminal canvas. Curvature is a bezel shade, never a
  transform (a transform would break mouse selection). Persistence fades copies
  of the terminal canvas for about half a second after each redraw, and only
  while it is enabled.
- Professional and light themes default to no CRT effects.
- Contrast is checked by `scripts/check-themes.ts` (WCAG ratios for text,
  muted text, ANSI colours, syntax, accents, semantic colours).

## Theme file format (v1)

```json
{
  "format": "crossterm-theme",
  "version": 1,
  "theme": {
    "name": "My Lunar",
    "description": "optional",
    "light": false,
    "basedOn": "lunar",
    "ui": { "--bg": "#101310", "--accent": "#899478" },
    "terminal": { "background": "#101310", "red": "#c8664e" },
    "syntax": { "keyword": "#e6a35c" },
    "editor": { "bg": "#121612" },
    "crt": { "scanlines": 0.35, "glow": 0.25, "curvature": 0.3, "vignette": 0.4, "noise": 0.15 }
  }
}
```

Any field may be missing: it is taken from `basedOn`, or from Vaporwave.
Invalid colours and unknown keys are dropped with a warning, and files over
256 KB or of another format are refused. An import never replaces a built-in
theme.

## Phases

1. Registry, 19 new themes, coverage, persistence, live switching.
2. Theme browser with thumbnails, search and live preview; CRT effects;
   typography and density; independent terminal colour scheme.
3. Custom theme editor, JSON import/export, per-connection appearance,
   automatic switching, accessibility and performance checks.

## Third-party palettes

See `THIRD_PARTY_THEMES.md`.

## Sounds

Off by default. `src/sound/sounds.ts` plays sounds with WebAudio: the built-in
set is synthesised; imported packs are decoded from files the backend
(`src-tauri/src/sounds.rs`) reads from `<config>/sounds/<pack>/audios/`.

Pack format (`package.json`):

```json
{
  "name": "My pack",
  "description": "…",
  "definitions": [
    { "type": "keydown", "events": { "13": ["enter.wav"], "default": ["k1.wav", "k2.wav"] } },
    { "type": "keystroke", "events": { "ctrl-v": ["paste.wav"] } },
    { "type": "command", "events": { "core:save": ["save.wav"], "crossterm:connect": ["hello.wav"] } }
  ]
}
```

- keydown keys are key codes, plus `default`; a listed file that is not in the
  pack (e.g. `Silent.wav`) means silence.
- Commands: `core:save`, `core:paste`, `crossterm:connect`,
  `crossterm:disconnect`, `crossterm:bell`, `crossterm:error`,
  `crossterm:dialog`, `crossterm:theme`.
- Import limits: zip ≤ 128 MB, sound ≤ 8 MB, pack ≤ 96 MB and 400 sounds;
  .wav/.ogg/.mp3/.flac only; names are plain (no paths), zip entries that would
  leave the folder are skipped, symlinks are not followed.
- Per-event choices live in `appearance.sound.map[pack][event]`.
