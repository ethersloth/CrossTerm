//! SMB without Samba: the pure-Rust `smb` client, used on Android (no
//! smbclient there) and on desktops where smbclient is not installed.
//! Read-only: it lists shares and folders and copies files to the cache.

use crate::smb::{split_host, Entry, Source};
use crate::Res;
use futures_util::StreamExt;
use ::smb::{IoctlBuffer, PipeTransceiveRequest, Client, ClientConfig, ConnectionConfig, Directory, FileAccessMask, FileCreateArgs, FileFullDirectoryInformation, ReadAt, UncPath};
use std::sync::Arc;
use std::time::Duration;

/// Read size per request: every SMB2 server accepts 64 KiB.
const CHUNK: usize = 64 * 1024;
const MAX_DEPTH: usize = 24;

fn explain(e: impl std::fmt::Display, s: &Source) -> String {
    let t = e.to_string();
    let host = &s.host;
    let u = t.to_uppercase().replace(' ', "_");
    if u.contains("LOGON_FAILURE") || u.contains("WRONG_PASSWORD") {
        "The NAS refused the user name or password.".into()
    } else if u.contains("ACCESS_DENIED") {
        if s.user.is_empty() { "This share needs a user name and password.".into() } else { "Access denied by the NAS.".into() }
    } else if u.contains("BAD_NETWORK_NAME") {
        format!("{host} has no share named {}.", s.share)
    } else if u.contains("OBJECT_NAME_NOT_FOUND") || u.contains("OBJECT_PATH_NOT_FOUND") || u.contains("NO_SUCH_FILE") {
        "That folder or file is not on the share.".into()
    } else if u.contains("REFUSED") || u.contains("UNREACHABLE") || u.contains("TIMED_OUT") || u.contains("TIMEOUT") || u.contains("LOOKUP") || u.contains("RESOLVE") {
        format!("Could not reach {host} over SMB.")
    } else {
        format!("SMB: {}", t.chars().take(200).collect::<String>())
    }
}

fn user_of(s: &Source) -> String {
    match (s.user.is_empty(), s.domain.is_empty()) {
        (true, _) => "Guest".into(),
        (false, true) => s.user.clone(),
        (false, false) => format!("{}\\{}", s.domain, s.user),
    }
}

/// A connected client and the share's UNC path.
async fn connect(s: &Source, pw: Option<&str>, share: Option<&str>) -> Res<(Client, UncPath)> {
    let (host, port) = split_host(&s.host)?;
    let mut cc = ConnectionConfig::default();
    cc.port = port;
    cc.timeout = Some(Duration::from_secs(20));
    cc.auth_methods.ntlm = true;
    cc.auth_methods.kerberos = false;
    cc.allow_unsigned_guest_access = s.user.is_empty();
    let client = Client::new(ClientConfig { connection: cc, ..Default::default() });
    let unc = match share {
        Some(sh) => UncPath::new(&host).and_then(|u| u.with_share(sh)),
        None => UncPath::ipc_share(&host),
    }
    .map_err(|e| explain(e, s))?;
    client.share_connect(&unc, &user_of(s), pw.unwrap_or("").to_string()).await.map_err(|e| {
        // A failed logon comes back unsigned, which the client reports as such.
        let t = e.to_string();
        if t.contains("not signed or encrypted") && !s.user.is_empty() {
            "The NAS refused the user name or password.".to_string()
        } else {
            explain(t, s)
        }
    })?;
    Ok((client, unc))
}

fn win(p: &str) -> String {
    p.trim_matches('/').replace('/', "\\")
}

/// Disk shares, without admin ones ($). The crate's own share listing
/// speaks NDR64 only, which Samba (most NASes) refuses, so this sends the
/// classic NDR request itself: srvsvc NetrShareEnum, level 1.
pub async fn shares(s: &Source, pw: Option<&str>) -> Res<Vec<String>> {
    let (client, unc) = connect(s, pw, None).await?;
    let r = async {
        let pipe = client.open_pipe(unc.server(), "srvsvc").await.map_err(|e| explain(e, s))?;
        let call = |b: Vec<u8>| pipe.fsctl_with_options(PipeTransceiveRequest::from(IoctlBuffer::from(b)), 65536);
        let ack = call(rpc::bind()).await.map_err(|e| explain(e, s))?;
        rpc::check_bind_ack(ack.as_ref())?;
        let out = call(rpc::share_enum(unc.server())).await.map_err(|e| explain(e, s))?;
        let out: &[u8] = out.as_ref();
        let _ = pipe.close().await;
        rpc::parse_share_enum(out)
    }
    .await;
    let _ = client.close().await;
    let mut out: Vec<String> = r?.into_iter().filter(|(n, t)| *t & 0xFFFF == 0 && !n.is_empty() && !n.ends_with('$')).map(|(n, _)| n).collect();
    out.sort_by_key(|n| n.to_lowercase());
    Ok(out)
}

/// Just enough DCE/RPC (connection-oriented, NDR 2.0, little-endian) for
/// NetrShareEnum ([MS-SRVS] 3.1.4.8).
mod rpc {
    const SRVSVC: [u8; 16] = uuid([0x4b324fc8, 0x1670, 0x01d3], [0x12, 0x78, 0x5a, 0x47, 0xbf, 0x6e, 0xe1, 0x88]);
    const NDR: [u8; 16] = uuid([0x8a885d04, 0x1ceb, 0x11c9], [0x9f, 0xe8, 0x08, 0x00, 0x2b, 0x10, 0x48, 0x60]);

    const fn uuid(a: [u32; 3], b: [u8; 8]) -> [u8; 16] {
        let x = a[0].to_le_bytes();
        let y = (a[1] as u16).to_le_bytes();
        let z = (a[2] as u16).to_le_bytes();
        [x[0], x[1], x[2], x[3], y[0], y[1], z[0], z[1], b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]
    }

    fn header(ptype: u8, call_id: u32, body: &[u8]) -> Vec<u8> {
        let mut v = vec![5, 0, ptype, 0x03, 0x10, 0, 0, 0];
        v.extend_from_slice(&((16 + body.len()) as u16).to_le_bytes());
        v.extend_from_slice(&0u16.to_le_bytes());
        v.extend_from_slice(&call_id.to_le_bytes());
        v.extend_from_slice(body);
        v
    }

    pub fn bind() -> Vec<u8> {
        let mut b = vec![];
        b.extend_from_slice(&4280u16.to_le_bytes());
        b.extend_from_slice(&4280u16.to_le_bytes());
        b.extend_from_slice(&0u32.to_le_bytes());
        b.extend_from_slice(&[1, 0, 0, 0]); // one context
        b.extend_from_slice(&0u16.to_le_bytes()); // context id
        b.extend_from_slice(&[1, 0]); // one transfer syntax
        b.extend_from_slice(&SRVSVC);
        b.extend_from_slice(&3u16.to_le_bytes());
        b.extend_from_slice(&0u16.to_le_bytes());
        b.extend_from_slice(&NDR);
        b.extend_from_slice(&2u32.to_le_bytes());
        header(11, 1, &b)
    }

    fn u16_at(b: &[u8], i: usize) -> Option<u16> {
        Some(u16::from_le_bytes(b.get(i..i + 2)?.try_into().ok()?))
    }
    fn u32_at(b: &[u8], i: usize) -> Option<u32> {
        Some(u32::from_le_bytes(b.get(i..i + 4)?.try_into().ok()?))
    }

    pub fn check_bind_ack(b: &[u8]) -> Result<(), String> {
        let bad = || "SMB: the NAS refused the share-list request".to_string();
        if b.get(2) != Some(&12) {
            return Err(bad());
        }
        let sec = u16_at(b, 24).ok_or_else(bad)? as usize;
        let i = (26 + sec + 3) & !3;
        if b.get(i) == Some(&0) || u16_at(b, i + 4) != Some(0) {
            return Err(bad());
        }
        Ok(())
    }

    fn wstr(v: &mut Vec<u8>, s: &str) {
        let w: Vec<u16> = s.encode_utf16().chain(Some(0)).collect();
        for n in [w.len() as u32, 0, w.len() as u32] {
            v.extend_from_slice(&n.to_le_bytes());
        }
        for c in w {
            v.extend_from_slice(&c.to_le_bytes());
        }
        while v.len() % 4 != 0 {
            v.push(0);
        }
    }

    pub fn share_enum(server: &str) -> Vec<u8> {
        let mut stub = vec![];
        let p = |v: &mut Vec<u8>, n: u32| v.extend_from_slice(&n.to_le_bytes());
        p(&mut stub, 0x0002_0000); // ServerName (unique pointer)
        wstr(&mut stub, &format!("\\\\{server}"));
        p(&mut stub, 1); // Level
        p(&mut stub, 1); // union arm
        p(&mut stub, 0x0002_0004); // -> SHARE_INFO_1_CONTAINER
        p(&mut stub, 0); // EntriesRead
        p(&mut stub, 0); // Buffer = NULL
        p(&mut stub, 0xFFFF_FFFF); // PreferedMaximumLength
        p(&mut stub, 0x0002_0008); // ResumeHandle
        p(&mut stub, 0);
        let mut b = vec![];
        b.extend_from_slice(&(stub.len() as u32).to_le_bytes()); // alloc hint
        b.extend_from_slice(&0u16.to_le_bytes()); // context id
        b.extend_from_slice(&15u16.to_le_bytes()); // opnum NetrShareEnum
        b.extend_from_slice(&stub);
        header(0, 2, &b)
    }

    /// (name, type) pairs.
    pub fn parse_share_enum(b: &[u8]) -> Result<Vec<(String, u32)>, String> {
        let bad = || "SMB: could not read the NAS's share list; type the share name instead".to_string();
        if b.get(2) == Some(&3) {
            return Err(format!("SMB: the NAS refused the share list (fault 0x{:08x})", u32_at(b, 24).unwrap_or(0)));
        }
        if b.get(2) != Some(&2) || b.get(3).is_none_or(|f| f & 0x02 == 0) {
            return Err(bad());
        }
        let mut i = 24; // stub starts after header + alloc hint + ctx + cancel + pad
        let mut rd = |n: usize| -> Option<u32> {
            let v = u32_at(b, i)?;
            i += n;
            Some(v)
        };
        let _level = rd(4).ok_or_else(bad)?;
        let _arm = rd(4).ok_or_else(bad)?;
        let cont = rd(4).ok_or_else(bad)?;
        if cont == 0 {
            return Ok(vec![]);
        }
        let count = rd(4).ok_or_else(bad)? as usize;
        let buf = rd(4).ok_or_else(bad)?;
        if buf == 0 || count == 0 {
            return Ok(vec![]);
        }
        if count > 4096 || rd(4).ok_or_else(bad)? as usize != count {
            return Err(bad());
        }
        let mut ents = vec![];
        for _ in 0..count {
            let name = rd(4).ok_or_else(bad)?;
            let ty = rd(4).ok_or_else(bad)?;
            let remark = rd(4).ok_or_else(bad)?;
            ents.push((name, ty, remark));
        }
        let mut pos = i;
        let mut read_str = |present: u32| -> Option<String> {
            if present == 0 {
                return Some(String::new());
            }
            let _max = u32_at(b, pos)?;
            let _off = u32_at(b, pos + 4)?;
            let n = u32_at(b, pos + 8)? as usize;
            let start = pos + 12;
            let raw = b.get(start..start + n * 2)?;
            pos = (start + n * 2 + 3) & !3;
            let w: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).take_while(|&c| c != 0).collect();
            Some(String::from_utf16_lossy(&w))
        };
        let mut out = vec![];
        for (name, ty, remark) in ents {
            let n = read_str(name).ok_or_else(bad)?;
            read_str(remark).ok_or_else(bad)?;
            out.push((n, ty));
        }
        Ok(out)
    }
}

/// (name, is_dir, size) for one folder.
async fn list_dir(client: &Client, unc: &UncPath, dir: &str) -> ::smb::Result<Vec<(String, bool, u64)>> {
    let d = client.create_file(&unc.clone().with_path(&win(dir)), &FileCreateArgs::make_list_dir()).await?.unwrap_dir();
    let d = Arc::new(d);
    let mut out = vec![];
    {
        let mut st = Directory::query::<FileFullDirectoryInformation>(&d, "*").await?;
        while let Some(e) = st.next().await {
            let e = e?;
            let name = e.file_name.to_string();
            if name == "." || name == ".." {
                continue;
            }
            out.push((name, e.file_attributes.directory(), e.end_of_file));
        }
    }
    let _ = d.close().await;
    Ok(out)
}

/// Checks the folder can be listed.
pub async fn check_folder(s: &Source, pw: Option<&str>) -> Res<()> {
    let (client, unc) = connect(s, pw, Some(&s.share)).await?;
    let r = list_dir(&client, &unc, &s.folder).await.map(|_| ()).map_err(|e| explain(e, s));
    let _ = client.close().await;
    r
}

/// Every file under the folder, paths '/'-separated from the share root.
pub async fn list_files(s: &Source, pw: Option<&str>, max: usize) -> Res<Vec<Entry>> {
    let (client, unc) = connect(s, pw, Some(&s.share)).await?;
    let base = s.folder.trim_matches('/').to_string();
    let mut stack = vec![(base, 0usize)];
    let mut files = vec![];
    let mut err = None;
    while let Some((dir, depth)) = stack.pop() {
        match list_dir(&client, &unc, &dir).await {
            Ok(list) => {
                for (name, is_dir, size) in list {
                    let p = if dir.is_empty() { name } else { format!("{dir}/{name}") };
                    if is_dir {
                        if depth < MAX_DEPTH {
                            stack.push((p, depth + 1));
                        }
                    } else {
                        files.push(Entry { path: p, size });
                    }
                }
            }
            // The top folder must list; a subfolder we cannot open is skipped.
            Err(e) if depth == 0 => {
                err = Some(explain(e, s));
                break;
            }
            Err(_) => {}
        }
        if files.len() >= max * 4 {
            break;
        }
    }
    let _ = client.close().await;
    match err {
        Some(e) => Err(e),
        None => Ok(files),
    }
}

/// Copies one file from the share to `dest`.
pub async fn fetch(s: &Source, pw: Option<&str>, path: &str, dest: &std::path::Path, max: u64) -> Res<()> {
    use std::io::Write;
    let (client, unc) = connect(s, pw, Some(&s.share)).await?;
    let r = async {
        let f = client
            .create_file(&unc.clone().with_path(&win(path)), &FileCreateArgs::make_open_existing(FileAccessMask::new().with_generic_read(true)))
            .await
            .map_err(|e| explain(e, s))?
            .unwrap_file();
        let mut out = std::fs::File::create(dest).map_err(crate::err)?;
        let mut buf = vec![0u8; CHUNK];
        let mut pos = 0u64;
        let r = loop {
            let n = match f.read_at(&mut buf, pos).await {
                Ok(n) => n,
                Err(e) => break Err(explain(e, s)),
            };
            if n == 0 {
                break Ok(());
            }
            pos += n as u64;
            if pos > max {
                break Err("That song is too large.".to_string());
            }
            if let Err(e) = out.write_all(&buf[..n]) {
                break Err(crate::err(e));
            }
        };
        let _ = f.close().await;
        r
    }
    .await;
    let _ = client.close().await;
    r
}

/// Runs only against a test server named in the environment
/// (CT2_SMB_TEST=host:port/share/folder, CT2_SMB_TEST_USER, CT2_SMB_TEST_PW).
#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore]
    async fn reads_a_test_share() {
        let spec = std::env::var("CT2_SMB_TEST").expect("CT2_SMB_TEST");
        let mut it = spec.splitn(3, '/');
        let s = Source {
            host: it.next().unwrap().into(),
            share: it.next().unwrap().into(),
            folder: it.next().unwrap_or("").into(),
            user: std::env::var("CT2_SMB_TEST_USER").unwrap_or_default(),
            domain: String::new(),
        };
        let pw = std::env::var("CT2_SMB_TEST_PW").ok();
        let list = shares(&s, pw.as_deref()).await.unwrap();
        assert!(list.contains(&s.share), "{list:?}");
        check_folder(&s, pw.as_deref()).await.unwrap();
        let files = list_files(&s, pw.as_deref(), 100).await.unwrap();
        let names: Vec<_> = files.iter().map(|e| (e.path.as_str(), e.size)).collect();
        eprintln!("{names:?}");
        let big = files.iter().max_by_key(|e| e.size).unwrap();
        let dest = std::env::temp_dir().join(format!("ct2-smb-{}", std::process::id()));
        fetch(&s, pw.as_deref(), &big.path, &dest, 1 << 30).await.unwrap();
        assert_eq!(std::fs::metadata(&dest).unwrap().len(), big.size);
        std::fs::remove_file(&dest).unwrap();
        // Wrong password and missing share give plain messages.
        let e = shares(&s, Some("wrong")).await.unwrap_err();
        assert!(e.contains("refused"), "{e}");
        let mut bad = s.clone();
        bad.share = "nosuch".into();
        let e = check_folder(&bad, pw.as_deref()).await.unwrap_err();
        assert!(e.contains("no share"), "{e}");
        bad.host = "127.0.0.1:9".into();
        let e = check_folder(&bad, pw.as_deref()).await.unwrap_err();
        assert!(e.contains("Could not reach"), "{e}");
    }
}
