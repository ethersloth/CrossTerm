//! SSH sessions on Windows.
//!
//! Elsewhere CrossTerm runs the system `ssh` in a PTY and shares its login with
//! file and metrics commands through ControlMaster. Windows OpenSSH has no
//! ControlMaster, and a Windows console rewrites the byte stream, which breaks
//! ZModem. So here one in-process connection carries the terminal and the
//! commands. The user's setup still counts: `ssh -G` supplies the effective
//! settings from ~/.ssh/config, and ~/.ssh/known_hosts, key files and the
//! OpenSSH agent are used. Prompts (host key, password, passphrase, one-time
//! codes) appear in the terminal, as with `ssh`.
//!
//! Setups this client does not cover (see `plan`) run the system `ssh`.

use crate::{err, Res};
use russh::client::{self, AuthResult, Handle, KeyboardInteractiveAuthResponse as Kbd};
use russh::keys::agent::{client::AgentClient, AgentIdentity};
use russh::keys::{Algorithm, HashAlg, PrivateKey, PrivateKeyWithHashAlg, PublicKey};
use russh::keys::PublicKeyOrCertificate;
use russh::{ChannelMsg, MethodKind, MethodSet};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};

// ---------- settings ----------

#[derive(Clone, Copy, Debug, PartialEq)]
enum Strict {
    /// Never connect to an unknown host.
    Yes,
    Ask,
    /// Add unknown hosts without asking.
    New,
}

#[derive(Clone, Debug)]
pub struct Hop {
    host: String,
    port: u16,
    user: String,
    /// Name and port under which known_hosts lists the host.
    known_as: (String, u16),
    known_hosts: Vec<PathBuf>,
    global_known_hosts: Vec<PathBuf>,
    strict: Strict,
    keys: Vec<PathBuf>,
    keys_only: bool,
    agent: Option<String>,
    timeout: Duration,
    keepalive: Duration,
}

/// The machines to go through; the last one is the target.
#[derive(Clone, Debug)]
pub struct Plan(Vec<Hop>);

const AGENT_PIPE: &str = r"\\.\pipe\openssh-ssh-agent";

type Settings = HashMap<String, Vec<String>>;

fn parse_settings(text: &str) -> Settings {
    let mut m = Settings::new();
    for l in text.lines() {
        if let Some((k, v)) = l.trim().split_once(' ') {
            m.entry(k.to_lowercase()).or_default().push(v.trim().to_string());
        }
    }
    m
}

/// File names in ssh's output: `~`, a few tokens, and ProgramData.
fn expand(p: &str, home: &Path, host: &str, user: &str) -> PathBuf {
    let p = p.trim_matches('"');
    let data = std::env::var("ProgramData").unwrap_or_else(|_| r"C:\ProgramData".into());
    let h = home.display().to_string();
    let p = p.replace("__PROGRAMDATA__", &data).replace("%d", &h).replace("%h", host).replace("%r", user).replace("%%", "%");
    match p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
        Some(rest) => home.join(rest),
        None => PathBuf::from(p),
    }
}

/// A list of files separated by spaces. The home folder may contain spaces
/// itself, so it is put back to `~` before splitting.
fn file_list(v: &str, home: &Path) -> Vec<String> {
    let h = home.display().to_string();
    v.replace(&h, "~").replace(&h.replace('\\', "/"), "~").split_whitespace().map(String::from).collect()
}

/// What this client cannot do; the system ssh handles these.
fn unsupported(s: &Settings) -> bool {
    let on = |k: &str| s.get(k).is_some_and(|v| v.iter().any(|x| !matches!(x.to_lowercase().as_str(), "" | "no" | "none" | "false")));
    ["proxycommand", "pkcs11provider", "certificatefile", "localforward", "remoteforward", "dynamicforward", "remotecommand", "forwardagent", "forwardx11", "gssapiauthentication"]
        .iter()
        .any(|k| on(k))
}

fn hop(s: &Settings, home: &Path) -> Res<Hop> {
    let one = |k: &str| s.get(k).and_then(|v| v.first()).cloned().unwrap_or_default();
    let host = one("hostname");
    let user = one("user");
    if host.is_empty() || user.is_empty() {
        return Err("ssh -G gave no host or user".into());
    }
    let port = one("port").parse().unwrap_or(22);
    let files = |k: &str| file_list(&one(k), home).iter().filter(|f| *f != "none").map(|f| expand(f, home, &host, &user)).collect::<Vec<_>>();
    let alias = one("hostkeyalias");
    let secs = |k: &str, default| Duration::from_secs(one(k).parse().ok().filter(|n| *n > 0).unwrap_or(default));
    let agent = match one("identityagent").as_str() {
        "none" => None,
        p if p.starts_with(r"\\.\pipe\") || p.starts_with("//./pipe/") => Some(p.replace('/', "\\")),
        _ => Some(std::env::var("SSH_AUTH_SOCK").ok().filter(|p| p.starts_with(r"\\.\pipe\")).unwrap_or_else(|| AGENT_PIPE.into())),
    };
    Ok(Hop {
        known_as: if alias.is_empty() || alias == "none" { (host.to_lowercase(), port) } else { (alias.to_lowercase(), 22) },
        known_hosts: files("userknownhostsfile"),
        global_known_hosts: files("globalknownhostsfile"),
        strict: match one("stricthostkeychecking").as_str() {
            "yes" | "true" => Strict::Yes,
            "no" | "off" | "false" | "accept-new" => Strict::New,
            _ => Strict::Ask,
        },
        keys: s.get("identityfile").into_iter().flatten().filter(|k| *k != "none").map(|k| expand(k, home, &host, &user)).collect(),
        keys_only: matches!(one("identitiesonly").as_str(), "yes" | "true"),
        agent,
        timeout: secs("connecttimeout", 20),
        keepalive: secs("serveraliveinterval", 15),
        host,
        port,
        user,
    })
}

fn ask_ssh(args: &[String]) -> Res<Settings> {
    let mut c = std::process::Command::new(crate::platform::ssh_program());
    c.arg("-G").args(args);
    let (code, out, e) = crate::run_with_timeout(c, None, 10)?;
    if code != 0 {
        return Err(e.trim().lines().last().unwrap_or("ssh -G failed").to_string());
    }
    Ok(parse_settings(&String::from_utf8_lossy(&out)))
}

/// `[user@]host[:port]`, also with `[v6]:port` and `ssh://`.
fn jump_args(j: &str) -> Res<Vec<String>> {
    let j = j.trim().trim_start_matches("ssh://").trim_end_matches('/');
    let (user, rest) = j.rsplit_once('@').map_or(("", j), |(u, r)| (u, r));
    let (host, port) = if let Some(r) = rest.strip_prefix('[') {
        let (h, p) = r.split_once(']').ok_or("invalid jump host")?;
        (h, p.strip_prefix(':').unwrap_or(""))
    } else if rest.matches(':').count() == 1 {
        rest.split_once(':').unwrap()
    } else {
        (rest, "")
    };
    if host.is_empty() || host.starts_with('-') || user.starts_with('-') {
        return Err("invalid jump host".into());
    }
    let mut a = vec![];
    if !user.is_empty() {
        a.extend(["-l".to_string(), user.into()]);
    }
    if !port.is_empty() {
        a.extend(["-p".to_string(), port.parse::<u16>().map_err(|_| "invalid jump host port")?.to_string()]);
    }
    a.extend(["--".to_string(), host.into()]);
    Ok(a)
}

/// The route to a target, or None when the system ssh has to be used.
/// `args` are ssh's own arguments up to and including the host.
pub fn plan(args: &[String]) -> Res<Option<Plan>> {
    let home = crate::home_dir().ok_or("no home folder")?;
    let mut hops = vec![];
    let mut args = args.to_vec();
    let mut before: Option<String> = None;
    loop {
        if hops.len() >= 8 {
            return Err("too many jump hosts".into());
        }
        let s = ask_ssh(&args)?;
        if unsupported(&s) {
            return Ok(None);
        }
        hops.push(hop(&s, &home)?);
        // Like ssh: the last jump host is reached through the ones before it,
        // and only the first of the list uses a ProxyJump of its own.
        let via = before.take().or_else(|| s.get("proxyjump").and_then(|v| v.first()).cloned()).filter(|j| !j.is_empty() && j != "none");
        let Some(via) = via else { break };
        let (rest, last) = via.rsplit_once(',').map_or((None, via.as_str()), |(r, l)| (Some(r.to_string()), l));
        args = jump_args(last)?;
        before = rest;
    }
    hops.reverse();
    Ok(Some(Plan(hops)))
}

// ---------- the terminal side ----------

pub enum Input {
    Data(Vec<u8>),
    Resize(u16, u16),
}

/// What the session writes to: typed text on its way to the server.
struct TermWriter(mpsc::Sender<Input>);
impl Write for TermWriter {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        let mut m = Input::Data(b.to_vec());
        // Not blocking_send: that panics on threads that run async code.
        loop {
            match self.0.try_send(m) {
                Ok(()) => return Ok(b.len()),
                Err(mpsc::error::TrySendError::Full(x)) => m = x,
                Err(_) => return Err(std::io::ErrorKind::BrokenPipe.into()),
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// What the session reads from. Used on the session's own thread only.
pub struct TermReader(mpsc::Receiver<Vec<u8>>, Vec<u8>);
impl Read for TermReader {
    fn read(&mut self, b: &mut [u8]) -> std::io::Result<usize> {
        if self.1.is_empty() {
            match self.0.blocking_recv() {
                Some(d) => self.1 = d,
                None => return Ok(0),
            }
        }
        let n = b.len().min(self.1.len());
        b[..n].copy_from_slice(&self.1[..n]);
        self.1.drain(..n);
        Ok(n)
    }
}

struct Term {
    out: mpsc::Sender<Vec<u8>>,
    /// Typed text; None once the shell has taken it over.
    input: tokio::sync::Mutex<mpsc::Receiver<Input>>,
    size: Mutex<(u16, u16)>,
}

impl Term {
    async fn say(&self, s: &str) {
        let _ = self.out.send(printable(s).replace('\n', "\r\n").into_bytes()).await;
    }

    /// Ask for a line. None when the user pressed Ctrl-C or closed the tab.
    async fn ask(&self, prompt: &str, echo: bool) -> Option<String> {
        self.say(prompt).await;
        let mut input = self.input.lock().await;
        let mut line: Vec<u8> = vec![];
        let mut esc = 0;
        while let Some(i) = input.recv().await {
            let data = match i {
                Input::Resize(c, r) => {
                    *self.size.lock().unwrap() = (c, r);
                    continue;
                }
                Input::Data(d) => d,
            };
            for b in data {
                // Arrow keys and the like are not text: skip ESC [ ... letter.
                match (esc, b) {
                    (0, 0x1b) => { esc = 1; continue }
                    (1, b'[' | b'O') => { esc = 2; continue }
                    (1, _) => { esc = 0; continue }
                    (2, 0x40..=0x7e) => { esc = 0; continue }
                    (2, _) => continue,
                    _ => {}
                }
                match b {
                    b'\r' | b'\n' => {
                        self.say("\n").await;
                        return Some(String::from_utf8_lossy(&line).into_owned());
                    }
                    3 | 4 => {
                        self.say("\n").await;
                        return None;
                    }
                    8 | 0x7f => {
                        // One character, which may be several bytes.
                        while line.pop().is_some_and(|x| x & 0xc0 == 0x80) {}
                        if echo {
                            let _ = self.out.send([b"\r\x1b[K", printable(prompt.rsplit('\n').next().unwrap_or("")).as_bytes(), &line].concat()).await;
                        }
                    }
                    0..=0x1f => {}
                    _ => {
                        line.push(b);
                        if echo {
                            let _ = self.out.send(vec![b]).await;
                        }
                    }
                }
            }
        }
        None
    }
}

/// Text from a server that has not proven who it is must not drive the
/// terminal: drop control characters except newline and tab.
fn printable(s: &str) -> String {
    s.chars().filter(|c| matches!(c, '\n' | '\t') || !c.is_control()).collect()
}

// ---------- connection ----------

/// The host keys on file for a host.
fn keys_on_file(h: &Hop) -> Res<Vec<PublicKey>> {
    let mut v = vec![];
    for f in h.known_hosts.iter().chain(&h.global_known_hosts) {
        let found = russh::keys::known_hosts::known_host_keys_path(&h.known_as.0, h.known_as.1, f).map_err(|e| format!("{}: {e}", f.display()))?;
        v.extend(found.into_iter().map(|(_, k)| k));
    }
    Ok(v)
}

/// Keys marked @revoked in any known_hosts file, whatever host they are for.
fn revoked(h: &Hop, key: &PublicKey) -> bool {
    h.known_hosts.iter().chain(&h.global_known_hosts).filter_map(|f| std::fs::read_to_string(f).ok()).any(|t| {
        t.lines()
            .filter(|l| l.starts_with("@revoked"))
            .filter_map(|l| l.split_whitespace().nth(3).and_then(|k| russh::keys::parse_public_key_base64(k).ok()))
            .any(|k| k.key_data() == key.key_data())
    })
}

struct Client {
    hop: Hop,
    term: Arc<Term>,
    /// Why the host was refused, for the final message.
    why: Arc<Mutex<Option<String>>>,
}

impl Client {
    async fn accept(&self, key: &PublicKey) -> Res<()> {
        let h = &self.hop;
        let print = key.fingerprint(HashAlg::Sha256);
        if revoked(h, key) {
            return Err(format!("The host key of {} ({print}) is marked as revoked.", h.host));
        }
        let known = keys_on_file(h)?;
        if known.iter().any(|k| k.key_data() == key.key_data()) {
            return Ok(());
        }
        let kind = key.algorithm();
        if known.iter().any(|k| k.algorithm() == kind) {
            let files = h.known_hosts.first().map(|f| f.display().to_string()).unwrap_or_default();
            return Err(format!(
                "WARNING: THE HOST KEY OF {} HAS CHANGED.\nSomeone could be intercepting the connection, or the server was reinstalled.\nIts key is now {kind} {print}.\nIf you know why it changed, remove the old key with: ssh-keygen -R \"{}\"\n(known hosts: {files})",
                h.host,
                if h.known_as.1 == 22 { h.known_as.0.clone() } else { format!("[{}]:{}", h.known_as.0, h.known_as.1) }
            ));
        }
        match h.strict {
            Strict::Yes => return Err(format!("No known host key for {} and strict checking is on.", h.host)),
            Strict::New => {}
            Strict::Ask => {
                let mut q = format!(
                    "The authenticity of host '{}' (port {}) can't be established.\n{kind} key fingerprint is {print}.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ",
                    h.host, h.port
                );
                loop {
                    match self.term.ask(&q, true).await.as_deref().map(str::trim) {
                        Some(a) if a.eq_ignore_ascii_case("yes") || a == print.to_string() => break,
                        Some(a) if !a.eq_ignore_ascii_case("no") => q = "Please type 'yes', 'no' or the fingerprint: ".into(),
                        _ => return Err("Host key verification failed.".into()),
                    }
                }
            }
        }
        if let Some(f) = h.known_hosts.first() {
            match russh::keys::known_hosts::learn_known_hosts_path(&h.known_as.0, h.known_as.1, key, f) {
                Ok(()) => self.term.say(&format!("Added '{}' to the list of known hosts.\n", h.host)).await,
                Err(e) => self.term.say(&format!("Could not save the host key in {}: {e}\n", f.display())).await,
            }
        }
        Ok(())
    }
}

impl client::Handler for Client {
    type Error = russh::Error;

    async fn check_server_key(&mut self, key: &PublicKeyOrCertificate) -> Result<bool, Self::Error> {
        let r = match key {
            PublicKeyOrCertificate::PublicKey { key, .. } => self.accept(key).await,
            PublicKeyOrCertificate::Certificate(_) => Err("Host certificates are not supported.".into()),
        };
        Ok(match r {
            Ok(()) => true,
            Err(e) => {
                *self.why.lock().unwrap() = Some(e);
                false
            }
        })
    }

    async fn auth_banner(&mut self, banner: &str, _: &mut client::Session) -> Result<(), Self::Error> {
        self.term.say(banner).await;
        Ok(())
    }
}

/// An open, logged-in connection.
pub struct Conn {
    handle: Handle<Client>,
    /// Jump hosts stay connected as long as the target is.
    _via: Vec<Handle<Client>>,
}

fn client_config(h: &Hop) -> client::Config {
    let mut c = client::Config { keepalive_interval: Some(h.keepalive), keepalive_max: 3, nodelay: true, ..Default::default() };
    // Ask for a kind of key we have on file first; otherwise a server with
    // several keys would look unknown. No SHA-1 host signatures, as in OpenSSH.
    let known = keys_on_file(h).unwrap_or_default();
    let mut algs: Vec<Algorithm> = c.preferred.key.iter().filter(|a| !matches!(a, Algorithm::Rsa { hash: None })).cloned().collect();
    algs.sort_by_key(|a| !known.iter().any(|k| k.algorithm() == *a || matches!((k.algorithm(), a), (Algorithm::Rsa { .. }, Algorithm::Rsa { .. }))));
    c.preferred.key = algs.into();
    c
}

async fn connect(plan: &Plan, term: &Arc<Term>) -> Res<Conn> {
    let mut via: Vec<Handle<Client>> = vec![];
    for h in &plan.0 {
        let why = Arc::new(Mutex::new(None));
        let handler = Client { hop: h.clone(), term: term.clone(), why: why.clone() };
        let config = Arc::new(client_config(h));
        let at = format!("{} port {}", h.host, h.port);
        let r = match via.last() {
            Some(p) => {
                let ch = tokio::time::timeout(h.timeout, p.channel_open_direct_tcpip(h.host.clone(), h.port as u32, "127.0.0.1", 0))
                    .await
                    .map_err(|_| format!("connect to {at}: timed out"))?
                    .map_err(|e| format!("connect to {at} through the jump host: {e}"))?;
                client::connect_stream(config, ch.into_stream(), handler).await
            }
            None => {
                let s = tokio::time::timeout(h.timeout, tokio::net::TcpStream::connect((h.host.as_str(), h.port)))
                    .await
                    .map_err(|_| format!("connect to {at}: timed out"))?
                    .map_err(|e| format!("connect to {at}: {e}"))?;
                let _ = s.set_nodelay(true);
                client::connect_stream(config, s, handler).await
            }
        };
        let mut handle = match r {
            Ok(x) => x,
            Err(e) => return Err(why.lock().unwrap().take().unwrap_or_else(|| format!("{}: {e}", h.host))),
        };
        login(&mut handle, h, term).await?;
        via.push(handle);
    }
    let handle = via.pop().ok_or("no host")?;
    Ok(Conn { handle, _via: via })
}

// ---------- login ----------

/// Answers "would the server take this key?" without signing.
struct Probe;
enum Probed {
    Wanted,
    Lost,
}
impl From<russh::SendError> for Probed {
    fn from(_: russh::SendError) -> Self {
        Probed::Lost
    }
}
impl russh::Signer for Probe {
    type Error = Probed;
    async fn auth_sign(&mut self, _: &AgentIdentity, _: Option<HashAlg>, _: Vec<u8>) -> Result<Vec<u8>, Probed> {
        Err(Probed::Wanted)
    }
}

/// Result of one kind of login: in, or what the server still accepts.
enum Step {
    In,
    /// This method was accepted, but the server wants another one too.
    Next(MethodSet),
    No(Option<MethodSet>),
}

fn step(r: AuthResult) -> Step {
    match r {
        AuthResult::Success => Step::In,
        AuthResult::Failure { remaining_methods, partial_success: true } => Step::Next(remaining_methods),
        AuthResult::Failure { remaining_methods, .. } => Step::No(Some(remaining_methods)),
    }
}

async fn login(c: &mut Handle<Client>, h: &Hop, term: &Term) -> Res<()> {
    let lost = |e: russh::Error| format!("{}: {e}", h.host);
    let mut methods = match c.authenticate_none(&h.user).await.map_err(lost)? {
        AuthResult::Success => return Ok(()),
        AuthResult::Failure { remaining_methods, .. } => remaining_methods,
    };
    let mut tried: Vec<MethodKind> = vec![];
    loop {
        // The order ssh uses.
        let next = [MethodKind::PublicKey, MethodKind::KeyboardInteractive, MethodKind::Password].into_iter().find(|m| methods.contains(m) && !tried.contains(m));
        let Some(m) = next else {
            let offered: Vec<&str> = methods.iter().map(|m| m.into()).collect();
            return Err(if c.is_closed() {
                format!("{}: the server closed the connection during login", h.host)
            } else {
                format!("{}@{}: Permission denied ({}).", h.user, h.host, offered.join(","))
            });
        };
        tried.push(m);
        let r = match m {
            MethodKind::PublicKey => with_keys(c, h, term).await,
            MethodKind::KeyboardInteractive => with_questions(c, h, term).await,
            _ => with_password(c, h, term).await,
        }?;
        match r {
            Step::In => return Ok(()),
            // Two-step login: another method, or the same one with another key.
            Step::Next(left) => {
                methods = left;
                tried.retain(|t| *t != m || m != MethodKind::Password);
            }
            Step::No(left) => {
                if let Some(l) = left.filter(|l| !l.is_empty()) {
                    methods = l;
                }
            }
        }
    }
}

async fn with_keys(c: &mut Handle<Client>, h: &Hop, term: &Term) -> Res<Step> {
    let lost = |e: russh::Error| format!("{}: {e}", h.host);
    // None: an old server that never said what it takes; those know SHA-1 only.
    let rsa = c.best_supported_rsa_hash().await.ok().flatten().flatten();
    let hash = |k: &PublicKey| k.algorithm().is_rsa().then_some(rsa).flatten();
    let mut left = None;

    struct FileKey {
        path: PathBuf,
        text: String,
        public: Option<PublicKey>,
    }
    let files: Vec<FileKey> = h
        .keys
        .iter()
        .filter_map(|p| {
            let text = std::fs::read_to_string(p).ok()?;
            let beside = PathBuf::from(format!("{}.pub", p.display()));
            let public = PrivateKey::from_openssh(&text).ok().map(|k| k.public_key().clone()).or_else(|| russh::keys::load_public_key(beside).ok());
            Some(FileKey { path: p.clone(), text, public })
        })
        .collect();

    let mut offered: Vec<PublicKey> = vec![];
    if let Some(pipe) = &h.agent {
        #[cfg(windows)]
        let agent = AgentClient::connect_named_pipe(pipe).await;
        #[cfg(not(windows))] // tests only
        let agent = AgentClient::connect_uds(pipe).await;
        if let Ok(mut agent) = agent {
            for id in agent.request_identities().await.unwrap_or_default() {
                let AgentIdentity::PublicKey { key, .. } = id else { continue };
                let listed = files.iter().any(|f| f.public.as_ref().is_some_and(|p| p.key_data() == key.key_data()));
                if h.keys_only && !listed {
                    continue;
                }
                offered.push(key.clone());
                let alg = hash(&key);
                match c.authenticate_publickey_with(&h.user, key, alg, &mut agent).await {
                    Ok(r) => match step(r) {
                        Step::No(l) => left = l.or(left),
                        done => return Ok(done),
                    },
                    Err(_) if c.is_closed() => return Err(format!("{}: the server closed the connection during login", h.host)),
                    Err(e) => term.say(&format!("SSH agent: {e}\n")).await,
                }
            }
        }
    }

    for f in files {
        if f.public.as_ref().is_some_and(|p| offered.iter().any(|o| o.key_data() == p.key_data())) {
            continue;
        }
        let key = match russh::keys::decode_secret_key(&f.text, None) {
            Ok(k) => k,
            Err(russh::keys::Error::KeyIsEncrypted) => {
                // Ask for the passphrase only if the server wants this key.
                if let Some(p) = &f.public {
                    match c.authenticate_publickey_with(&h.user, p.clone(), hash(p), &mut Probe).await {
                        Err(Probed::Wanted) => {}
                        Err(Probed::Lost) => return Err(format!("{}: the server closed the connection during login", h.host)),
                        Ok(r) => match step(r) {
                            Step::No(l) => {
                                left = l.or(left);
                                continue;
                            }
                            done => return Ok(done),
                        },
                    }
                }
                let mut key = None;
                for _ in 0..3 {
                    match term.ask(&format!("Enter passphrase for key '{}': ", f.path.display()), false).await {
                        None => return Err("Cancelled.".into()),
                        Some(p) if p.is_empty() => break,
                        Some(p) => match russh::keys::decode_secret_key(&f.text, Some(&p)) {
                            Ok(k) => {
                                key = Some(k);
                                break;
                            }
                            Err(_) => term.say("Wrong passphrase.\n").await,
                        },
                    }
                }
                let Some(k) = key else { continue };
                k
            }
            Err(e) => {
                term.say(&format!("Key {}: {e}\n", f.path.display())).await;
                continue;
            }
        };
        let alg = hash(key.public_key());
        match step(c.authenticate_publickey(&h.user, PrivateKeyWithHashAlg::new(Arc::new(key), alg)).await.map_err(lost)?) {
            Step::No(l) => left = l.or(left),
            done => return Ok(done),
        }
    }
    Ok(Step::No(left))
}

async fn with_questions(c: &mut Handle<Client>, h: &Hop, term: &Term) -> Res<Step> {
    let lost = |e: russh::Error| format!("{}: {e}", h.host);
    let mut left = None;
    for _ in 0..3 {
        let mut r = c.authenticate_keyboard_interactive_start(&h.user, None::<String>).await.map_err(lost)?;
        let mut asked = false;
        loop {
            match r {
                Kbd::Success => return Ok(Step::In),
                Kbd::Failure { remaining_methods, partial_success: true } => return Ok(Step::Next(remaining_methods)),
                Kbd::Failure { remaining_methods, .. } => {
                    left = Some(remaining_methods);
                    break;
                }
                Kbd::InfoRequest { name, instructions, prompts } => {
                    for t in [name, instructions] {
                        if !t.trim().is_empty() {
                            term.say(&format!("{}\n", t.trim_end())).await;
                        }
                    }
                    let mut answers = vec![];
                    for p in prompts {
                        asked = true;
                        // Say who is asking: the text comes from the server.
                        answers.push(term.ask(&format!("({}@{}) {}", h.user, h.host, p.prompt), p.echo).await.ok_or("Cancelled.")?);
                    }
                    r = c.authenticate_keyboard_interactive_respond(answers).await.map_err(lost)?;
                }
            }
        }
        // Refused without a question: asking again changes nothing.
        if !asked || c.is_closed() {
            break;
        }
    }
    Ok(Step::No(left))
}

async fn with_password(c: &mut Handle<Client>, h: &Hop, term: &Term) -> Res<Step> {
    let mut left = None;
    for i in 0..3 {
        if i > 0 {
            term.say("Permission denied, please try again.\n").await;
        }
        let pw = term.ask(&format!("{}@{}'s password: ", h.user, h.host), false).await.ok_or("Cancelled.")?;
        match step(c.authenticate_password(&h.user, pw).await.map_err(|e| format!("{}: {e}", h.host))?) {
            Step::No(l) => left = l.or(left),
            done => return Ok(done),
        }
        if c.is_closed() {
            break;
        }
    }
    Ok(Step::No(left))
}

// ---------- terminal session ----------

pub struct Session {
    conn: Arc<OnceLock<Arc<Conn>>>,
    input: mpsc::Sender<Input>,
    task: tauri::async_runtime::JoinHandle<()>,
    exit: Arc<AtomicI64>,
}

impl Session {
    /// The connection, once the login is through.
    pub fn conn(&self) -> Option<Arc<Conn>> {
        self.conn.get().filter(|c| !c.handle.is_closed()).cloned()
    }
    pub fn resize(&self, cols: u16, rows: u16) {
        let _ = self.input.try_send(Input::Resize(cols, rows));
    }
    pub fn exit_code(&self) -> i64 {
        self.exit.load(Ordering::Relaxed)
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Start connecting; returns at once. Prompts, errors and the remote shell
/// all come out of the reader.
pub fn open(plan: Plan, cols: u16, rows: u16) -> (Session, Box<dyn Read + Send>, Box<dyn Write + Send>) {
    let (in_tx, in_rx) = mpsc::channel(256);
    let (out_tx, out_rx) = mpsc::channel(64);
    let conn = Arc::new(OnceLock::new());
    let exit = Arc::new(AtomicI64::new(255));
    let term = Arc::new(Term { out: out_tx, input: tokio::sync::Mutex::new(in_rx), size: Mutex::new((cols, rows)) });
    let (slot, code) = (conn.clone(), exit.clone());
    let task = tauri::async_runtime::spawn(async move {
        match connect(&plan, &term).await {
            Ok(c) => {
                let c = Arc::new(c);
                let _ = slot.set(c.clone());
                match shell(&c, &term).await {
                    Ok(n) => code.store(n, Ordering::Relaxed),
                    Err(e) => term.say(&format!("\n{e}\n")).await,
                }
                let _ = c.handle.disconnect(russh::Disconnect::ByApplication, "", "").await;
            }
            Err(e) => term.say(&format!("{e}\n")).await,
        }
    });
    (Session { conn, input: in_tx.clone(), task, exit }, Box::new(TermReader(out_rx, vec![])), Box::new(TermWriter(in_tx)))
}

async fn shell(c: &Conn, term: &Term) -> Res<i64> {
    let ch = c.handle.channel_open_session().await.map_err(err)?;
    let (mut from, to) = ch.split();
    let (cols, rows) = *term.size.lock().unwrap();
    to.request_pty(false, "xterm-256color", cols as u32, rows as u32, 0, 0, &[]).await.map_err(err)?;
    to.request_shell(false).await.map_err(err)?;
    let mut input = term.input.lock().await;
    // Sending waits when the server is busy; that must not hold up output.
    let send = async {
        while let Some(i) = input.recv().await {
            let r = match i {
                Input::Data(d) => to.data_bytes(d).await,
                Input::Resize(c, r) => to.window_change(c as u32, r as u32, 0, 0).await,
            };
            if r.is_err() {
                break;
            }
        }
        std::future::pending::<()>().await
    };
    let receive = async {
        let mut code = None;
        while let Some(m) = from.wait().await {
            match m {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    if term.out.send(data.to_vec()).await.is_err() {
                        break;
                    }
                }
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status as i64),
                ChannelMsg::ExitSignal { .. } => code = Some(255),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        code.ok_or_else(|| "The connection was lost.".to_string())
    };
    tokio::select! { r = receive => r, _ = send => unreachable!() }
}

// ---------- commands over the same connection ----------

/// Run a command; `on_out` gets its output as it arrives. Returns the exit
/// code and stderr.
async fn exec(c: &Conn, command: &str, stdin: Option<Vec<u8>>, mut on_out: impl FnMut(&[u8]), stop: oneshot::Receiver<()>) -> Res<(i32, String)> {
    let ch = c.handle.channel_open_session().await.map_err(|e| format!("could not open a channel: {e}"))?;
    let (mut from, to) = ch.split();
    to.exec(true, command).await.map_err(err)?;
    let send = async {
        for part in stdin.unwrap_or_default().chunks(32 * 1024) {
            if to.data_bytes(part.to_vec()).await.is_err() {
                break;
            }
        }
        let _ = to.eof().await;
        std::future::pending::<()>().await
    };
    let receive = async {
        let (mut code, mut errs) = (None, vec![]);
        while let Some(m) = from.wait().await {
            match m {
                ChannelMsg::Data { data } => on_out(&data),
                ChannelMsg::ExtendedData { data, .. } => errs.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status as i32),
                ChannelMsg::ExitSignal { .. } => code = Some(-1),
                ChannelMsg::Failure => return Err("the server refused to run the command".to_string()),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        Ok((code.ok_or("the connection was lost")?, String::from_utf8_lossy(&errs).into_owned()))
    };
    tokio::select! {
        r = receive => r,
        _ = send => unreachable!(),
        // Also when `Running` is dropped.
        _ = stop => {
            let _ = to.close().await;
            Err("stopped".into())
        }
    }
}

/// A command in progress. Dropping it closes the command's channel.
pub struct Running(#[allow(dead_code)] oneshot::Sender<()>);

/// Run a command in the background: output as it arrives, then the result.
pub fn exec_stream(c: Arc<Conn>, command: String, stdin: Option<Vec<u8>>, mut on_out: impl FnMut(&[u8]) + Send + 'static, done: impl FnOnce(Res<(i32, String)>) + Send + 'static) -> Running {
    let (tx, stop) = oneshot::channel();
    tauri::async_runtime::spawn(async move {
        let r = exec(&c, &command, stdin, &mut on_out, stop).await;
        done(r)
    });
    Running(tx)
}

/// Run a command and wait: (exit code, stdout, stderr).
pub fn exec_wait(c: Arc<Conn>, command: String, stdin: Option<Vec<u8>>, secs: u64) -> Res<(i32, Vec<u8>, String)> {
    let out = Arc::new(Mutex::new(vec![]));
    let (tx, rx) = std::sync::mpsc::channel();
    let o = out.clone();
    let run = exec_stream(c, command, stdin, move |b| o.lock().unwrap().extend_from_slice(b), move |r| {
        let _ = tx.send(r);
    });
    match rx.recv_timeout(Duration::from_secs(secs)) {
        Ok(r) => r.map(|(code, e)| (code, std::mem::take(&mut *out.lock().unwrap()), e)),
        Err(_) => {
            drop(run);
            Err(format!("timed out after {secs}s"))
        }
    }
}

/// The input of a `Child`. Dropping it is end-of-file for the command.
pub struct ChildIn(mpsc::Sender<Vec<u8>>);
impl Write for ChildIn {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        // Waits while the server is busy. Used on plain threads only.
        self.0.blocking_send(b.to_vec()).map_err(|_| std::io::Error::from(std::io::ErrorKind::BrokenPipe))?;
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// How a `Child` ended.
#[derive(Clone, Copy)]
pub struct Ended(bool);
impl Ended {
    pub fn success(&self) -> bool {
        self.0
    }
}

/// A remote command with streamed input and output, for file transfers. Has
/// the parts of `std::process::Child` they use, so the same transfer code
/// drives the system `ssh` elsewhere and the shared connection here.
pub struct Child {
    pub stdin: Option<ChildIn>,
    pub stdout: Option<TermReader>,
    pub stderr: Option<TermReader>,
    stop: Option<oneshot::Sender<()>>,
    result: std::sync::mpsc::Receiver<bool>,
    ended: Option<Ended>,
}

impl Child {
    pub fn try_wait(&mut self) -> std::io::Result<Option<Ended>> {
        use std::sync::mpsc::TryRecvError;
        if self.ended.is_none() {
            match self.result.try_recv() {
                Ok(ok) => self.ended = Some(Ended(ok)),
                Err(TryRecvError::Disconnected) => self.ended = Some(Ended(false)),
                Err(TryRecvError::Empty) => {}
            }
        }
        Ok(self.ended)
    }
    pub fn wait(&mut self) -> std::io::Result<Ended> {
        drop(self.stdin.take());
        if self.ended.is_none() {
            self.ended = Some(Ended(self.result.recv().unwrap_or(false)));
        }
        Ok(self.ended.unwrap())
    }
    /// Closes the command's channel; the terminal's connection stays open.
    pub fn kill(&mut self) -> std::io::Result<()> {
        drop(self.stop.take());
        self.ended.get_or_insert(Ended(false));
        Ok(())
    }
}

/// Start a command on the connection.
pub fn spawn(c: Arc<Conn>, command: String) -> Child {
    let (in_tx, in_rx) = mpsc::channel(16);
    let (out_tx, out_rx) = mpsc::channel(64);
    let (err_tx, err_rx) = mpsc::channel(16);
    let (stop_tx, stop) = oneshot::channel();
    let (done, result) = std::sync::mpsc::channel();
    tauri::async_runtime::spawn(async move {
        let r = tokio::select! {
            r = pipe(&c, &command, in_rx, &out_tx, &err_tx) => r,
            // Also when the `Child` is dropped. Dropping `pipe` closes nothing
            // by itself, so it closes its channel through `CloseOnDrop`.
            _ = stop => Ok(-1),
        };
        let ok = match r {
            Ok(code) => code == 0,
            Err(e) => {
                let _ = err_tx.send(format!("\n{e}\n").into_bytes()).await;
                false
            }
        };
        let _ = done.send(ok);
    });
    Child { stdin: Some(ChildIn(in_tx)), stdout: Some(TermReader(out_rx, vec![])), stderr: Some(TermReader(err_rx, vec![])), stop: Some(stop_tx), result, ended: None }
}

/// Closes a command's channel when its future is dropped half-way.
struct CloseOnDrop(Option<Arc<russh::ChannelWriteHalf<client::Msg>>>);
impl Drop for CloseOnDrop {
    fn drop(&mut self) {
        if let Some(to) = self.0.take() {
            tauri::async_runtime::spawn(async move {
                let _ = to.close().await;
            });
        }
    }
}

async fn pipe(c: &Conn, command: &str, mut stdin: mpsc::Receiver<Vec<u8>>, out: &mpsc::Sender<Vec<u8>>, errs: &mpsc::Sender<Vec<u8>>) -> Res<i32> {
    let ch = c.handle.channel_open_session().await.map_err(|e| format!("could not open a channel: {e}"))?;
    let (mut from, to) = ch.split();
    let to = Arc::new(to);
    let mut guard = CloseOnDrop(Some(to.clone()));
    to.exec(true, command).await.map_err(err)?;
    let send = async {
        while let Some(b) = stdin.recv().await {
            if to.data_bytes(b).await.is_err() {
                break;
            }
        }
        let _ = to.eof().await;
        std::future::pending::<()>().await
    };
    let receive = async {
        let mut code = None;
        while let Some(m) = from.wait().await {
            match m {
                // Nobody listening is fine: the exit code still counts.
                ChannelMsg::Data { data } => drop(out.send(data.to_vec()).await),
                ChannelMsg::ExtendedData { data, .. } => drop(errs.send(data.to_vec()).await),
                ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status as i32),
                ChannelMsg::ExitSignal { .. } => code = Some(-1),
                ChannelMsg::Failure => return Err("the server refused to run the command".to_string()),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        code.ok_or_else(|| "the connection was lost before it finished; the partial copy is not kept".to_string())
    };
    let r = tokio::select! { r = receive => r, _ = send => unreachable!() };
    if r.is_ok() {
        guard.0 = None; // the server closed it
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::server::{self, Auth, Msg, Response, VerifiedPublicKey};
    use russh::{Channel, ChannelId};

    #[derive(Clone)]
    struct Srv {
        good: PublicKey,
        /// Commands whose channel the client closed.
        closed: Arc<AtomicI64>,
        stdin: Vec<u8>,
        command: String,
        first_step: bool,
        shell: Option<ChannelId>,
        /// A running `sz` or `rz`: where typed bytes go.
        zmodem: Option<std::sync::mpsc::Sender<Vec<u8>>>,
    }

    /// Writes to a server channel from a plain thread.
    struct ToClient(server::Handle, ChannelId);
    impl Write for ToClient {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            tauri::async_runtime::block_on(self.0.data(self.1, b.to_vec())).map_err(|_| std::io::ErrorKind::BrokenPipe)?;
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn refuse() -> Auth {
        Auth::reject()
    }

    impl server::Handler for Srv {
        type Error = russh::Error;
        async fn auth_password(&mut self, user: &str, pw: &str) -> Result<Auth, Self::Error> {
            Ok(if pw == "secret" && (user == "pw" || (user == "two" && self.first_step)) { Auth::Accept } else { refuse() })
        }
        async fn auth_publickey_offered(&mut self, user: &str, offer: server::PublicKeyOffer<'_>) -> Result<Auth, Self::Error> {
            let _ = offer;
            Ok(if user == "key" || user == "two" { Auth::Accept } else { refuse() })
        }
        async fn auth_publickey(&mut self, user: &str, key: VerifiedPublicKey<'_>) -> Result<Auth, Self::Error> {
            if key.public_key.key_data() != self.good.key_data() {
                return Ok(refuse());
            }
            if user == "two" {
                self.first_step = true;
                return Ok(Auth::Reject { proceed_with_methods: Some(MethodSet::from(&[MethodKind::Password][..])), partial_success: true });
            }
            Ok(Auth::Accept)
        }
        async fn auth_keyboard_interactive<'a>(&mut self, user: &str, _: &str, r: Option<Response<'a>>) -> Result<Auth, Self::Error> {
            if user != "otp" {
                return Ok(refuse());
            }
            Ok(match r.and_then(|mut r| r.next()) {
                None => Auth::Partial { name: "Token".into(), instructions: "".into(), prompts: vec![("Code: ".into(), true)].into() },
                Some(a) if &a[..] == b"123456" => Auth::Accept,
                Some(_) => refuse(),
            })
        }
        async fn channel_open_session(&mut self, _: Channel<Msg>, reply: server::ChannelOpenHandle, _: &mut server::Session) -> Result<(), Self::Error> {
            reply.accept().await;
            Ok(())
        }
        async fn channel_open_direct_tcpip(&mut self, ch: Channel<Msg>, host: &str, port: u32, _: &str, _: u32, reply: server::ChannelOpenHandle, _: &mut server::Session) -> Result<(), Self::Error> {
            let mut to = tokio::net::TcpStream::connect((host, port as u16)).await?;
            reply.accept().await;
            tokio::spawn(async move {
                let _ = tokio::io::copy_bidirectional(&mut ch.into_stream(), &mut to).await;
            });
            Ok(())
        }
        async fn exec_request(&mut self, _: ChannelId, c: &[u8], _: &mut server::Session) -> Result<(), Self::Error> {
            self.command = String::from_utf8_lossy(c).into_owned();
            self.stdin.clear();
            Ok(())
        }
        async fn shell_request(&mut self, ch: ChannelId, s: &mut server::Session) -> Result<(), Self::Error> {
            self.shell = Some(ch);
            s.data(ch, b"$ ".to_vec())?;
            Ok(())
        }
        async fn window_change_request(&mut self, ch: ChannelId, c: u32, r: u32, _: u32, _: u32, s: &mut server::Session) -> Result<(), Self::Error> {
            s.data(ch, format!("size {c}x{r};").into_bytes())?;
            Ok(())
        }
        async fn data(&mut self, ch: ChannelId, d: &[u8], s: &mut server::Session) -> Result<(), Self::Error> {
            if self.shell != Some(ch) {
                // Tunnelled connections are copied by their own task.
                self.stdin.extend_from_slice(d);
            } else if self.zmodem.as_ref().is_some_and(|z| z.send(d.to_vec()).is_ok()) {
            } else if d == b"sz\r" || d == b"rz\r" {
                // Files come from and go to CT2_SERVE_DIR (see `serve_for_the_app`).
                let (tx, rx) = std::sync::mpsc::channel();
                self.zmodem = Some(tx);
                let (mut to, dir, up) = (ToClient(s.handle(), ch), PathBuf::from(std::env::var("CT2_SERVE_DIR").unwrap()), d[0] == b'r');
                std::thread::spawn(move || {
                    let r = if up {
                        let _ = to.write_all(b"**\x18B0100000023be50\r\x8a\x11");
                        crate::zmodem::receive(&mut crate::zmodem::Link::new(rx, to), &dir.join("up")).map(|v| v.len())
                    } else {
                        crate::zmodem::send(&mut crate::zmodem::Link::new(rx, to), &[dir.join("down.bin")]).map(|_| 1)
                    };
                    println!("zmodem: {r:?}");
                });
            } else if d == b"exit\r" {
                s.exit_status_request(ch, 7)?;
                s.close(ch)?;
            } else {
                s.data(ch, d.to_vec())?;
            }
            Ok(())
        }
        async fn channel_eof(&mut self, ch: ChannelId, s: &mut server::Session) -> Result<(), Self::Error> {
            if self.command == "cat" {
                s.extended_data(ch, 1, b"note".to_vec())?;
                s.data(ch, std::mem::take(&mut self.stdin))?;
                s.exit_status_request(ch, 3)?;
                s.close(ch)?;
            } else if self.command.starts_with("sh -c ") {
                // Really run it (Git's sh on Windows).
                let mut c = std::process::Command::new("sh");
                c.args(["-c", &self.command]);
                let (code, out, e) = crate::run_with_timeout(c, Some(std::mem::take(&mut self.stdin)), 20).unwrap();
                s.data(ch, out)?;
                s.extended_data(ch, 1, e.into_bytes())?;
                s.exit_status_request(ch, code as u32)?;
                s.close(ch)?;
            }
            Ok(())
        }
        async fn channel_close(&mut self, ch: ChannelId, _: &mut server::Session) -> Result<(), Self::Error> {
            if self.command == "hang" && self.shell != Some(ch) {
                self.closed.fetch_add(1, Ordering::SeqCst);
            }
            Ok(())
        }
    }

    struct Lab {
        dir: PathBuf,
        port: u16,
        closed: Arc<AtomicI64>,
    }

    fn new_key() -> PrivateKey {
        PrivateKey::random(&mut russh::keys::key::safe_rng(), Algorithm::Ed25519).unwrap()
    }

    fn serve(host_key: PrivateKey, good: PublicKey, closed: Arc<AtomicI64>) -> u16 {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.set_nonblocking(true).unwrap();
        let port = l.local_addr().unwrap().port();
        let config = Arc::new(server::Config {
            keys: vec![host_key],
            auth_rejection_time: Duration::from_millis(10),
            auth_rejection_time_initial: Some(Duration::ZERO),
            ..Default::default()
        });
        tauri::async_runtime::spawn(async move {
            let l = tokio::net::TcpListener::from_std(l).unwrap();
            while let Ok((s, _)) = l.accept().await {
                let h = Srv { good: good.clone(), closed: closed.clone(), stdin: vec![], command: String::new(), first_step: false, shell: None, zmodem: None };
                let c = config.clone();
                tokio::spawn(async move {
                    if let Ok(r) = server::run_stream(c, s, h).await {
                        let _ = r.await;
                    }
                });
            }
        });
        port
    }

    impl Lab {
        fn new(name: &str) -> Lab {
            let dir = std::env::temp_dir().join(format!("ct2-ssh-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            let k = new_key();
            std::fs::write(dir.join("id"), k.to_openssh(Default::default()).unwrap().as_bytes()).unwrap();
            let locked = k.encrypt(&mut russh::keys::key::safe_rng(), "open sesame").unwrap();
            std::fs::write(dir.join("id_locked"), locked.to_openssh(Default::default()).unwrap().as_bytes()).unwrap();
            std::fs::write(dir.join("id_other"), new_key().to_openssh(Default::default()).unwrap().as_bytes()).unwrap();
            let closed = Arc::new(AtomicI64::new(0));
            Lab { port: serve(new_key(), k.public_key().clone(), closed.clone()), dir, closed }
        }
        fn hop(&self, user: &str, keys: &[&str]) -> Hop {
            Hop {
                host: "127.0.0.1".into(),
                port: self.port,
                user: user.into(),
                known_as: ("127.0.0.1".into(), self.port),
                known_hosts: vec![self.dir.join("known_hosts")],
                global_known_hosts: vec![],
                strict: Strict::New,
                keys: keys.iter().map(|k| self.dir.join(k)).collect(),
                keys_only: false,
                agent: None,
                timeout: Duration::from_secs(5),
                keepalive: Duration::from_secs(15),
            }
        }
    }
    impl Drop for Lab {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    /// A terminal whose user types answers when their prompt shows up.
    struct User {
        s: Session,
        out: std::sync::mpsc::Receiver<Vec<u8>>,
        w: Box<dyn Write + Send>,
        seen: String,
    }
    impl User {
        fn open(hops: Vec<Hop>) -> User {
            let (s, r, w) = open(Plan(hops), 80, 24);
            User { s, out: crate::zmodem::feed(r), w, seen: String::new() }
        }
        /// Wait for text; everything up to it is consumed.
        fn expect(&mut self, what: &str) -> String {
            let until = std::time::Instant::now() + Duration::from_secs(20);
            loop {
                if let Some(i) = self.seen.find(what) {
                    let rest = self.seen.split_off(i + what.len());
                    return std::mem::replace(&mut self.seen, rest);
                }
                match self.out.recv_timeout(until.saturating_duration_since(std::time::Instant::now())) {
                    Ok(b) => self.seen.push_str(&String::from_utf8_lossy(&b)),
                    Err(_) => panic!("no {what:?} in {:?}", self.seen),
                }
            }
        }
        fn type_(&mut self, t: &str) {
            self.w.write_all(t.as_bytes()).unwrap();
        }
        fn rest(&mut self) -> String {
            while let Ok(b) = self.out.recv_timeout(Duration::from_secs(20)) {
                self.seen.push_str(&String::from_utf8_lossy(&b));
            }
            std::mem::take(&mut self.seen)
        }
    }

    #[test]
    fn password_terminal_and_commands_share_one_login() {
        let lab = Lab::new("pw");
        let mut u = User::open(vec![lab.hop("pw", &[])]);
        u.expect("password: ");
        assert!(u.s.conn().is_none());
        u.type_("wrong\r");
        u.expect("try again");
        u.expect("password: ");
        u.type_("secretx\x7f\r");
        let shown = u.expect("$ ");
        assert!(!shown.contains("secret"), "password echoed: {shown}");
        u.type_("héllo");
        u.expect("héllo");
        u.s.resize(100, 30);
        u.expect("size 100x30;");

        let c = u.s.conn().unwrap();
        let data: Vec<u8> = (0..5_000_000u32).map(|i| (i * 7 >> 3) as u8).collect();
        let (code, out, e) = exec_wait(c.clone(), "cat".into(), Some(data.clone()), 30).unwrap();
        assert!((code, e.as_str()) == (3, "note") && out == data);
        assert!(exec_wait(c.clone(), "hang".into(), None, 1).unwrap_err().contains("timed out"));
        for _ in 0..50 {
            if lab.closed.load(Ordering::SeqCst) == 1 {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(lab.closed.load(Ordering::SeqCst), 1, "a stopped command must be closed on the server");

        u.type_("exit\r");
        u.rest();
        assert_eq!(u.s.exit_code(), 7);
    }

    /// Uploads and downloads use the terminal's login, and stopping one leaves
    /// the terminal alone.
    #[test]
    fn transfers_stream_over_the_terminals_login() {
        let lab = Lab::new("transfer");
        let mut u = User::open(vec![lab.hop("pw", &[])]);
        u.expect("password: ");
        u.type_("secret\r");
        u.expect("$ ");
        let c = u.s.conn().unwrap();
        let sh = |script: &str| format!("sh -c {}", crate::sq(script));
        let text = |r: Option<TermReader>| {
            let mut s = String::new();
            r.unwrap().read_to_string(&mut s).unwrap();
            s
        };
        let data: Vec<u8> = (0..3_000_000u32).map(|i| (i * 13 >> 2) as u8).collect();
        let dest = lab.dir.join("up load.bin").to_string_lossy().replace('\\', "/");

        // Upload, then the same name again: refused, not overwritten.
        let script = crate::files::upload_script(&dest, data.len() as u64);
        for again in [false, true] {
            let mut p = spawn(c.clone(), sh(&script));
            let mut stdin = p.stdin.take().unwrap();
            let _ = data.chunks(64 * 1024).try_for_each(|b| stdin.write_all(b));
            drop(stdin);
            let e = text(p.stderr.take());
            assert_eq!(p.wait().unwrap().success(), !again, "{e}");
            assert_eq!(e.contains("already exists"), again, "{e}");
        }
        assert!(std::fs::read(&dest).unwrap() == data);

        // Fewer bytes than announced: nothing is kept.
        let short = format!("{dest}.short");
        let mut p = spawn(c.clone(), sh(&crate::files::upload_script(&short, 10)));
        p.stdin.take().unwrap().write_all(b"four").unwrap();
        assert!(text(p.stderr.take()).contains("incomplete"));
        assert!(!p.wait().unwrap().success());
        assert!(!Path::new(&short).exists() && !Path::new(&format!("{short}.ct2tmp")).exists());

        // Download: the size on the first line, then the bytes.
        let mut p = spawn(c.clone(), sh(&crate::download::send_script(&dest)));
        drop(p.stdin.take());
        let mut got = vec![];
        p.stdout.take().unwrap().read_to_end(&mut got).unwrap();
        assert!(p.wait().unwrap().success());
        let cut = got.iter().position(|b| *b == b'\n').unwrap();
        assert_eq!(std::str::from_utf8(&got[..cut]).unwrap().trim(), data.len().to_string());
        assert!(got[cut + 1..] == data);

        // Cancelled: ends at once, is closed on the server, terminal unharmed.
        let mut p = spawn(c, "hang".into());
        std::thread::sleep(Duration::from_millis(300));
        assert!(p.try_wait().unwrap().is_none());
        p.kill().unwrap();
        assert!(!p.wait().unwrap().success());
        for _ in 0..100 {
            if lab.closed.load(Ordering::SeqCst) == 1 {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert_eq!(lab.closed.load(Ordering::SeqCst), 1, "a cancelled transfer must be closed on the server");
        u.type_("still here");
        u.expect("still here");
    }

    #[test]
    fn keys_passphrases_codes_and_two_steps() {
        let lab = Lab::new("keys");
        User::open(vec![lab.hop("key", &["missing", "id_other", "id"])]).expect("$ ");
        // Asked once, and only for the key the server wants.
        let mut u = User::open(vec![lab.hop("key", &["id_locked"])]);
        u.expect("id_locked': ");
        u.type_("nope\r");
        u.expect("Wrong passphrase");
        u.type_("open sesame\r");
        u.expect("$ ");
        let mut u = User::open(vec![lab.hop("otp", &["id_other", "id_locked"])]);
        assert!(!u.expect("Code: ").contains("passphrase"));
        u.type_("123456\r");
        u.expect("$ ");
        let mut u = User::open(vec![lab.hop("two", &["id"])]);
        u.expect("password: ");
        u.type_("secret\r");
        u.expect("$ ");
        let mut u = User::open(vec![lab.hop("nobody", &["id"])]);
        for _ in 0..3 {
            u.expect("password: ");
            u.type_("secret\r");
        }
        assert!(u.rest().contains("Permission denied"));
        assert_eq!(u.s.exit_code(), 255);
        let mut u = User::open(vec![lab.hop("pw", &[])]);
        u.expect("password: ");
        u.type_("\x03");
        assert!(u.rest().contains("Cancelled"));
    }

    #[test]
    fn host_keys_are_checked() {
        let lab = Lab::new("hosts");
        let ask = || Hop { strict: Strict::Ask, ..lab.hop("key", &["id"]) };
        let mut u = User::open(vec![ask()]);
        u.expect("continue connecting (yes/no/[fingerprint])? ");
        u.type_("no\r");
        assert!(u.rest().contains("verification failed"));
        assert!(!lab.dir.join("known_hosts").exists());
        let mut u = User::open(vec![Hop { strict: Strict::Yes, ..ask() }]);
        assert!(u.rest().contains("No known host key"));
        let mut u = User::open(vec![ask()]);
        u.expect("connecting (yes/no/[fingerprint])? ");
        u.type_("what\r");
        u.expect("fingerprint: ");
        u.type_("yes\r");
        u.expect("$ ");
        // Known now.
        assert!(!User::open(vec![ask()]).expect("$ ").contains("authenticity"));
        // Another machine answers under the same name.
        let port = serve(new_key(), new_key().public_key().clone(), Default::default());
        for strict in [Strict::Ask, Strict::New] {
            let mut u = User::open(vec![Hop { port, strict, ..ask() }]);
            let t = u.rest();
            assert!(t.contains("HAS CHANGED") && !t.contains("password"), "{t}");
        }
        // Revoked beats known.
        let f = lab.dir.join("known_hosts");
        let known = std::fs::read_to_string(&f).unwrap();
        std::fs::write(&f, format!("{known}@revoked {}\n", known.trim())).unwrap();
        assert!(User::open(vec![ask()]).rest().contains("revoked"));
    }

    #[test]
    fn jump_hosts_are_passed_through() {
        let (a, b) = (Lab::new("jump-a"), Lab::new("jump-b"));
        let mut u = User::open(vec![a.hop("pw", &[]), b.hop("key", &["id"])]);
        u.expect("pw@127.0.0.1's password: ");
        u.type_("secret\r");
        u.expect("$ ");
        assert_eq!(exec_wait(u.s.conn().unwrap(), "cat".into(), Some(b"x".to_vec()), 10).unwrap().1, b"x");
        assert!(User::open(vec![Hop { port: 1, ..a.hop("pw", &[]) }]).rest().contains("port 1"));
    }

    #[test]
    fn ssh_settings_are_understood() {
        let home = Path::new(r"C:\Users\Ann Lee");
        let text = "user ann\nhostname Dev.lan\nport 2222\nidentityfile ~/.ssh/id_ed25519\nidentityfile C:\\Users\\Ann Lee/.ssh/work\n\
            userknownhostsfile C:\\Users\\Ann Lee/.ssh/known_hosts C:\\Users\\Ann Lee/.ssh/known_hosts2\n\
            globalknownhostsfile __PROGRAMDATA__\\ssh/ssh_known_hosts\nstricthostkeychecking accept-new\nforwardagent no\nproxyusefdpass no\nserveraliveinterval 0\n";
        let s = parse_settings(text);
        assert!(!unsupported(&s));
        let h = hop(&s, home).unwrap();
        assert_eq!((h.user.as_str(), h.port, h.strict), ("ann", 2222, Strict::New));
        assert_eq!(h.known_as, ("dev.lan".to_string(), 2222));
        assert_eq!(h.known_hosts, [home.join(".ssh/known_hosts"), home.join(".ssh/known_hosts2")]);
        assert_eq!(h.keys[0], home.join(".ssh/id_ed25519"));
        assert!(h.keys[1].to_string_lossy().ends_with("Ann Lee/.ssh/work"));
        assert_eq!(h.keepalive.as_secs(), 15);
        for x in ["proxycommand nc %h %p", "localforward 80 [x]:80", "forwardagent yes", "pkcs11provider x.dll"] {
            assert!(unsupported(&parse_settings(x)), "{x}");
        }
        assert_eq!(jump_args("me@box:2200").unwrap(), ["-l", "me", "-p", "2200", "--", "box"]);
        assert_eq!(jump_args("[fe80::1]:22").unwrap(), ["-p", "22", "--", "fe80::1"]);
        assert_eq!(jump_args("fe80::1").unwrap(), ["--", "fe80::1"]);
        assert!(jump_args("-oProxyCommand=x").is_err() && jump_args("a@-x").is_err());
    }

    #[test]
    #[cfg(windows)]
    fn system_ssh_supplies_the_route() {
        let a = |s: &str| s.split(' ').map(String::from).collect::<Vec<_>>();
        let p = plan(&a("-F none -p 2222 -l bob -J me@one:2200,two -- target.test")).unwrap().unwrap();
        let hops: Vec<_> = p.0.iter().map(|h| (h.host.as_str(), h.port)).collect();
        assert_eq!(hops, [("one", 2200), ("two", 22), ("target.test", 2222)]);
        assert_eq!((p.0[0].user.as_str(), p.0[2].user.as_str()), ("me", "bob"));
        assert!(plan(&a("-F none -o ProxyCommand=x -- target.test")).unwrap().is_none());
    }

    /// A server to try the app by hand: prints its port, runs for CT2_SERVE_SECS.
    #[test]
    #[ignore]
    fn serve_for_the_app() {
        let port = serve(new_key(), new_key().public_key().clone(), Default::default());
        println!("port {port}");
        std::thread::sleep(Duration::from_secs(std::env::var("CT2_SERVE_SECS").unwrap().parse().unwrap()));
    }

    /// Against OpenSSH and lrzsz (Linux CI, see tauri-windows.yml). CT2_SSHD is
    /// "user port keyfile" of a server on this machine.
    #[test]
    #[ignore]
    fn real_openssh() {
        let v = std::env::var("CT2_SSHD").unwrap();
        let v: Vec<&str> = v.split(' ').collect();
        let lab = Lab::new("real");
        let mut h = Hop { port: v[1].parse().unwrap(), user: v[0].into(), keys: vec![v[2].into()], ..lab.hop("", &[]) };
        h.known_as.1 = h.port;
        let mut u = User::open(vec![h.clone(), h.clone()]);
        u.type_("PS1='ready> '; stty size\r");
        u.expect("24 80");
        u.s.resize(120, 40);
        u.type_("sleep 1; stty size\r");
        u.expect("40 120");
        let c = u.s.conn().unwrap();
        let data: Vec<u8> = (0..3_000_000u32).map(|i| (i * 31 >> 4) as u8).collect();
        let (code, out, e) = exec_wait(c.clone(), format!("sh -c {}", crate::sq("cat; echo oops >&2; exit 5")), Some(data.clone()), 60).unwrap();
        assert!((code, e.trim()) == (5, "oops") && out == data);
        std::fs::write(lab.dir.join("real.bin"), &data).unwrap();

        // ZModem through the terminal, both ways.
        let got = lab.dir.join("got");
        std::fs::create_dir_all(&got).unwrap();
        let User { s: _s, mut out, mut w, .. } = u;
        w.write_all(format!("sz -b {}/real.bin\r", lab.dir.display()).as_bytes()).unwrap();
        let mut l = crate::zmodem::Link::new(out, w);
        crate::zmodem::receive(&mut l, &got).unwrap();
        assert!(std::fs::read(got.join("real.bin")).unwrap() == data);
        (out, w) = l.into_parts();
        let up = lab.dir.join("up");
        std::fs::create_dir_all(&up).unwrap();
        w.write_all(format!("cd {} && rz -b -E\r", up.display()).as_bytes()).unwrap();
        crate::zmodem::send(&mut crate::zmodem::Link::new(out, w), &[lab.dir.join("real.bin")]).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        assert!(std::fs::read(up.join("real.bin")).unwrap() == data);
    }
}
