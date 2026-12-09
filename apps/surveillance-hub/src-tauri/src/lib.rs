mod config;
mod pprpc;
mod receivers;

use axum::{
    body::Body,
    extract::{Path as AxumPath, State as AxumState},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use bytes::Bytes;
use chrono::Local;
use config::HubConfig;
use pprpc::{
    discover_cameras_blocking, CameraWorkerHandle, CMD_FLIP_SET, CMD_NIGHT_SET, CMD_SETRES,
};
use receivers::{
    clear_receiver_clips, delete_receiver_clip, delete_receiver_clips_batch,
    discover_all_receivers, download_receiver_clip, fetch_receiver_clips, fetch_receiver_status,
    post_receiver_control, post_receiver_manual_record, post_receiver_privacy,
    toggle_receiver_clip_protect, AndroidReceiverStatus, RemoteClipItem, ANDROID_PORT,
};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, State,
};
use tokio::sync::{mpsc, Mutex};
use tokio_stream::wrappers::ReceiverStream;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CameraView {
    pub did: String,
    pub name: String,
    pub ip: String,
    pub firmware: String,
    pub privacy_mode: bool,
    pub connected: bool,
    pub via_android: Option<String>,
    pub fps: f32,
    pub battery: Option<u8>,
    pub night_mode: u32,
    pub flip_mode: u32,
    pub resolution: u32,
    pub is_recording: bool,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStatusPayload {
    pub media_base_url: String,
    pub cameras: Vec<CameraView>,
    pub receivers: Vec<AndroidReceiverStatus>,
    pub all_privacy: bool,
    pub total_clips: u64,
    pub total_storage_bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipRef {
    pub device_ip: String,
    pub clip_id: String,
}

pub struct SharedHub {
    pub http: Client,
    pub config: Mutex<HubConfig>,
    pub cameras: Mutex<HashMap<String, Arc<CameraWorkerHandle>>>,
    pub receivers: Mutex<HashMap<String, AndroidReceiverStatus>>,
    pub media_base_url: Mutex<String>,
}

impl SharedHub {
    fn new() -> Arc<Self> {
        let http = Client::builder()
            .pool_idle_timeout(std::time::Duration::from_secs(30))
            .build()
            .expect("reqwest client");
        Arc::new(Self {
            http,
            config: Mutex::new(HubConfig::load()),
            cameras: Mutex::new(HashMap::new()),
            receivers: Mutex::new(HashMap::new()),
            media_base_url: Mutex::new(String::new()),
        })
    }

    async fn find_relay_receiver(&self, did: &str, cam_ip: &str) -> Option<String> {
        let rx = self.receivers.lock().await;
        for (r_ip, info) in rx.iter() {
            if info.privacy_mode {
                continue;
            }
            if info
                .cameras
                .iter()
                .any(|c| !c.paused && (c.did == did || c.ip == cam_ip) && c.connection_state == "STREAMING")
            {
                return Some(r_ip.clone());
            }
            if info.cameras.is_empty()
                && (info.camera_did == did || info.camera_ip == cam_ip)
                && info.connection_state == "STREAMING"
            {
                return Some(r_ip.clone());
            }
        }
        None
    }

    async fn snapshot_status(&self) -> HubStatusPayload {
        let cfg = self.config.lock().await.clone();
        let cams_map = self.cameras.lock().await;
        let rx_map = self.receivers.lock().await;
        let media_base = self.media_base_url.lock().await.clone();

        let mut workers: Vec<Arc<CameraWorkerHandle>> = cams_map.values().cloned().collect();
        workers.sort_by(|a, b| {
            let ma = a.snapshot_metrics();
            let mb = b.snapshot_metrics();
            ma.ip.cmp(&mb.ip)
        });

        let mut cam_views = Vec::with_capacity(workers.len());
        for (idx, w) in workers.iter().enumerate() {
            let m = w.snapshot_metrics();
            let name = cfg
                .camera_names
                .get(&m.did)
                .filter(|s| !s.trim().is_empty())
                .cloned()
                .unwrap_or_else(|| format!("Camera {}", idx + 1));

            let mut relay_ip: Option<String> = None;
            let mut rx_fps: Option<f32> = None;
            let mut rx_bat: Option<u8> = None;
            let mut rx_rec = false;
            for (r_ip, info) in rx_map.iter() {
                if info.privacy_mode {
                    continue;
                }
                if let Some(rc) = info.cameras.iter().find(|c| c.did == m.did || c.ip == m.ip) {
                    if !rc.paused && rc.connection_state == "STREAMING" {
                        relay_ip = Some(r_ip.clone());
                        rx_fps = Some(rc.fps as f32);
                        rx_bat = rc.battery_percent;
                        rx_rec = rc.is_recording;
                        break;
                    }
                } else if info.cameras.is_empty()
                    && (info.camera_did == m.did || info.camera_ip == m.ip)
                    && info.connection_state == "STREAMING"
                {
                    relay_ip = Some(r_ip.clone());
                    rx_rec = info.is_recording;
                    break;
                }
            }

            cam_views.push(CameraView {
                did: m.did,
                name,
                ip: m.ip,
                firmware: m.firmware,
                privacy_mode: m.privacy_mode,
                connected: relay_ip.is_some() || m.connected,
                via_android: relay_ip,
                fps: if m.fps > 0.1 {
                    (m.fps * 10.0).round() / 10.0
                } else {
                    rx_fps.map(|f| (f * 10.0).round() / 10.0).unwrap_or(0.0)
                },
                battery: m.battery.or(rx_bat),
                night_mode: m.night_mode,
                flip_mode: m.flip_mode,
                resolution: m.resolution,
                is_recording: rx_rec,
                error: m.error,
            });
        }

        let mut receivers_list: Vec<AndroidReceiverStatus> = rx_map.values().cloned().collect();
        receivers_list.sort_by(|a, b| a.device.cmp(&b.device).then(a.ip.cmp(&b.ip)));

        let total_clips: u64 = receivers_list.iter().map(|r| r.clip_count).sum();
        let total_storage_bytes: u64 = receivers_list.iter().map(|r| r.total_storage_bytes).sum();

        let all_cams_priv = !cam_views.is_empty() && cam_views.iter().all(|c| c.privacy_mode);
        let all_rx_priv = !receivers_list.is_empty() && receivers_list.iter().all(|r| r.privacy_mode);
        let all_privacy = if !cam_views.is_empty() && !receivers_list.is_empty() {
            all_cams_priv && all_rx_priv
        } else {
            all_cams_priv || all_rx_priv
        };

        HubStatusPayload {
            media_base_url: media_base,
            cameras: cam_views,
            receivers: receivers_list,
            all_privacy,
            total_clips,
            total_storage_bytes,
        }
    }

    async fn scan_all(&self) -> HubStatusPayload {
        let known_rx_ips = { self.config.lock().await.known_receiver_ips.clone() };
        let http = self.http.clone();

        let (cams_found, rx_found) = tokio::join!(
            tokio::task::spawn_blocking(|| discover_cameras_blocking(&[], 2400)),
            discover_all_receivers(&http, &known_rx_ips)
        );

        let cams = cams_found.unwrap_or_default();
        {
            let mut cfg = self.config.lock().await;
            let mut map = self.cameras.lock().await;
            for cam in cams {
                if let Some(existing) = map.get(&cam.did) {
                    existing.update_endpoint(cam.ip, cam.secret, cam.firmware);
                } else {
                    let priv_saved = *cfg.camera_privacy.get(&cam.did).unwrap_or(&false);
                    let night = *cfg.camera_night_mode.get(&cam.did).unwrap_or(&3);
                    let flip = *cfg.camera_flip_mode.get(&cam.did).unwrap_or(&1);
                    let res = *cfg.camera_resolution.get(&cam.did).unwrap_or(&15);
                    let h = CameraWorkerHandle::spawn(cam.clone(), priv_saved, night, flip, res);
                    map.insert(cam.did, Arc::new(h));
                }
            }
            for ip in rx_found.keys() {
                if !cfg.known_receiver_ips.contains(ip) {
                    cfg.known_receiver_ips.push(ip.clone());
                }
            }
            cfg.save();
        }
        {
            let mut rx_map = self.receivers.lock().await;
            *rx_map = rx_found;
        }

        // Sync custom camera names to discovered receivers
        let names = { self.config.lock().await.camera_names.clone() };
        if !names.is_empty() {
            let ips: Vec<String> = self.receivers.lock().await.keys().cloned().collect();
            let payload = json!({ "cameraNames": names });
            for ip in ips {
                let _ = post_receiver_control(&self.http, &ip, &payload).await;
            }
        }

        self.snapshot_status().await
    }

    async fn refresh_receivers(&self) {
        let ips: Vec<String> = self.receivers.lock().await.keys().cloned().collect();
        let mut handles = Vec::new();
        for ip in ips {
            let c = self.http.clone();
            handles.push(tokio::spawn(async move {
                let res = fetch_receiver_status(&c, &ip).await;
                (ip, res)
            }));
        }
        let mut updated = Vec::new();
        for h in handles {
            if let Ok((ip, Ok(st))) = h.await {
                updated.push((ip, st));
            }
        }
        let mut rx_map = self.receivers.lock().await;
        for (ip, st) in updated {
            rx_map.insert(ip, st);
        }
    }
}

// =========================================================================
// Embedded 127.0.0.1 Axum Media Proxy (MJPEG + Android Clip Thumbs & MP4s)
// =========================================================================

async fn spawn_media_server(hub: Arc<SharedHub>) -> String {
    let app = Router::new()
        .route("/cam/{did}/stream.mjpg", get(handle_cam_mjpeg))
        .route("/rx/{ip}/clips/{id}/thumb.jpg", get(handle_rx_thumb))
        .route("/rx/{ip}/clips/{id}/video.mp4", get(handle_rx_video))
        .with_state(hub.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback media proxy");
    let port = listener.local_addr().unwrap().port();
    let base = format!("http://127.0.0.1:{port}");
    *hub.media_base_url.lock().await = base.clone();

    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    base
}

async fn handle_cam_mjpeg(
    AxumState(hub): AxumState<Arc<SharedHub>>,
    AxumPath(did): AxumPath<String>,
) -> Response {
    let worker = { hub.cameras.lock().await.get(&did).cloned() };
    let Some(worker) = worker else {
        return (StatusCode::NOT_FOUND, "camera not found").into_response();
    };
    let m = worker.snapshot_metrics();
    if m.privacy_mode {
        return (StatusCode::LOCKED, "privacy mode active").into_response();
    }

    // Prefer relaying from an active Android receiver so PC & Android share the camera's TCP slot
    if let Some(rx_ip) = hub.find_relay_receiver(&did, &m.ip).await {
        let url = format!("http://{rx_ip}:{ANDROID_PORT}/stream.mjpg?did={did}");
        if let Ok(resp) = hub
            .http
            .get(&url)
            .timeout(std::time::Duration::from_secs(6))
            .send()
            .await
        {
            if resp.status().is_success() {
                let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(8);
                let w_clone = worker.clone();
                tokio::spawn(async move {
                    let mut r = resp;
                    while !w_clone.snapshot_metrics().privacy_mode {
                        match r.chunk().await {
                            Ok(Some(chunk)) => {
                                if tx.send(Ok(chunk)).await.is_err() {
                                    break;
                                }
                            }
                            _ => break,
                        }
                    }
                });
                return Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CACHE_CONTROL, "no-store, no-cache, must-revalidate")
                    .header(
                        header::CONTENT_TYPE,
                        "multipart/x-mixed-replace; boundary=frame",
                    )
                    .body(Body::from_stream(ReceiverStream::new(rx)))
                    .unwrap();
            }
        }
    }

    // Direct Rust PPRPC worker MJPEG stream
    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(4);
    tokio::spawn(async move {
        let _guard = worker.acquire_viewer();
        let mut watch_rx = worker.frame_tx.subscribe();
        loop {
            if worker.snapshot_metrics().privacy_mode {
                break;
            }
            let latest = watch_rx.borrow().clone();
            if let Some(jpg) = latest {
                let mut part = Vec::with_capacity(jpg.len() + 96);
                part.extend_from_slice(
                    format!(
                        "--frame\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                        jpg.len()
                    )
                    .as_bytes(),
                );
                part.extend_from_slice(&jpg);
                part.extend_from_slice(b"\r\n");
                if tx.send(Ok(Bytes::from(part))).await.is_err() {
                    break;
                }
            }
            match tokio::time::timeout(std::time::Duration::from_secs(4), watch_rx.changed()).await
            {
                Ok(Ok(())) => {}
                Ok(Err(_)) => break,
                Err(_) => continue,
            }
        }
    });

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CACHE_CONTROL, "no-store, no-cache, must-revalidate")
        .header(
            header::CONTENT_TYPE,
            "multipart/x-mixed-replace; boundary=frame",
        )
        .body(Body::from_stream(ReceiverStream::new(rx)))
        .unwrap()
}

async fn handle_rx_thumb(
    AxumState(hub): AxumState<Arc<SharedHub>>,
    AxumPath((ip, id)): AxumPath<(String, String)>,
) -> Response {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/clips/{id}/thumb.jpg");
    match hub
        .http
        .get(&url)
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.bytes().await {
            Ok(bytes) => Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "image/jpeg")
                .header(header::CACHE_CONTROL, "max-age=300")
                .body(Body::from(bytes))
                .unwrap(),
            Err(_) => StatusCode::BAD_GATEWAY.into_response(),
        },
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn handle_rx_video(
    AxumState(hub): AxumState<Arc<SharedHub>>,
    AxumPath((ip, id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let url = format!("http://{ip}:{ANDROID_PORT}/api/clips/{id}/video.mp4");
    let mut req = hub.http.get(&url);
    if let Some(range) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        req = req.header(header::RANGE, range);
    }
    let Ok(resp) = req.send().await else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::OK);
    let content_len = resp
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let content_range = resp
        .headers()
        .get(header::CONTENT_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(String::from);

    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(16);
    tokio::spawn(async move {
        let mut r = resp;
        while let Ok(Some(chunk)) = r.chunk().await {
            if tx.send(Ok(chunk)).await.is_err() {
                break;
            }
        }
    });

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "video/mp4")
        .header(header::ACCEPT_RANGES, "bytes");
    if let Some(cl) = content_len {
        builder = builder.header(header::CONTENT_LENGTH, cl);
    }
    if let Some(cr) = content_range {
        builder = builder.header(header::CONTENT_RANGE, cr);
    }
    builder
        .body(Body::from_stream(ReceiverStream::new(rx)))
        .unwrap()
}

// =========================================================================
// Tauri IPC Commands
// =========================================================================

#[tauri::command]
async fn scan_network(state: State<'_, Arc<SharedHub>>) -> Result<HubStatusPayload, String> {
    Ok(state.scan_all().await)
}

#[tauri::command]
async fn get_hub_state(state: State<'_, Arc<SharedHub>>) -> Result<HubStatusPayload, String> {
    state.refresh_receivers().await;
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn set_all_privacy(
    state: State<'_, Arc<SharedHub>>,
    enabled: bool,
) -> Result<HubStatusPayload, String> {
    {
        let mut cfg = state.config.lock().await;
        let cams = state.cameras.lock().await;
        for (did, w) in cams.iter() {
            cfg.camera_privacy.insert(did.clone(), enabled);
            w.set_privacy(enabled);
        }
        cfg.save();
    }
    let ips: Vec<String> = state.receivers.lock().await.keys().cloned().collect();
    let mut handles = Vec::new();
    for ip in ips {
        let http = state.http.clone();
        handles.push(tokio::spawn(async move {
            let res = post_receiver_privacy(&http, &ip, enabled, None).await;
            (ip, res)
        }));
    }
    for h in handles {
        if let Ok((ip, Ok(st))) = h.await {
            state.receivers.lock().await.insert(ip, st);
        }
    }
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn set_camera_privacy(
    state: State<'_, Arc<SharedHub>>,
    did: String,
    enabled: bool,
) -> Result<HubStatusPayload, String> {
    {
        let mut cfg = state.config.lock().await;
        cfg.camera_privacy.insert(did.clone(), enabled);
        cfg.save();
    }
    if let Some(w) = state.cameras.lock().await.get(&did).cloned() {
        w.set_privacy(enabled);
    }
    let ips: Vec<String> = state.receivers.lock().await.keys().cloned().collect();
    for ip in ips {
        if let Ok(st) = post_receiver_privacy(&state.http, &ip, enabled, Some(&did)).await {
            state.receivers.lock().await.insert(ip, st);
        }
    }
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn send_camera_control(
    state: State<'_, Arc<SharedHub>>,
    did: String,
    night_mode: Option<u32>,
    flip_mode: Option<u32>,
    resolution: Option<u32>,
) -> Result<HubStatusPayload, String> {
    {
        let mut cfg = state.config.lock().await;
        if let Some(n) = night_mode {
            cfg.camera_night_mode.insert(did.clone(), n);
        }
        if let Some(f) = flip_mode {
            cfg.camera_flip_mode.insert(did.clone(), f);
        }
        if let Some(r) = resolution {
            cfg.camera_resolution.insert(did.clone(), r);
        }
        cfg.save();
    }

    let mut payload = json!({ "cameraDid": did });
    if let Some(n) = night_mode {
        payload["nightMode"] = json!(n);
    }
    if let Some(f) = flip_mode {
        payload["flipMode"] = json!(f);
    }
    if let Some(r) = resolution {
        payload["resolution"] = json!(r);
    }

    // Forward to every Android receiver first (so whichever holds the socket applies it instantly)
    let mut applied_via_rx = false;
    let ips: Vec<String> = state.receivers.lock().await.keys().cloned().collect();
    for ip in ips {
        if let Ok(st) = post_receiver_control(&state.http, &ip, &payload).await {
            applied_via_rx = true;
            state.receivers.lock().await.insert(ip, st);
        }
    }

    if let Some(w) = state.cameras.lock().await.get(&did).cloned() {
        if !applied_via_rx || w.snapshot_metrics().connected {
            if let Some(n) = night_mode {
                w.send_control(CMD_NIGHT_SET, n);
            }
            if let Some(f) = flip_mode {
                w.send_control(CMD_FLIP_SET, f);
            }
            if let Some(r) = resolution {
                w.send_control(CMD_SETRES, r);
            }
        } else if let Ok(mut m) = w.metrics.lock() {
            if let Some(n) = night_mode {
                m.night_mode = n;
            }
            if let Some(f) = flip_mode {
                m.flip_mode = f;
            }
            if let Some(r) = resolution {
                m.resolution = r;
            }
        }
    }

    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn rename_camera(
    state: State<'_, Arc<SharedHub>>,
    did: String,
    name: String,
) -> Result<HubStatusPayload, String> {
    let trimmed = name.trim().to_string();
    if trimmed.is_empty() {
        return Err("Camera name cannot be empty".into());
    }
    let names_map = {
        let mut cfg = state.config.lock().await;
        cfg.camera_names.insert(did.clone(), trimmed);
        cfg.save();
        cfg.camera_names.clone()
    };
    let payload = json!({ "cameraNames": names_map });
    let ips: Vec<String> = state.receivers.lock().await.keys().cloned().collect();
    for ip in ips {
        if let Ok(st) = post_receiver_control(&state.http, &ip, &payload).await {
            state.receivers.lock().await.insert(ip, st);
        }
    }
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn save_camera_snapshot(
    state: State<'_, Arc<SharedHub>>,
    did: String,
) -> Result<String, String> {
    let worker = state
        .cameras
        .lock()
        .await
        .get(&did)
        .cloned()
        .ok_or_else(|| "Camera not found".to_string())?;
    let jpg = worker
        .latest_jpeg()
        .ok_or_else(|| "No frame captured yet — wait for live preview".to_string())?;
    let stamp = Local::now().format("%Y%m%d_%H%M%S");
    let suffix: String = did.chars().rev().take(6).collect::<String>().chars().rev().collect();
    let out = HubConfig::snapshot_dir().join(format!("cam_{suffix}_{stamp}.jpg"));
    std::fs::write(&out, jpg.as_slice()).map_err(|e| e.to_string())?;
    Ok(out.to_string_lossy().into_owned())
}

#[tauri::command]
async fn trigger_manual_record(
    state: State<'_, Arc<SharedHub>>,
    camera_did: Option<String>,
    receiver_ip: Option<String>,
) -> Result<HubStatusPayload, String> {
    let targets: Vec<String> = match receiver_ip {
        Some(ip) if !ip.is_empty() => vec![ip],
        _ => state.receivers.lock().await.keys().cloned().collect(),
    };
    if targets.is_empty() {
        return Err("No connected mobile Surveillance Camera app found on WiFi".into());
    }
    for ip in targets {
        if let Ok(st) = post_receiver_manual_record(&state.http, &ip, camera_did.as_deref()).await {
            state.receivers.lock().await.insert(ip, st);
        }
    }
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn set_receiver_privacy(
    state: State<'_, Arc<SharedHub>>,
    ip: String,
    enabled: bool,
    camera_did: Option<String>,
) -> Result<HubStatusPayload, String> {
    let st = post_receiver_privacy(&state.http, &ip, enabled, camera_did.as_deref()).await?;
    state.receivers.lock().await.insert(ip, st);
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn update_receiver_control(
    state: State<'_, Arc<SharedHub>>,
    ip: String,
    payload: Value,
) -> Result<HubStatusPayload, String> {
    let st = post_receiver_control(&state.http, &ip, &payload).await?;
    state.receivers.lock().await.insert(ip, st);
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn list_all_recordings(
    state: State<'_, Arc<SharedHub>>,
    device_ip: Option<String>,
) -> Result<Vec<RemoteClipItem>, String> {
    let targets: Vec<(String, String)> = {
        let rx = state.receivers.lock().await;
        match device_ip.as_deref().filter(|s| !s.is_empty()) {
            Some(ip) => rx
                .get(ip)
                .map(|r| vec![(ip.to_string(), r.device.clone())])
                .unwrap_or_default(),
            None => rx
                .iter()
                .map(|(ip, r)| (ip.clone(), r.device.clone()))
                .collect(),
        }
    };

    let mut handles = Vec::new();
    for (ip, dev) in targets {
        let http = state.http.clone();
        handles.push(tokio::spawn(async move {
            fetch_receiver_clips(&http, &ip, &dev).await.unwrap_or_default()
        }));
    }

    let mut all = Vec::new();
    for h in handles {
        if let Ok(mut list) = h.await {
            all.append(&mut list);
        }
    }
    all.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
    Ok(all)
}

#[tauri::command]
async fn delete_recording(
    state: State<'_, Arc<SharedHub>>,
    device_ip: String,
    clip_id: String,
) -> Result<HubStatusPayload, String> {
    let st = delete_receiver_clip(&state.http, &device_ip, &clip_id).await?;
    state.receivers.lock().await.insert(device_ip, st);
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn delete_recordings_batch(
    state: State<'_, Arc<SharedHub>>,
    items: Vec<ClipRef>,
) -> Result<HubStatusPayload, String> {
    let mut grouped: HashMap<String, Vec<String>> = HashMap::new();
    for item in items {
        grouped
            .entry(item.device_ip)
            .or_default()
            .push(item.clip_id);
    }
    for (ip, ids) in grouped {
        if let Ok(st) = delete_receiver_clips_batch(&state.http, &ip, &ids).await {
            state.receivers.lock().await.insert(ip, st);
        }
    }
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn clear_device_recordings(
    state: State<'_, Arc<SharedHub>>,
    device_ip: String,
    include_protected: bool,
) -> Result<HubStatusPayload, String> {
    let st = clear_receiver_clips(&state.http, &device_ip, include_protected).await?;
    state.receivers.lock().await.insert(device_ip, st);
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn clear_all_devices_recordings(
    state: State<'_, Arc<SharedHub>>,
    include_protected: bool,
) -> Result<HubStatusPayload, String> {
    let ips: Vec<String> = state.receivers.lock().await.keys().cloned().collect();
    for ip in ips {
        if let Ok(st) = clear_receiver_clips(&state.http, &ip, include_protected).await {
            state.receivers.lock().await.insert(ip, st);
        }
    }
    Ok(state.snapshot_status().await)
}

#[tauri::command]
async fn toggle_protect_recording(
    state: State<'_, Arc<SharedHub>>,
    device_ip: String,
    clip_id: String,
) -> Result<bool, String> {
    toggle_receiver_clip_protect(&state.http, &device_ip, &clip_id).await
}

#[tauri::command]
async fn download_recording(
    state: State<'_, Arc<SharedHub>>,
    device_ip: String,
    clip_id: String,
    file_name: String,
) -> Result<String, String> {
    download_receiver_clip(&state.http, &device_ip, &clip_id, &file_name).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let hub = SharedHub::new();

    tauri::Builder::default()
        .manage(hub.clone())
        .setup(move |app| {
            let hub_boot = hub.clone();
            tauri::async_runtime::spawn(async move {
                spawn_media_server(hub_boot.clone()).await;
                hub_boot.scan_all().await;
            });

            let show_item =
                MenuItem::with_id(app, "show", "Open Surveillance Camera Hub", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("Surveillance Camera Hub")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        if let Some(w) = tray.app_handle().get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            tray_builder.build(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            scan_network,
            get_hub_state,
            set_all_privacy,
            set_camera_privacy,
            send_camera_control,
            rename_camera,
            save_camera_snapshot,
            trigger_manual_record,
            set_receiver_privacy,
            update_receiver_control,
            list_all_recordings,
            delete_recording,
            delete_recordings_batch,
            clear_device_recordings,
            clear_all_devices_recordings,
            toggle_protect_recording,
            download_recording,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Surveillance Camera Hub");
}
