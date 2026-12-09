use aes::Aes256;
use cbc::cipher::{block_padding::NoPadding, BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use flate2::read::GzDecoder;
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch, Notify};

pub const PORT: u16 = 20190;
pub const UDP_PREFIX: [u8; 2] = [0x51, 0x70];
pub const DEFAULT_PREKEY: &[u8] = b"A2r0i1m1a2M0a1x6toriQue";
pub const HB_CONST: u64 = 18_446_744_073_709_551_586;

pub const CMD_HELLO: u64 = 106;
pub const CMD_PING: u64 = 107;
pub const CMD_VIDEOPLAY: u64 = 2610;
pub const CMD_SETRES: u64 = 2612;
pub const CMD_FLIP_SET: u64 = 2613;
pub const CMD_NIGHT_SET: u64 = 2635;
pub const CMD_LANAUTH: u64 = 2650;
pub const CMD_STATUS: u64 = 2780;

const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

type Aes256CbcEnc = cbc::Encryptor<Aes256>;
type Aes256CbcDec = cbc::Decryptor<Aes256>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredCamera {
    pub did: String,
    pub ip: String,
    pub port: u16,
    pub firmware: String,
    pub secret: String,
    pub has_battery: bool,
}

#[derive(Debug, Clone)]
pub enum PbVal {
    Varint(u64),
    Bytes(Vec<u8>),
    Fixed32(u32),
    Fixed64(u64),
}

pub fn enc_varint(mut n: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(10);
    loop {
        let b = (n & 0x7F) as u8;
        n >>= 7;
        if n != 0 {
            out.push(b | 0x80);
        } else {
            out.push(b);
            return out;
        }
    }
}

pub fn dec_varint(buf: &[u8], mut i: usize) -> Result<(u64, usize), &'static str> {
    let mut shift = 0u32;
    let mut val = 0u64;
    while i < buf.len() && shift < 70 {
        let x = buf[i];
        i += 1;
        val |= ((x & 0x7F) as u64).wrapping_shl(shift);
        if (x & 0x80) == 0 {
            return Ok((val, i));
        }
        shift += 7;
    }
    Err("truncated varint")
}

pub fn pb_field_bytes(field: u64, data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 12);
    out.extend_from_slice(&enc_varint((field << 3) | 2));
    out.extend_from_slice(&enc_varint(data.len() as u64));
    out.extend_from_slice(data);
    out
}

pub fn pb_field_varint(field: u64, value: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(16);
    out.extend_from_slice(&enc_varint(field << 3));
    out.extend_from_slice(&enc_varint(value));
    out
}

pub fn pb_parse(buf: &[u8]) -> BTreeMap<u64, Vec<PbVal>> {
    let mut out: BTreeMap<u64, Vec<PbVal>> = BTreeMap::new();
    let mut i = 0usize;
    let n = buf.len();
    while i < n {
        let Ok((tag, next_i)) = dec_varint(buf, i) else {
            break;
        };
        i = next_i;
        let field = tag >> 3;
        let wt = tag & 7;
        let val = match wt {
            0 => match dec_varint(buf, i) {
                Ok((v, ni)) => {
                    i = ni;
                    PbVal::Varint(v)
                }
                Err(_) => break,
            },
            2 => match dec_varint(buf, i) {
                Ok((ln, ni)) => {
                    i = ni;
                    let len = ln as usize;
                    if i.saturating_add(len) > n {
                        break;
                    }
                    let slice = buf[i..i + len].to_vec();
                    i += len;
                    PbVal::Bytes(slice)
                }
                Err(_) => break,
            },
            5 => {
                if i + 4 > n {
                    break;
                }
                let v = u32::from_le_bytes([buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]);
                i += 4;
                PbVal::Fixed32(v)
            }
            1 => {
                if i + 8 > n {
                    break;
                }
                let v = u64::from_le_bytes([
                    buf[i], buf[i + 1], buf[i + 2], buf[i + 3], buf[i + 4], buf[i + 5], buf[i + 6],
                    buf[i + 7],
                ]);
                i += 8;
                PbVal::Fixed64(v)
            }
            _ => break,
        };
        out.entry(field).or_default().push(val);
    }
    out
}

fn md5_hex_ascii(input: &[u8]) -> [u8; 32] {
    let digest = Md5::digest(input);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = [0u8; 32];
    for (idx, b) in digest.iter().enumerate() {
        out[idx * 2] = HEX[(b >> 4) as usize];
        out[idx * 2 + 1] = HEX[(b & 0x0F) as usize];
    }
    out
}

fn aes256_cbc_encrypt_pkcs7(key: &[u8; 32], iv: &[u8], plaintext: &[u8]) -> Vec<u8> {
    if plaintext.is_empty() {
        return Vec::new();
    }
    let pad = 16 - (plaintext.len() % 16);
    let mut buf = Vec::with_capacity(plaintext.len() + pad);
    buf.extend_from_slice(plaintext);
    buf.resize(plaintext.len() + pad, pad as u8);
    let enc = Aes256CbcEnc::new_from_slices(key, iv).expect("valid aes key/iv");
    let len = buf.len();
    let out_len = enc
        .encrypt_padded_mut::<NoPadding>(&mut buf, len)
        .expect("block-aligned buffer")
        .len();
    buf.truncate(out_len);
    buf
}

fn aes256_cbc_decrypt_nopad(key: &[u8; 32], iv: &[u8], ciphertext: &[u8]) -> Option<Vec<u8>> {
    if ciphertext.is_empty() || ciphertext.len() % 16 != 0 {
        return None;
    }
    let mut buf = ciphertext.to_vec();
    let dec = Aes256CbcDec::new_from_slices(key, iv).ok()?;
    let out_len = dec.decrypt_padded_mut::<NoPadding>(&mut buf).ok()?.len();
    buf.truncate(out_len);
    Some(buf)
}

pub fn ctrl_key(cmd: u64, seq: u64, rpc: u8, prekey: &[u8]) -> [u8; 32] {
    let mut raw = Vec::with_capacity(prekey.len() + 48);
    raw.extend_from_slice(prekey);
    raw.extend_from_slice(format!(",ID:{cmd}-SEQ:{seq}-RPC:{rpc}").as_bytes());
    md5_hex_ascii(&raw)
}

pub fn ctrl_encrypt(cmd: u64, seq: u64, rpc: u8, plaintext: &[u8]) -> Vec<u8> {
    if plaintext.is_empty() {
        return Vec::new();
    }
    let key = ctrl_key(cmd, seq, rpc, DEFAULT_PREKEY);
    aes256_cbc_encrypt_pkcs7(&key, &key[..16], plaintext)
}

pub fn ctrl_decrypt(cmd: u64, seq: u64, rpc: u8, ct: &[u8]) -> Option<Vec<u8>> {
    let key = ctrl_key(cmd, seq, rpc, DEFAULT_PREKEY);
    let pt = aes256_cbc_decrypt_nopad(&key, &key[..16], ct)?;
    let pad = *pt.last()? as usize;
    if pad == 0 || pad > 16 || pad > pt.len() {
        return None;
    }
    if pt[pt.len() - pad..].iter().any(|&b| b as usize != pad) {
        return None;
    }
    Some(pt[..pt.len() - pad].to_vec())
}

pub fn build_ctrl(seq: u64, cmd: u64, plaintext: &[u8], flag: u8) -> Vec<u8> {
    let rpc = flag & 3;
    let payload = ctrl_encrypt(cmd, seq, rpc, plaintext);
    let mut body = Vec::with_capacity(payload.len() + 24);
    body.extend_from_slice(&enc_varint(seq));
    body.extend_from_slice(&enc_varint(cmd));
    body.push(flag);
    if rpc == 1 {
        body.extend_from_slice(&enc_varint(0));
    }
    body.extend_from_slice(&payload);

    let mut frame = Vec::with_capacity(body.len() + 8);
    frame.push(0x48);
    frame.extend_from_slice(&enc_varint(body.len() as u64));
    frame.extend_from_slice(&body);
    frame
}

pub fn parse_ctrl_exhdr(body: &[u8]) -> Result<(u64, u64, u8, &[u8]), &'static str> {
    let (seq, p) = dec_varint(body, 0)?;
    let (cmd, mut p) = dec_varint(body, p)?;
    if p >= body.len() {
        return Err("truncated ctrl flag");
    }
    let flag = body[p];
    p += 1;
    let rpc = flag & 3;
    if rpc == 1 {
        let (_, np) = dec_varint(body, p)?;
        p = np;
    }
    Ok((cmd, seq, rpc, &body[p..]))
}

pub fn parse_media_exhdr(body: &[u8]) -> Result<(bool, u64, u64, u64, u64, &[u8]), &'static str> {
    if body.len() < 2 {
        return Err("truncated media hdr");
    }
    let is_start = (body[0] & 0x80) != 0;
    let mut p = 2usize;
    let mut vals = [0u64; 5];
    for slot in &mut vals {
        let (v, np) = dec_varint(body, p)?;
        *slot = v;
        p = np;
    }
    if p + 2 > body.len() {
        return Err("truncated media frag marker");
    }
    p += 2;
    Ok((is_start, vals[0], vals[1], vals[2], vals[3], &body[p..]))
}

fn find_marker(hay: &[u8], b1: u8, b2: u8, start: usize) -> Option<usize> {
    if start + 1 >= hay.len() {
        return None;
    }
    for i in start..(hay.len() - 1) {
        if hay[i] == b1 && hay[i + 1] == b2 {
            return Some(i);
        }
    }
    None
}

pub fn decrypt_media_frame(frags: &[Vec<u8>], session_key: &[u8]) -> Option<Vec<u8>> {
    let mut blob = Vec::with_capacity(32768);
    for body in frags {
        let (_, avch, avseq, tt, enclen, data) = parse_media_exhdr(body).ok()?;
        if enclen > 0 {
            let mut key_in = Vec::with_capacity(session_key.len() + 64);
            key_in.extend_from_slice(session_key);
            key_in.extend_from_slice(format!(",AVSeq:{avseq}-TT:{tt}-AVChannel:{avch}").as_bytes());
            let key = md5_hex_ascii(&key_in);
            let aligned_enc = ((enclen as usize) / 16) * 16;
            let aligned_data = (data.len() / 16) * 16;
            let n = aligned_enc.min(aligned_data);
            if n > 0 {
                let dec = aes256_cbc_decrypt_nopad(&key, &key[16..32], &data[..n])?;
                blob.extend_from_slice(&dec);
            }
            if n < data.len() {
                blob.extend_from_slice(&data[n..]);
            }
        } else {
            blob.extend_from_slice(data);
        }
    }
    let soi = find_marker(&blob, 0xFF, 0xD8, 0)?;
    let eoi = find_marker(&blob, 0xFF, 0xD9, soi + 2)?;
    Some(blob[soi..=eoi + 1].to_vec())
}

fn decode_status_2780(pt: &[u8]) -> Option<u8> {
    let f = pb_parse(pt);
    let inner = match f.get(&1)?.first()? {
        PbVal::Bytes(b) => b,
        _ => return None,
    };
    let o = pb_parse(inner);
    let nested = match o.get(&4)?.first()? {
        PbVal::Bytes(b) => b,
        _ => return None,
    };
    let nf = pb_parse(nested);
    let flags = match nf.get(&2)?.first()? {
        PbVal::Bytes(b) => b,
        _ => return None,
    };
    flags.get(1).copied()
}

pub fn local_ipv4() -> Ipv4Addr {
    if let Ok(s) = UdpSocket::bind("0.0.0.0:0") {
        if s.connect("192.168.8.1:80").is_ok() || s.connect("8.8.8.8:80").is_ok() {
            if let Ok(SocketAddr::V4(v4)) = s.local_addr() {
                return *v4.ip();
            }
        }
    }
    Ipv4Addr::new(192, 168, 8, 149)
}

pub fn discover_cameras_blocking(extra_ips: &[String], timeout_ms: u64) -> Vec<DiscoveredCamera> {
    let ping: [u8; 10] = [0x51, 0x70, 0x48, 0x04, 0x01, 0xA8, 0x14, 0x0C, 0, 0];
    let pkt = &ping[..8];
    let local = local_ipv4();
    let oct = local.octets();
    let subnet_bcast = Ipv4Addr::new(oct[0], oct[1], oct[2], 255);

    let Ok(sock) = UdpSocket::bind("0.0.0.0:0") else {
        return Vec::new();
    };
    let _ = sock.set_broadcast(true);
    let _ = sock.set_read_timeout(Some(Duration::from_millis(180)));

    let mut found: HashMap<String, DiscoveredCamera> = HashMap::new();
    let mut rx = vec![0u8; 65535];

    for round in 0..2 {
        let _ = sock.send_to(pkt, SocketAddr::from((Ipv4Addr::BROADCAST, PORT)));
        let _ = sock.send_to(pkt, SocketAddr::from((subnet_bcast, PORT)));
        for ip in extra_ips {
            if let Ok(addr) = ip.parse::<Ipv4Addr>() {
                let _ = sock.send_to(pkt, SocketAddr::from((addr, PORT)));
            }
        }
        if round == 0 {
            for host in 1u8..=254 {
                if host == oct[3] {
                    continue;
                }
                let dst = Ipv4Addr::new(oct[0], oct[1], oct[2], host);
                let _ = sock.send_to(pkt, SocketAddr::from((dst, PORT)));
            }
        }
        let end = Instant::now() + Duration::from_millis((timeout_ms / 2).max(400));
        while Instant::now() < end {
            let Ok((n, src)) = sock.recv_from(&mut rx) else {
                continue;
            };
            let data = &rx[..n];
            if data.len() < 6 || data[..2] != UDP_PREFIX || (data[2] >> 4) != 4 {
                continue;
            }
            let Ok((ln, idx)) = dec_varint(data, 3) else {
                continue;
            };
            let body_end = idx.saturating_add(ln as usize);
            if body_end > data.len() || body_end <= idx {
                continue;
            }
            let Ok((cmd, seq, rpc, ct)) = parse_ctrl_exhdr(&data[idx..body_end]) else {
                continue;
            };
            let Some(pt) = ctrl_decrypt(cmd, seq, rpc, ct) else {
                continue;
            };
            let f = pb_parse(&pt);
            let get_str = |k: u64| -> String {
                match f.get(&k).and_then(|v| v.first()) {
                    Some(PbVal::Bytes(b)) => String::from_utf8_lossy(b).into_owned(),
                    _ => String::new(),
                }
            };
            let did = get_str(1);
            let secret = get_str(8);
            if did.is_empty() || secret.is_empty() {
                continue;
            }
            let port = match f.get(&4).and_then(|v| v.first()) {
                Some(PbVal::Varint(p)) => (*p as u16).max(1),
                _ => PORT,
            };
            let firmware = get_str(5);
            let mut has_battery = false;
            if let Some(PbVal::Bytes(raw)) = f.get(&9).and_then(|v| v.first()) {
                if raw.len() >= 2 && raw[0] == 0x1F && raw[1] == 0x8B {
                    let mut gz = GzDecoder::new(&raw[..]);
                    let mut s = String::new();
                    if gz.read_to_string(&mut s).is_ok() {
                        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&s) {
                            has_battery = v["base"]["battery"].as_i64() == Some(1);
                        }
                    }
                }
            }
            found.insert(
                did.clone(),
                DiscoveredCamera {
                    did,
                    ip: src.ip().to_string(),
                    port,
                    firmware,
                    secret,
                    has_battery,
                },
            );
        }
    }

    let mut list: Vec<DiscoveredCamera> = found.into_values().collect();
    list.sort_by(|a, b| a.ip.cmp(&b.ip));
    list
}

#[derive(Debug, Clone)]
pub struct CameraWorkerMetrics {
    pub did: String,
    pub ip: String,
    pub port: u16,
    pub firmware: String,
    pub secret: String,
    pub connected: bool,
    pub privacy_mode: bool,
    pub fps: f32,
    pub battery: Option<u8>,
    pub night_mode: u32,
    pub flip_mode: u32,
    pub resolution: u32,
    pub error: String,
}

pub struct CameraWorkerHandle {
    pub metrics: Arc<Mutex<CameraWorkerMetrics>>,
    pub frame_tx: watch::Sender<Option<Arc<Vec<u8>>>>,
    viewers: Arc<AtomicUsize>,
    privacy_flag: Arc<AtomicBool>,
    wake: Arc<Notify>,
    cmd_tx: mpsc::UnboundedSender<(u64, Vec<u8>)>,
}

impl CameraWorkerHandle {
    pub fn spawn(
        cam: DiscoveredCamera,
        initial_privacy: bool,
        initial_night: u32,
        initial_flip: u32,
        initial_res: u32,
    ) -> Self {
        let metrics = Arc::new(Mutex::new(CameraWorkerMetrics {
            did: cam.did.clone(),
            ip: cam.ip.clone(),
            port: cam.port,
            firmware: cam.firmware.clone(),
            secret: cam.secret.clone(),
            connected: false,
            privacy_mode: initial_privacy,
            fps: 0.0,
            battery: None,
            night_mode: initial_night,
            flip_mode: initial_flip,
            resolution: initial_res,
            error: String::new(),
        }));
        let (frame_tx, _) = watch::channel::<Option<Arc<Vec<u8>>>>(None);
        let viewers = Arc::new(AtomicUsize::new(0));
        let privacy_flag = Arc::new(AtomicBool::new(initial_privacy));
        let wake = Arc::new(Notify::new());
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();

        let w_metrics = metrics.clone();
        let w_frame_tx = frame_tx.clone();
        let w_viewers = viewers.clone();
        let w_priv = privacy_flag.clone();
        let w_wake = wake.clone();

        tokio::spawn(async move {
            worker_loop(w_metrics, w_frame_tx, w_viewers, w_priv, w_wake, cmd_rx).await;
        });

        Self {
            metrics,
            frame_tx,
            viewers,
            privacy_flag,
            wake,
            cmd_tx,
        }
    }

    pub fn update_endpoint(&self, ip: String, secret: String, fw: String) {
        if let Ok(mut m) = self.metrics.lock() {
            m.ip = ip;
            if !secret.is_empty() {
                m.secret = secret;
            }
            if !fw.is_empty() {
                m.firmware = fw;
            }
        }
    }

    pub fn set_privacy(&self, enabled: bool) {
        self.privacy_flag.store(enabled, Ordering::SeqCst);
        if let Ok(mut m) = self.metrics.lock() {
            m.privacy_mode = enabled;
            if enabled {
                m.connected = false;
                m.fps = 0.0;
            }
        }
        if enabled {
            let _ = self.frame_tx.send(None);
        }
        self.wake.notify_waiters();
    }

    pub fn send_control(&self, cmd: u64, value: u32) {
        if let Ok(mut m) = self.metrics.lock() {
            match cmd {
                CMD_NIGHT_SET => m.night_mode = value,
                CMD_FLIP_SET => m.flip_mode = value,
                CMD_SETRES => m.resolution = value,
                _ => {}
            }
        }
        let payload = pb_field_varint(2, value as u64);
        let _ = self.cmd_tx.send((cmd, payload));
        self.wake.notify_waiters();
    }

    pub fn acquire_viewer(&self) -> ViewerGuard {
        self.viewers.fetch_add(1, Ordering::SeqCst);
        self.wake.notify_waiters();
        ViewerGuard {
            viewers: self.viewers.clone(),
            wake: self.wake.clone(),
        }
    }

    pub fn latest_jpeg(&self) -> Option<Arc<Vec<u8>>> {
        self.frame_tx.borrow().clone()
    }

    pub fn snapshot_metrics(&self) -> CameraWorkerMetrics {
        self.metrics.lock().unwrap().clone()
    }
}

pub struct ViewerGuard {
    viewers: Arc<AtomicUsize>,
    wake: Arc<Notify>,
}

impl Drop for ViewerGuard {
    fn drop(&mut self) {
        let prev = self.viewers.fetch_sub(1, Ordering::SeqCst);
        if prev <= 1 {
            self.wake.notify_waiters();
        }
    }
}

struct AsyncFrameReader {
    buf: Vec<u8>,
}

impl AsyncFrameReader {
    fn new() -> Self {
        Self {
            buf: Vec::with_capacity(65536),
        }
    }

    async fn next_frame(
        &mut self,
        stream: &mut TcpStream,
        timeout: Duration,
    ) -> Result<Option<(u8, Vec<u8>)>, String> {
        let deadline = Instant::now() + timeout;
        let mut tmp = [0u8; 32768];
        loop {
            while let Some(&first) = self.buf.first() {
                let mt = (first >> 4) & 0x0F;
                if (2..=8).contains(&mt) {
                    break;
                }
                self.buf.remove(0);
            }
            if self.buf.len() >= 2 {
                if let Ok((remain, hdr_end)) = dec_varint(&self.buf, 1) {
                    let rem = remain as usize;
                    if rem == 0 || rem > MAX_FRAME_BYTES {
                        self.buf.remove(0);
                        continue;
                    }
                    if self.buf.len() >= hdr_end + rem {
                        let mt = (self.buf[0] >> 4) & 0x0F;
                        let body = self.buf[hdr_end..hdr_end + rem].to_vec();
                        self.buf.drain(..hdr_end + rem);
                        return Ok(Some((mt, body)));
                    }
                }
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(None);
            }
            let wait = (deadline - now).min(Duration::from_millis(300));
            match tokio::time::timeout(wait, stream.read(&mut tmp)).await {
                Ok(Ok(0)) => return Err("camera closed connection".into()),
                Ok(Ok(n)) => {
                    self.buf.extend_from_slice(&tmp[..n]);
                    if self.buf.len() > 16 * 1024 * 1024 {
                        self.buf.clear();
                        return Err("stream buffer overflow".into());
                    }
                }
                Ok(Err(e)) => return Err(e.to_string()),
                Err(_) => {
                    if Instant::now() >= deadline {
                        return Ok(None);
                    }
                }
            }
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn worker_loop(
    metrics: Arc<Mutex<CameraWorkerMetrics>>,
    frame_tx: watch::Sender<Option<Arc<Vec<u8>>>>,
    viewers: Arc<AtomicUsize>,
    privacy: Arc<AtomicBool>,
    wake: Arc<Notify>,
    mut cmd_rx: mpsc::UnboundedReceiver<(u64, Vec<u8>)>,
) {
    let mut queued_cmds: Vec<(u64, Vec<u8>)> = Vec::new();
    loop {
        while let Ok(c) = cmd_rx.try_recv() {
            queued_cmds.push(c);
        }

        if privacy.load(Ordering::SeqCst)
            || (viewers.load(Ordering::SeqCst) == 0 && queued_cmds.is_empty())
        {
            let _ = tokio::time::timeout(Duration::from_secs(1), wake.notified()).await;
            continue;
        }

        let (ip, port, did, secret) = {
            let m = metrics.lock().unwrap();
            (m.ip.clone(), m.port, m.did.clone(), m.secret.clone())
        };

        let res = run_session(
            &ip,
            port,
            &did,
            &secret,
            &metrics,
            &frame_tx,
            &viewers,
            &privacy,
            &mut cmd_rx,
            &mut queued_cmds,
        )
        .await;

        if let Ok(mut m) = metrics.lock() {
            m.connected = false;
            m.fps = 0.0;
            if let Err(e) = res {
                if !privacy.load(Ordering::SeqCst) && viewers.load(Ordering::SeqCst) > 0 {
                    m.error = e;
                }
            } else {
                m.error.clear();
            }
        }

        if !privacy.load(Ordering::SeqCst) && viewers.load(Ordering::SeqCst) > 0 {
            let _ = tokio::time::timeout(Duration::from_secs(2), wake.notified()).await;
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_session(
    ip: &str,
    port: u16,
    did: &str,
    secret: &str,
    metrics: &Arc<Mutex<CameraWorkerMetrics>>,
    frame_tx: &watch::Sender<Option<Arc<Vec<u8>>>>,
    viewers: &Arc<AtomicUsize>,
    privacy: &Arc<AtomicBool>,
    cmd_rx: &mut mpsc::UnboundedReceiver<(u64, Vec<u8>)>,
    queued_cmds: &mut Vec<(u64, Vec<u8>)>,
) -> Result<(), String> {
    let addr = format!("{ip}:{port}");
    let mut stream = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(&addr))
        .await
        .map_err(|_| "connect timeout".to_string())?
        .map_err(|e| e.to_string())?;
    let _ = stream.set_nodelay(true);

    let mut rdr = AsyncFrameReader::new();
    let mut seq_num = 1u64;

    // 1. LanAuth (2650)
    let mut auth_pt = pb_field_bytes(2, did.as_bytes());
    auth_pt.extend_from_slice(&pb_field_bytes(3, secret.as_bytes()));
    stream
        .write_all(&build_ctrl(seq_num, CMD_LANAUTH, &auth_pt, 0x0C))
        .await
        .map_err(|e| e.to_string())?;
    seq_num += 1;

    let mut session_key: Option<Vec<u8>> = None;
    let auth_deadline = Instant::now() + Duration::from_secs(6);
    while Instant::now() < auth_deadline && session_key.is_none() && !privacy.load(Ordering::SeqCst)
    {
        if let Some((mt, body)) = rdr
            .next_frame(&mut stream, Duration::from_millis(2000))
            .await?
        {
            if mt == 4 {
                if let Ok((cmd, rseq, rpc, ct)) = parse_ctrl_exhdr(&body) {
                    if cmd == CMD_LANAUTH {
                        if let Some(pt) = ctrl_decrypt(cmd, rseq, rpc, ct) {
                            let f = pb_parse(&pt);
                            if let Some(PbVal::Bytes(k)) = f.get(&1).and_then(|v| v.first()) {
                                session_key = Some(k.clone());
                            }
                        }
                    }
                }
            }
        }
    }
    let session_key = session_key.ok_or_else(|| "LanAuth rejected".to_string())?;

    // 2. HELLO + flush queued camera controls
    stream
        .write_all(&build_ctrl(
            seq_num,
            CMD_HELLO,
            &pb_field_varint(1, 1),
            0x0C,
        ))
        .await
        .map_err(|e| e.to_string())?;
    seq_num += 1;

    while let Ok(c) = cmd_rx.try_recv() {
        queued_cmds.push(c);
    }
    for (qcmd, qpt) in queued_cmds.drain(..) {
        stream
            .write_all(&build_ctrl(seq_num, qcmd, &qpt, 0x0C))
            .await
            .map_err(|e| e.to_string())?;
        seq_num += 1;
        let _ = rdr
            .next_frame(&mut stream, Duration::from_millis(120))
            .await;
    }

    if viewers.load(Ordering::SeqCst) == 0 {
        return Ok(());
    }

    // 3. Start MJPEG video
    for cmd in [2653u64, 2645u64, CMD_VIDEOPLAY] {
        stream
            .write_all(&build_ctrl(seq_num, cmd, &[], 0x0C))
            .await
            .map_err(|e| e.to_string())?;
        seq_num += 1;
        let _ = rdr
            .next_frame(&mut stream, Duration::from_millis(100))
            .await;
    }

    if let Ok(mut m) = metrics.lock() {
        m.connected = true;
        m.error.clear();
    }

    let mut last_avseq = 0u64;
    let mut frags: Vec<Vec<u8>> = Vec::with_capacity(16);
    let mut started = false;
    let mut last_media = Instant::now();
    let mut last_ping = Instant::now() - Duration::from_secs(1);
    let mut fps_start = Instant::now();
    let mut fps_count = 0u32;

    while !privacy.load(Ordering::SeqCst) && viewers.load(Ordering::SeqCst) > 0 {
        // Send any live control commands immediately
        while let Ok((qcmd, qpt)) = cmd_rx.try_recv() {
            stream
                .write_all(&build_ctrl(seq_num, qcmd, &qpt, 0x0C))
                .await
                .map_err(|e| e.to_string())?;
            seq_num += 1;
        }

        if last_ping.elapsed() >= Duration::from_millis(250) {
            let mut ping_pt = pb_field_varint(1, now_ms());
            ping_pt.extend_from_slice(&pb_field_varint(4, last_avseq));
            stream
                .write_all(&build_ctrl(seq_num, CMD_PING, &ping_pt, 0x0C))
                .await
                .map_err(|e| e.to_string())?;
            seq_num += 1;
            last_ping = Instant::now();
        }

        if let Some((mt, body)) = rdr
            .next_frame(&mut stream, Duration::from_millis(250))
            .await?
        {
            if mt == 4 {
                if let Ok((cmd, rseq, rpc, ct)) = parse_ctrl_exhdr(&body) {
                    if rpc == 0 {
                        if cmd == CMD_PING {
                            let echo = ctrl_decrypt(cmd, rseq, rpc, ct)
                                .and_then(|pt| match pb_parse(&pt).get(&1)?.first()? {
                                    PbVal::Varint(v) => Some(*v),
                                    _ => None,
                                })
                                .unwrap_or(0);
                            let mut pong = pb_field_varint(1, echo);
                            pong.extend_from_slice(&pb_field_varint(2, HB_CONST));
                            pong.extend_from_slice(&pb_field_varint(3, now_ms()));
                            stream
                                .write_all(&build_ctrl(rseq, CMD_PING, &pong, 0x0D))
                                .await
                                .map_err(|e| e.to_string())?;
                        } else if cmd == CMD_HELLO {
                            stream
                                .write_all(&build_ctrl(
                                    rseq,
                                    CMD_HELLO,
                                    &pb_field_varint(1, 1),
                                    0x0D,
                                ))
                                .await
                                .map_err(|e| e.to_string())?;
                        }
                    }
                    if cmd == CMD_STATUS && !ct.is_empty() && ct.len() % 16 == 0 {
                        if let Some(pt) = ctrl_decrypt(cmd, rseq, rpc, ct) {
                            if let Some(bat) = decode_status_2780(&pt) {
                                if let Ok(mut m) = metrics.lock() {
                                    m.battery = Some(bat);
                                }
                            }
                        }
                    }
                }
            } else if mt == 6 && !body.is_empty() {
                last_media = Instant::now();
                let subtype = body[0] & 0x7F;
                let is_start = (body[0] & 0x80) != 0;
                if subtype != 4 {
                    continue;
                }
                if is_start {
                    if let Ok((_, _, avseq, _, _, _)) = parse_media_exhdr(&body) {
                        last_avseq = avseq;
                    }
                    if started && !frags.is_empty() {
                        if let Some(jpg) = decrypt_media_frame(&frags, &session_key) {
                            fps_count += 1;
                            let elapsed = fps_start.elapsed().as_secs_f32();
                            if elapsed >= 1.0 {
                                if let Ok(mut m) = metrics.lock() {
                                    m.fps = fps_count as f32 / elapsed;
                                }
                                fps_count = 0;
                                fps_start = Instant::now();
                            }
                            let _ = frame_tx.send(Some(Arc::new(jpg)));
                        }
                    }
                    frags.clear();
                    frags.push(body);
                    started = true;
                } else if started && frags.len() < 256 {
                    frags.push(body);
                }
            }
        }

        if last_media.elapsed() > Duration::from_secs(7) {
            return Err("media stalled".into());
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn varint_roundtrip() {
        for v in [0u64, 1, 127, 128, 2600, 2650, 1_700_000_000_000, HB_CONST] {
            let enc = enc_varint(v);
            let (dec, idx) = dec_varint(&enc, 0).unwrap();
            assert_eq!(dec, v);
            assert_eq!(idx, enc.len());
        }
    }

    #[test]
    fn ctrl_crypto_roundtrip() {
        let mut payload = pb_field_bytes(2, b"PPHA13035ABC4E0040");
        payload.extend_from_slice(&pb_field_bytes(3, b"$L9$0123456789abcdef0123456789abcdef"));
        payload.extend_from_slice(&pb_field_varint(7, 42));

        let frame = build_ctrl(5, CMD_LANAUTH, &payload, 0x0C);
        assert_eq!(frame[0], 0x48);
        let (ln, idx) = dec_varint(&frame, 1).unwrap();
        let (cmd, seq, rpc, ct) = parse_ctrl_exhdr(&frame[idx..idx + ln as usize]).unwrap();
        assert_eq!(cmd, CMD_LANAUTH);
        assert_eq!(seq, 5);
        assert_eq!(rpc, 0);

        let pt = ctrl_decrypt(cmd, seq, rpc, ct).unwrap();
        let parsed = pb_parse(&pt);
        assert!(matches!(parsed.get(&7).and_then(|v| v.first()), Some(PbVal::Varint(42))));
    }

    #[test]
    fn media_decrypt_carves_jpeg() {
        let session_key = b"0123456789abcdef0123456789abcdef";
        let fake_jpg: Vec<u8> = vec![
            0xFF, 0xD8, 0xFF, 0xE0, 0, 16, 0x4A, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 1, 2, 3, 4,
            5, 6, 7, 8, 0xFF, 0xD9,
        ];
        let key_in = format!(
            "{},AVSeq:7-TT:123456-AVChannel:0",
            std::str::from_utf8(session_key).unwrap()
        );
        let key = md5_hex_ascii(key_in.as_bytes());
        let mut block = fake_jpg[..16].to_vec();
        let enc = Aes256CbcEnc::new_from_slices(&key, &key[16..32]).unwrap();
        enc.encrypt_padded_mut::<NoPadding>(&mut block, 16).unwrap();

        let mut frag0 = vec![0x84, 0x00];
        frag0.extend_from_slice(&enc_varint(0));
        frag0.extend_from_slice(&enc_varint(7));
        frag0.extend_from_slice(&enc_varint(123456));
        frag0.extend_from_slice(&enc_varint(16));
        frag0.extend_from_slice(&enc_varint(1));
        frag0.extend_from_slice(&[0x01, 0x00]);
        frag0.extend_from_slice(&block);

        let mut frag1 = vec![0x04, 0x00];
        frag1.extend_from_slice(&enc_varint(0));
        frag1.extend_from_slice(&enc_varint(7));
        frag1.extend_from_slice(&enc_varint(123460));
        frag1.extend_from_slice(&enc_varint(0));
        frag1.extend_from_slice(&enc_varint(1));
        frag1.extend_from_slice(&[0xFF, 0x00]);
        frag1.extend_from_slice(&fake_jpg[16..]);

        let recovered = decrypt_media_frame(&[frag0, frag1], session_key).unwrap();
        assert_eq!(recovered, fake_jpg);
    }
}
