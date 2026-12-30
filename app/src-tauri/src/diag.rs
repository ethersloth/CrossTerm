//! Network diagnostics: ping, traceroute, DNS lookup, TCP port check and the
//! device's own addresses, on every platform.
//!
//! Linux and Android use unprivileged ICMP datagram sockets (the kernel's
//! "ping sockets": no root, no setuid tool), with IP_RECVERR for the
//! traceroute's time-exceeded replies. Elsewhere, or where the kernel
//! refuses ping sockets, the system ping / traceroute / tracert run instead.
//! Results stream to the webview as lines on the `diag-<id>` event.

use crate::Res;
use serde::Serialize;
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

static JOBS: Mutex<Option<HashMap<String, Arc<AtomicBool>>>> = Mutex::new(None);

#[derive(Serialize, Clone)]
struct Ev {
    line: Option<String>,
    done: bool,
}

type Sink = Box<dyn Fn(Ev) + Send>;

struct Out {
    sink: Sink,
    stop: Arc<AtomicBool>,
}

impl Out {
    fn line(&self, s: impl Into<String>) {
        (self.sink)(Ev { line: Some(s.into()), done: false });
    }
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }
}

fn check_host(h: &str) -> Res<String> {
    let h = h.trim();
    if h.is_empty() || h.len() > 253 || h.starts_with('-') || !h.chars().all(|c| c.is_ascii_alphanumeric() || ".-_:%".contains(c)) {
        return Err("Enter a host name or IP address".into());
    }
    Ok(h.to_string())
}

fn resolve(host: &str) -> Res<Vec<IpAddr>> {
    let mut v: Vec<IpAddr> = (host, 0).to_socket_addrs().map_err(|e| format!("{host}: {}", plain_dns(&e.to_string())))?.map(|a| a.ip()).collect();
    v.dedup();
    if v.is_empty() {
        return Err(format!("{host}: no addresses"));
    }
    Ok(v)
}

fn plain_dns(e: &str) -> String {
    if e.contains("not known") || e.contains("No address") || e.contains("nodename nor servname") || e.contains("No such host") {
        "name not found".into()
    } else if e.contains("Temporary failure") || e.contains("try again") {
        "DNS lookup failed (no DNS server answered)".into()
    } else {
        e.to_string()
    }
}

/// IPv4 first: most NASes, routers and VPN ends are reached that way.
fn pick(addrs: &[IpAddr]) -> IpAddr {
    *addrs.iter().find(|a| a.is_ipv4()).unwrap_or(&addrs[0])
}

fn ms(d: Duration) -> String {
    let m = d.as_secs_f64() * 1000.0;
    if m < 10.0 { format!("{m:.2} ms") } else { format!("{m:.1} ms") }
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Opts {
    pub host: String,
    pub count: Option<u32>,
    pub port: Option<u16>,
    pub max_hops: Option<u8>,
}

/// Starts a diagnostic; lines arrive on `diag-<id>`, then `done`.
#[tauri::command]
pub fn ct_diag_start(app: AppHandle, id: String, kind: String, opts: Opts) -> Res<()> {
    if id.is_empty() || id.len() > 64 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("bad id".into());
    }
    let host = if kind == "ifaces" { String::new() } else { check_host(&opts.host)? };
    let stop = Arc::new(AtomicBool::new(false));
    JOBS.lock().unwrap().get_or_insert_with(HashMap::new).insert(id.clone(), stop.clone());
    let ev = format!("diag-{id}");
    let out = Out { sink: Box::new(move |e| { let _ = app.emit(&ev, e); }), stop };
    std::thread::spawn(move || {
        run(&out, &kind, &host, &opts);
        if let Some(m) = JOBS.lock().unwrap().as_mut() {
            m.remove(&id);
        }
    });
    Ok(())
}

fn run(out: &Out, kind: &str, host: &str, opts: &Opts) {
    {
        let r = match kind {
            "ping" => ping(out, host, opts.count.unwrap_or(4).clamp(1, 1000)),
            "trace" => trace(out, host, opts.max_hops.unwrap_or(30).clamp(1, 64)),
            "dns" => dns(out, host),
            "port" => port(out, host, opts.port.unwrap_or(0)),
            "ifaces" => ifaces(out),
            _ => Err("unknown diagnostic".into()),
        };
        if let Err(e) = r {
            out.line(format!("Error: {e}"));
        }
        if out.stopped() {
            out.line("Stopped.");
        }
        (out.sink)(Ev { line: None, done: true });
    }
}

#[tauri::command]
pub fn ct_diag_stop(id: String) {
    if let Some(s) = JOBS.lock().unwrap().as_ref().and_then(|m| m.get(&id)) {
        s.store(true, Ordering::Relaxed);
    }
}

// ---- DNS and TCP ----

fn dns(out: &Out, host: &str) -> Res<()> {
    let t = Instant::now();
    let addrs = resolve(host)?;
    out.line(format!("{host} resolved in {}:", ms(t.elapsed())));
    for a in &addrs {
        out.line(format!("  {a}  ({})", if a.is_ipv4() { "IPv4" } else { "IPv6" }));
    }
    if let Some(r) = reverse(&addrs[0]) {
        out.line(format!("Reverse name of {}: {r}", addrs[0]));
    }
    Ok(())
}

#[cfg(unix)]
fn reverse(ip: &IpAddr) -> Option<String> {
    let sa: socket_addr::Raw = socket_addr::Raw::from(SocketAddr::new(*ip, 0));
    let mut host = [0 as libc::c_char; 1025];
    let r = unsafe { libc::getnameinfo(sa.ptr(), sa.len, host.as_mut_ptr(), host.len() as _, std::ptr::null_mut(), 0, libc::NI_NAMEREQD) };
    if r != 0 {
        return None;
    }
    let s = unsafe { std::ffi::CStr::from_ptr(host.as_ptr()) }.to_string_lossy().into_owned();
    (!s.is_empty()).then_some(s)
}

#[cfg(not(unix))]
fn reverse(_ip: &IpAddr) -> Option<String> {
    None
}

fn port(out: &Out, host: &str, port: u16) -> Res<()> {
    if port == 0 {
        return Err("Enter a port (1-65535)".into());
    }
    let addrs = resolve(host)?;
    for ip in addrs.iter().take(4) {
        if out.stopped() {
            break;
        }
        let sa = SocketAddr::new(*ip, port);
        let t = Instant::now();
        match TcpStream::connect_timeout(&sa, Duration::from_secs(5)) {
            Ok(_) => {
                out.line(format!("{sa}: open, connected in {}", ms(t.elapsed())));
                return Ok(());
            }
            Err(e) => {
                let why = match e.kind() {
                    std::io::ErrorKind::ConnectionRefused => "closed (connection refused)".to_string(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock => "no answer in 5 s (filtered or host down)".to_string(),
                    _ => e.to_string(),
                };
                out.line(format!("{sa}: {why}"));
            }
        }
    }
    Ok(())
}

// ---- interfaces ----

#[cfg(unix)]
fn ifaces(out: &Out) -> Res<()> {
    let mut list: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut list) } != 0 {
        return Err(format!("could not list interfaces: {}", std::io::Error::last_os_error()));
    }
    let mut rows: Vec<(String, String)> = vec![];
    let mut p = list;
    while !p.is_null() {
        let i = unsafe { &*p };
        p = i.ifa_next;
        if i.ifa_addr.is_null() {
            continue;
        }
        let name = unsafe { std::ffi::CStr::from_ptr(i.ifa_name) }.to_string_lossy().into_owned();
        let Some(ip) = (unsafe { socket_addr::to_ip(i.ifa_addr) }) else { continue };
        let prefix = if i.ifa_netmask.is_null() { None } else { unsafe { socket_addr::to_ip(i.ifa_netmask) } }.map(|m| match m {
            IpAddr::V4(m) => u32::from(m).count_ones(),
            IpAddr::V6(m) => u128::from(m).count_ones(),
        });
        let up = i.ifa_flags & libc::IFF_UP as u32 != 0;
        let s = match prefix {
            Some(p) => format!("{ip}/{p}"),
            None => ip.to_string(),
        };
        rows.push((name, format!("{s}{}", if up { "" } else { "  (down)" })));
    }
    unsafe { libc::freeifaddrs(list) };
    if rows.is_empty() {
        out.line("No addresses (Android may hide them from apps).");
    }
    let w = rows.iter().map(|r| r.0.len()).max().unwrap_or(0);
    for (n, a) in rows {
        out.line(format!("{n:w$}  {a}"));
    }
    Ok(())
}

#[cfg(windows)]
fn ifaces(out: &Out) -> Res<()> {
    system_lines(out, "ipconfig", &[])
}

// ---- ping and traceroute ----

fn ping(out: &Out, host: &str, count: u32) -> Res<()> {
    let addrs = resolve(host)?;
    let ip = pick(&addrs);
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        match icmp::Sock::new(ip) {
            Ok(s) => return icmp::ping(out, &s, host, ip, count),
            Err(e) => out.line(format!("(ICMP sockets unavailable: {e}; using the system ping)")),
        }
    }
    let c = count.to_string();
    if cfg!(windows) {
        system_lines(out, "ping", &["-n", &c, &ip.to_string()])
    } else if ip.is_ipv6() && cfg!(target_os = "macos") {
        system_lines(out, "ping6", &["-c", &c, &ip.to_string()])
    } else {
        system_lines(out, "ping", &["-c", &c, &ip.to_string()])
    }
}

fn trace(out: &Out, host: &str, max_hops: u8) -> Res<()> {
    let addrs = resolve(host)?;
    let ip = pick(&addrs);
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        match icmp::Sock::new(ip) {
            Ok(s) => return icmp::trace(out, &s, host, ip, max_hops),
            Err(e) => out.line(format!("(ICMP sockets unavailable: {e}; using the system traceroute)")),
        }
    }
    let h = max_hops.to_string();
    let ips = ip.to_string();
    if cfg!(windows) {
        return system_lines(out, "tracert", &["-d", "-h", &h, &ips]);
    }
    match system_lines(out, "traceroute", &["-n", "-m", &h, &ips]) {
        Err(e) if e.contains("not installed") => system_lines(out, "tracepath", &["-n", "-m", &h, &ips]),
        r => r,
    }
}

/// Runs a system tool and streams its output, stopping it on request.
fn system_lines(out: &Out, prog: &str, args: &[&str]) -> Res<()> {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};
    let mut c = Command::new(prog);
    crate::clean_command(&mut c);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    let mut child = c.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound { format!("{prog} is not installed") } else { format!("{prog}: {e}") }
    })?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let pid = child.id();
    let stop = out.stop.clone();
    let done = Arc::new(AtomicBool::new(false));
    let done2 = done.clone();
    // Watches for Stop and ends the tool, which closes its output.
    let watcher = std::thread::spawn(move || {
        while !done2.load(Ordering::Relaxed) {
            if stop.load(Ordering::Relaxed) {
                #[cfg(unix)]
                unsafe {
                    libc::kill(pid as i32, libc::SIGINT);
                }
                #[cfg(windows)]
                {
                    let _ = std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    });
    let err_lines = std::thread::spawn(move || BufReader::new(stderr).lines().map_while(Result::ok).collect::<Vec<_>>());
    for l in BufReader::new(stdout).lines().map_while(Result::ok) {
        let l = l.trim_end().to_string();
        if !l.is_empty() {
            out.line(l);
        }
    }
    let _ = child.wait();
    done.store(true, Ordering::Relaxed);
    let _ = watcher.join();
    for l in err_lines.join().unwrap_or_default() {
        if !l.trim().is_empty() {
            out.line(l);
        }
    }
    Ok(())
}

// ---- sockaddr helpers ----

#[cfg(unix)]
mod socket_addr {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

    pub struct Raw {
        pub storage: libc::sockaddr_storage,
        pub len: libc::socklen_t,
    }

    impl Raw {
        pub fn ptr(&self) -> *const libc::sockaddr {
            &self.storage as *const _ as *const libc::sockaddr
        }
    }

    impl From<SocketAddr> for Raw {
        fn from(a: SocketAddr) -> Raw {
            let mut storage: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
            let len = match a {
                SocketAddr::V4(a) => {
                    let s = unsafe { &mut *(&mut storage as *mut _ as *mut libc::sockaddr_in) };
                    s.sin_family = libc::AF_INET as _;
                    s.sin_port = a.port().to_be();
                    s.sin_addr = libc::in_addr { s_addr: u32::from_ne_bytes(a.ip().octets()) };
                    std::mem::size_of::<libc::sockaddr_in>()
                }
                SocketAddr::V6(a) => {
                    let s = unsafe { &mut *(&mut storage as *mut _ as *mut libc::sockaddr_in6) };
                    s.sin6_family = libc::AF_INET6 as _;
                    s.sin6_port = a.port().to_be();
                    s.sin6_addr = libc::in6_addr { s6_addr: a.ip().octets() };
                    s.sin6_scope_id = a.scope_id();
                    std::mem::size_of::<libc::sockaddr_in6>()
                }
            };
            Raw { storage, len: len as libc::socklen_t }
        }
    }

    /// # Safety
    /// `p` must point at a valid sockaddr.
    pub unsafe fn to_ip(p: *const libc::sockaddr) -> Option<IpAddr> {
        match (*p).sa_family as i32 {
            libc::AF_INET => {
                let s = &*(p as *const libc::sockaddr_in);
                Some(IpAddr::V4(Ipv4Addr::from(s.sin_addr.s_addr.to_ne_bytes())))
            }
            libc::AF_INET6 => {
                let s = &*(p as *const libc::sockaddr_in6);
                Some(IpAddr::V6(Ipv6Addr::from(s.sin6_addr.s6_addr)))
            }
            _ => None,
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
mod icmp {
    use super::socket_addr::{to_ip, Raw};
    use super::{ms, Out};
    use crate::Res;
    use std::net::{IpAddr, SocketAddr};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::time::{Duration, Instant};

    pub struct Sock {
        fd: OwnedFd,
        v6: bool,
        dest: Raw,
    }

    enum Got {
        /// Echo reply: sequence, TTL / hop limit if known.
        Reply(u16, Option<u8>),
        /// ICMP error about our probe: sequence, the router, whether it is
        /// "time exceeded" (else unreachable, with its code).
        Error(u16, IpAddr, bool, u8),
        Nothing,
    }

    fn setopt(fd: i32, level: i32, name: i32, val: i32) -> std::io::Result<()> {
        let r = unsafe { libc::setsockopt(fd, level, name, &val as *const i32 as *const _, 4) };
        if r < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
    }

    impl Sock {
        pub fn new(ip: IpAddr) -> std::io::Result<Sock> {
            let v6 = ip.is_ipv6();
            let (fam, proto) = if v6 { (libc::AF_INET6, libc::IPPROTO_ICMPV6) } else { (libc::AF_INET, libc::IPPROTO_ICMP) };
            let fd = unsafe { libc::socket(fam, libc::SOCK_DGRAM | libc::SOCK_CLOEXEC, proto) };
            if fd < 0 {
                return Err(std::io::Error::last_os_error());
            }
            let fd = unsafe { OwnedFd::from_raw_fd(fd) };
            let raw = fd.as_raw_fd();
            if v6 {
                setopt(raw, libc::IPPROTO_IPV6, libc::IPV6_RECVERR, 1)?;
                setopt(raw, libc::IPPROTO_IPV6, libc::IPV6_RECVHOPLIMIT, 1)?;
            } else {
                setopt(raw, libc::IPPROTO_IP, libc::IP_RECVERR, 1)?;
                setopt(raw, libc::IPPROTO_IP, libc::IP_RECVTTL, 1)?;
            }
            Ok(Sock { fd, v6, dest: Raw::from(SocketAddr::new(ip, 0)) })
        }

        fn set_ttl(&self, ttl: u8) -> std::io::Result<()> {
            let fd = self.fd.as_raw_fd();
            if self.v6 { setopt(fd, libc::IPPROTO_IPV6, libc::IPV6_UNICAST_HOPS, ttl as i32) } else { setopt(fd, libc::IPPROTO_IP, libc::IP_TTL, ttl as i32) }
        }

        fn send(&self, seq: u16) -> std::io::Result<()> {
            // Type, code, checksum (the kernel fills it), id (the kernel sets it), sequence, payload.
            let mut p = vec![if self.v6 { 128 } else { 8 }, 0, 0, 0, 0, 0];
            p.extend_from_slice(&seq.to_be_bytes());
            p.extend_from_slice(b"CrossTerm diagnostics ping......");
            let r = unsafe { libc::sendto(self.fd.as_raw_fd(), p.as_ptr() as *const _, p.len(), 0, self.dest.ptr(), self.dest.len) };
            if r < 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
        }

        /// Waits up to `wait` for something about our probes.
        fn recv(&self, wait: Duration) -> std::io::Result<Got> {
            let fd = self.fd.as_raw_fd();
            let mut pfd = libc::pollfd { fd, events: libc::POLLIN, revents: 0 };
            let r = unsafe { libc::poll(&mut pfd, 1, wait.as_millis().min(i32::MAX as u128) as i32) };
            if r < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if r == 0 {
                return Ok(Got::Nothing);
            }
            if pfd.revents & libc::POLLERR != 0 {
                return self.read(true);
            }
            self.read(false)
        }

        fn read(&self, errq: bool) -> std::io::Result<Got> {
            let mut buf = [0u8; 1500];
            let mut ctl = [0u8; 512];
            let mut from: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
            let mut iov = libc::iovec { iov_base: buf.as_mut_ptr() as *mut _, iov_len: buf.len() };
            let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
            msg.msg_name = &mut from as *mut _ as *mut _;
            msg.msg_namelen = std::mem::size_of::<libc::sockaddr_storage>() as _;
            msg.msg_iov = &mut iov;
            msg.msg_iovlen = 1;
            msg.msg_control = ctl.as_mut_ptr() as *mut _;
            msg.msg_controllen = ctl.len() as _;
            let flags = if errq { libc::MSG_ERRQUEUE } else { 0 } | libc::MSG_DONTWAIT;
            let n = unsafe { libc::recvmsg(self.fd.as_raw_fd(), &mut msg, flags) };
            if n < 0 {
                let e = std::io::Error::last_os_error();
                return if e.kind() == std::io::ErrorKind::WouldBlock { Ok(Got::Nothing) } else { Err(e) };
            }
            let data = &buf[..n as usize];
            if data.len() < 8 {
                return Ok(Got::Nothing);
            }
            let seq = u16::from_be_bytes([data[6], data[7]]);
            let mut ttl = None;
            let mut err: Option<(IpAddr, bool, u8)> = None;
            unsafe {
                let mut c = libc::CMSG_FIRSTHDR(&msg);
                while !c.is_null() {
                    let h = &*c;
                    let d = libc::CMSG_DATA(c);
                    let (lvl, ty) = (h.cmsg_level, h.cmsg_type);
                    if (lvl == libc::IPPROTO_IP && ty == libc::IP_TTL) || (lvl == libc::IPPROTO_IPV6 && ty == libc::IPV6_HOPLIMIT) {
                        ttl = Some(std::ptr::read_unaligned(d as *const i32) as u8);
                    } else if (lvl == libc::IPPROTO_IP && ty == libc::IP_RECVERR) || (lvl == libc::IPPROTO_IPV6 && ty == libc::IPV6_RECVERR) {
                        let ee: libc::sock_extended_err = std::ptr::read_unaligned(d as *const libc::sock_extended_err);
                        // SO_EE_ORIGIN_ICMP / ICMP6; the router's address follows the struct.
                        if ee.ee_origin == 2 || ee.ee_origin == 3 {
                            let off = d.add(std::mem::size_of::<libc::sock_extended_err>()) as *const libc::sockaddr;
                            if let Some(ip) = to_ip(off) {
                                let exceeded = if ee.ee_origin == 2 { ee.ee_type == 11 } else { ee.ee_type == 3 };
                                err = Some((ip, exceeded, ee.ee_code));
                            }
                        }
                    }
                    c = libc::CMSG_NXTHDR(&msg, c);
                }
            }
            if let Some((ip, exceeded, code)) = err {
                return Ok(Got::Error(seq, ip, exceeded, code));
            }
            if errq {
                return Ok(Got::Nothing);
            }
            let reply_type = if self.v6 { 129 } else { 0 };
            if data[0] != reply_type {
                return Ok(Got::Nothing);
            }
            Ok(Got::Reply(seq, ttl))
        }

        /// The first answer about probe `seq`, or None after `wait`.
        fn wait_for(&self, seq: u16, wait: Duration) -> std::io::Result<Option<Got>> {
            let end = Instant::now() + wait;
            loop {
                let left = end.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Ok(None);
                }
                match self.recv(left)? {
                    g @ Got::Reply(s, _) if s == seq => return Ok(Some(g)),
                    g @ Got::Error(s, ..) if s == seq => return Ok(Some(g)),
                    _ => {}
                }
            }
        }
    }

    fn unreachable(v6: bool, code: u8) -> &'static str {
        match (v6, code) {
            (false, 0) | (true, 0) => "network unreachable",
            (false, 1) | (true, 3) => "host unreachable",
            (false, 3) | (true, 4) => "port unreachable",
            (false, 13) | (true, 1) => "administratively prohibited",
            _ => "unreachable",
        }
    }

    pub fn ping(out: &Out, s: &Sock, host: &str, ip: IpAddr, count: u32) -> Res<()> {
        out.line(format!("PING {host} ({ip})"));
        let (mut sent, mut got) = (0u32, 0u32);
        let mut times: Vec<f64> = vec![];
        let base = (std::process::id() as u16).wrapping_mul(7);
        for i in 0..count {
            if out.stopped() {
                break;
            }
            let seq = base.wrapping_add(i as u16);
            let t = Instant::now();
            s.send(seq).map_err(|e| format!("send: {e}"))?;
            sent += 1;
            match s.wait_for(seq, Duration::from_secs(2)).map_err(|e| e.to_string())? {
                Some(Got::Reply(_, ttl)) => {
                    let d = t.elapsed();
                    got += 1;
                    times.push(d.as_secs_f64() * 1000.0);
                    let ttl = ttl.map(|t| format!(" ttl={t}")).unwrap_or_default();
                    out.line(format!("Reply from {ip}: seq={}{ttl} time={}", i + 1, ms(d)));
                }
                Some(Got::Error(_, from, exceeded, code)) => {
                    out.line(format!("From {from}: seq={} {}", i + 1, if exceeded { "time to live exceeded" } else { unreachable(s.v6, code) }));
                }
                _ => out.line(format!("seq={}: no reply in 2 s", i + 1)),
            }
            if i + 1 < count {
                let left = Duration::from_secs(1).saturating_sub(t.elapsed());
                let end = Instant::now() + left;
                while Instant::now() < end && !out.stopped() {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
        let loss = if sent == 0 { 0.0 } else { 100.0 * (sent - got) as f64 / sent as f64 };
        out.line(format!("--- {sent} sent, {got} received, {loss:.0}% loss"));
        if !times.is_empty() {
            let min = times.iter().cloned().fold(f64::MAX, f64::min);
            let max = times.iter().cloned().fold(0.0, f64::max);
            let avg = times.iter().sum::<f64>() / times.len() as f64;
            out.line(format!("--- round trip min/avg/max {min:.2}/{avg:.2}/{max:.2} ms"));
        }
        Ok(())
    }

    pub fn trace(out: &Out, s: &Sock, host: &str, ip: IpAddr, max_hops: u8) -> Res<()> {
        out.line(format!("traceroute to {host} ({ip}), {max_hops} hops max, 3 probes each"));
        let mut seq = (std::process::id() as u16).wrapping_mul(13);
        for ttl in 1..=max_hops {
            if out.stopped() {
                break;
            }
            s.set_ttl(ttl).map_err(|e| format!("TTL: {e}"))?;
            let mut hop: Option<IpAddr> = None;
            let mut cols: Vec<String> = vec![];
            let mut reached = false;
            let mut stop_note = None;
            for _ in 0..3 {
                if out.stopped() {
                    break;
                }
                seq = seq.wrapping_add(1);
                let t = Instant::now();
                s.send(seq).map_err(|e| format!("send: {e}"))?;
                match s.wait_for(seq, Duration::from_secs(2)).map_err(|e| e.to_string())? {
                    Some(Got::Reply(..)) => {
                        hop.get_or_insert(ip);
                        cols.push(ms(t.elapsed()));
                        reached = true;
                    }
                    Some(Got::Error(_, from, exceeded, code)) => {
                        hop.get_or_insert(from);
                        cols.push(ms(t.elapsed()));
                        if !exceeded {
                            stop_note = Some(unreachable(s.v6, code));
                        }
                    }
                    _ => cols.push("*".into()),
                }
            }
            let who = hop.map(|h| h.to_string()).unwrap_or_else(|| "*".into());
            let note = stop_note.map(|n| format!("  ({n})")).unwrap_or_default();
            out.line(format!("{ttl:>2}  {who:<39}  {}{note}", cols.join("  ")));
            if reached || stop_note.is_some() {
                return Ok(());
            }
        }
        if !out.stopped() {
            out.line(format!("{ip} not reached within {max_hops} hops"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn collect(kind: &str, opts: Opts) -> Vec<String> {
        let lines = Arc::new(Mutex::new(vec![]));
        let l2 = lines.clone();
        let out = Out { sink: Box::new(move |e: Ev| { if let Some(l) = e.line { l2.lock().unwrap().push(l) } }), stop: Arc::new(AtomicBool::new(false)) };
        let host = if kind == "ifaces" { String::new() } else { check_host(&opts.host).unwrap() };
        run(&out, kind, &host, &opts);
        let v = lines.lock().unwrap().clone();
        v
    }

    #[test]
    fn local_diagnostics() {
        let p = collect("ping", Opts { host: "127.0.0.1".into(), count: Some(2), ..Default::default() });
        eprintln!("{p:#?}");
        assert!(p.iter().filter(|l| l.starts_with("Reply from 127.0.0.1")).count() == 2 || p.iter().any(|l| l.contains("system ping")), "{p:?}");
        let t = collect("trace", Opts { host: "127.0.0.1".into(), max_hops: Some(3), ..Default::default() });
        eprintln!("{t:#?}");
        assert!(t.iter().any(|l| l.trim_start().starts_with("1 ") && l.trim_end().ends_with("127.0.0.1") || l.starts_with(" 1  127.0.0.1")), "{t:?}");
        let d = collect("dns", Opts { host: "localhost".into(), ..Default::default() });
        assert!(d.iter().any(|l| l.contains("127.0.0.1") || l.contains("::1")), "{d:?}");
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let o = collect("port", Opts { host: "127.0.0.1".into(), port: Some(port), ..Default::default() });
        assert!(o[0].contains("open"), "{o:?}");
        drop(l);
        let c = collect("port", Opts { host: "127.0.0.1".into(), port: Some(port), ..Default::default() });
        assert!(c[0].contains("refused"), "{c:?}");
        let i = collect("ifaces", Opts::default());
        // Windows shows ipconfig, which leaves out the loopback.
        assert!(i.iter().any(|l| l.contains("127.0.0.1/8")) || (cfg!(windows) && i.iter().any(|l| l.contains("Windows IP"))), "{i:?}");
        let n = collect("dns", Opts { host: "no-such-host.invalid".into(), ..Default::default() });
        assert!(n[0].starts_with("Error:"), "{n:?}");
        assert!(check_host("-oProxyCommand=x").is_err() && check_host("a b").is_err());
    }
}

#[cfg(test)]
mod net_tests {
    /// CT2_DIAG_TRACE=<host> cargo test --lib trace_env -- --ignored
    #[test]
    #[ignore]
    fn trace_env() {
        use super::*;
        let host = std::env::var("CT2_DIAG_TRACE").unwrap();
        let out = Out { sink: Box::new(|e: Ev| { if let Some(l) = e.line { eprintln!("{l}") } }), stop: Arc::new(AtomicBool::new(false)) };
        run(&out, "trace", &host, &Opts { host: host.clone(), max_hops: Some(4), ..Default::default() });
        run(&out, "ping", &host, &Opts { host: host.clone(), count: Some(2), ..Default::default() });
    }
}
