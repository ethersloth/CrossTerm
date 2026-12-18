# CrossTerm 2.0 task plan

Progress is recorded only for implemented and verified work.

## M0: baseline and design

- [x] Inspect repository, dirty state, build and test paths.
- [x] Create successor development branch without altering `main` or releases.
- [x] Record architecture and immediate limitations.
- [x] Bring approved splash background and icon concept into a separate asset directory; keep legacy logo.
- [ ] Complete dependency/SBOM and distribution license review. A preliminary linked-component inventory and preview notices are in `THIRD_PARTY_NOTICES.md`.

## M1: usable desktop slice

- [x] Show the approved clean splash with actual initialization steps and a skip preference. Build passed; the splash itself has not been visually captured yet.
- [x] Add Phosphor and cyan/magenta Vaporwave workspace themes while retaining dark/light.
- [x] Add branded toolbar and dockable connections, project explorer, system instruments, AI panel, and terminal session tabs.
- [x] Add editable local source workspace with line numbers, lightweight syntax coloring, UTF-8 open, atomic save, and Ctrl+S.
- [x] Existing Qt app provides session tree, tabbed local PTY, OpenSSH and serial sessions.
- [x] Verify a live local shell. Opened from the session tree and executed `printf LOCAL_PTY_OK`; see [screenshot](screenshots/linux-phosphor-local-shell.png).
- [x] Verify an SSH connection with a controlled localhost server, including accepted and changed host keys, using `tests/ssh_connection_integration.sh`.
- [x] Verify main window geometry and dock layout persistence using the packaged binary's `--smoke-test` path in a virtual display.
- [x] Show active session identity in the assistant and workstation status; persist dock geometry/state.
- [ ] Complete GUI testing at normal and high DPI. Linux virtual-display and Windows CI smoke launches passed; hands-on Windows and high-DPI review remain.

## M2–M4: daily-use remote development

- [ ] Complete legacy profile migration. JSON array/object import has a dry-run confirmation, credential omission and safety copy; encrypted archive import needs separate review.
- [ ] ZModem regressions and safer logging.
- [ ] Serial loopback and device identity checks; SFTP and conflict-safe remote editing.
- [ ] Language-server/local intelligence. The preview provides a lightweight generic highlighter and explicit selected-code AI completion with user-controlled insertion, not automatic ghost text.
- [x] Add opt-in prompt-only AI chat using HTTPS streaming, cancellation, OS vault key storage and session-switch isolation. Parser tests pass; live provider testing requires a user key.

## M5–M7: controlled agent, instrumentation and release

- [ ] Backend capability policy, per-action approvals and audit trail.
- [x] Real local CPU/memory/disk metrics on Linux and Windows APIs, plus explicit remote-telemetry-unavailable state.
- [ ] Remote host metrics, capability negotiation, migration and security review.
- [ ] Windows/Linux preview.2 packaging. Linux tar built locally; Windows ZIP and cross-platform regression run on push/CI.

Each item needs a reproducible test or manual verification note before it is checked.

## Current verification

The preview package is built by `bash scripts/build_2_preview_linux.sh`. Parser, backup, key-permission, serial and SSE tests pass. The localhost SSH fixture passes accepted and changed host-key cases. The packaged Linux GUI launches in Xvfb and a real local PTY session was opened. Final disconnected and connected workspace captures are in [VISUAL_REVIEW_PREVIEW2.md](VISUAL_REVIEW_PREVIEW2.md); known differences from the supplied mockups are listed there. [Preview.2 CI](https://github.com/ethersloth/CrossTerm/actions/runs/50373739156) passed Linux and Windows builds, tests, GUI smoke, artifact upload, and the prerelease publishing job. [CrossTerm 2.0.0-preview.2 is published as a GitHub prerelease](https://github.com/ethersloth/CrossTerm/releases/tag/cross-term-2.0.0-preview.2) with both platform packages attached. Windows hands-on use, serial hardware, remote file editing/telemetry, safe migration, and live AI provider checks remain open.

The current [Linux workspace screenshot](screenshots/linux-2-preview-ai-workspace.png) shows the assistant dock at 1280 × 800. No model output was simulated for the screenshot.
