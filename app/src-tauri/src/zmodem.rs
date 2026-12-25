//! ZModem without lrzsz, for Windows, where no `rz`/`sz` exists. The app runs
//! itself as the helper (`crossterm2 --ct-zmodem rz|sz ...`), so sessions
//! drive it over stdin/stdout exactly like the real programs.
//!
//! Receives and sends whole files in binary; no resume, compression or
//! remote commands (ZCOMMAND is refused).

use std::fs::File;
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const ZDLE: u8 = 0x18;
const ZRQINIT: u8 = 0;
const ZRINIT: u8 = 1;
const ZSINIT: u8 = 2;
const ZACK: u8 = 3;
const ZFILE: u8 = 4;
const ZSKIP: u8 = 5;
const ZNAK: u8 = 6;
const ZABORT: u8 = 7;
const ZFIN: u8 = 8;
const ZRPOS: u8 = 9;
const ZDATA: u8 = 10;
const ZEOF: u8 = 11;
const ZFERR: u8 = 12;
const ZCRC: u8 = 13;
const ZCHALLENGE: u8 = 14;
const ZCAN: u8 = 16;
const ZFREECNT: u8 = 17;
const ZCOMMAND: u8 = 18;
// How a data subpacket ends.
const ZCRCE: u8 = b'h'; // last of the frame, a header follows
const ZCRCG: u8 = b'i'; // more follows
const ZCRCQ: u8 = b'j'; // more follows, please ZACK
const ZCRCW: u8 = b'k'; // last of the frame, wait for ZACK

const BLOCK: usize = 1024;
/// Longest subpacket accepted (lrzsz sends up to 8 KiB).
const MAX_BLOCK: usize = 32 * 1024;
const TRIES: u32 = 6;
const WAIT: Duration = Duration::from_secs(8);

#[derive(Debug, PartialEq)]
pub enum Fail {
    Timeout,
    /// Damaged header or data: ask again.
    Garbled,
    /// The other side cancelled or the connection ended.
    Gone(String),
}
type R<T> = Result<T, Fail>;

fn gone(e: impl std::fmt::Display) -> Fail {
    Fail::Gone(e.to_string())
}

fn crc16(mut crc: u16, data: &[u8]) -> u16 {
    for b in data {
        crc ^= (*b as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 { (crc << 1) ^ 0x1021 } else { crc << 1 };
        }
    }
    crc
}

const CRC32: [u32; 256] = {
    let mut t = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 { (c >> 1) ^ 0xEDB8_8320 } else { c >> 1 };
            k += 1;
        }
        t[i] = c;
        i += 1;
    }
    t
};

/// Running CRC-32: start with !0, invert at the end.
fn crc32(crc: u32, data: &[u8]) -> u32 {
    data.iter().fold(crc, |c, b| (c >> 8) ^ CRC32[((c ^ *b as u32) & 0xff) as usize])
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Header {
    kind: u8,
    p: [u8; 4],
    crc32: bool,
}
impl Header {
    fn pos(&self) -> u32 {
        u32::from_le_bytes(self.p)
    }
}

pub struct Link<W: Write> {
    rx: Receiver<Vec<u8>>,
    buf: Vec<u8>,
    at: usize,
    out: W,
    /// Escape every control character (the receiver asked for it).
    escape_all: bool,
    /// Consecutive CAN bytes seen: five mean "cancelled".
    cans: u8,
}

impl<W: Write> Link<W> {
    pub fn new(rx: Receiver<Vec<u8>>, out: W) -> Self {
        Link { rx, buf: vec![], at: 0, out, escape_all: false, cans: 0 }
    }

    #[cfg(test)]
    pub fn into_parts(self) -> (Receiver<Vec<u8>>, W) {
        (self.rx, self.out)
    }

    fn byte(&mut self, until: Instant) -> R<u8> {
        while self.at >= self.buf.len() {
            let left = until.saturating_duration_since(Instant::now());
            match self.rx.recv_timeout(left) {
                Ok(b) => (self.buf, self.at) = (b, 0),
                Err(RecvTimeoutError::Timeout) => return Err(Fail::Timeout),
                Err(RecvTimeoutError::Disconnected) => return Err(gone("the connection ended")),
            }
        }
        let b = self.buf[self.at];
        self.at += 1;
        if b == ZDLE {
            self.cans += 1;
            if self.cans >= 5 {
                return Err(gone("cancelled by the remote side"));
            }
        } else {
            self.cans = 0;
        }
        Ok(b)
    }

    /// Has the other side sent something we have not read?
    fn pending(&mut self) -> bool {
        if self.at < self.buf.len() {
            return true;
        }
        match self.rx.try_recv() {
            Ok(b) => {
                (self.buf, self.at) = (b, 0);
                !self.buf.is_empty()
            }
            Err(_) => false,
        }
    }

    /// The next byte that is not flow control.
    fn plain(&mut self, until: Instant) -> R<u8> {
        loop {
            let b = self.byte(until)?;
            if !matches!(b, 0x11 | 0x13 | 0x91 | 0x93) {
                return Ok(b);
            }
        }
    }

    /// One unescaped byte, or Err(frame end) at the end of a subpacket.
    fn unescaped(&mut self, until: Instant) -> R<Result<u8, u8>> {
        let b = self.plain(until)?;
        if b != ZDLE {
            return Ok(Ok(b));
        }
        loop {
            let c = self.plain(until)?;
            return match c {
                ZDLE => continue, // part of a cancel sequence; byte() counts
                ZCRCE | ZCRCG | ZCRCQ | ZCRCW => Ok(Err(c)),
                b'l' => Ok(Ok(0x7f)),
                b'm' => Ok(Ok(0xff)),
                c if c & 0x60 == 0x40 => Ok(Ok(c ^ 0x40)),
                _ => Err(Fail::Garbled),
            };
        }
    }

    fn data_byte(&mut self, until: Instant) -> R<u8> {
        self.unescaped(until)?.map_err(|_| Fail::Garbled)
    }

    /// Wait for a header, skipping anything in front of it.
    fn header(&mut self, wait: Duration) -> R<Header> {
        let until = Instant::now() + wait;
        loop {
            if self.byte(until)? != b'*' {
                continue;
            }
            let mut b = self.byte(until)?;
            while b == b'*' {
                b = self.byte(until)?;
            }
            if b != ZDLE {
                continue;
            }
            match self.byte(until)? {
                b'B' => {
                    let mut raw = [0u8; 7];
                    for r in raw.iter_mut() {
                        let mut v = 0;
                        for _ in 0..2 {
                            let d = (self.plain(until)? & 0x7f) as char;
                            v = v << 4 | d.to_digit(16).ok_or(Fail::Garbled)? as u8;
                        }
                        *r = v;
                    }
                    if crc16(0, &raw) != 0 {
                        return Err(Fail::Garbled);
                    }
                    return Ok(Header { kind: raw[0], p: raw[1..5].try_into().unwrap(), crc32: false });
                }
                k @ (b'A' | b'C') => {
                    let long = k == b'C';
                    let mut raw = [0u8; 9];
                    let n = if long { 9 } else { 7 };
                    for r in raw[..n].iter_mut() {
                        *r = self.data_byte(until)?;
                    }
                    let ok = if long { !crc32(!0, &raw[..5]) == u32::from_le_bytes(raw[5..9].try_into().unwrap()) } else { crc16(0, &raw[..7]) == 0 };
                    if !ok {
                        return Err(Fail::Garbled);
                    }
                    return Ok(Header { kind: raw[0], p: raw[1..5].try_into().unwrap(), crc32: long });
                }
                _ => continue,
            }
        }
    }

    /// One data subpacket: its bytes and how it ended.
    fn subpacket(&mut self, long: bool) -> R<(Vec<u8>, u8)> {
        let until = Instant::now() + WAIT;
        let mut data = Vec::with_capacity(BLOCK);
        let end = loop {
            match self.unescaped(until)? {
                Ok(b) if data.len() < MAX_BLOCK => data.push(b),
                Ok(_) => return Err(Fail::Garbled),
                Err(end) => break end,
            }
        };
        let ok = if long {
            let mut c = [0u8; 4];
            for b in c.iter_mut() {
                *b = self.data_byte(until)?;
            }
            !crc32(crc32(!0, &data), &[end]) == u32::from_le_bytes(c)
        } else {
            let c = [self.data_byte(until)?, self.data_byte(until)?];
            crc16(crc16(0, &data), &[end]) == u16::from_be_bytes(c)
        };
        if ok { Ok((data, end)) } else { Err(Fail::Garbled) }
    }

    fn send(&mut self, bytes: &[u8]) -> R<()> {
        self.out.write_all(bytes).map_err(gone)
    }
    fn flush(&mut self) -> R<()> {
        self.out.flush().map_err(gone)
    }

    fn hex(&mut self, kind: u8, p: [u8; 4]) -> R<()> {
        let mut raw = vec![kind, p[0], p[1], p[2], p[3]];
        raw.extend(crc16(0, &raw).to_be_bytes());
        let mut s = b"**\x18B".to_vec();
        for b in raw {
            s.extend(format!("{b:02x}").bytes());
        }
        s.extend(b"\r\x8a");
        if kind != ZFIN && kind != ZACK {
            s.push(0x11);
        }
        self.send(&s)?;
        self.flush()
    }
    fn hex_pos(&mut self, kind: u8, pos: u32) -> R<()> {
        self.hex(kind, pos.to_le_bytes())
    }

    fn escape(&self, b: u8, to: &mut Vec<u8>) {
        let ctl = matches!(b & 0x7f, 0x0d | 0x10 | 0x11 | 0x13) || b == ZDLE || (self.escape_all && b & 0x60 == 0);
        if ctl {
            to.extend([ZDLE, b ^ 0x40]);
        } else {
            to.push(b);
        }
    }

    fn bin(&mut self, kind: u8, p: [u8; 4], long: bool) -> R<()> {
        let mut raw = vec![kind, p[0], p[1], p[2], p[3]];
        if long {
            raw.extend((!crc32(!0, &raw)).to_le_bytes());
        } else {
            raw.extend(crc16(0, &raw).to_be_bytes());
        }
        let mut s = vec![b'*', ZDLE, if long { b'C' } else { b'A' }];
        raw.iter().for_each(|b| self.escape(*b, &mut s));
        self.send(&s)
    }

    fn data(&mut self, data: &[u8], end: u8, long: bool) -> R<()> {
        let mut s = Vec::with_capacity(data.len() + data.len() / 8 + 16);
        data.iter().for_each(|b| self.escape(*b, &mut s));
        s.extend([ZDLE, end]);
        if long {
            (!crc32(crc32(!0, data), &[end])).to_le_bytes().iter().for_each(|b| self.escape(*b, &mut s));
        } else {
            crc16(crc16(0, data), &[end]).to_be_bytes().iter().for_each(|b| self.escape(*b, &mut s));
        }
        if end == ZCRCW {
            s.push(0x11);
        }
        self.send(&s)?;
        if end == ZCRCG { Ok(()) } else { self.flush() }
    }

    fn cancel(&mut self) {
        let _ = self.send(&[[0x18; 8], [0x08; 8]].concat());
        let _ = self.flush();
    }
}

/// The name a received file gets: no folders, nothing Windows cannot store,
/// and never an existing file (like `rz -E`).
fn local_name(dir: &Path, sent: &str) -> PathBuf {
    let base = sent.rsplit(['/', '\\']).next().unwrap_or("");
    let mut name: String = base.chars().map(|c| if c.is_control() || "<>:\"|?*".contains(c) { '_' } else { c }).collect();
    name = name.trim_end_matches(['.', ' ']).to_string();
    let stem = name.split('.').next().unwrap_or("").trim_end().to_uppercase();
    let numbered = |p: &str| stem.strip_prefix(p).is_some_and(|d| d.chars().count() == 1 && "0123456789¹²³".contains(d));
    if name.is_empty() || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$") || numbered("COM") || numbered("LPT") {
        name = format!("_{name}");
    }
    let mut p = dir.join(&name);
    let mut n = 0;
    while p.exists() {
        p = dir.join(format!("{name}.{n}"));
        n += 1;
    }
    p
}

struct Incoming {
    file: BufWriter<File>,
    path: PathBuf,
    pos: u32,
    mtime: Option<SystemTime>,
}

/// Receive files into `dir` until the sender finishes.
pub fn receive<W: Write>(l: &mut Link<W>, dir: &Path) -> Result<Vec<PathBuf>, String> {
    let mut done = vec![];
    let mut cur: Option<Incoming> = None;
    let r = receive_loop(l, dir, &mut done, &mut cur);
    match r {
        Ok(()) => Ok(done),
        Err(e) => {
            // A partial file would look like a finished one.
            if let Some(c) = cur.take() {
                drop(c.file);
                let _ = std::fs::remove_file(&c.path);
            }
            l.cancel();
            Err(match e {
                Fail::Gone(m) => m,
                Fail::Timeout => "the remote side stopped answering".into(),
                Fail::Garbled => "too many transmission errors".into(),
            })
        }
    }
}

fn receive_loop<W: Write>(l: &mut Link<W>, dir: &Path, done: &mut Vec<PathBuf>, cur: &mut Option<Incoming>) -> R<()> {
    // Full duplex, overlapped I/O, CRC-32; no buffer limit.
    const CAPS: [u8; 4] = [0, 0, 0, 0x23];
    let mut bad = 0;
    let mut wait = Duration::from_secs(3);
    loop {
        let h = match l.header(wait) {
            Ok(h) => h,
            Err(Fail::Gone(m)) => return Err(Fail::Gone(m)),
            Err(e) => {
                bad += 1;
                if bad > TRIES {
                    return Err(e);
                }
                match &cur {
                    Some(c) => l.hex_pos(ZRPOS, c.pos)?,
                    None => l.hex(ZRINIT, CAPS)?,
                }
                continue;
            }
        };
        wait = WAIT;
        match h.kind {
            ZRQINIT => l.hex(ZRINIT, CAPS)?,
            ZSINIT => match l.subpacket(h.crc32) {
                Ok(_) => l.hex_pos(ZACK, 1)?,
                Err(Fail::Gone(m)) => return Err(Fail::Gone(m)),
                Err(_) => l.hex_pos(ZNAK, 0)?,
            },
            ZFILE => match l.subpacket(h.crc32) {
                Ok((info, _)) => {
                    // A repeated ZFILE (our answer was slow) keeps the open file.
                    if let Some(c) = cur.as_ref().filter(|c| c.pos == 0) {
                        l.hex_pos(ZRPOS, c.pos)?;
                        continue;
                    }
                    let mut parts = info.split(|b| *b == 0);
                    let name = String::from_utf8_lossy(parts.next().unwrap_or_default()).into_owned();
                    let meta = String::from_utf8_lossy(parts.next().unwrap_or_default()).into_owned();
                    let mut f = meta.split(' ');
                    let size: Option<u64> = f.next().and_then(|s| s.parse().ok());
                    if size.is_some_and(|s| s > u32::MAX as u64) {
                        return Err(gone("ZModem cannot carry files over 4 GiB"));
                    }
                    let mtime = f.next().and_then(|s| u64::from_str_radix(s, 8).ok()).filter(|s| *s > 0).map(|s| UNIX_EPOCH + Duration::from_secs(s));
                    let path = local_name(dir, &name);
                    let file = File::options().write(true).create_new(true).open(&path).map_err(|e| gone(format!("{}: {e}", path.display())))?;
                    *cur = Some(Incoming { file: BufWriter::new(file), path, pos: 0, mtime });
                    bad = 0;
                    l.hex_pos(ZRPOS, 0)?;
                }
                Err(Fail::Gone(m)) => return Err(Fail::Gone(m)),
                Err(_) => l.hex_pos(ZNAK, 0)?,
            },
            ZDATA => {
                let Some(c) = cur.as_mut() else { continue };
                if h.pos() != c.pos {
                    bad += 1;
                    if bad > TRIES {
                        return Err(Fail::Garbled);
                    }
                    l.hex_pos(ZRPOS, c.pos)?;
                    continue;
                }
                loop {
                    match l.subpacket(h.crc32) {
                        Ok((d, end)) => {
                            bad = 0;
                            c.file.write_all(&d).map_err(gone)?;
                            c.pos = c.pos.checked_add(d.len() as u32).ok_or_else(|| gone("file over 4 GiB"))?;
                            if end == ZCRCQ || end == ZCRCW {
                                l.hex_pos(ZACK, c.pos)?;
                            }
                            if end == ZCRCE || end == ZCRCW {
                                break;
                            }
                        }
                        Err(Fail::Gone(m)) => return Err(Fail::Gone(m)),
                        Err(e) => {
                            bad += 1;
                            if bad > TRIES {
                                return Err(e);
                            }
                            l.hex_pos(ZRPOS, c.pos)?;
                            break;
                        }
                    }
                }
            }
            ZEOF => {
                // An early ZEOF belongs to data that is being sent again.
                if cur.as_ref().is_some_and(|c| c.pos == h.pos()) {
                    let mut c = cur.take().unwrap();
                    if let Err(e) = c.file.flush() {
                        *cur = Some(c);
                        return Err(gone(e));
                    }
                    if let Some(t) = c.mtime {
                        let _ = c.file.get_ref().set_modified(t);
                    }
                    done.push(c.path);
                }
                if cur.is_none() {
                    l.hex(ZRINIT, CAPS)?;
                }
            }
            ZFIN => {
                l.hex_pos(ZFIN, 0)?;
                // "OO" (over and out) ends the session.
                let until = Instant::now() + Duration::from_millis(1000);
                while let Ok(b) = l.byte(until) {
                    if b == b'O' {
                        let _ = l.byte(until);
                        break;
                    }
                }
                return Ok(());
            }
            ZFREECNT => l.hex_pos(ZACK, u32::MAX)?,
            ZCHALLENGE => l.hex(ZACK, h.p)?,
            ZCOMMAND => return Err(gone("the remote side asked to run a command here; refused")),
            ZABORT | ZCAN | ZFERR => return Err(gone("cancelled by the remote side")),
            _ => {}
        }
    }
}

/// Send files to a waiting `rz`.
pub fn send<W: Write>(l: &mut Link<W>, files: &[PathBuf]) -> Result<(), String> {
    send_all(l, files).map_err(|e| {
        l.cancel();
        match e {
            Fail::Gone(m) => m,
            Fail::Timeout => "the remote side stopped answering".into(),
            Fail::Garbled => "too many transmission errors".into(),
        }
    })
}

fn send_all<W: Write>(l: &mut Link<W>, files: &[PathBuf]) -> R<()> {
    // Check before starting: a missing file must not end a half-done batch.
    let mut list = vec![];
    for f in files {
        let m = std::fs::metadata(f).map_err(|e| gone(format!("{}: {e}", f.display())))?;
        if m.len() > u32::MAX as u64 {
            return Err(gone(format!("{}: ZModem cannot carry files over 4 GiB", f.display())));
        }
        list.push((f, m));
    }
    let caps = ask(l, |l| l.hex_pos(ZRQINIT, 0), |h| h.kind == ZRINIT)?;
    let long = caps.p[3] & 0x20 != 0;
    l.escape_all = caps.p[3] & 0x40 != 0;
    let window = u16::from_le_bytes([caps.p[0], caps.p[1]]) as usize;
    let mut left: u64 = list.iter().map(|(_, m)| m.len()).sum();
    for (i, (path, m)) in list.iter().enumerate() {
        send_file(l, path, m, list.len() - i, left, long, window)?;
        left -= m.len();
    }
    // Some receivers just exit instead of answering ZFIN.
    match ask(l, |l| l.hex_pos(ZFIN, 0), |h| h.kind == ZFIN) {
        Ok(_) => {
            l.send(b"OO")?;
            l.flush()
        }
        Err(Fail::Timeout) => Ok(()),
        Err(e) => Err(e),
    }
}

/// Send something until an answer that `want`s arrives.
fn ask<W: Write>(l: &mut Link<W>, mut say: impl FnMut(&mut Link<W>) -> R<()>, want: impl Fn(&Header) -> bool) -> R<Header> {
    for _ in 0..TRIES {
        say(l)?;
        let until = Instant::now() + WAIT;
        loop {
            match l.header(until.saturating_duration_since(Instant::now())) {
                Ok(h) if want(&h) => return Ok(h),
                Ok(h) if matches!(h.kind, ZABORT | ZCAN | ZFERR) => return Err(gone("cancelled by the remote side")),
                Ok(h) if h.kind == ZCHALLENGE => l.hex(ZACK, h.p)?,
                Ok(h) if h.kind == ZNAK => break,
                Ok(_) | Err(Fail::Garbled) => {}
                Err(Fail::Timeout) => break,
                Err(e) => return Err(e),
            }
        }
    }
    Err(Fail::Timeout)
}

fn send_file<W: Write>(l: &mut Link<W>, path: &Path, m: &std::fs::Metadata, files_left: usize, bytes_left: u64, long: bool, window: usize) -> R<()> {
    let mut f = BufReader::with_capacity(64 * 1024, File::open(path).map_err(|e| gone(format!("{}: {e}", path.display())))?);
    let size = m.len() as u32;
    let mtime = m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
    let mut info = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default().into_bytes();
    info.push(0);
    info.extend(format!("{size} {mtime:o} 100644 0 {files_left} {bytes_left}").bytes());
    info.push(0);
    let offer = |l: &mut Link<W>| {
        l.bin(ZFILE, [0, 0, 0, 1], long)?; // ZCBIN: binary
        l.data(&info, ZCRCW, long)
    };
    let mut h = ask(l, offer, |h| matches!(h.kind, ZRPOS | ZSKIP | ZCRC))?;
    if h.kind == ZCRC {
        // The receiver compares with a file it has: tell it ours.
        let mut crc = !0;
        let mut b = [0u8; 8192];
        loop {
            let n = f.read(&mut b).map_err(gone)?;
            if n == 0 {
                break;
            }
            crc = crc32(crc, &b[..n]);
        }
        h = ask(l, |l| l.hex_pos(ZCRC, !crc), |h| matches!(h.kind, ZRPOS | ZSKIP))?;
    }
    if h.kind == ZSKIP {
        return Ok(());
    }
    let mut pos = h.pos();
    let mut rewinds = 0;
    'from: loop {
        if pos > size {
            return Err(gone("the remote side asked for data past the end of the file"));
        }
        f.seek(SeekFrom::Start(pos as u64)).map_err(gone)?;
        l.bin(ZDATA, pos.to_le_bytes(), long)?;
        let mut in_window = 0;
        let mut buf = [0u8; BLOCK];
        loop {
            let n = (size - pos).min(BLOCK as u32) as usize;
            f.read_exact(&mut buf[..n]).map_err(|_| gone(format!("{} changed while it was being sent", path.display())))?;
            pos += n as u32;
            in_window += n;
            let last = pos == size;
            let pause = !last && window > 0 && in_window + BLOCK > window;
            l.data(&buf[..n], if last { ZCRCE } else if pause { ZCRCW } else { ZCRCG }, long)?;
            if pause {
                match ask(l, |l| l.flush(), |h| matches!(h.kind, ZACK | ZRPOS | ZSKIP))? {
                    h if h.kind == ZSKIP => return Ok(()),
                    h if h.kind == ZRPOS => {
                        pos = h.pos();
                        continue 'from;
                    }
                    _ => {}
                }
                l.bin(ZDATA, pos.to_le_bytes(), long)?;
                in_window = 0;
            } else if !last && l.pending() {
                // The receiver only speaks up mid-file when something is wrong.
                l.flush()?;
                match l.header(Duration::from_millis(500)) {
                    Ok(h) if h.kind == ZRPOS => {
                        rewinds += 1;
                        if rewinds > 50 {
                            return Err(Fail::Garbled);
                        }
                        l.data(&[], ZCRCE, long)?;
                        pos = h.pos();
                        continue 'from;
                    }
                    Ok(h) if h.kind == ZSKIP => {
                        l.data(&[], ZCRCE, long)?;
                        return Ok(());
                    }
                    Ok(h) if matches!(h.kind, ZABORT | ZCAN | ZFERR | ZFIN) => return Err(gone("cancelled by the remote side")),
                    Err(Fail::Gone(m)) => return Err(Fail::Gone(m)),
                    _ => {}
                }
            }
            if last {
                break;
            }
        }
        let h = ask(l, |l| {
            l.bin(ZEOF, size.to_le_bytes(), long)?;
            l.flush()
        }, |h| matches!(h.kind, ZRINIT | ZRPOS | ZSKIP))?;
        if h.kind != ZRPOS {
            return Ok(());
        }
        rewinds += 1;
        if rewinds > 50 {
            return Err(Fail::Garbled);
        }
        pos = h.pos();
    }
}

/// Feed a blocking reader into a channel, so reads can time out.
pub fn feed(mut r: impl Read + Send + 'static) -> Receiver<Vec<u8>> {
    let (tx, rx) = std::sync::mpsc::sync_channel(64);
    std::thread::spawn(move || {
        let mut b = vec![0u8; 32 * 1024];
        while let Ok(n) = r.read(&mut b) {
            if n == 0 || tx.send(b[..n].to_vec()).is_err() {
                break;
            }
        }
    });
    rx
}

/// `--ct-zmodem rz` (into the current folder) or `--ct-zmodem sz [--] FILE...`.
/// Returns the exit code, or None when the app was started normally.
pub fn helper_main() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    if args.next()? != "--ct-zmodem" {
        return None;
    }
    let mode = args.next()?;
    let mut l = Link::new(feed(std::io::stdin()), BufWriter::with_capacity(32 * 1024, std::io::stdout()));
    let r = if mode == "rz" {
        receive(&mut l, Path::new(".")).map(|_| ())
    } else {
        let mut files: Vec<_> = args.collect();
        if let Some(i) = files.iter().position(|a| a == "--") {
            files.drain(..=i);
        }
        send(&mut l, &files.into_iter().map(PathBuf::from).collect::<Vec<_>>())
    };
    Some(match r {
        Ok(()) => 0,
        Err(e) => {
            eprintln!("{e}");
            1
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{sync_channel, SyncSender};

    /// A pipe that can damage one byte on its way.
    struct Pipe(SyncSender<Vec<u8>>, usize, Option<usize>);
    impl Write for Pipe {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            let mut v = b.to_vec();
            if let Some(at) = self.2.filter(|at| (self.1..self.1 + v.len()).contains(at)) {
                v[at - self.1] ^= 0x04;
                self.2 = None;
            }
            self.1 += v.len();
            self.0.send(v).map_err(|_| std::io::ErrorKind::BrokenPipe)?;
            Ok(b.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ct2-zm-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("in")).unwrap();
        std::fs::create_dir_all(d.join("out")).unwrap();
        d
    }

    fn samples(d: &Path) -> Vec<PathBuf> {
        let all: Vec<u8> = (0..300_000u32).map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8).collect();
        [("every byte.bin", all), ("empty", vec![]), ("grüße 世界.txt", b"\x18\x18\x18\x18\x18\x18 **\x18B00 @\r\r\x11\x13\xff\x7f".repeat(90)), ("block", vec![7; BLOCK * 3])]
            .into_iter()
            .map(|(n, b)| {
                let p = d.join("in").join(n);
                std::fs::write(&p, b).unwrap();
                p
            })
            .collect()
    }

    fn round_trip(name: &str, damage: Option<usize>) {
        let d = tmp(name);
        let files = samples(&d);
        let (a, from_a) = sync_channel(64);
        let (b, from_b) = sync_channel(64);
        let out = d.join("out");
        let t = std::thread::spawn(move || receive(&mut Link::new(from_a, Pipe(b, 0, None)), &out));
        send(&mut Link::new(from_b, Pipe(a, 0, damage)), &files).unwrap();
        assert_eq!(t.join().unwrap().unwrap().len(), files.len());
        for f in &files {
            let got = d.join("out").join(f.file_name().unwrap());
            assert!(std::fs::read(f).unwrap() == std::fs::read(&got).unwrap(), "{}", f.display());
            let t = |p: &Path| std::fs::metadata(p).unwrap().modified().unwrap().duration_since(UNIX_EPOCH).unwrap().as_secs();
            assert_eq!(t(f), t(&got));
        }
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn files_survive_the_trip() {
        round_trip("clean", None);
    }

    #[test]
    fn damaged_data_is_sent_again() {
        round_trip("damaged", Some(50_000));
    }

    #[test]
    fn known_checksums() {
        assert_eq!(crc16(0, b"123456789"), 0x31c3);
        assert_eq!(!crc32(!0, b"123456789"), 0xcbf4_3926);
    }

    #[test]
    fn received_names_stay_in_the_folder() {
        let d = tmp("names");
        let n = |s: &str| local_name(&d, s).strip_prefix(&d).unwrap().to_string_lossy().into_owned();
        assert_eq!(n("../../etc/passwd"), "passwd");
        assert_eq!(n("..\\..\\x.exe"), "x.exe");
        assert_eq!(n("C:evil"), "C_evil");
        assert_eq!(n(".."), "_");
        assert_eq!(n("con.txt"), "_con.txt");
        std::fs::write(d.join("a"), "").unwrap();
        assert_eq!(n("a"), "a.0");
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_cancelled_transfer_leaves_no_file() {
        let d = tmp("cancel");
        let (tx, rx) = sync_channel(64);
        let mut l = Link::new(sync_channel(1).1, Pipe(tx.clone(), 0, None));
        l.bin(ZFILE, [0, 0, 0, 1], true).unwrap();
        l.data(b"part\x00100 0 0\x00", ZCRCW, true).unwrap();
        l.bin(ZDATA, [0; 4], true).unwrap();
        l.data(b"half", ZCRCG, true).unwrap();
        tx.send(vec![ZDLE; 8]).unwrap();
        let e = receive(&mut Link::new(rx, std::io::sink()), &d.join("out")).unwrap_err();
        assert!(e.contains("cancelled"), "{e}");
        assert_eq!(std::fs::read_dir(d.join("out")).unwrap().count(), 0);
        std::fs::remove_dir_all(&d).unwrap();
    }

    /// Against the real lrzsz (Linux CI): `cargo test real_lrzsz -- --ignored`.
    #[test]
    #[ignore]
    fn real_lrzsz() {
        use std::process::{Command, Stdio};
        let run = |prog: &str, args: Vec<std::ffi::OsString>, dir: &Path| {
            Command::new(prog).args(args).current_dir(dir).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap()
        };
        let d = tmp("real");
        let files = samples(&d);
        let same = |dir: &Path| files.iter().for_each(|f| assert!(std::fs::read(f).unwrap() == std::fs::read(dir.join(f.file_name().unwrap())).unwrap(), "{}", f.display()));

        let mut c = run("rz", vec!["-b".into(), "-E".into()], &d.join("out"));
        let mut l = Link::new(feed(c.stdout.take().unwrap()), c.stdin.take().unwrap());
        send(&mut l, &files).unwrap();
        drop(l);
        assert!(c.wait().unwrap().success());
        same(&d.join("out"));

        let back = d.join("back");
        std::fs::create_dir_all(&back).unwrap();
        let mut args: Vec<std::ffi::OsString> = vec!["-b".into(), "--".into()];
        args.extend(files.iter().map(|f| f.into()));
        let mut c = run("sz", args, &d);
        let mut l = Link::new(feed(c.stdout.take().unwrap()), c.stdin.take().unwrap());
        assert_eq!(receive(&mut l, &back).unwrap().len(), files.len());
        drop(l);
        assert!(c.wait().unwrap().success());
        same(&back);
        std::fs::remove_dir_all(&d).unwrap();
    }
}
