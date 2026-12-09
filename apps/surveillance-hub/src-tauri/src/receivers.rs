use crate::config::HubConfig;
use crate::pprpc::local_ipv4;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

pub const ANDROID_PORT: u16 = 20191;
pub const DISCOVERY_MAGIC: &[u8] = b"MARUCAM_WHOIS";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidCameraInfo {
    pub did: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub ip: String,
    #[serde(default)]
    pub firmware: String,
    #[serde(default)]
    pub connection_state: String,
    #[serde(default)]
    pub status_message: String,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub fps: f64,
    #[serde(default)]
    pub battery_percent: Option<u8>,
    #[serde(default)]
    pub motion_percent: f64,
    #[serde(default)]
    pub is_motion_active: bool,
    #[serde(default)]
    pub is_recording: bool,
    #[serde(default)]
    pub recording_trigger: String,
    #[serde(default)]
    pub recording_duration_sec: u64,
    #[serde(default = "default_night")]
    pub night_mode: u32,
    #[serde(default = "default_flip")]
    pub flip_mode: u32,
    #[serde(default = "default_res")]
    pub resolution: u32,
}

fn default_night() -> u32 {
    3
}
fn default_flip() -> u32 {
    1
}
fn default_res() -> u32 {
    15
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidReceiverStatus {
    #[serde(default)]
    pub ip: String,
    #[serde(default)]
    pub device: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub android_version: String,
    #[serde(default)]
    pub device_battery_percent: Option<u8>,
    #[serde(default)]
    pub device_charging: bool,
    #[serde(default = "default_true")]
    pub ignoring_battery_opt: bool,
    #[serde(default)]
    pub privacy_mode: bool,
    #[serde(default)]
    pub connection_state: String,
    #[serde(default)]
    pub status_message: String,
    #[serde(default)]
    pub camera_ip: String,
    #[serde(default)]
    pub camera_did: String,
    #[serde(default)]
    pub cameras: Vec<AndroidCameraInfo>,
    #[serde(default)]
    pub is_recording: bool,
    #[serde(default)]
    pub clips_today: u64,
    #[serde(default)]
    pub clip_count: u64,
    #[serde(default)]
    pub total_storage_bytes: u64,
    #[serde(default)]
    pub settings: Value,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteClipItem {
    pub id: String,
    #[serde(default)]
    pub file_name: String,
    #[serde(default)]
    pub created_at_ms: i64,
    #[serde(default)]
    pub duration_ms: i64,
    #[serde(default)]
    pub peak_motion_percent: f64,
    #[serde(default)]
    pub trigger_type: String,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub protected_clip: bool,
    #[serde(default)]
    pub camera_did: String,
    #[serde(default)]
    pub camera_name: String,
    #[serde(default)]
    pub has_thumb: bool,
    #[serde(default)]
    pub device_ip: String,
    #[serde(default)]
    pub device_name: String,
}

pub fn discover_receiver_ips_udp(known_ips: &[String], timeout_ms: u64) -> Vec<String> {
    let local = local_ipv4();
    let oct = local.octets();
    let bcast = Ipv4Addr::new(oct[0], oct[1], oct[2], 255);

    let mut ips: BTreeSet<String> = known_ips.iter().cloned().collect();

    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        let _ = sock.set_broadcast(true);
        let _ = sock.set_read_timeout(Some(Duration::from_millis(160)));
        let mut buf = [0u8; 4096];

        for round in 0..2 {
            let _ = sock.send_to(
                DISCOVERY_MAGIC,
                SocketAddr::from((Ipv4Addr::BROADCAST, ANDROID_PORT)),
            );
            let _ = sock.send_to(DISCOVERY_MAGIC, SocketAddr::from((bcast, ANDROID_PORT)));
            if round == 0 {
                // Fast /24 unicast sweep catches phones/tablets even when AP filters UDP broadcast
                for host in 1u8..=254 {
                    if host == oct[3] {
                        continue;
                    }
                    let dst = Ipv4Addr::new(oct[0], oct[1], oct[2], host);
                    let _ = sock.send_to(DISCOVERY_MAGIC, SocketAddr::from((dst, ANDROID_PORT)));
                }
            }
            let end = Instant::now() + Duration::from_millis((timeout_ms / 2).max(350));
            while Instant::now() < end {
                if let Ok((n, src)) = sock.recv_from(&mut buf) {
                    if let Ok(v) = serde_json::from_slice::<Value>(&buf[..n]) {
                        if v["app"].as_str() == Some("maru-cam") {
                            ips.insert(src.ip().to_string());
                        }
                    }
                }
            }
        }
    }

    ips.into_iter().collect()
}

pub async fn fetch_receiver_status(
    client: &Client,
    ip: &str,
) -> Result<AndroidReceiverStatus, String> {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/status");
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(3))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let mut st: AndroidReceiverStatus = resp.json().await.map_err(|e| e.to_string())?;
    st.ip = ip.to_string();
    if st.device.is_empty() {
        st.device = format!("Android ({ip})");
    }
    Ok(st)
}

pub async fn discover_all_receivers(
    client: &Client,
    known_ips: &[String],
) -> HashMap<String, AndroidReceiverStatus> {
    let known_clone = known_ips.to_vec();
    let candidate_ips =
        tokio::task::spawn_blocking(move || discover_receiver_ips_udp(&known_clone, 1400))
            .await
            .unwrap_or_default();

    let mut handles = Vec::new();
    for ip in candidate_ips {
        let c = client.clone();
        handles.push(tokio::spawn(async move {
            let st = fetch_receiver_status(&c, &ip).await.ok()?;
            Some((ip, st))
        }));
    }

    let mut found = HashMap::new();
    for h in handles {
        if let Ok(Some((ip, st))) = h.await {
            found.insert(ip, st);
        }
    }
    found
}

pub async fn post_receiver_privacy(
    client: &Client,
    ip: &str,
    enabled: bool,
    camera_did: Option<&str>,
) -> Result<AndroidReceiverStatus, String> {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/privacy");
    let mut body = json!({ "enabled": enabled });
    if let Some(did) = camera_did {
        body["cameraDid"] = json!(did);
    }
    let resp = client
        .post(&url)
        .timeout(Duration::from_secs(4))
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let mut st: AndroidReceiverStatus = resp.json().await.map_err(|e| e.to_string())?;
    st.ip = ip.to_string();
    Ok(st)
}

pub async fn post_receiver_control(
    client: &Client,
    ip: &str,
    payload: &Value,
) -> Result<AndroidReceiverStatus, String> {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/control");
    let resp = client
        .post(&url)
        .timeout(Duration::from_secs(4))
        .json(payload)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let mut st: AndroidReceiverStatus = resp.json().await.map_err(|e| e.to_string())?;
    st.ip = ip.to_string();
    Ok(st)
}

pub async fn post_receiver_manual_record(
    client: &Client,
    ip: &str,
    camera_did: Option<&str>,
) -> Result<AndroidReceiverStatus, String> {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/manual-record");
    let body = match camera_did {
        Some(did) => json!({ "cameraDid": did }),
        None => json!({}),
    };
    let resp = client
        .post(&url)
        .timeout(Duration::from_secs(4))
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let mut st: AndroidReceiverStatus = resp.json().await.map_err(|e| e.to_string())?;
    st.ip = ip.to_string();
    Ok(st)
}

pub async fn fetch_receiver_clips(
    client: &Client,
    ip: &str,
    device_name: &str,
) -> Result<Vec<RemoteClipItem>, String> {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/clips");
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let val: Value = resp.json().await.map_err(|e| e.to_string())?;
    let dev = val["device"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(device_name)
        .to_string();
    let arr = val["clips"].as_array().cloned().unwrap_or_default();
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        if let Ok(mut clip) = serde_json::from_value::<RemoteClipItem>(item) {
            clip.device_ip = ip.to_string();
            clip.device_name = dev.clone();
            out.push(clip);
        }
    }
    Ok(out)
}

pub async fn delete_receiver_clip(
    client: &Client,
    ip: &str,
    clip_id: &str,
) -> Result<AndroidReceiverStatus, String> {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/clips/{clip_id}/delete");
    let resp = client
        .post(&url)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let mut st: AndroidReceiverStatus = resp.json().await.map_err(|e| e.to_string())?;
    st.ip = ip.to_string();
    Ok(st)
}

pub async fn delete_receiver_clips_batch(
    client: &Client,
    ip: &str,
    ids: &[String],
) -> Result<AndroidReceiverStatus, String> {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/clips/delete-batch");
    let resp = client
        .post(&url)
        .timeout(Duration::from_secs(8))
        .json(&json!({ "ids": ids }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let mut st: AndroidReceiverStatus = resp.json().await.map_err(|e| e.to_string())?;
    st.ip = ip.to_string();
    Ok(st)
}

pub async fn clear_receiver_clips(
    client: &Client,
    ip: &str,
    include_protected: bool,
) -> Result<AndroidReceiverStatus, String> {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/clips/clear");
    let resp = client
        .post(&url)
        .timeout(Duration::from_secs(10))
        .json(&json!({ "includeProtected": include_protected }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let mut st: AndroidReceiverStatus = resp.json().await.map_err(|e| e.to_string())?;
    st.ip = ip.to_string();
    Ok(st)
}

pub async fn toggle_receiver_clip_protect(
    client: &Client,
    ip: &str,
    clip_id: &str,
) -> Result<bool, String> {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/clips/{clip_id}/protect");
    let resp = client
        .post(&url)
        .timeout(Duration::from_secs(4))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let val: Value = resp.json().await.map_err(|e| e.to_string())?;
    Ok(val["protected"].as_bool().unwrap_or(false))
}

pub async fn download_receiver_clip(
    client: &Client,
    ip: &str,
    clip_id: &str,
    file_name: &str,
) -> Result<String, String> {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/clips/{clip_id}/video.mp4");
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    let safe_name: String = file_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '.')
        .collect();
    let final_name = if safe_name.ends_with(".mp4") {
        safe_name
    } else {
        format!("{clip_id}.mp4")
    };
    let dest = HubConfig::videos_dir().join(final_name);
    std::fs::write(&dest, &bytes).map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().into_owned())
}
