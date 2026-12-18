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
- [x] Add an original phosphor workspace theme while retaining dark/light. Verified in a 1280 × 800 virtual display.
- [x] Existing Qt app provides session tree, terminal tabs, local PTY and OpenSSH sessions.
- [x] Verify a live local shell. Opened from the session tree and executed `printf LOCAL_PTY_OK`; see [screenshot](screenshots/linux-phosphor-local-shell.png).
- [x] Verify an SSH connection with a controlled localhost server, including accepted and changed host keys, using `tests/ssh_connection_integration.sh`.
- [x] Verify main window geometry and dock layout persistence using the packaged binary's `--smoke-test` path in a virtual display.
- [ ] Add explicit session identity and persist additional workspace structure.
- [ ] Complete GUI testing at normal and high DPI. Linux virtual-display and Windows CI smoke launches passed; hands-on Windows and high-DPI review remain.

## M2–M4: daily-use remote development

- [ ] Complete legacy profile migration. JSON array/object import has a dry-run confirmation, credential omission and safety copy; encrypted archive import needs separate review.
- [ ] ZModem regressions and safer logging.
- [ ] Serial loopback and device identity checks; SFTP and conflict-safe remote editing.
- [ ] Editor and local language intelligence; inline AI completion.
- [x] Add opt-in prompt-only AI chat using HTTPS streaming, cancellation, OS vault key storage and session-switch isolation. Parser tests pass; live provider testing requires a user key.

## M5–M7: controlled agent, instrumentation and release

- [ ] Backend capability policy, per-action approvals and audit trail.
- [ ] Real bounded local/remote metrics with stale/unavailable states.
- [ ] Windows/Linux release packaging, migration and security review. Preview ZIP/tar builds pass CI; release readiness remains open.

Each item needs a reproducible test or manual verification note before it is checked.

## Current verification

The preview package is built by `bash scripts/build_2_preview_linux.sh`. Parser, backup, key-permission, serial and SSE tests pass. The localhost SSH fixture passes accepted and changed host-key cases. The packaged Linux GUI launches and exits through `--smoke-test`, saving geometry and dock state under its isolated preview settings path. A local PTY command was exercised in the virtual display. [Preview CI](https://github.com/ethersloth/CrossTerm/actions/runs/50336947737) passed Linux and Windows build, test, GUI smoke and artifact upload jobs. The Windows ZIP contents were inspected after download. Windows hands-on use, serial hardware, and live AI provider checks remain open.

The current [Linux workspace screenshot](screenshots/linux-2-preview-ai-workspace.png) shows the assistant dock at 1280 × 800. No model output was simulated for the screenshot.
