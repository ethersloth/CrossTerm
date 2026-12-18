# CrossTerm 2 preview.2 visual review

Captured from the Linux build under Xvfb at 1600 × 1000. The connected view uses a real local shell session; all displayed system readings are from the local host.

## Captures

- [Disconnected workspace](screenshots/crossterm2-preview2-disconnected.png)
- [Connected local shell workspace](screenshots/crossterm2-preview2-connected.png)

## Comparison with the supplied references

The workspace now follows the reference hierarchy: branded toolbar and status, dockable connection manager and project explorer at left, editable source workspace in the center, dockable tabbed terminals below it, and visible system instruments plus AI assistant at right. The approved splash artwork remains the startup image. The code editor has line numbers and basic token coloring. The Phosphor and Vaporwave palettes are available.

The first capture exposed two issues that were corrected before the final pair: instrumentation was tab-hidden behind the assistant, and Linux memory used free pages instead of `MemAvailable`. The panels now stack, and the memory reading uses the kernel's available-memory value. The final captures were reviewed again after these changes.

## Remaining differences and scope limits

- The reference's repository tree, multiple editor-file tabs, SFTP browser, and live remote device metrics are not available. The explorer and editable file buffer currently operate on local files. Remote metrics require a target-side collector and capability negotiation.
- The assistant sends only the user's prompt unless context is explicitly enabled. Selected-code completion is available with an explicit insert action, but there is no language-server completion engine or automatic ghost-text suggestion while typing.
- Syntax coloring is a lightweight generic keyword/string/comment highlighter, not a language-aware parser. The terminal renderer has no optional CRT scanline effect.
- The screenshot uses an empty profile store and no configured AI key, so no saved device entries or assistant transcript appear. The connected view is a genuine local shell, not mock data.
- The reference uses stronger magenta framing and denser device telemetry. The implemented Vaporwave theme uses cyan controls with magenta status accents; Phosphor remains a separate green theme. Contrast and panel legibility were kept ahead of glow effects.
