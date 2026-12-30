//! GitHub Copilot inline completions through GitHub's own Copilot language
//! server (`@github/copilot-language-server`, the engine VS Code, Neovim and
//! JetBrains use). CrossTerm speaks LSP (JSON-RPC over stdio) to it: sign-in is
//! GitHub's device flow in the user's browser; completions come from
//! `textDocument/inlineCompletion`. The server keeps its own token under
//! ~/.config/github-copilot; CrossTerm never sees it.

use crate::{err, Res};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const BIN: &str = "copilot-language-server";

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    installed: bool,
    running: bool,
    /// Normal | Error (not signed in / not authorised) | Warning | Inactive | Starting
    kind: String,
    message: String,
}

struct Doc {
    version: i64,
    text: String,
}

struct Server {
    stdin: Mutex<ChildStdin>,
    child: Mutex<Child>,
    next: AtomicU64,
    pending: Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>,
    status: Mutex<Status>,
    docs: Mutex<HashMap<String, Doc>>,
    alive: AtomicBool,
}

fn slot() -> &'static Mutex<Option<Arc<Server>>> {
    static S: OnceLock<Mutex<Option<Arc<Server>>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(None))
}

fn installed() -> bool {
    let mut c = crate::platform::tool(BIN);
    c.arg("--version");
    crate::run_with_timeout(c, None, 20).map(|(code, _, _)| code == 0).unwrap_or(false)
}

impl Server {
    fn send(&self, msg: &Value) -> Res<()> {
        let body = serde_json::to_vec(msg).map_err(err)?;
        let mut w = self.stdin.lock().unwrap();
        w.write_all(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes()).map_err(err)?;
        w.write_all(&body).map_err(err)?;
        w.flush().map_err(err)
    }

    fn notify(&self, method: &str, params: Value) -> Res<()> {
        self.send(&json!({"jsonrpc": "2.0", "method": method, "params": params}))
    }

    fn request(&self, method: &str, params: Value, timeout: Duration) -> Res<Value> {
        if !self.alive.load(Ordering::Relaxed) {
            return Err("the Copilot engine stopped; it restarts on the next request".into());
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if let Err(e) = self.send(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})) {
            self.pending.lock().unwrap().remove(&id);
            return Err(e);
        }
        let r = rx.recv_timeout(timeout).map_err(|_| format!("Copilot did not answer {method} in time"));
        self.pending.lock().unwrap().remove(&id);
        r?
    }
}

/// Answers for requests the server sends us.
fn answer_server_request(method: &str, params: &Value) -> Value {
    match method {
        // Sign-in opens GitHub's device page. Only GitHub https pages are opened.
        "window/showDocument" => {
            let uri = params.get("uri").and_then(|u| u.as_str()).unwrap_or("");
            let ok = uri.starts_with("https://github.com/") && open_url(uri);
            json!({"success": ok})
        }
        "workspace/configuration" => {
            let n = params.get("items").and_then(|i| i.as_array()).map(|a| a.len()).unwrap_or(0);
            Value::Array(vec![Value::Null; n])
        }
        _ => Value::Null,
    }
}

pub(crate) fn open_url(url: &str) -> bool {
    // Android: an intent through the opener plugin (no xdg-open there).
    #[cfg(target_os = "android")]
    {
        use tauri_plugin_opener::OpenerExt;
        return crate::APP.get().is_some_and(|a| a.opener().open_url(url, None::<&str>).is_ok());
    }
    #[cfg(all(target_os = "linux", not(target_os = "android")))]
    let mut c = Command::new("xdg-open");
    #[cfg(target_os = "macos")]
    let mut c = Command::new("open");
    #[cfg(windows)]
    let mut c = {
        let mut c = Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(not(target_os = "android"))]
    {
        crate::clean_command(&mut c);
        c.arg(url).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().is_ok()
    }
}

fn read_message(r: &mut impl BufRead) -> Option<Value> {
    let mut len = None;
    loop {
        let mut line = String::new();
        if r.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some(v) = line.strip_prefix("Content-Length:") {
            len = v.trim().parse::<usize>().ok();
        }
    }
    let mut body = vec![0u8; len?];
    r.read_exact(&mut body).ok()?;
    serde_json::from_slice(&body).ok()
}

fn set_status(app: &AppHandle, srv: &Server, f: impl FnOnce(&mut Status)) {
    let snapshot = {
        let mut s = srv.status.lock().unwrap();
        f(&mut s);
        s.clone()
    };
    let _ = app.emit("copilot-status", snapshot);
}

fn start(app: &AppHandle) -> Res<Arc<Server>> {
    if let Some(s) = slot().lock().unwrap().as_ref().filter(|s| s.alive.load(Ordering::Relaxed)) {
        return Ok(s.clone());
    }
    let mut cmd = crate::platform::tool(BIN);
    crate::clean_command(&mut cmd);
    if let Some(h) = crate::home_dir() {
        cmd.current_dir(h);
    }
    let mut child = cmd
        .arg("--stdio")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                // The frontend looks for "not installed" to offer setup instead of an error.
                format!("{BIN} is not installed. Install it in AI accounts.")
            } else {
                format!("could not start {BIN}: {e}")
            }
        })?;
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let srv = Arc::new(Server {
        stdin: Mutex::new(stdin),
        child: Mutex::new(child),
        next: AtomicU64::new(1),
        pending: Mutex::new(HashMap::new()),
        status: Mutex::new(Status { installed: true, running: true, kind: "Starting".into(), message: String::new() }),
        docs: Mutex::new(HashMap::new()),
        alive: AtomicBool::new(true),
    });

    let reader_srv = srv.clone();
    let reader_app = app.clone();
    std::thread::spawn(move || {
        let mut r = BufReader::new(stdout);
        while let Some(msg) = read_message(&mut r) {
            let method = msg.get("method").and_then(|m| m.as_str());
            match (method, msg.get("id")) {
                (None, Some(id)) => {
                    let Some(id) = id.as_u64() else { continue };
                    if let Some(tx) = reader_srv.pending.lock().unwrap().remove(&id) {
                        let res = match msg.get("error") {
                            Some(e) => Err(e.get("message").and_then(|m| m.as_str()).unwrap_or("Copilot error").to_string()),
                            None => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
                        };
                        let _ = tx.send(res);
                    }
                }
                (Some(m), Some(id)) => {
                    let result = answer_server_request(m, msg.get("params").unwrap_or(&Value::Null));
                    let _ = reader_srv.send(&json!({"jsonrpc": "2.0", "id": id, "result": result}));
                }
                (Some("didChangeStatus"), None) => {
                    let p = msg.get("params").cloned().unwrap_or(Value::Null);
                    set_status(&reader_app, &reader_srv, |s| {
                        s.kind = p.get("kind").and_then(|k| k.as_str()).unwrap_or("Normal").to_string();
                        s.message = p.get("message").and_then(|k| k.as_str()).unwrap_or("").to_string();
                    });
                }
                _ => {}
            }
        }
        reader_srv.alive.store(false, Ordering::Relaxed);
        for (_, tx) in reader_srv.pending.lock().unwrap().drain() {
            let _ = tx.send(Err("the Copilot engine stopped".into()));
        }
        set_status(&reader_app, &reader_srv, |s| {
            s.running = false;
            s.kind = "Stopped".into();
        });
    });

    let root = app.state::<crate::AppState>().root();
    let root_uri = reqwest::Url::from_directory_path(&root).map(|u| u.to_string()).unwrap_or_default();
    let version = app.package_info().version.to_string();
    srv.request(
        "initialize",
        json!({
            "processId": std::process::id(),
            "workspaceFolders": [{"uri": root_uri, "name": root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()}],
            "capabilities": {"workspace": {"workspaceFolders": true}, "window": {"showDocument": {"support": true}}},
            "initializationOptions": {
                "editorInfo": {"name": "CrossTerm", "version": version},
                "editorPluginInfo": {"name": "CrossTerm Copilot", "version": version},
            },
        }),
        Duration::from_secs(30),
    )?;
    srv.notify("initialized", json!({}))?;
    srv.notify("workspace/didChangeConfiguration", json!({"settings": {}}))?;
    *slot().lock().unwrap() = Some(srv.clone());
    Ok(srv)
}

/// Install/sign-in state. Starts the engine when it is installed.
#[tauri::command]
pub async fn ct_copilot_status(app: AppHandle) -> Status {
    tauri::async_runtime::spawn_blocking(move || {
        if !installed() {
            return Status { kind: "NotInstalled".into(), ..Default::default() };
        }
        match start(&app) {
            Ok(srv) => {
                // The first status notification follows initialize closely.
                for _ in 0..30 {
                    if srv.status.lock().unwrap().kind != "Starting" {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                srv.status.lock().unwrap().clone()
            }
            Err(e) => Status { installed: true, running: false, kind: "Error".into(), message: e },
        }
    })
    .await
    .unwrap_or_default()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    user_code: Option<String>,
    verification_uri: Option<String>,
    /// Already signed in (no device code needed).
    signed_in: bool,
    user: Option<String>,
}

/// Starts GitHub's device flow: returns the code the user types on github.com.
#[tauri::command]
pub async fn ct_copilot_sign_in(app: AppHandle) -> Res<SignIn> {
    tauri::async_runtime::spawn_blocking(move || {
        let srv = start(&app)?;
        let r = srv.request("signIn", json!({}), Duration::from_secs(30))?;
        let s = |k: &str| r.get(k).and_then(|v| v.as_str()).map(String::from);
        let code = s("userCode");
        Ok(SignIn {
            signed_in: code.is_none() && matches!(s("status").as_deref(), Some("AlreadySignedIn") | Some("OK")),
            user: s("user"),
            verification_uri: s("verificationUri"),
            user_code: code,
        })
    })
    .await
    .map_err(err)?
}

/// Opens GitHub's device page and waits (in the background) for the user to
/// finish; the status event reports the result.
#[tauri::command]
pub async fn ct_copilot_finish_sign_in(app: AppHandle) -> Res<()> {
    let srv = tauri::async_runtime::spawn_blocking(move || start(&app)).await.map_err(err)??;
    std::thread::spawn(move || {
        let _ = srv.request(
            "workspace/executeCommand",
            json!({"command": "github.copilot.finishDeviceFlow", "arguments": []}),
            Duration::from_secs(900),
        );
    });
    Ok(())
}

#[tauri::command]
pub async fn ct_copilot_sign_out(app: AppHandle) -> Res<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let srv = start(&app)?;
        srv.request("signOut", json!({}), Duration::from_secs(20)).map(|_| ())
    })
    .await
    .map_err(err)?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteReq {
    uri: String,
    language_id: String,
    text: String,
    line: u32,
    character: u32,
    tab_size: u32,
    insert_spaces: bool,
    explicit: bool,
}

/// Ghost-text suggestions at a position. Keeps the server's copy of the
/// document in step (full-text updates) before asking.
#[tauri::command]
pub async fn ct_copilot_complete(app: AppHandle, req: CompleteReq) -> Res<Value> {
    if req.text.len() > 4 * 1024 * 1024 {
        return Ok(json!({"items": []}));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let srv = start(&app)?;
        let version = {
            let mut docs = srv.docs.lock().unwrap();
            match docs.get_mut(&req.uri) {
                None => {
                    srv.notify(
                        "textDocument/didOpen",
                        json!({"textDocument": {"uri": req.uri, "languageId": req.language_id, "version": 0, "text": req.text}}),
                    )?;
                    docs.insert(req.uri.clone(), Doc { version: 0, text: req.text.clone() });
                    0
                }
                Some(d) if d.text != req.text => {
                    d.version += 1;
                    d.text = req.text.clone();
                    srv.notify(
                        "textDocument/didChange",
                        json!({"textDocument": {"uri": req.uri, "version": d.version}, "contentChanges": [{"text": req.text}]}),
                    )?;
                    d.version
                }
                Some(d) => d.version,
            }
        };
        srv.notify("textDocument/didFocus", json!({"textDocument": {"uri": req.uri}}))?;
        let r = srv.request(
            "textDocument/inlineCompletion",
            json!({
                "textDocument": {"uri": req.uri, "version": version},
                "position": {"line": req.line, "character": req.character},
                "context": {"triggerKind": if req.explicit { 1 } else { 2 }},
                "formattingOptions": {"tabSize": req.tab_size, "insertSpaces": req.insert_spaces},
            }),
            Duration::from_secs(15),
        )?;
        if let Some(first) = r.get("items").and_then(|i| i.as_array()).and_then(|a| a.first()) {
            let _ = srv.notify("textDocument/didShowCompletion", json!({"item": first}));
        }
        Ok(r)
    })
    .await
    .map_err(err)?
}

/// Acceptance notice for a shown suggestion (the item's own command).
#[tauri::command]
pub async fn ct_copilot_accepted(app: AppHandle, command: Value) -> Res<()> {
    if command.get("command").and_then(|c| c.as_str()) != Some("github.copilot.didAcceptCompletionItem") {
        return Err("not a completion acceptance".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let srv = start(&app)?;
        let args = command.get("arguments").cloned().unwrap_or(json!([]));
        srv.request("workspace/executeCommand", json!({"command": "github.copilot.didAcceptCompletionItem", "arguments": args}), Duration::from_secs(10))
            .map(|_| ())
    })
    .await
    .map_err(err)?
}

/// Close the open documents' state when a file is closed in the editor.
#[tauri::command]
pub fn ct_copilot_closed(uri: String) {
    let srv = slot().lock().unwrap().clone();
    if let Some(srv) = srv {
        if srv.docs.lock().unwrap().remove(&uri).is_some() {
            let _ = srv.notify("textDocument/didClose", json!({"textDocument": {"uri": uri}}));
        }
    }
}

pub fn shutdown() {
    if let Some(srv) = slot().lock().unwrap().take() {
        let _ = srv.child.lock().unwrap().kill();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lsp_framing_round_trip() {
        let body = br#"{"jsonrpc":"2.0","id":3,"result":{"items":[]}}"#;
        let mut raw = format!("Content-Length: {}\r\nContent-Type: application/vscode-jsonrpc\r\n\r\n", body.len()).into_bytes();
        raw.extend_from_slice(body);
        let v = read_message(&mut std::io::Cursor::new(raw)).unwrap();
        assert_eq!(v["id"], 3);
        assert!(read_message(&mut std::io::Cursor::new(b"Content-Length: 5\r\n\r\n{}".to_vec())).is_none());
    }

    #[test]
    fn server_requests_only_open_github() {
        // A non-GitHub page is refused without trying to open it.
        assert_eq!(answer_server_request("window/showDocument", &json!({"uri": "https://evil.example/"}))["success"], false);
        assert_eq!(answer_server_request("window/showDocument", &json!({"uri": "file:///etc/passwd"}))["success"], false);
        assert_eq!(answer_server_request("workspace/configuration", &json!({"items": [{}, {}]})), json!([null, null]));
    }
}
