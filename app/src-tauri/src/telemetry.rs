//! Telemetry from /proc, /sys and statvfs. One set of parsers serves both the
//! local workstation and remote Linux devices (read over the existing SSH
//! session with a single read-only `cat`-style script). Values that cannot be
//! read stay null/zero; nothing is invented. Local values on Windows come from
//! the sysinfo crate.

// The /proc readers for this machine have no use on Windows.
#![cfg_attr(windows, allow(dead_code))]

use crate::{AppState, Res};
use serde::Serialize;
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};
#[cfg(not(windows))]
use tauri::State;

#[derive(Serialize)]
pub struct Cpu {
    total: f32,
    cores: Vec<f32>,
}
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Mem {
    total: u64,
    available: u64,
    swap_total: u64,
    swap_free: u64,
}
#[derive(Serialize, Default)]
pub struct Disk {
    total: u64,
    avail: u64,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetIface {
    name: String,
    rx_bytes: u64,
    tx_bytes: u64,
    state: String,
    addrs: Vec<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SysSnapshot {
    ts: f64,
    source: String,
    hostname: String,
    kernel: String,
    arch: String,
    uptime_sec: u64,
    load: [f64; 3],
    cpu: Option<Cpu>,
    cpu_model: String,
    /// Logical CPUs, known even where usage is not (Android blocks /proc/stat).
    threads: u32,
    mem: Mem,
    disk: Disk,
    /// What `disk` measures: "/" or, on Android, the app's storage.
    disk_label: String,
    net: Vec<NetIface>,
    temp_c: Option<f32>,
}

pub fn read_trim(p: &str) -> String {
    std::fs::read_to_string(p).map(|s| s.trim().to_string()).unwrap_or_default()
}

pub fn hostname() -> String {
    let h = read_trim("/proc/sys/kernel/hostname");
    if h.is_empty() {
        std::env::var("HOSTNAME").or_else(|_| std::env::var("COMPUTERNAME")).unwrap_or_default()
    } else {
        h
    }
}

// ---------- parsers (pure, shared) ----------

pub fn parse_stat(text: &str) -> Vec<(u64, u64)> {
    text.lines()
        .filter(|l| l.starts_with("cpu"))
        .map(|l| {
            let v: Vec<u64> = l.split_whitespace().skip(1).filter_map(|x| x.parse().ok()).collect();
            let idle = v.get(3).copied().unwrap_or(0) + v.get(4).copied().unwrap_or(0);
            (idle, v.iter().sum())
        })
        .collect()
}

pub fn parse_meminfo(text: &str) -> Mem {
    let mut m = HashMap::new();
    for l in text.lines() {
        let mut it = l.split_whitespace();
        if let (Some(k), Some(v)) = (it.next(), it.next()) {
            m.insert(k.trim_end_matches(':').to_string(), v.parse::<u64>().unwrap_or(0) * 1024);
        }
    }
    let g = |k: &str| m.get(k).copied().unwrap_or(0);
    // Old kernels (< 3.14, common on embedded) lack MemAvailable.
    let available = if m.contains_key("MemAvailable") { g("MemAvailable") } else { g("MemFree") + g("Buffers") + g("Cached") };
    Mem { total: g("MemTotal"), available, swap_total: g("SwapTotal"), swap_free: g("SwapFree") }
}

fn parse_load(text: &str) -> [f64; 3] {
    let v: Vec<f64> = text.split_whitespace().take(3).filter_map(|x| x.parse().ok()).collect();
    [v.first().copied().unwrap_or(0.0), v.get(1).copied().unwrap_or(0.0), v.get(2).copied().unwrap_or(0.0)]
}

fn parse_uptime(text: &str) -> u64 {
    text.split_whitespace().next().and_then(|x| x.parse::<f64>().ok()).unwrap_or(0.0) as u64
}

fn parse_netdev(text: &str, states: &HashMap<String, String>, addrs: &HashMap<String, Vec<String>>) -> Vec<NetIface> {
    text.lines()
        .filter_map(|l| {
            let (name, rest) = l.split_once(':')?;
            let v: Vec<u64> = rest.split_whitespace().filter_map(|x| x.parse().ok()).collect();
            let name = name.trim().to_string();
            if name.contains(' ') || v.len() < 9 {
                return None;
            }
            Some(NetIface {
                rx_bytes: v[0],
                tx_bytes: v[8],
                state: states.get(&name).cloned().unwrap_or_else(|| "unknown".into()),
                addrs: addrs.get(&name).cloned().unwrap_or_default(),
                name,
            })
        })
        .collect()
}

/// `ip -o -4 addr` lines: "2: eth0    inet 192.168.1.5/24 brd ..."
fn parse_ip_addr(text: &str) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for l in text.lines() {
        let f: Vec<&str> = l.split_whitespace().collect();
        if f.len() >= 4 && f[2] == "inet" {
            out.entry(f[1].trim_end_matches(':').to_string()).or_default().push(f[3].to_string());
        }
    }
    out
}

/// `df -kP /` second line: fs blocks used avail ...
fn parse_df(text: &str) -> Disk {
    text.lines()
        .nth(1)
        .map(|l| {
            let f: Vec<u64> = l.split_whitespace().skip(1).take(3).filter_map(|x| x.parse().ok()).collect();
            Disk { total: f.first().copied().unwrap_or(0) * 1024, avail: f.get(2).copied().unwrap_or(0) * 1024 }
        })
        .unwrap_or_default()
}

/// Lines of "<zone type> <millidegrees>"; prefer the package sensor.
fn pick_temp(zones: &[(String, f32)]) -> Option<f32> {
    ["x86_pkg_temp", "cpu", "soc"]
        .iter()
        .find_map(|want| zones.iter().find(|(k, _)| k.to_lowercase().contains(want)).map(|(_, t)| *t / 1000.0))
}

fn cpu_pct(st: &AppState, key: &str, now: Vec<(u64, u64)>) -> Option<Cpu> {
    let mut prev = st.cpu_prev.lock().unwrap();
    let pct = prev.get(key).filter(|p| p.len() == now.len()).map(|p| {
        now.iter()
            .zip(p.iter())
            .map(|((idle, total), (pidle, ptotal))| {
                let dt = total.saturating_sub(*ptotal);
                if dt == 0 {
                    0.0
                } else {
                    (1.0 - idle.saturating_sub(*pidle) as f32 / dt as f32).clamp(0.0, 1.0) * 100.0
                }
            })
            .collect::<Vec<f32>>()
    });
    prev.insert(key.to_string(), now);
    pct.filter(|v| !v.is_empty()).map(|v| Cpu { total: v[0], cores: v[1..].to_vec() })
}

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs_f64() * 1000.0
}

// ---------- local ----------

#[cfg(unix)]
#[cfg_attr(target_os = "android", allow(dead_code))]
fn disk_root() -> Disk {
    disk_of(std::path::Path::new("/"))
}
#[cfg(not(unix))]
fn disk_root() -> Disk {
    Disk::default()
}

#[cfg(unix)]
fn local_ipv4() -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut ifap) } != 0 {
        return out;
    }
    let mut cur = ifap;
    while !cur.is_null() {
        let ifa = unsafe { &*cur };
        if !ifa.ifa_addr.is_null() && unsafe { (*ifa.ifa_addr).sa_family } as i32 == libc::AF_INET {
            let name = unsafe { std::ffi::CStr::from_ptr(ifa.ifa_name) }.to_string_lossy().into_owned();
            let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
            let ip = std::net::Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
            let prefix = if ifa.ifa_netmask.is_null() {
                32
            } else {
                let m = unsafe { &*(ifa.ifa_netmask as *const libc::sockaddr_in) };
                u32::from_be(m.sin_addr.s_addr).count_ones()
            };
            out.entry(name).or_default().push(format!("{ip}/{prefix}"));
        }
        cur = ifa.ifa_next;
    }
    unsafe { libc::freeifaddrs(ifap) };
    out
}
#[cfg(not(unix))]
fn local_ipv4() -> HashMap<String, Vec<String>> {
    HashMap::new()
}

fn local_states() -> HashMap<String, String> {
    std::fs::read_dir("/sys/class/net")
        .map(|rd| {
            rd.flatten()
                .map(|e| {
                    let n = e.file_name().to_string_lossy().into_owned();
                    let s = read_trim(&format!("/sys/class/net/{n}/operstate"));
                    (n, s)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn local_temps() -> Vec<(String, f32)> {
    std::fs::read_dir("/sys/class/thermal")
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with("thermal_zone"))
                .filter_map(|e| {
                    let p = e.path();
                    let t: f32 = std::fs::read_to_string(p.join("temp")).ok()?.trim().parse().ok()?;
                    Some((std::fs::read_to_string(p.join("type")).unwrap_or_default().trim().to_string(), t))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// What uname(2) says: (nodename, release). Works where /proc/sys is blocked.
#[cfg(unix)]
fn uname() -> (String, String) {
    let mut u: libc::utsname = unsafe { std::mem::zeroed() };
    if unsafe { libc::uname(&mut u) } != 0 {
        return (String::new(), String::new());
    }
    let s = |f: &[libc::c_char]| unsafe { std::ffi::CStr::from_ptr(f.as_ptr()) }.to_string_lossy().into_owned();
    (s(&u.nodename), s(&u.release))
}
#[cfg(not(unix))]
fn uname() -> (String, String) {
    (String::new(), String::new())
}

/// Uptime and load from sysinfo(2), for when /proc/uptime and /proc/loadavg
/// are not readable (Android apps).
#[cfg(any(target_os = "linux", target_os = "android"))]
fn sysinfo() -> Option<(u64, [f64; 3])> {
    let mut i: libc::sysinfo = unsafe { std::mem::zeroed() };
    if unsafe { libc::sysinfo(&mut i) } != 0 {
        return None;
    }
    let l = |v: libc::c_ulong| v as f64 / 65536.0;
    Some((i.uptime as u64, [l(i.loads[0]), l(i.loads[1]), l(i.loads[2])]))
}
#[cfg(not(any(target_os = "linux", target_os = "android")))]
fn sysinfo() -> Option<(u64, [f64; 3])> {
    None
}

/// The device's name as people know it: on Android the model (e.g. SM-T738U),
/// since the kernel hostname there is just "localhost".
fn device_name() -> String {
    #[cfg(target_os = "android")]
    {
        static NAME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
        return NAME
            .get_or_init(|| {
                let prop = |k: &str| {
                    std::process::Command::new("/system/bin/getprop").arg(k).output().ok().map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).unwrap_or_default()
                };
                let model = prop("ro.product.model");
                if model.is_empty() { uname().0 } else { model }
            })
            .clone();
    }
    #[allow(unreachable_code)]
    {
        let h = hostname();
        if h.is_empty() { uname().0 } else { h }
    }
}

#[cfg(unix)]
fn disk_of(path: &std::path::Path) -> Disk {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return Disk::default() };
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return Disk::default();
    }
    let f = s.f_frsize as u64;
    Disk { total: s.f_blocks as u64 * f, avail: s.f_bavail as u64 * f }
}

/// Root filesystem, or on Android the storage the app and user files live on
/// (Android's / is the read-only system image and always shows full).
fn local_disk() -> (Disk, String) {
    #[cfg(target_os = "android")]
    if let Some(h) = crate::home_dir() {
        return (disk_of(&h), "Storage".into());
    }
    (disk_root(), "/".into())
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::sync::Mutex;
    use sysinfo::{Disks, InterfaceOperationalState, Networks, System};

    struct Readers {
        sys: Option<System>,
        /// CPU use is measured between two readings.
        measured: bool,
        disks: Option<Disks>,
        nets: Option<Networks>,
    }
    static READERS: Mutex<Option<Readers>> = Mutex::new(None);

    pub fn snapshot() -> SysSnapshot {
        let mut g = READERS.lock().unwrap();
        let r = g.get_or_insert_with(|| Readers {
            sys: System::new().ok(),
            measured: false,
            disks: Disks::new_with_refreshed_list().ok(),
            nets: Networks::new_with_refreshed_list().ok(),
        });
        if let Some(s) = &mut r.sys {
            s.refresh_cpu_usage();
            s.refresh_memory();
        }
        if let Some(d) = &mut r.disks {
            d.refresh(true);
        }
        if let Some(n) = &mut r.nets {
            n.refresh(true);
        }
        let sys = r.sys.as_ref();
        let cpu = sys.filter(|_| r.measured).map(|s| Cpu { total: s.global_cpu_usage(), cores: s.cpus().iter().map(|c| c.usage()).collect() });
        r.measured = true;
        // The drive Windows is on, as "/" elsewhere.
        let drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
        let root = std::path::PathBuf::from(format!("{drive}\\"));
        let disk = r.disks.iter().flat_map(|d| d.iter()).find(|d| d.mount_point() == root).map(|d| Disk { total: d.total_space(), avail: d.available_space() }).unwrap_or_default();
        let mut net: Vec<NetIface> = r
            .nets
            .iter()
            .flat_map(|n| n.iter())
            .map(|(name, n)| {
                let mut ips: Vec<_> = n.ip_networks().iter().filter(|i| !i.addr.is_loopback()).collect();
                ips.sort_by_key(|i| i.addr.is_ipv6());
                NetIface {
                    name: name.to_string_lossy().into_owned(),
                    rx_bytes: n.total_received(),
                    tx_bytes: n.total_transmitted(),
                    state: if n.operational_state() == InterfaceOperationalState::Up { "up" } else { "down" }.into(),
                    addrs: ips.iter().map(|i| format!("{}/{}", i.addr, i.prefix)).collect(),
                }
            })
            // Windows lists filter drivers and idle virtual adapters too.
            .filter(|n| !n.addrs.is_empty())
            .collect();
        net.sort_by(|a, b| a.name.cmp(&b.name));
        SysSnapshot {
            ts: now_ms(),
            source: "local".into(),
            hostname: hostname(),
            kernel: System::long_os_version().unwrap_or_else(|_| "Windows".into()),
            arch: std::env::consts::ARCH.into(),
            uptime_sec: System::uptime().unwrap_or(0),
            load: [0.0; 3],
            cpu,
            cpu_model: sys.and_then(|s| s.cpus().first()).map(|c| c.brand().trim().to_string()).unwrap_or_default(),
            threads: std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(0),
            mem: sys.map(|s| Mem { total: s.total_memory(), available: s.available_memory(), swap_total: s.total_swap(), swap_free: s.free_swap() }).unwrap_or_default(),
            disk,
            disk_label: drive,
            net,
            temp_c: None,
        }
    }

    #[test]
    fn local_values_are_read() {
        snapshot();
        std::thread::sleep(std::time::Duration::from_millis(400));
        let s = snapshot();
        println!("{}", serde_json::to_string(&s).unwrap());
        assert!(s.cpu.is_some_and(|c| !c.cores.is_empty() && (0.0..=100.0).contains(&c.total)));
        assert!(s.mem.total > s.mem.available && s.mem.available > 0);
        assert!(s.disk.total > s.disk.avail && s.disk.avail > 0);
        assert!(s.uptime_sec > 0 && !s.hostname.is_empty() && s.kernel.contains("Windows"));
    }
}

#[cfg(windows)]
#[tauri::command]
pub fn ct_sys() -> SysSnapshot {
    win::snapshot()
}

#[cfg(not(windows))]
#[tauri::command]
pub fn ct_sys(st: State<AppState>) -> SysSnapshot {
    let cpuinfo = read_trim("/proc/cpuinfo");
    let model = cpuinfo
        .lines()
        .find(|l| l.starts_with("model name") || l.starts_with("Hardware"))
        .and_then(|l| l.split_once(':'))
        .map(|(_, v)| v.trim().to_string())
        .unwrap_or_default();
    let (uptime_txt, load_txt) = (read_trim("/proc/uptime"), read_trim("/proc/loadavg"));
    let si = if uptime_txt.is_empty() || load_txt.is_empty() { sysinfo() } else { None };
    let mut kernel = read_trim("/proc/sys/kernel/osrelease");
    if kernel.is_empty() {
        kernel = uname().1;
    }
    let (disk, disk_label) = local_disk();
    SysSnapshot {
        ts: now_ms(),
        source: "local".into(),
        hostname: device_name(),
        kernel,
        arch: std::env::consts::ARCH.into(),
        uptime_sec: if uptime_txt.is_empty() { si.map(|s| s.0).unwrap_or(0) } else { parse_uptime(&uptime_txt) },
        load: if load_txt.is_empty() { si.map(|s| s.1).unwrap_or([0.0; 3]) } else { parse_load(&load_txt) },
        cpu: cpu_pct(&st, "local", parse_stat(&read_trim("/proc/stat"))),
        cpu_model: model,
        threads: std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(0),
        mem: parse_meminfo(&read_trim("/proc/meminfo")),
        disk,
        disk_label,
        net: parse_netdev(&read_trim("/proc/net/dev"), &local_states(), &local_ipv4()),
        temp_c: pick_temp(&local_temps()),
    }
}

// ---------- remote ----------

const SEP: &str = "@@CT2@@";

/// Read-only collection script: cat/df/uname/ip only; every part may fail
/// independently (BusyBox, missing tools) without aborting the rest.
fn remote_script() -> String {
    [
        "cat /proc/stat",
        "cat /proc/meminfo",
        "cat /proc/loadavg",
        "cat /proc/uptime",
        "cat /proc/net/dev",
        "df -kP / 2>/dev/null",
        "uname -n; uname -r; uname -m",
        "for i in /sys/class/net/*; do printf '%s %s\\n' \"${i##*/}\" \"$(cat \"$i/operstate\" 2>/dev/null)\"; done",
        "ip -o -4 addr 2>/dev/null",
        "for z in /sys/class/thermal/thermal_zone*; do printf '%s %s\\n' \"$(cat \"$z/type\" 2>/dev/null)\" \"$(cat \"$z/temp\" 2>/dev/null)\"; done",
        "grep -m1 -iE '^(model name|Hardware|cpu model)' /proc/cpuinfo 2>/dev/null",
    ]
    .iter()
    .map(|c| format!("{c} 2>/dev/null"))
    .collect::<Vec<_>>()
    .join(&format!("; echo {SEP}; "))
}

#[tauri::command]
pub async fn ct_remote_sys(app: tauri::AppHandle, target: String) -> Res<SysSnapshot> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        let st = app.state::<AppState>();
        let (code, out, e) = crate::files::remote_exec(&st, &target, &remote_script(), None, 15)?;
        if code != 0 && out.is_empty() {
            return Err(format!("telemetry failed: {}", e.trim()));
        }
        let text = String::from_utf8_lossy(&out);
        let parts: Vec<&str> = text.split(SEP).map(|s| s.trim_matches('\n')).collect();
        let part = |i: usize| parts.get(i).copied().unwrap_or("");
        let mut uname = part(6).lines();
        let (host, kernel, arch) = (uname.next().unwrap_or(""), uname.next().unwrap_or(""), uname.next().unwrap_or(""));
        let states: HashMap<String, String> = part(7)
            .lines()
            .filter_map(|l| l.split_once(' ').map(|(a, b)| (a.to_string(), b.trim().to_string())))
            .collect();
        let temps: Vec<(String, f32)> = part(9)
            .lines()
            .filter_map(|l| l.rsplit_once(' ').and_then(|(a, b)| b.trim().parse().ok().map(|t| (a.to_string(), t))))
            .collect();
        let model = part(10).split_once(':').map(|(_, v)| v.trim().to_string()).unwrap_or_default();
        Ok(SysSnapshot {
            ts: now_ms(),
            source: "remote".into(),
            hostname: host.into(),
            kernel: kernel.into(),
            arch: arch.into(),
            uptime_sec: parse_uptime(part(3)),
            load: parse_load(part(2)),
            cpu: cpu_pct(&st, &format!("remote:{target}"), parse_stat(part(0))),
            cpu_model: model,
            threads: parse_stat(part(0)).len().saturating_sub(1) as u32,
            mem: parse_meminfo(part(1)),
            disk: parse_df(part(5)),
            disk_label: "/".into(),
            net: parse_netdev(part(4), &states, &parse_ip_addr(part(8))),
            temp_c: pick_temp(&temps),
        })
    })
    .await
    .map_err(crate::err)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busybox_style_inputs_parse() {
        let mem = parse_meminfo("MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 150 kB\n");
        assert_eq!(mem.available, 300 * 1024);
        let d = parse_df("Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/root 1000 400 600 40% /\n");
        assert_eq!((d.total, d.avail), (1000 * 1024, 600 * 1024));
        let a = parse_ip_addr("2: eth0    inet 192.168.1.5/24 brd 192.168.1.255 scope global eth0");
        assert_eq!(a["eth0"], vec!["192.168.1.5/24"]);
        let n = parse_netdev(
            "Inter-|   Receive\n face |bytes\n  eth0: 100 1 0 0 0 0 0 0 200 2 0 0 0 0 0 0\n",
            &HashMap::new(),
            &HashMap::new(),
        );
        assert_eq!((n[0].rx_bytes, n[0].tx_bytes), (100, 200));
        assert_eq!(pick_temp(&[("acpitz".into(), 10000.0), ("x86_pkg_temp".into(), 55000.0)]), Some(55.0));
    }
}
