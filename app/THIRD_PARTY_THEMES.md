# Third-party theme palettes

Five of CrossTerm's built-in themes use colour palettes published by other
projects. CrossTerm copies only the colour values (no code, images or files) and
maps them onto its own UI tokens, so the themes are adaptations, not the
original projects' ports. Each theme's description says which palette it uses.
The other 21 built-in themes are CrossTerm's own.

The licence terms below come from each project's repository, checked on
2026-12-18.

| Theme | Source | Licence |
|---|---|---|
| Nord | Nord by Arctic Ice Studio / Sven Greb, https://github.com/nordtheme/nord | MIT |
| Dracula | Dracula Theme, https://github.com/dracula/dracula-theme | MIT |
| Tokyo Night | tokyonight.nvim by Folke Lemaitre, https://github.com/folke/tokyonight.nvim | Apache-2.0 |
| Gruvbox | gruvbox by Pavel Pertsev (morhetz), https://github.com/morhetz/gruvbox | MIT/X11 (as stated in its README) |
| Catppuccin Mocha | Catppuccin, https://github.com/catppuccin/catppuccin | MIT |

## Changes from the original palettes

- Nord: comments use `#7b88a1`, lighter than nord3, so they stay readable.
- Catppuccin Mocha: the warning colour is Yellow (`#f9e2af`), so warnings and
  errors look different from each other.
- All five: CrossTerm derives the UI colours (panels, borders, glow, chart
  colours) from the palette. Contrast against the background is checked by
  `npm run check:themes`.

## Nord

Copyright (c) 2016-present Sven Greb

The repository's licence file could not be fetched; the notice above and the
MIT terms come from the header of `nord.css` in the same repository.

## Dracula

Copyright (c) 2023 Dracula Theme

## Gruvbox

The gruvbox README states the theme is under the MIT/X11 licence. The
repository has no licence file and names no copyright holder; the palette is by
Pavel Pertsev.

## Catppuccin

Copyright (c) 2021 Catppuccin

## MIT licence text (Nord, Dracula, Gruvbox, Catppuccin)

> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## Tokyo Night (Apache-2.0)

The Tokyo Night palette comes from tokyonight.nvim by Folke Lemaitre, licensed
under the Apache License 2.0. The full text is in `licenses/Apache-2.0.txt`.
CrossTerm changed the palette as described above; the project has no NOTICE
file. "Tokyo Night" names the palette's source and implies no endorsement.

## Fonts

CrossTerm bundles only IBM Plex Mono and VT323 (both SIL Open Font License
1.1). The other fonts listed in Appearance (JetBrains Mono, Fira Code, Cascadia
Code, Iosevka and others) are used only if they are installed on the system;
CrossTerm does not ship them.
