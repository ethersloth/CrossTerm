//! AI providers. Chat runs the user's own CLI (Claude Code, Codex, Copilot) in
//! a read-only mode, the Claude API (Anthropic's SDK), or an OpenAI-compatible
//! HTTP endpoint (OpenAI, Ollama, LM Studio). Inline completion uses the endpoint (fast) or a CLI on demand.
//! API keys live in the secret store (OS keyring; on Android the app's
//! private folder), never in settings files or the webview.

use crate::{err, valid_id, AppState, Res};
use serde::Serialize;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

const MAX_PROMPT: usize = 200_000;
const KEYRING_USER: &str = "openai-compatible-api-key";

fn api_key() -> Option<String> {
    crate::secrets::get(KEYRING_USER)
}

#[tauri::command]
pub fn ct_ai_set_key(key: String) -> Res<bool> {
    if key.trim().is_empty() {
        crate::secrets::delete(KEYRING_USER);
        return Ok(false);
    }
    crate::secrets::set(KEYRING_USER, key.trim())?;
    Ok(true)
}

/// HTTPS is required except for endpoints that are clearly local/private
/// (localhost, RFC 1918, .local/.lan, single-label hosts) the user configured.
pub fn check_endpoint(url: &str) -> Res<()> {
    let u = reqwest::Url::parse(url).map_err(|_| "invalid endpoint URL".to_string())?;
    match u.scheme() {
        "https" => Ok(()),
        "http" => {
            let host = u.host_str().unwrap_or("");
            let private = match host.parse::<std::net::IpAddr>() {
                Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
                Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback(),
                Err(_) => host == "localhost" || !host.contains('.') || host.ends_with(".local") || host.ends_with(".lan"),
            };
            if private {
                Ok(())
            } else {
                Err("plain http is only allowed for local or private-network endpoints".into())
            }
        }
        _ => Err("endpoint must be http(s)".into()),
    }
}

fn version_of(cmd: &str) -> Option<String> {
    let mut c = Command::new(cmd);
    crate::clean_command(&mut c);
    let out = c.arg("--version").stdin(Stdio::null()).output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).lines().next().map(|s| s.trim().to_string())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    id: &'static str,
    name: &'static str,
    detail: Option<String>,
    available: bool,
    chat: bool,
    completion: bool,
}

#[tauri::command]
pub async fn ct_ai_providers(app: AppHandle) -> Vec<Provider> {
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        let s = st.settings.lock().unwrap().clone();
        let acc = accounts();
        let ready = |id: &str| acc.iter().find(|a| a.id == id).map(|a| (a.ready(), a.status_text())).unwrap_or((false, String::new()));
        let (codex, claude, copilot) = (ready("codex"), ready("claude"), ready("copilot"));
        let key = api_key().is_some();
        // The hosted APIs need a key; a local or self-hosted endpoint may not.
        let hosted = s.completion.base_url.starts_with("https://api.openai.com") || is_anthropic(&s.completion.base_url);
        let endpoint_ready = !s.completion.base_url.is_empty() && (key || !hosted);
        let mut list = vec![
            Provider { id: "codex", name: "ChatGPT Codex", available: codex.0, detail: Some(codex.1), chat: true, completion: true },
            Provider { id: "claude", name: "Claude Code", available: claude.0, detail: Some(claude.1), chat: true, completion: true },
            Provider { id: "copilot", name: "GitHub Copilot", available: copilot.0, detail: Some(copilot.1), chat: true, completion: true },
            Provider {
                id: "openai",
                name: if is_anthropic(&s.completion.base_url) {
                    "Claude API"
                } else if endpoint_ready {
                    "OpenAI API"
                } else {
                    "AI API"
                },
                available: endpoint_ready && !s.chat_model.is_empty(),
                detail: Some(if endpoint_ready {
                    format!("{} · {}", s.completion.base_url, if s.chat_model.is_empty() { "set a chat model" } else { &s.chat_model })
                } else {
                    "set up in AI accounts".into()
                }),
                chat: true,
                completion: true,
            },
        ];
        // The subscription CLIs (Codex, Claude Code, Copilot) do not run on Android.
        if cfg!(target_os = "android") {
            list.retain(|p| p.id == "openai");
        }
        list
    })
    .await
    .unwrap_or_default()
}

#[derive(Serialize, Clone)]
struct AiDone {
    code: Option<i32>,
    error: Option<String>,
}

/// One chat turn with the API-key service: the Claude API through Anthropic's
/// SDK, anything else as an OpenAI-compatible endpoint. `fast` asks for low
/// effort where the model supports it (inline completion, tests).
async fn chat_http(base: &str, model: &str, system: &str, user: &str, max_tokens: u32, fast: bool) -> Res<String> {
    if is_anthropic(base) {
        return claude_chat(model, system, user, max_tokens, fast).await;
    }
    openai_chat(base, model, system, user, max_tokens).await
}

async fn openai_chat(base: &str, model: &str, system: &str, user: &str, max_tokens: u32) -> Res<String> {
    check_endpoint(base)?;
    if model.is_empty() {
        return Err("no model configured (Settings → AI)".into());
    }
    let url = format!("{}/chat/completions", base.trim_end_matches('/'));
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(90)).build().map_err(err)?;
    let mut req = client.post(url).json(&serde_json::json!({
        "model": model,
        "max_tokens": max_tokens,
        "temperature": 0.2,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
    }));
    if let Some(k) = api_key() {
        req = req.bearer_auth(k);
    }
    let resp = req.send().await.map_err(|e| format!("endpoint unreachable: {e}"))?;
    let status = resp.status();
    let body: serde_json::Value = resp.json().await.map_err(|e| format!("bad response: {e}"))?;
    if !status.is_success() {
        let msg = body.pointer("/error/message").and_then(|m| m.as_str()).unwrap_or("request failed");
        return Err(format!("{status}: {msg}"));
    }
    body.pointer("/choices/0/message/content")
        .and_then(|c| c.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "response had no content".into())
}

fn cli_command(provider: &str, root: &std::path::Path, prompt: &str, for_completion: bool) -> Res<(Command, Option<String>)> {
    Ok(match provider {
        "claude" => {
            let mut c = Command::new("claude");
            let tools = if for_completion { "" } else { "Read,Grep,Glob" };
            c.args(["-p", "--output-format", "text", "--no-session-persistence", "--tools", tools]);
            (c, Some(prompt.to_string()))
        }
        "codex" => {
            let mut c = Command::new("codex");
            c.args(["exec", "--sandbox", "read-only", "--ephemeral", "--skip-git-repo-check", "--color", "never", "-C"])
                .arg(root)
                .arg("-");
            (c, Some(prompt.to_string()))
        }
        "copilot" => {
            if prompt.len() > 100_000 {
                return Err("prompt too long for Copilot".into());
            }
            let mut c = Command::new("copilot");
            c.args(["-s", "--no-color", "--deny-tool", "shell", "--deny-tool", "write", "-p", prompt]);
            (c, None)
        }
        other => return Err(format!("{other} is not a CLI provider")),
    })
}

#[tauri::command]
pub fn ct_ai_ask(app: AppHandle, st: State<AppState>, rid: String, provider: String, prompt: String) -> Res<()> {
    valid_id(&rid)?;
    if prompt.trim().is_empty() || prompt.len() > MAX_PROMPT {
        return Err("empty or oversized prompt".into());
    }
    if provider == "openai" {
        let s = st.settings.lock().unwrap().clone();
        tauri::async_runtime::spawn(async move {
            let r = chat_http(
                &s.completion.base_url,
                &s.chat_model,
                "You are the assistant inside CrossTerm, a remote engineering workstation. Be concise.",
                &prompt,
                16000,
                false,
            )
            .await;
            match r {
                Ok(text) => {
                    let _ = app.emit(&format!("ai-data-{rid}"), text);
                    let _ = app.emit(&format!("ai-done-{rid}"), AiDone { code: Some(0), error: None });
                }
                Err(e) => {
                    let _ = app.emit(&format!("ai-done-{rid}"), AiDone { code: Some(1), error: Some(e) });
                }
            }
        });
        return Ok(());
    }
    let root = st.root();
    let (mut cmd, stdin_prompt) = cli_command(&provider, &root, &prompt, false)?;
    crate::clean_command(&mut cmd);
    let mut child = cmd
        .current_dir(&root)
        .stdin(if stdin_prompt.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(err)?;
    if let Some(p) = stdin_prompt {
        let mut stdin = child.stdin.take().unwrap();
        std::thread::spawn(move || {
            let _ = stdin.write_all(p.as_bytes());
        });
    }
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let child = Arc::new(Mutex::new(child));
    st.asks.lock().unwrap().insert(rid.clone(), child.clone());
    let err_buf = Arc::new(Mutex::new(String::new()));
    let eb = err_buf.clone();
    std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        *eb.lock().unwrap() = s;
    });
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut pending: Vec<u8> = vec![];
        let ev = format!("ai-data-{rid}");
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 {
                break;
            }
            pending.extend_from_slice(&buf[..n]);
            let text = crate::take_utf8(&mut pending);
            if !text.is_empty() {
                let _ = app.emit(&ev, text);
            }
        }
        let code = child.lock().unwrap().wait().ok().and_then(|s| s.code());
        let error = (code != Some(0)).then(|| {
            let e = err_buf.lock().unwrap();
            e.trim().lines().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n")
        });
        app.state::<AppState>().asks.lock().unwrap().remove(&rid);
        let _ = app.emit(&format!("ai-done-{rid}"), AiDone { code, error });
    });
    Ok(())
}

#[tauri::command]
pub fn ct_ai_cancel(st: State<AppState>, rid: String) {
    if let Some(c) = st.asks.lock().unwrap().get(&rid) {
        let _ = c.lock().unwrap().kill();
    }
}

const COMPLETE_SYSTEM: &str = "You are a code completion engine inside an editor. Reply with ONLY the text to insert at <CURSOR>: \
no explanations, no markdown fences, no repetition of the surrounding code. Keep it short (at most a few lines). \
If nothing sensible fits, reply with nothing.";

fn strip_fences(s: &str) -> String {
    let t = s.trim_matches('\n');
    if let Some(rest) = t.strip_prefix("```") {
        let body = rest.split_once('\n').map(|(_, b)| b).unwrap_or("");
        return body.trim_end().trim_end_matches("```").trim_end_matches('\n').to_string();
    }
    t.to_string()
}

/// Inline completion for the editor. The UI decides when to ask (debounced for
/// the HTTP endpoint, explicit shortcut for CLI providers) and never applies
/// anything without the user pressing Tab.
#[tauri::command]
pub async fn ct_ai_complete(app: AppHandle, prefix: String, suffix: String, language: String, path: String) -> Res<String> {
    let st = app.state::<AppState>();
    let s = st.settings.lock().unwrap().clone();
    let pre: String = prefix.chars().rev().take(6000).collect::<Vec<_>>().into_iter().rev().collect();
    let suf: String = suffix.chars().take(2000).collect();
    let user = format!("File: {path} ({language})\n{pre}<CURSOR>{suf}");
    let out = match s.completion.provider.as_str() {
        "openai" => chat_http(&s.completion.base_url, &s.completion.model, COMPLETE_SYSTEM, &user, 2000, true).await?,
        p @ ("claude" | "codex") => {
            let root = st.root();
            let prompt = format!("{COMPLETE_SYSTEM}\n\n{user}");
            let (cmd, stdin) = cli_command(p, &root, &prompt, true)?;
            let (code, out, e) = tauri::async_runtime::spawn_blocking(move || {
                let mut cmd = cmd;
                cmd.current_dir(&root);
                crate::run_with_timeout(cmd, stdin.map(String::into_bytes), 90)
            })
            .await
            .map_err(err)??;
            if code != 0 {
                return Err(e.trim().lines().last().unwrap_or("provider failed").to_string());
            }
            String::from_utf8_lossy(&out).to_string()
        }
        _ => return Err("inline completion is off (Settings → AI)".into()),
    };
    Ok(strip_fences(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn setup_actions_are_a_fixed_list() {
        let none = || None;
        assert_eq!(setup_argv("codex-install", none).unwrap().0.join(" "), "npm install -g @openai/codex");
        let user = || Some("/home/u/.local".to_string());
        assert_eq!(setup_argv("codex-install", user).unwrap().0.join(" "), "npm install -g --prefix /home/u/.local @openai/codex");
        assert_eq!(setup_argv("claude-login", none).unwrap().0.join(" "), "claude auth login");
        assert_eq!(setup_argv("copilot-login", none).unwrap().0.join(" "), "copilot login");
        assert_eq!(setup_argv("copilot-lsinstall", none).unwrap().0.join(" "), "npm install -g @github/copilot-language-server");
        assert!(setup_argv("codex-lsinstall", none).is_err());
        for bad in ["rm-install", "codex-exec", "codex", "", "codex-install;id", "../codex-login"] {
            assert!(setup_command(bad).is_err(), "{bad}");
        }
        // The wrapper only echoes and execs its fixed argv.
        let (p, a, _) = setup_command("claude-login").unwrap();
        assert_eq!(p, "sh");
        assert_eq!(&a[3..], ["claude", "auth", "login"]);
    }

    #[test]
    fn npm_prefix_writability() {
        let d = std::env::temp_dir().join(format!("ct2-prefix-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        // lib/node_modules does not exist yet: the prefix itself decides.
        assert!(writable(&d));
        std::fs::remove_dir_all(&d).unwrap();
        if unsafe { libc::geteuid() } != 0 {
            assert!(!writable(std::path::Path::new("/usr")));
        }
    }

    #[test]
    fn endpoint_policy() {
        assert!(check_endpoint("https://api.openai.com/v1").is_ok());
        assert!(check_endpoint("http://localhost:11434/v1").is_ok());
        assert!(check_endpoint("http://192.168.1.20:11434/v1").is_ok());
        assert!(check_endpoint("http://gregdebnas:11434/v1").is_ok());
        assert!(check_endpoint("http://example.com/v1").is_err());
        assert!(check_endpoint("ftp://x").is_err());
    }

    #[test]
    fn fences_are_stripped() {
        assert_eq!(strip_fences("```go\nreturn nil\n```"), "return nil");
        assert_eq!(strip_fences("x := 1"), "x := 1");
    }
}

// ---------------------------------------------------------------------------
// AI accounts: subscription CLIs (install + sign-in status) and API endpoints.

/// The subscription CLIs CrossTerm can drive. `npm` is the npm package used by
/// the Install action; sign-in runs the CLI's own login flow in a terminal.
pub const CLIS: &[(&str, &str, &str, &str)] = &[
    // (id, name, plan, npm package)
    ("codex", "ChatGPT Codex", "ChatGPT Plus, Pro, Business or Enterprise", "@openai/codex"),
    ("claude", "Claude Code", "Claude Pro or Max, or a Claude Console account", "@anthropic-ai/claude-code"),
    ("copilot", "GitHub Copilot", "Any GitHub Copilot plan, including Free", "@github/copilot"),
];

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    id: &'static str,
    name: &'static str,
    plan: &'static str,
    package: &'static str,
    /// CLI version when installed.
    version: Option<String>,
    /// Some(true/false) when the CLI can report it; None when it cannot.
    signed_in: Option<bool>,
}

impl Account {
    fn ready(&self) -> bool {
        self.version.is_some() && self.signed_in != Some(false)
    }
    fn status_text(&self) -> String {
        match (&self.version, self.signed_in) {
            (None, _) => "not installed".into(),
            (Some(_), Some(false)) => "not signed in".into(),
            (Some(v), _) => v.clone(),
        }
    }
}

fn signed_in(id: &str) -> Option<bool> {
    match id {
        "codex" => {
            let mut c = Command::new("codex");
            c.args(["login", "status"]);
            crate::run_with_timeout(c, None, 8).ok().map(|(code, _, _)| code == 0)
        }
        "claude" => {
            let mut c = Command::new("claude");
            c.args(["auth", "status", "--json"]);
            let (_, out, _) = crate::run_with_timeout(c, None, 8).ok()?;
            let v: serde_json::Value = serde_json::from_slice(&out).ok()?;
            v.get("loggedIn").and_then(|b| b.as_bool())
        }
        // Copilot has no status command; its token sits in the OS credential
        // store. A token in the environment counts as signed in.
        "copilot" => ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]
            .iter()
            .any(|k| std::env::var(k).is_ok_and(|v| !v.is_empty()))
            .then_some(true),
        _ => None,
    }
}

fn accounts() -> Vec<Account> {
    let handles: Vec<_> = CLIS
        .iter()
        .map(|&(id, name, plan, package)| {
            std::thread::spawn(move || {
                let version = version_of(id);
                let signed_in = version.as_ref().and_then(|_| signed_in(id));
                Account { id, name, plan, package, version, signed_in }
            })
        })
        .collect();
    handles.into_iter().filter_map(|h| h.join().ok()).collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Accounts {
    clis: Vec<Account>,
    /// npm is needed for the Install buttons.
    npm: Option<String>,
    has_key: bool,
}

#[tauri::command]
pub async fn ct_ai_accounts() -> Accounts {
    tauri::async_runtime::spawn_blocking(|| Accounts { clis: accounts(), npm: version_of("npm"), has_key: api_key().is_some() })
        .await
        .unwrap_or(Accounts { clis: vec![], npm: None, has_key: false })
}

/// The command a setup action runs in a terminal tab. Only these fixed actions
/// exist; the webview names one, it never sends a command line. The command is
/// echoed first so the tab shows exactly what runs.
pub fn setup_command(action: &str) -> Res<(String, Vec<String>, String)> {
    let (argv, label) = setup_argv(action, user_npm_prefix)?;
    let mut args = vec!["-c".to_string(), "printf '$ %s\\n\\n' \"$*\"; exec \"$@\"".to_string(), "sh".to_string()];
    args.extend(argv);
    Ok(("sh".into(), args, label))
}

/// The argv for a setup action. `fallback_prefix` is asked for a user-owned
/// npm prefix when the global one is not writable (system Node installs into
/// /usr/local, which needs root).
fn setup_argv(action: &str, fallback_prefix: impl Fn() -> Option<String>) -> Res<(Vec<String>, String)> {
    let (id, verb) = action.split_once('-').ok_or("unknown setup action")?;
    let &(_, name, _, package) = CLIS.iter().find(|c| c.0 == id).ok_or("unknown setup action")?;
    let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    match verb {
        "install" => {
            let mut argv = v(&["npm", "install", "-g"]);
            if let Some(prefix) = fallback_prefix() {
                argv.extend(["--prefix".to_string(), prefix]);
            }
            argv.push(package.into());
            Ok((argv, format!("Install {name}")))
        }
        // The editor completion engine VS Code uses (Copilot language server).
        "lsinstall" if id == "copilot" => {
            let mut argv = v(&["npm", "install", "-g"]);
            if let Some(prefix) = fallback_prefix() {
                argv.extend(["--prefix".to_string(), prefix]);
            }
            argv.push("@github/copilot-language-server".into());
            Ok((argv, "Install Copilot completions".into()))
        }
        "login" => Ok((if id == "claude" { v(&["claude", "auth", "login"]) } else { v(&[id, "login"]) }, format!("Sign in: {name}"))),
        _ => Err("unknown setup action".into()),
    }
}

/// None when npm's global prefix is writable; otherwise ~/.local (its bin
/// directory is on the usual user PATH).
fn user_npm_prefix() -> Option<String> {
    let mut c = Command::new("npm");
    c.args(["config", "get", "prefix"]);
    let (code, out, _) = crate::run_with_timeout(c, None, 10).ok()?;
    let prefix = String::from_utf8_lossy(&out).trim().to_string();
    if code == 0 && !prefix.is_empty() && writable(std::path::Path::new(&prefix)) {
        return None;
    }
    crate::home_dir().map(|h| h.join(".local").display().to_string())
}

/// Whether npm could install into this prefix: the lib/node_modules folder,
/// or the nearest existing parent it would be created in, must be writable.
fn writable(prefix: &std::path::Path) -> bool {
    let mut p = prefix.join("lib").join("node_modules");
    while !p.exists() {
        match p.parent() {
            Some(parent) => p = parent.to_path_buf(),
            None => return false,
        }
    }
    let Ok(c) = std::ffi::CString::new(p.as_os_str().as_encoded_bytes()) else { return false };
    // SAFETY: access() only reads the NUL-terminated path.
    unsafe { libc::access(c.as_ptr(), libc::W_OK) == 0 }
}

async fn get_json(url: String, key: Option<String>) -> Res<serde_json::Value> {
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(20)).build().map_err(err)?;
    let mut req = client.get(url);
    if let Some(k) = key {
        req = req.bearer_auth(k);
    }
    let resp = req.send().await.map_err(|e| format!("endpoint unreachable: {e}"))?;
    let status = resp.status();
    let body: serde_json::Value = resp.json().await.map_err(|e| format!("bad response: {e}"))?;
    if !status.is_success() {
        let msg = body.pointer("/error/message").and_then(|m| m.as_str()).unwrap_or("request failed");
        return Err(format!("{status}: {msg}"));
    }
    Ok(body)
}

/// Model ids the configured endpoint offers (GET /models).
#[tauri::command]
pub async fn ct_ai_models(st: State<'_, AppState>) -> Res<Vec<String>> {
    let base = st.settings.lock().unwrap().completion.base_url.clone();
    check_endpoint(&base)?;
    if is_anthropic(&base) {
        let mut ids = claude_models().await?;
        ids.sort();
        return Ok(ids);
    }
    let body = get_json(format!("{}/models", base.trim_end_matches('/')), api_key()).await?;
    let mut ids: Vec<String> = body
        .get("data")
        .and_then(|d| d.as_array())
        .map(|a| a.iter().filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(String::from)).collect())
        .unwrap_or_default();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

/// One tiny chat request with the saved settings, to prove the setup works.
#[tauri::command]
pub async fn ct_ai_test(st: State<'_, AppState>) -> Res<String> {
    let s = st.settings.lock().unwrap().clone();
    let reply = chat_http(&s.completion.base_url, &s.chat_model, "You are a connection test.", "Reply with the single word OK.", 2000, true).await?;
    Ok(reply.trim().chars().take(80).collect())
}

// ---------- Anthropic (Claude API) ----------

/// The Claude API is chosen by its base URL in the API-key settings.
pub fn is_anthropic(base: &str) -> bool {
    reqwest::Url::parse(base).ok().and_then(|u| u.host_str().map(|h| h == "api.anthropic.com")).unwrap_or(false)
}

fn claude_client() -> Res<anthropic::Client> {
    let key = api_key().ok_or("no Claude API key saved (AI accounts → API key)")?;
    anthropic::Client::new(key).map_err(|e| format!("Claude API: {e}"))
}

/// Models where server-side refusal fallbacks apply.
fn claude_has_fallbacks(model: &str) -> bool {
    ["claude-fable-5-2", "claude-fable-5-1", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"].contains(&model)
}

/// Models that accept output_config.effort (Claude 4.6 and later).
fn claude_has_effort(model: &str) -> bool {
    ["claude-fable-5", "claude-mythos-5", "claude-opus-5", "claude-sonnet-5", "claude-haiku-5", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-sonnet-4-6"]
        .iter()
        .any(|p| model.starts_with(p))
}

async fn claude_chat(model: &str, system: &str, user: &str, max_tokens: u32, fast: bool) -> Res<String> {
    if model.is_empty() {
        return Err("no model configured (AI accounts)".into());
    }
    claude_chat_with(&claude_client()?, model, system, user, max_tokens, fast).await
}

async fn claude_chat_with(client: &anthropic::Client, model: &str, system: &str, user: &str, max_tokens: u32, fast: bool) -> Res<String> {
    use anthropic::types::beta::messages::{BetaEffortLevel, BetaFallbacksParam, BetaMessageParam, BetaOutputConfig, BetaStopReason, MessageCreateParams};
    let mut params = MessageCreateParams::new(model.to_string(), [BetaMessageParam::user(user.to_string())], max_tokens as i64).system(system.to_string());
    if claude_has_fallbacks(model) {
        params = params.add_beta("server-side-fallback-2026-07-01").fallbacks(BetaFallbacksParam::Default);
    }
    if fast && claude_has_effort(model) {
        params = params.output_config(BetaOutputConfig::new().effort(BetaEffortLevel::Low));
    }
    let message = client.beta().messages().create(params).await.map_err(|e| format!("Claude API: {e}"))?;
    if matches!(message.stop_reason, Some(BetaStopReason::Refusal)) {
        return Err("Claude declined this request".into());
    }
    Ok(message.text())
}

async fn claude_models() -> Res<Vec<String>> {
    use anthropic::types::models::ModelListParams;
    let client = claude_client()?;
    let page = client.models().list(ModelListParams::new().limit(100)).await.map_err(|e| format!("Claude API: {e}"))?;
    Ok(page.data.iter().map(|m| m.id.to_string()).collect())
}

#[cfg(test)]
mod claude_tests {
    use super::*;
    use anthropic::transport::mock::MockHttpClient;
    use anthropic::types::beta::messages::BetaMessage;

    #[tokio::test]
    async fn claude_requests_use_fallbacks_and_low_effort_for_completion() {
        let api = MockHttpClient::new();
        api.push_message(BetaMessage::mock("fn main() {}"));
        let out = claude_chat_with(&api.client(), "claude-opus-5-5", "sys", "user text", 2000, true).await.unwrap();
        assert_eq!(out, "fn main() {}");
        let req = api.last_request();
        let body = req.json();
        assert_eq!(body["model"], "claude-opus-5-5");
        assert_eq!(body["system"], "sys");
        assert_eq!(body["fallbacks"], "default");
        assert_eq!(body["output_config"]["effort"], "low");
        assert!(req.header("anthropic-beta").unwrap_or("").contains("server-side-fallback-2026-07-01"));
        assert!(body.get("thinking").is_none());

        // Older model: neither fallbacks nor effort are sent.
        api.push_message(BetaMessage::mock("ok"));
        claude_chat_with(&api.client(), "claude-haiku-4-5", "s", "u", 100, true).await.unwrap();
        let body = api.last_request().json();
        assert!(body.get("fallbacks").is_none() && body.get("output_config").is_none());
        assert!(is_anthropic("https://api.anthropic.com") && !is_anthropic("https://api.openai.com/v1"));
    }
}
