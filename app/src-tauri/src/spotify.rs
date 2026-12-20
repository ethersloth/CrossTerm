//! Spotify: control the user's Spotify playback through the Web API.
//!
//! Each user registers their own Spotify developer app (Spotify limits
//! development-mode apps to a few users, so CrossTerm cannot ship one) and
//! gives CrossTerm its Client ID. Sign-in is the Authorization Code flow with
//! PKCE: no client secret, the browser does the login, and a one-shot listener
//! on 127.0.0.1 receives the code. The refresh token lives in the secret store;
//! the access token only in memory. The webview never sees either: it asks for
//! Web API calls by method and path, and only the paths below are allowed.

use crate::{err, AppState, Res};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Digest;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::State;

const KEYRING_USER: &str = "spotify-refresh-token";
/// The port users register; PKCE requests may use any loopback port, so a
/// busy port falls back to a free one.
const PORT: u16 = 43821;
const CALLBACK: &str = "/callback";
const SCOPES: &str = "user-read-playback-state user-modify-playback-state user-read-currently-playing \
playlist-read-private playlist-read-collaborative user-library-read user-read-recently-played";
const LOGIN_WAIT: Duration = Duration::from_secs(300);

/// Accounts and API base URLs. A loopback http base may replace both (a mock
/// Spotify for tests); anything else in the variable is ignored.
fn bases() -> (String, String) {
    if let Ok(b) = std::env::var("CT2_SPOTIFY_TEST_BASE") {
        if b.starts_with("http://127.0.0.1:") && !b.contains('@') {
            let b = b.trim_end_matches('/').to_string();
            return (b.clone(), format!("{b}/v1"));
        }
    }
    ("https://accounts.spotify.com".into(), "https://api.spotify.com/v1".into())
}

fn redirect_uri(port: u16) -> String {
    format!("http://127.0.0.1:{port}{CALLBACK}")
}

// ---- stored config (Client ID and display name; nothing secret) ----

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
struct Config {
    client_id: String,
    user: String,
}

fn config_path(dir: &Path) -> PathBuf {
    dir.join("spotify.json")
}

fn load(dir: &Path) -> Config {
    std::fs::read_to_string(config_path(dir)).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save(dir: &Path, c: &Config) -> Res<()> {
    let p = config_path(dir);
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(c).map_err(err)?).map_err(err)?;
    std::fs::rename(&tmp, p).map_err(err)
}

fn valid_client_id(id: &str) -> bool {
    id.len() == 32 && id.chars().all(|c| c.is_ascii_hexdigit())
}

// ---- tokens ----

struct Tokens {
    access: String,
    expires: Instant,
    refresh: String,
}

static TOKENS: Mutex<Option<Tokens>> = Mutex::new(None);
/// Set when the keyring refused the refresh token: it is then kept for this
/// run only.
static NOT_REMEMBERED: Mutex<bool> = Mutex::new(false);
static LOGIN_GEN: AtomicU64 = AtomicU64::new(0);

fn stored_refresh() -> Option<String> {
    crate::secrets::get(KEYRING_USER)
}

fn store_refresh(token: &str) {
    let ok = crate::secrets::set(KEYRING_USER, token).is_ok();
    *NOT_REMEMBERED.lock().unwrap() = !ok;
}

fn forget() {
    *TOKENS.lock().unwrap() = None;
    crate::secrets::delete(KEYRING_USER);
}

fn client() -> Res<reqwest::Client> {
    reqwest::Client::builder().timeout(Duration::from_secs(20)).build().map_err(err)
}

#[derive(Deserialize)]
struct TokenReply {
    access_token: String,
    expires_in: u64,
    refresh_token: Option<String>,
}

async fn token_request(form: &[(&str, &str)]) -> Res<TokenReply> {
    let (accounts, _) = bases();
    let r = client()?.post(format!("{accounts}/api/token")).form(form).send().await.map_err(|e| format!("could not reach Spotify: {e}"))?;
    let status = r.status();
    let body: Value = r.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let code = body.get("error").and_then(|v| v.as_str()).unwrap_or("");
        if code == "invalid_grant" {
            forget();
            return Err("Spotify sign-in has expired or was revoked. Connect again.".into());
        }
        let desc = body.get("error_description").and_then(|v| v.as_str()).unwrap_or(code);
        return Err(format!("Spotify sign-in failed ({status}): {desc}"));
    }
    serde_json::from_value(body).map_err(|_| "unexpected reply from Spotify's token service".to_string())
}

fn keep(reply: TokenReply, old_refresh: Option<String>) -> Res<String> {
    let refresh = match reply.refresh_token {
        Some(r) => {
            store_refresh(&r);
            r
        }
        None => old_refresh.ok_or("Spotify did not return a refresh token")?,
    };
    let access = reply.access_token.clone();
    *TOKENS.lock().unwrap() = Some(Tokens { access: reply.access_token, expires: Instant::now() + Duration::from_secs(reply.expires_in.max(60)), refresh });
    Ok(access)
}

/// Refreshes run one at a time: Spotify may replace the refresh token on use,
/// so two concurrent refreshes with the same token could sign the user out.
static REFRESHING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn current(rejected: Option<&str>) -> Option<String> {
    let t = TOKENS.lock().unwrap();
    t.as_ref()
        .filter(|t| t.expires > Instant::now() + Duration::from_secs(60) && Some(t.access.as_str()) != rejected)
        .map(|t| t.access.clone())
}

/// A valid access token, refreshing it when it is close to expiry or when
/// Spotify `rejected` the one we have.
async fn access_token(client_id: &str, rejected: Option<&str>) -> Res<String> {
    if let Some(a) = current(rejected) {
        return Ok(a);
    }
    let _one = REFRESHING.lock().await;
    // Another call may have refreshed while this one waited.
    if let Some(a) = current(rejected) {
        return Ok(a);
    }
    let refresh = TOKENS.lock().unwrap().as_ref().map(|t| t.refresh.clone());
    let refresh = refresh.or_else(stored_refresh).ok_or("Not connected to Spotify")?;
    let reply = token_request(&[("grant_type", "refresh_token"), ("refresh_token", &refresh), ("client_id", client_id)]).await?;
    keep(reply, Some(refresh))
}

// ---- sign-in ----

fn b64url(b: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
}

fn pkce() -> (String, String) {
    let verifier = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let challenge = b64url(&sha2::Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

fn reply_page(stream: &mut TcpStream, status: &str, text: &str) {
    let body = format!(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>CrossTerm</title></head>\
<body style=\"font:16px sans-serif;background:#111;color:#ddd;padding:3em\"><p>{text}</p></body></html>"
    );
    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n{body}", body.len());
}

/// Waits for the browser to come back to the listener with ?code&state.
fn wait_for_code(listener: TcpListener, state: &str, gen: u64) -> Res<String> {
    listener.set_nonblocking(true).map_err(err)?;
    let deadline = Instant::now() + LOGIN_WAIT;
    loop {
        if LOGIN_GEN.load(Ordering::SeqCst) != gen {
            return Err("Spotify sign-in was cancelled".into());
        }
        if Instant::now() > deadline {
            return Err("Spotify sign-in timed out. Try Connect again.".into());
        }
        let (mut stream, _) = match listener.accept() {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(150));
                continue;
            }
            Err(e) => return Err(err(e)),
        };
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut buf = vec![0u8; 8192];
        let n = stream.read(&mut buf).unwrap_or(0);
        let head = String::from_utf8_lossy(&buf[..n]);
        let target = head.lines().next().and_then(|l| l.strip_prefix("GET ")).and_then(|l| l.split(' ').next()).unwrap_or("");
        let Ok(url) = reqwest::Url::parse(&format!("http://127.0.0.1{target}")) else {
            reply_page(&mut stream, "400 Bad Request", "Bad request.");
            continue;
        };
        if url.path() != CALLBACK {
            reply_page(&mut stream, "404 Not Found", "Not found.");
            continue;
        }
        let q = |k: &str| url.query_pairs().find(|(n, _)| n == k).map(|(_, v)| v.into_owned());
        if q("state").as_deref() != Some(state) {
            reply_page(&mut stream, "400 Bad Request", "This sign-in link is stale. Go back to CrossTerm and press Connect again.");
            continue;
        }
        if let Some(e) = q("error") {
            reply_page(&mut stream, "200 OK", "Spotify sign-in was cancelled. You can close this tab.");
            return Err(if e == "access_denied" { "Spotify sign-in was cancelled".into() } else { format!("Spotify sign-in failed: {e}") });
        }
        let Some(code) = q("code") else {
            reply_page(&mut stream, "400 Bad Request", "Spotify sent no code.");
            continue;
        };
        reply_page(&mut stream, "200 OK", "CrossTerm is connected to Spotify. You can close this tab.");
        return Ok(code);
    }
}

// ---- commands ----

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    client_id: String,
    redirect_uri: String,
    connected: bool,
    user: String,
    /// False when the keyring refused the token: sign-in lasts this run only.
    remembered: bool,
}

fn status(dir: &Path) -> Status {
    let c = load(dir);
    let connected = !c.client_id.is_empty() && (TOKENS.lock().unwrap().is_some() || stored_refresh().is_some());
    Status { client_id: c.client_id, redirect_uri: redirect_uri(PORT), connected, user: if connected { c.user } else { String::new() }, remembered: !*NOT_REMEMBERED.lock().unwrap() }
}

#[tauri::command]
pub fn ct_spotify_status(st: State<AppState>) -> Status {
    status(&st.config_dir)
}

#[tauri::command]
pub fn ct_spotify_set_client(st: State<AppState>, client_id: String) -> Res<Status> {
    let id = client_id.trim().to_string();
    if !id.is_empty() && !valid_client_id(&id) {
        return Err("A Spotify Client ID is 32 letters and digits (0-9, a-f). Copy it from your app's Settings page.".into());
    }
    let mut c = load(&st.config_dir);
    if c.client_id != id {
        forget();
        c = Config { client_id: id, user: String::new() };
        save(&st.config_dir, &c)?;
    }
    Ok(status(&st.config_dir))
}

#[tauri::command]
pub async fn ct_spotify_login(st: State<'_, AppState>) -> Res<Status> {
    let dir = st.config_dir.clone();
    let mut cfg = load(&dir);
    if !valid_client_id(&cfg.client_id) {
        return Err("Add your Spotify Client ID first".into());
    }
    let gen = LOGIN_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let listener = TcpListener::bind(("127.0.0.1", PORT)).or_else(|_| TcpListener::bind(("127.0.0.1", 0))).map_err(|e| format!("could not listen for the Spotify sign-in: {e}"))?;
    let port = listener.local_addr().map_err(err)?.port();
    let redirect = redirect_uri(port);
    let (verifier, challenge) = pkce();
    let state = uuid::Uuid::new_v4().simple().to_string();
    let (accounts, api) = bases();
    let mut auth = reqwest::Url::parse(&format!("{accounts}/authorize")).map_err(err)?;
    auth.query_pairs_mut()
        .append_pair("client_id", &cfg.client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", &redirect)
        .append_pair("state", &state)
        .append_pair("scope", SCOPES)
        .append_pair("code_challenge_method", "S256")
        .append_pair("code_challenge", &challenge);
    if !crate::copilot::open_url(auth.as_str()) {
        return Err("could not open the web browser for Spotify sign-in".into());
    }
    let st2 = state.clone();
    let code = tauri::async_runtime::spawn_blocking(move || wait_for_code(listener, &st2, gen)).await.map_err(err)??;
    let reply = token_request(&[
        ("grant_type", "authorization_code"),
        ("code", &code),
        ("redirect_uri", &redirect),
        ("client_id", &cfg.client_id),
        ("code_verifier", &verifier),
    ])
    .await?;
    let access = keep(reply, None)?;
    // The display name, for the panel ("Connected as ...").
    if let Ok(r) = client()?.get(format!("{api}/me")).bearer_auth(&access).send().await {
        if let Ok(me) = r.json::<Value>().await {
            cfg.user = me.get("display_name").and_then(|v| v.as_str()).or_else(|| me.get("id").and_then(|v| v.as_str())).unwrap_or("").chars().take(80).collect();
            save(&dir, &cfg)?;
        }
    }
    Ok(status(&dir))
}

#[tauri::command]
pub fn ct_spotify_login_cancel() {
    LOGIN_GEN.fetch_add(1, Ordering::SeqCst);
}

#[tauri::command]
pub fn ct_spotify_logout(st: State<AppState>) -> Res<Status> {
    forget();
    let mut c = load(&st.config_dir);
    c.user.clear();
    save(&st.config_dir, &c)?;
    Ok(status(&st.config_dir))
}

/// Start the Spotify app (spotify: link), so this device appears in the
/// Web API's device list and can be played on and controlled.
#[tauri::command]
pub fn ct_spotify_open_app() -> Res<()> {
    if crate::copilot::open_url("spotify:") {
        Ok(())
    } else {
        Err("could not open the Spotify app; is it installed?".into())
    }
}

#[tauri::command]
pub fn ct_spotify_open_dashboard() -> Res<()> {
    if crate::copilot::open_url("https://developer.spotify.com/dashboard") {
        Ok(())
    } else {
        Err("could not open the web browser".into())
    }
}

/// The Web API calls the panel may make: playback, devices, search, the
/// user's playlists, liked songs and recently played. Nothing that changes
/// the library or playlists.
fn allowed(method: &str, path: &str) -> bool {
    let seg: Vec<&str> = path.strip_prefix('/').unwrap_or("").split('/').collect();
    let id = |s: &str| !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric());
    match (method, seg.as_slice()) {
        ("GET", ["me"])
        | ("GET", ["me", "player"])
        | ("GET", ["me", "player", "devices"])
        | ("GET", ["me", "player", "queue"])
        | ("GET", ["me", "player", "recently-played"])
        | ("GET", ["me", "playlists"])
        | ("GET", ["me", "tracks"])
        | ("GET", ["search"]) => true,
        ("GET", ["playlists", p, "items"]) => id(p),
        ("PUT", ["me", "player"]) => true,
        ("PUT", ["me", "player", a]) => ["play", "pause", "shuffle", "repeat", "volume", "seek"].contains(a),
        ("POST", ["me", "player", a]) => ["next", "previous", "queue"].contains(a),
        _ => false,
    }
}

fn api_error(status: reqwest::StatusCode, body: &Value) -> String {
    let e = body.get("error");
    let msg = e.and_then(|e| e.get("message")).and_then(|v| v.as_str()).or_else(|| e.and_then(|e| e.as_str())).unwrap_or("");
    let reason = e.and_then(|e| e.get("reason")).and_then(|v| v.as_str()).unwrap_or("");
    match (status.as_u16(), reason) {
        (_, "NO_ACTIVE_DEVICE") => "No active Spotify device. Start Spotify on a computer, phone or speaker, or pick a device.".into(),
        (_, "PREMIUM_REQUIRED") => "Controlling playback needs Spotify Premium.".into(),
        (403, _) if msg.to_lowercase().contains("not registered") => {
            "This Spotify account is not on your developer app's user list. Add it under User Management in the Spotify dashboard.".into()
        }
        (404, _) if msg.is_empty() => "Spotify could not find that.".into(),
        _ => format!("Spotify: {}", if msg.is_empty() { status.to_string() } else { msg.chars().take(200).collect() }),
    }
}

#[tauri::command]
pub async fn ct_spotify_call(st: State<'_, AppState>, method: String, path: String, query: Option<Vec<(String, String)>>, body: Option<Value>) -> Res<Value> {
    if !allowed(&method, &path) {
        return Err(format!("CrossTerm does not make the Spotify call {method} {path}"));
    }
    let query = query.unwrap_or_default();
    if query.len() > 12 || query.iter().any(|(k, v)| k.is_empty() || k.len() > 32 || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') || v.len() > 300) {
        return Err("invalid Spotify query".into());
    }
    let cfg = load(&st.config_dir);
    if !valid_client_id(&cfg.client_id) {
        return Err("Spotify is not set up".into());
    }
    let (_, api) = bases();
    let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(err)?;
    let mut rejected: Option<String> = None;
    for _ in 0..2 {
        let token = access_token(&cfg.client_id, rejected.as_deref()).await?;
        let mut req = client()?.request(m.clone(), format!("{api}{path}")).bearer_auth(&token).query(&query);
        req = match &body {
            Some(b) => req.json(b),
            None if m != reqwest::Method::GET => req.header("Content-Length", "0"),
            None => req,
        };
        let r = req.send().await.map_err(|e| format!("could not reach Spotify: {e}"))?;
        let status = r.status();
        if status.as_u16() == 401 && rejected.is_none() {
            rejected = Some(token);
            continue;
        }
        if status.as_u16() == 429 {
            let after = r.headers().get("retry-after").and_then(|v| v.to_str().ok()).unwrap_or("a few").to_string();
            return Err(format!("Spotify is rate-limiting CrossTerm; try again in {after} seconds."));
        }
        let text = r.text().await.unwrap_or_default();
        let json: Value = if text.trim().is_empty() { Value::Null } else { serde_json::from_str(&text).unwrap_or(Value::Null) };
        if !status.is_success() {
            return Err(api_error(status, &json));
        }
        return Ok(json);
    }
    Err("Spotify refused the sign-in. Connect again.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_only_listed_calls() {
        assert!(allowed("GET", "/me/player"));
        assert!(allowed("PUT", "/me/player/play"));
        assert!(allowed("POST", "/me/player/next"));
        assert!(allowed("GET", "/playlists/37i9dQZF1DXcBWIGoYBM5M/items"));
        assert!(allowed("GET", "/search"));
        assert!(!allowed("GET", "/playlists/../me/items"));
        assert!(!allowed("GET", "/playlists/a.b/items"));
        assert!(!allowed("DELETE", "/me/library"));
        assert!(!allowed("PUT", "/me/library"));
        assert!(!allowed("POST", "/me/playlists"));
        assert!(!allowed("PUT", "/me/player/../../me/library"));
        assert!(!allowed("GET", "me/player"));
        assert!(!allowed("GET", "/users/x/playlists"));
    }

    #[test]
    fn pkce_challenge_matches_rfc7636_example() {
        // RFC 7636 appendix B.
        let v = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(b64url(&sha2::Sha256::digest(v.as_bytes())), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
        let (verifier, challenge) = pkce();
        assert_eq!(verifier.len(), 64);
        assert_eq!(challenge.len(), 43);
    }

    #[test]
    fn client_id_shape() {
        assert!(valid_client_id("0123456789abcdef0123456789ABCDEF"));
        assert!(!valid_client_id("0123456789abcdef"));
        assert!(!valid_client_id("0123456789abcdef0123456789abcdeg"));
    }
}
