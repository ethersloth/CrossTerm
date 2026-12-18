# CrossTerm 2.0 preview.2 test build

This is a development preview for Windows and Linux. It uses separate `CrossTerm2Preview` profile, settings and credential namespaces, so launching it does not migrate or overwrite a CrossTerm 0.7.6 installation. Keep the extracted package in a separate folder; do not run the old 0.7.6 installer over it.

## Run

- Linux: extract the archive, install Qt 6 Widgets, Network and DBus runtime libraries for your distribution, then run `bin/CrossTerm` from the extracted folder.
- Windows: extract the ZIP and run `bin/CrossTerm.exe`. Keep the entire `bin` folder together because it contains Qt runtime files. There is no preview installer.

## Suggested first checks

1. Open Local Shell and run a harmless command such as `printf CROSS_TERM_2_OK`.
2. Create an SSH profile for a test server that you control. Confirm the host fingerprint on first connection, then reconnect and confirm it is recognized. Do not use a production device for first-run testing.
3. Create a serial profile only with a loopback or test adapter. Verify baud and line settings.
4. Resize the window, close it normally, then reopen and check dock layout restoration.
5. Switch themes and toggle startup artwork in Global Options. Confirm each survives restart.
6. For an opt-in AI check, enter a supported OpenAI model ID, save an API key in the OS credential vault, and ask a short question. Only your prompt is sent by default. The context checkbox explicitly includes the active target and selected editor code; **Complete selection** sends the selected code and the response is inserted only when you click **Insert response**. Terminal output and files are never read automatically. Stop should cancel the stream. API billing is separate from ChatGPT subscriptions.
7. To try legacy JSON profiles, choose **File > Import Legacy Profiles** and select a copy of `profiles.json`. Review the dry-run count before importing. Credentials are omitted and must be re-entered; the source file is untouched.

## Current limits

This preview includes the redesigned dockable workspace, local project explorer and editable UTF-8 files, local CPU/memory/disk instruments, session-aware opt-in AI context, and selected-code completion with explicit insertion. Remote file editing/SFTP and remote host telemetry are not available without a host collector. AI agent execution and a safe migration wizard are not ready. The Linux archive depends on system Qt libraries and is not a universal AppImage. Windows CI builds the ZIP; hands-on GUI and serial hardware checks still require Windows hardware. Do not treat this as a production release.
