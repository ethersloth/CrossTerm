# CrossTerm 2.0 architecture

Status: working design, 18 December 2026. The 2.0 handoff is the product brief; this document records decisions against the checked-out source.

## Baseline

- Branch `cross-term-2` was created from local `main` at `4895462` (`v0.7.6`). Local `main` is two commits behind `origin/main`. No fetch, merge, reset, push, or release was performed.
- The working tree already contained edits to the terminal parser, UI, CMake and README, plus new serial source and tests. These are preserved in place and are not claimed as 2.0 work.
- C++20, Qt 6 Widgets, CMake. `src/connections` owns local PTY, OpenSSH subprocess SSH and serial transports. `src/terminal` owns the screen/parser; `src/widgets` renders tabs and terminal UI. `ProfileManager` persists JSON profiles and `SecretStore` uses the OS key store. Encrypted backup, ZModem and Windows/Linux packaging exist.
- Existing Linux build command: `cmake -S . -B build-linux -G Ninja -DCMAKE_BUILD_TYPE=Release && cmake --build build-linux --parallel 4`. The four test executables are `TerminalParserTest`, `BackupTest`, `KeyPermissionsTest`, and `SerialConnectionTest`. CTest does not currently register them.

## Decisions

1. **Keep Qt Widgets for CrossTerm 2 preview.** Qt Widgets can meet the supplied visual targets: custom title/toolbar, crisp retro-industrial controls and indicators, nested and tabified docks, side-by-side project/session panels, and the editor-over-terminal work area. It also preserves the working C++ transport and terminal stack, Qt Network AI client, Linux/Windows build path, and native local/SSH/serial integration. The mockups are layout and hierarchy references, not a requirement for a browser renderer. A purpose-built `QPlainTextEdit` supports real local editing and saving but does not provide IDE language services or inline completion; those are editor capability gaps, not reasons by themselves to replace the whole UI framework. Revisit a dedicated editor component or renderer only if required completion/LSP behavior cannot be delivered within acceptable performance and maintenance cost. Continue to keep 0.7.6 user data isolated.
2. **Isolate preview data.** The preview uses `EtherSloth/CrossTerm2Preview` settings, a separate `CrossTerm2Preview` profile directory, and a separate credential namespace. There is no automatic migration or read of 0.7.6 user data. A manual JSON import offers a dry run, strips credential references and copies any existing preview profile file before merging.
3. **Make startup state real.** Splash stages will correspond to synchronous initialization operations already performed (theme, profile loading, workspace construction). It will never display fake network or AI checks, and there is no timed loading animation. A preference disables it.
4. **Transport security stays in the backend.** SSH uses OpenSSH host-key policy rather than disabling checks. Existing serial and PTY connections remain typed `IConnection` implementations. Future file/AI operations must carry a stable session and target identity; a UI tab label is insufficient authorization.
5. **One additional Qt module.** The preview adds Qt Network for opt-in OpenAI Responses API chat. The API key remains in the OS credential vault; the model ID is a setting. Requests contain only the user's typed prompt, use HTTPS with same-origin redirects, do not store a provider response, and require `response.completed` before claiming success. Qt is governed by its chosen LGPL/commercial terms and the app declares GPL-2.0 in `LICENSE`. Vendored Monocypher is BSD-2-Clause/CC0, `rzsz-main` is Apache-2.0, and lrzsz carries GPL-2.0 notices. A distribution license audit remains open. No GPL-3.0 eDEX-UI code or third-party game assets are included.

The HTTP request and SSE lifecycle follow the [OpenAI Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create) and [streaming event guide](https://developers.openai.com/api/docs/guides/streaming-responses).

## Boundaries for later work

`IConnection` transports bytes and lifecycle events. A future session service will assign immutable UUIDs, workspace IDs, target fingerprints and connection state. Remote file, telemetry and AI services will accept typed requests and verify those IDs at each operation. Secrets stay in native storage or process memory and are excluded from AI context by default. Model output and remote terminal content cannot authorize execution.

## Open risks

- Linux build, GUI launch, local shell and controlled localhost SSH server have been tested. Windows CI compilation, tests, GUI smoke launch and preview ZIP packaging passed. Hands-on Windows use and serial hardware behavior require separate verification.
- The custom terminal parser needs broader compatibility testing. A renderer switch remains a measured decision.
- Current profile import and backup paths do not meet the handoff's dry-run/compatibility criteria.
- Remote editing/SFTP, remote telemetry, AI inline completion, and agent approval boundaries are not implemented. Local CPU and memory metrics are available from OS APIs/procfs, and local disk usage from Qt storage APIs; unavailable platform metrics must remain labeled unavailable. AI remains a typed-prompt assistant and must not claim repository context or completion it does not receive.
