//! Telemetry from /proc, /sys and statvfs. One set of parsers serves both the
//! local workstation and remote Linux devices (read over the existing SSH
//! session with a single read-only `cat`-style script). Values that cannot be
//! read stay null/zero; nothing is invented.

use crate::{AppState, Res};
use serde::Serialize;
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};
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
    mem: Mem,
    disk: Disk,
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
fn disk_root() -> Disk {
    let path = std::ffi::CString::new("/").unwrap();
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(path.as_ptr(), &mut s) } != 0 {
        return Disk::default();
    }
    let f = s.f_frsize as u64;
    Disk { total: s.f_blocks as u64 * f, avail: s.f_bavail as u64 * f }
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

#[tauri::command]
pub fn ct_sys(st: State<AppState>) -> SysSnapshot {
    let model = read_trim("/proc/cpuinfo")
        .lines()
        .find(|l| l.starts_with("model name"))
        .and_then(|l| l.split_once(':'))
        .map(|(_, v)| v.trim().to_string())
        .unwrap_or_default();
    SysSnapshot {
        ts: now_ms(),
        source: "local".into(),
        hostname: hostname(),
        kernel: read_trim("/proc/sys/kernel/osrelease"),
        arch: std::env::consts::ARCH.into(),
        uptime_sec: parse_uptime(&read_trim("/proc/uptime")),
        load: parse_load(&read_trim("/proc/loadavg")),
        cpu: cpu_pct(&st, "local", parse_stat(&read_trim("/proc/stat"))),
        cpu_model: model,
        mem: parse_meminfo(&read_trim("/proc/meminfo")),
        disk: disk_root(),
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
            mem: parse_meminfo(part(1)),
            disk: parse_df(part(5)),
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
