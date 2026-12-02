use crate::models::{
    AddDownloadRequest, AppSettings, DownloadStatus, DownloadTask, PersistedState, ProbeRequest,
    ProbeResult, RefreshLinkRequest, SegmentState, StateSnapshot, DEFAULT_USER_AGENT,
};
use chrono::Utc;
use futures_util::StreamExt;
use percent_encoding::percent_decode_str;
use reqwest::header::{
    HeaderMap, HeaderValue, ACCEPT_RANGES, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE,
    CONTENT_TYPE, COOKIE, ETAG, RANGE, REFERER, USER_AGENT,
};
use reqwest::Client;
use std::collections::HashMap;
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::fs::{self, OpenOptions};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};
use tokio::sync::{watch, Mutex, RwLock};
use url::Url;
use uuid::Uuid;

const MIN_SPLIT_REMAINING: u64 = 2 * 1024 * 1024; // 2 MiB
const MIN_SEGMENTED_SIZE: u64 = 1 * 1024 * 1024; // 1 MiB
const MAX_RETRIES: usize = 5;

struct LiveSegment {
    index: usize,
    start: u64,
    end: Arc<AtomicU64>,
    downloaded: Arc<AtomicU64>,
    done: Arc<AtomicBool>,
    active: Arc<AtomicBool>,
    speed_bps: Arc<AtomicU64>,
}

struct RunningControl {
    cancel_tx: watch::Sender<bool>,
}

pub struct DownloadEngine {
    app: AppHandle,
    client: Client,
    state_path: PathBuf,
    settings: RwLock<AppSettings>,
    close_to_tray_flag: AtomicBool,
    tasks: RwLock<Vec<DownloadTask>>,
    running: Mutex<HashMap<String, RunningControl>>,
    persist_lock: Mutex<()>,
}

impl DownloadEngine {
    pub fn new(app: AppHandle) -> Arc<Self> {
        let state_dir = dirs::data_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("NanamiDownloadManager");
        let _ = std::fs::create_dir_all(&state_dir);
        let state_path = state_dir.join("state.json");

        let mut persisted = Self::load_state(&state_path);
        // Any task that was active before app exit becomes Paused (ready to resume!)
        for task in &mut persisted.tasks {
            if matches!(
                task.status,
                DownloadStatus::Downloading
                    | DownloadStatus::Connecting
                    | DownloadStatus::Assembling
            ) {
                task.status = DownloadStatus::Paused;
                task.speed_bps = 0;
                task.eta_seconds = None;
                task.active_connections = 0;
                for seg in &mut task.segments {
                    seg.active = false;
                    seg.speed_bps = 0;
                }
            }
        }

        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::limited(10))
            .connect_timeout(Duration::from_secs(20))
            .pool_max_idle_per_host(16)
            .build()
            .expect("failed to build reqwest client");

        let initial_close_to_tray = persisted.settings.close_to_tray;
        let engine = Arc::new(Self {
            app,
            client,
            state_path,
            settings: RwLock::new(persisted.settings),
            close_to_tray_flag: AtomicBool::new(initial_close_to_tray),
            tasks: RwLock::new(persisted.tasks),
            running: Mutex::new(HashMap::new()),
            persist_lock: Mutex::new(()),
        });

        engine
    }

    pub fn should_close_to_tray(&self) -> bool {
        self.close_to_tray_flag.load(Ordering::Relaxed)
    }

    fn load_state(path: &Path) -> PersistedState {
        if let Ok(raw) = std::fs::read_to_string(path) {
            if let Ok(parsed) = serde_json::from_str::<PersistedState>(&raw) {
                return parsed;
            }
        }
        PersistedState::default()
    }

    pub async fn persist(&self) {
        let _guard = self.persist_lock.lock().await;
        let snapshot = PersistedState {
            settings: self.settings.read().await.clone(),
            tasks: self.tasks.read().await.clone(),
        };
        if let Ok(json) = serde_json::to_string_pretty(&snapshot) {
            let tmp = self.state_path.with_extension("json.tmp");
            if fs::write(&tmp, json).await.is_ok() {
                let _ = fs::rename(&tmp, &self.state_path).await;
            }
        }
    }

    pub async fn snapshot(&self) -> StateSnapshot {
        let settings = self.settings.read().await.clone();
        let tasks = self.tasks.read().await.clone();
        let total_speed_bps = tasks
            .iter()
            .filter(|t| t.status == DownloadStatus::Downloading)
            .map(|t| t.speed_bps)
            .sum();
        let active_count = tasks
            .iter()
            .filter(|t| {
                matches!(
                    t.status,
                    DownloadStatus::Downloading
                        | DownloadStatus::Connecting
                        | DownloadStatus::Assembling
                )
            })
            .count();
        StateSnapshot {
            ipc_port: settings.ipc_port,
            settings,
            tasks,
            total_speed_bps,
            active_count,
        }
    }

    pub async fn emit_state(&self) {
        let snap = self.snapshot().await;
        let _ = self.app.emit("ndm://state", &snap);
    }

    pub async fn get_settings(&self) -> AppSettings {
        self.settings.read().await.clone()
    }

    pub async fn update_settings(&self, mut new_settings: AppSettings) -> AppSettings {
        new_settings.default_connections = new_settings.default_connections.clamp(1, 16);
        new_settings.max_concurrent_downloads = new_settings.max_concurrent_downloads.clamp(1, 10);
        if new_settings.ipc_port == 0 {
            new_settings.ipc_port = crate::models::DEFAULT_IPC_PORT;
        }
        self.close_to_tray_flag
            .store(new_settings.close_to_tray, Ordering::Relaxed);
        {
            let mut s = self.settings.write().await;
            *s = new_settings.clone();
        }
        self.persist().await;
        self.emit_state().await;
        new_settings
    }

    fn build_headers(
        referer: Option<&str>,
        cookie: Option<&str>,
        user_agent: Option<&str>,
    ) -> HeaderMap {
        let mut headers = HeaderMap::new();
        let ua = user_agent
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(DEFAULT_USER_AGENT);
        if let Ok(v) = HeaderValue::from_str(ua) {
            headers.insert(USER_AGENT, v);
        }
        if let Some(r) = referer.filter(|s| !s.trim().is_empty()) {
            if let Ok(v) = HeaderValue::from_str(r) {
                headers.insert(REFERER, v);
            }
        }
        if let Some(c) = cookie.filter(|s| !s.trim().is_empty()) {
            if let Ok(v) = HeaderValue::from_str(c) {
                headers.insert(COOKIE, v);
            }
        }
        headers
    }

    pub async fn probe_url(&self, req: ProbeRequest) -> Result<ProbeResult, String> {
        let url_str = req.url.trim().to_string();
        if !url_str.starts_with("http://") && !url_str.starts_with("https://") {
            return Err("URL must start with http:// or https://".into());
        }

        let headers = Self::build_headers(
            req.referer.as_deref(),
            req.cookie.as_deref(),
            req.user_agent.as_deref(),
        );

        let mut final_url = url_str.clone();
        let mut total_bytes: Option<u64> = None;
        let mut supports_ranges = false;
        let mut mime_type: Option<String> = None;
        let mut etag: Option<String> = None;
        let mut disposition_name: Option<String> = None;
        let mut status_code: u16 = 0;

        // First try HEAD
        if let Ok(resp) = self
            .client
            .head(&url_str)
            .headers(headers.clone())
            .send()
            .await
        {
            status_code = resp.status().as_u16();
            if resp.status().is_success() {
                final_url = resp.url().to_string();
                if let Some(cl) = resp
                    .headers()
                    .get(CONTENT_LENGTH)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.parse::<u64>().ok())
                {
                    if cl > 0 {
                        total_bytes = Some(cl);
                    }
                }
                if let Some(ar) = resp.headers().get(ACCEPT_RANGES).and_then(|v| v.to_str().ok()) {
                    if ar.to_ascii_lowercase().contains("bytes") {
                        supports_ranges = true;
                    }
                }
                mime_type = resp
                    .headers()
                    .get(CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.split(';').next().unwrap_or(s).trim().to_string());
                etag = resp
                    .headers()
                    .get(ETAG)
                    .and_then(|v| v.to_str().ok())
                    .map(String::from);
                disposition_name = resp
                    .headers()
                    .get(CONTENT_DISPOSITION)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_content_disposition);
            }
        }

        // Fallback to GET Range: bytes=0-0 if HEAD was blocked or lacked size/range info
        if total_bytes.is_none() || !supports_ranges {
            let mut range_headers = headers.clone();
            range_headers.insert(RANGE, HeaderValue::from_static("bytes=0-0"));
            let resp = self
                .client
                .get(&url_str)
                .headers(range_headers)
                .send()
                .await
                .map_err(|e| format!("Network probe failed: {e}"))?;

            status_code = resp.status().as_u16();
            if !resp.status().is_success() && status_code != 206 {
                return Err(format!("Server returned HTTP {status_code}"));
            }
            final_url = resp.url().to_string();

            if status_code == 206 {
                supports_ranges = true;
                if let Some(cr) = resp.headers().get(CONTENT_RANGE).and_then(|v| v.to_str().ok()) {
                    if let Some(total) = parse_content_range_total(cr) {
                        total_bytes = Some(total);
                    }
                }
            } else if let Some(cl) = resp
                .headers()
                .get(CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok())
            {
                if cl > 0 {
                    total_bytes = Some(cl);
                }
            }

            if let Some(ar) = resp.headers().get(ACCEPT_RANGES).and_then(|v| v.to_str().ok()) {
                if ar.to_ascii_lowercase().contains("bytes") {
                    supports_ranges = true;
                }
            }
            if mime_type.is_none() {
                mime_type = resp
                    .headers()
                    .get(CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.split(';').next().unwrap_or(s).trim().to_string());
            }
            if etag.is_none() {
                etag = resp
                    .headers()
                    .get(ETAG)
                    .and_then(|v| v.to_str().ok())
                    .map(String::from);
            }
            if disposition_name.is_none() {
                disposition_name = resp
                    .headers()
                    .get(CONTENT_DISPOSITION)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_content_disposition);
            }
        }

        let raw_name = req
            .suggested_filename
            .filter(|s| !s.trim().is_empty())
            .or(disposition_name)
            .or_else(|| filename_from_url(&final_url))
            .or_else(|| filename_from_url(&url_str))
            .unwrap_or_else(|| "download.bin".into());

        let filename = sanitize_filename(&raw_name);
        let settings = self.settings.read().await.clone();
        let (suggested_category, suggested_save_dir) = route_category(&settings, &filename);

        Ok(ProbeResult {
            final_url,
            filename,
            total_bytes,
            supports_ranges,
            mime_type,
            etag,
            suggested_category,
            suggested_save_dir,
            status_code,
        })
    }

    pub async fn add_download(
        self: &Arc<Self>,
        req: AddDownloadRequest,
    ) -> Result<DownloadTask, String> {
        let probe = self
            .probe_url(ProbeRequest {
                url: req.url.clone(),
                referer: req.referer.clone(),
                cookie: req.cookie.clone(),
                user_agent: req.user_agent.clone(),
                suggested_filename: req.filename.clone(),
            })
            .await;

        let settings = self.settings.read().await.clone();
        let (final_url, base_filename, total_bytes, supports_ranges, mime_type, etag, auto_cat, auto_dir) =
            match probe {
                Ok(p) => (
                    p.final_url,
                    req.filename
                        .filter(|s| !s.trim().is_empty())
                        .map(|s| sanitize_filename(&s))
                        .unwrap_or(p.filename),
                    p.total_bytes,
                    p.supports_ranges,
                    p.mime_type,
                    p.etag,
                    p.suggested_category,
                    p.suggested_save_dir,
                ),
                Err(_) => {
                    let fallback = req
                        .filename
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| filename_from_url(&req.url))
                        .unwrap_or_else(|| "download.bin".into());
                    let clean = sanitize_filename(&fallback);
                    let (c, d) = route_category(&settings, &clean);
                    (req.url.clone(), clean, None, false, None, None, c, d)
                }
            };

        let save_dir = req
            .save_dir
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(auto_dir);
        let category = req
            .category
            .filter(|s| !s.trim().is_empty())
            .unwrap_or(auto_cat);

        fs::create_dir_all(&save_dir)
            .await
            .map_err(|e| format!("Cannot create save directory '{save_dir}': {e}"))?;

        let unique_filename = uniquify_filename(Path::new(&save_dir), &base_filename);
        let final_path = Path::new(&save_dir)
            .join(&unique_filename)
            .to_string_lossy()
            .to_string();
        let part_path = Path::new(&save_dir)
            .join(format!("{unique_filename}.ndmpart"))
            .to_string_lossy()
            .to_string();

        let max_connections = req
            .connections
            .unwrap_or(settings.default_connections)
            .clamp(1, 16);

        let segments = match total_bytes {
            Some(total) if supports_ranges && total >= MIN_SEGMENTED_SIZE && max_connections > 1 => {
                build_initial_segments(total, max_connections as usize)
            }
            Some(total) if total > 0 => vec![SegmentState {
                index: 0,
                start: 0,
                end: total - 1,
                downloaded: 0,
                done: false,
                active: false,
                speed_bps: 0,
            }],
            _ => Vec::new(),
        };

        let start_now = req.start_now.unwrap_or(true);
        let task = DownloadTask {
            id: Uuid::new_v4().to_string(),
            url: final_url,
            filename: unique_filename,
            save_dir,
            final_path,
            part_path,
            category,
            status: if start_now {
                DownloadStatus::Queued
            } else {
                DownloadStatus::Paused
            },
            total_bytes,
            downloaded_bytes: 0,
            speed_bps: 0,
            eta_seconds: None,
            supports_ranges,
            max_connections,
            active_connections: 0,
            segments,
            referer: req.referer,
            cookie: req.cookie,
            user_agent: req.user_agent,
            mime_type,
            etag,
            error: None,
            created_at: Utc::now().to_rfc3339(),
            completed_at: None,
        };

        {
            let mut tasks = self.tasks.write().await;
            tasks.insert(0, task.clone());
        }

        self.persist().await;
        self.emit_state().await;

        if start_now {
            self.schedule_queue().await;
        }

        Ok(task)
    }

    pub async fn resume_task(self: &Arc<Self>, id: &str) -> Result<(), String> {
        {
            let mut tasks = self.tasks.write().await;
            let Some(task) = tasks.iter_mut().find(|t| t.id == id) else {
                return Err("Download task not found".into());
            };
            if task.status == DownloadStatus::Completed {
                return Ok(());
            }
            if matches!(
                task.status,
                DownloadStatus::Downloading
                    | DownloadStatus::Connecting
                    | DownloadStatus::Assembling
            ) {
                return Ok(());
            }
            task.error = None;
            task.status = DownloadStatus::Queued;
        }
        self.persist().await;
        self.emit_state().await;
        self.schedule_queue().await;
        Ok(())
    }

    pub async fn pause_task(&self, id: &str) -> Result<(), String> {
        {
            let mut running = self.running.lock().await;
            if let Some(ctrl) = running.remove(id) {
                let _ = ctrl.cancel_tx.send(true);
            }
        }
        {
            let mut tasks = self.tasks.write().await;
            if let Some(task) = tasks.iter_mut().find(|t| t.id == id) {
                if !matches!(task.status, DownloadStatus::Completed | DownloadStatus::Error) {
                    task.status = DownloadStatus::Paused;
                    task.speed_bps = 0;
                    task.eta_seconds = None;
                    task.active_connections = 0;
                    for seg in &mut task.segments {
                        seg.active = false;
                        seg.speed_bps = 0;
                    }
                }
            }
        }
        self.persist().await;
        self.emit_state().await;
        Ok(())
    }

    pub async fn pause_all(&self) {
        let ids: Vec<String> = {
            let tasks = self.tasks.read().await;
            tasks
                .iter()
                .filter(|t| {
                    matches!(
                        t.status,
                        DownloadStatus::Downloading
                            | DownloadStatus::Connecting
                            | DownloadStatus::Queued
                    )
                })
                .map(|t| t.id.clone())
                .collect()
        };
        for id in ids {
            let _ = self.pause_task(&id).await;
        }
    }

    pub async fn resume_all(self: &Arc<Self>) {
        let ids: Vec<String> = {
            let tasks = self.tasks.read().await;
            tasks
                .iter()
                .filter(|t| matches!(t.status, DownloadStatus::Paused | DownloadStatus::Error))
                .map(|t| t.id.clone())
                .collect()
        };
        {
            let mut tasks = self.tasks.write().await;
            for task in tasks.iter_mut() {
                if ids.contains(&task.id) {
                    task.error = None;
                    task.status = DownloadStatus::Queued;
                }
            }
        }
        self.persist().await;
        self.emit_state().await;
        self.schedule_queue().await;
    }

    pub async fn refresh_link(self: &Arc<Self>, req: RefreshLinkRequest) -> Result<(), String> {
        let new_url = req.new_url.trim().to_string();
        if !new_url.starts_with("http://") && !new_url.starts_with("https://") {
            return Err("New URL must start with http:// or https://".into());
        }

        // Stop if currently running
        let _ = self.pause_task(&req.id).await;
        tokio::time::sleep(Duration::from_millis(120)).await;

        {
            let mut tasks = self.tasks.write().await;
            let Some(task) = tasks.iter_mut().find(|t| t.id == req.id) else {
                return Err("Download task not found".into());
            };
            task.url = new_url;
            if let Some(c) = req.cookie.filter(|s| !s.trim().is_empty()) {
                task.cookie = Some(c);
            }
            if let Some(r) = req.referer.filter(|s| !s.trim().is_empty()) {
                task.referer = Some(r);
            }
            if let Some(ua) = req.user_agent.filter(|s| !s.trim().is_empty()) {
                task.user_agent = Some(ua);
            }
            task.error = None;
        }

        self.persist().await;
        self.emit_state().await;

        if req.auto_resume.unwrap_or(true) {
            self.resume_task(&req.id).await?;
        }
        Ok(())
    }

    pub async fn remove_task(&self, id: &str, delete_files: bool) -> Result<(), String> {
        let _ = self.pause_task(id).await;
        tokio::time::sleep(Duration::from_millis(100)).await;

        let removed = {
            let mut tasks = self.tasks.write().await;
            if let Some(pos) = tasks.iter().position(|t| t.id == id) {
                Some(tasks.remove(pos))
            } else {
                None
            }
        };

        if let Some(task) = removed {
            let _ = fs::remove_file(&task.part_path).await;
            if delete_files {
                let _ = fs::remove_file(&task.final_path).await;
            }
        }

        self.persist().await;
        self.emit_state().await;
        Ok(())
    }

    pub async fn clear_completed(&self) {
        {
            let mut tasks = self.tasks.write().await;
            tasks.retain(|t| t.status != DownloadStatus::Completed);
        }
        self.persist().await;
        self.emit_state().await;
    }

    pub fn schedule_queue_bg(self: &Arc<Self>) {
        let engine = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            engine.schedule_queue().await;
        });
    }

    pub async fn schedule_queue(self: &Arc<Self>) {
        let max_conc = self.settings.read().await.max_concurrent_downloads as usize;
        let to_start: Vec<String> = {
            let tasks = self.tasks.read().await;
            let running = self.running.lock().await;
            let active = running.len();
            if active >= max_conc {
                Vec::new()
            } else {
                tasks
                    .iter()
                    .rev() // FIFO order for queued downloads
                    .filter(|t| t.status == DownloadStatus::Queued && !running.contains_key(&t.id))
                    .take(max_conc - active)
                    .map(|t| t.id.clone())
                    .collect()
            }
        };

        for id in to_start {
            self.spawn_download(id).await;
        }
    }

    async fn spawn_download(self: &Arc<Self>, id: String) {
        let (cancel_tx, cancel_rx) = watch::channel(false);
        {
            let mut running = self.running.lock().await;
            if running.contains_key(&id) {
                return;
            }
            running.insert(id.clone(), RunningControl { cancel_tx });
        }

        let engine = Arc::clone(self);
        tokio::spawn(async move {
            let result = engine.run_task(&id, cancel_rx).await;
            {
                let mut running = engine.running.lock().await;
                running.remove(&id);
            }

            if let Err(err) = result {
                let mut tasks = engine.tasks.write().await;
                if let Some(task) = tasks.iter_mut().find(|t| t.id == id) {
                    if task.status != DownloadStatus::Paused {
                        task.status = DownloadStatus::Error;
                        task.error = Some(err);
                        task.speed_bps = 0;
                        task.eta_seconds = None;
                        task.active_connections = 0;
                        for seg in &mut task.segments {
                            seg.active = false;
                            seg.speed_bps = 0;
                        }
                    }
                }
            }

            engine.persist().await;
            engine.emit_state().await;
            engine.schedule_queue_bg();
        });
    }

    async fn run_task(
        self: &Arc<Self>,
        id: &str,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let mut task = {
            let mut tasks = self.tasks.write().await;
            let Some(t) = tasks.iter_mut().find(|t| t.id == id) else {
                return Err("Task missing".into());
            };
            t.status = DownloadStatus::Connecting;
            t.error = None;
            t.clone()
        };
        self.emit_state().await;

        // Re-probe if size is unknown
        if task.total_bytes.is_none() {
            if let Ok(probe) = self
                .probe_url(ProbeRequest {
                    url: task.url.clone(),
                    referer: task.referer.clone(),
                    cookie: task.cookie.clone(),
                    user_agent: task.user_agent.clone(),
                    suggested_filename: Some(task.filename.clone()),
                })
                .await
            {
                task.url = probe.final_url;
                task.total_bytes = probe.total_bytes;
                task.supports_ranges = probe.supports_ranges;
                if task.segments.is_empty() {
                    if let Some(total) = probe.total_bytes {
                        if probe.supports_ranges
                            && total >= MIN_SEGMENTED_SIZE
                            && task.max_connections > 1
                        {
                            task.segments =
                                build_initial_segments(total, task.max_connections as usize);
                        } else if total > 0 {
                            task.segments = vec![SegmentState {
                                index: 0,
                                start: 0,
                                end: total - 1,
                                downloaded: 0,
                                done: false,
                                active: false,
                                speed_bps: 0,
                            }];
                        }
                    }
                }
                let mut tasks = self.tasks.write().await;
                if let Some(t) = tasks.iter_mut().find(|t| t.id == id) {
                    t.url = task.url.clone();
                    t.total_bytes = task.total_bytes;
                    t.supports_ranges = task.supports_ranges;
                    t.segments = task.segments.clone();
                }
            }
        }

        fs::create_dir_all(&task.save_dir)
            .await
            .map_err(|e| format!("Failed creating save folder: {e}"))?;

        if let Some(total) = task.total_bytes {
            if task.supports_ranges && total >= MIN_SEGMENTED_SIZE && !task.segments.is_empty() {
                self.run_segmented_download(id, task, total, cancel_rx).await
            } else {
                self.run_single_stream_download(id, task, cancel_rx).await
            }
        } else {
            self.run_single_stream_download(id, task, cancel_rx).await
        }
    }

    async fn run_single_stream_download(
        self: &Arc<Self>,
        id: &str,
        task: DownloadTask,
        mut cancel_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let headers = Self::build_headers(
            task.referer.as_deref(),
            task.cookie.as_deref(),
            task.user_agent.as_deref(),
        );

        let mut req_headers = headers;
        let existing_len = fs::metadata(&task.part_path)
            .await
            .map(|m| m.len())
            .unwrap_or(0);
        let resume_from = if task.supports_ranges && existing_len > 0 {
            req_headers.insert(
                RANGE,
                HeaderValue::from_str(&format!("bytes={existing_len}-")).unwrap(),
            );
            existing_len
        } else {
            0
        };

        let resp = self
            .client
            .get(&task.url)
            .headers(req_headers)
            .send()
            .await
            .map_err(|e| format!("Request failed: {e}"))?;

        let status = resp.status();
        if !status.is_success() && status.as_u16() != 206 {
            return Err(format!("Server returned HTTP {}", status.as_u16()));
        }

        let actual_resume = if status.as_u16() == 206 { resume_from } else { 0 };
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(actual_resume == 0)
            .open(&task.part_path)
            .await
            .map_err(|e| format!("Cannot open part file: {e}"))?;
        if actual_resume > 0 {
            file.seek(SeekFrom::Start(actual_resume))
                .await
                .map_err(|e| format!("Seek failed: {e}"))?;
        }

        {
            let mut tasks = self.tasks.write().await;
            if let Some(t) = tasks.iter_mut().find(|t| t.id == id) {
                t.status = DownloadStatus::Downloading;
                t.active_connections = 1;
                t.downloaded_bytes = actual_resume;
            }
        }
        self.emit_state().await;

        let mut downloaded = actual_resume;
        let mut stream = resp.bytes_stream();
        let mut last_tick = Instant::now();
        let mut bytes_since_tick: u64 = 0;

        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        let _ = file.flush().await;
                        return Ok(());
                    }
                }
                chunk_opt = stream.next() => {
                    match chunk_opt {
                        Some(Ok(bytes)) => {
                            file.write_all(&bytes).await.map_err(|e| format!("Disk write error: {e}"))?;
                            let n = bytes.len() as u64;
                            downloaded += n;
                            bytes_since_tick += n;

                            // Speed limit pacing
                            let limit_kbps = self.settings.read().await.speed_limit_kbps;
                            if limit_kbps > 0 {
                                let target_ms = (n as f64 / (limit_kbps as f64 * 1024.0)) * 1000.0;
                                if target_ms >= 1.0 {
                                    tokio::time::sleep(Duration::from_millis(target_ms as u64)).await;
                                }
                            }

                            let elapsed = last_tick.elapsed();
                            if elapsed >= Duration::from_millis(250) {
                                let speed = (bytes_since_tick as f64 / elapsed.as_secs_f64()) as u64;
                                {
                                    let mut tasks = self.tasks.write().await;
                                    if let Some(t) = tasks.iter_mut().find(|t| t.id == id) {
                                        t.downloaded_bytes = downloaded;
                                        t.speed_bps = speed;
                                        t.eta_seconds = t.total_bytes.and_then(|tot| {
                                            if speed > 0 && tot > downloaded {
                                                Some((tot - downloaded) / speed)
                                            } else {
                                                None
                                            }
                                        });
                                    }
                                }
                                self.emit_state().await;
                                last_tick = Instant::now();
                                bytes_since_tick = 0;
                            }
                        }
                        Some(Err(e)) => {
                            let _ = file.flush().await;
                            return Err(format!("Stream error: {e}"));
                        }
                        None => break,
                    }
                }
            }
        }

        file.flush()
            .await
            .map_err(|e| format!("Disk flush error: {e}"))?;
        drop(file);

        self.finalize_task(id, &task.part_path, &task.final_path, downloaded)
            .await
    }

    async fn run_segmented_download(
        self: &Arc<Self>,
        id: &str,
        task: DownloadTask,
        total_bytes: u64,
        cancel_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        // Pre-allocate destination .ndmpart directly on the target drive (zero C:->D: copy!)
        {
            let file = OpenOptions::new()
                .create(true)
                .read(true)
                .write(true)
                .open(&task.part_path)
                .await
                .map_err(|e| format!("Cannot open part file '{}': {e}", task.part_path))?;
            let meta = file
                .metadata()
                .await
                .map_err(|e| format!("Metadata error: {e}"))?;
            if meta.len() != total_bytes {
                file.set_len(total_bytes)
                    .await
                    .map_err(|e| format!("Disk pre-allocation failed: {e}"))?;
            }
        }

        let live_segments: Arc<Mutex<Vec<Arc<LiveSegment>>>> = Arc::new(Mutex::new(
            task.segments
                .iter()
                .map(|s| {
                    let seg_len = s.end.saturating_sub(s.start) + 1;
                    let is_done = s.done || s.downloaded >= seg_len;
                    Arc::new(LiveSegment {
                        index: s.index,
                        start: s.start,
                        end: Arc::new(AtomicU64::new(s.end)),
                        downloaded: Arc::new(AtomicU64::new(s.downloaded.min(seg_len))),
                        done: Arc::new(AtomicBool::new(is_done)),
                        active: Arc::new(AtomicBool::new(false)),
                        speed_bps: Arc::new(AtomicU64::new(0)),
                    })
                })
                .collect(),
        ));

        {
            let mut tasks = self.tasks.write().await;
            if let Some(t) = tasks.iter_mut().find(|t| t.id == id) {
                t.status = DownloadStatus::Downloading;
            }
        }
        self.emit_state().await;

        let shared_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let worker_count = (task.max_connections as usize).clamp(1, 16);
        let headers = Self::build_headers(
            task.referer.as_deref(),
            task.cookie.as_deref(),
            task.user_agent.as_deref(),
        );

        // Progress reporter task (emits 4x/sec + persists every ~1s)
        let reporter_stop = Arc::new(AtomicBool::new(false));
        let reporter_handle = {
            let engine = Arc::clone(self);
            let task_id = id.to_string();
            let segs = Arc::clone(&live_segments);
            let stop = Arc::clone(&reporter_stop);
            tokio::spawn(async move {
                let mut prev_total: u64 = {
                    let guard = segs.lock().await;
                    guard.iter().map(|s| s.downloaded.load(Ordering::Relaxed)).sum()
                };
                let mut last_time = Instant::now();
                let mut tick_count: u32 = 0;

                while !stop.load(Ordering::Relaxed) {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    if stop.load(Ordering::Relaxed) {
                        break;
                    }
                    let (seg_snapshots, current_total, active_conns) = {
                        let guard = segs.lock().await;
                        let mut snaps = Vec::with_capacity(guard.len());
                        let mut sum = 0u64;
                        let mut active = 0u8;
                        for s in guard.iter() {
                            let dl = s.downloaded.load(Ordering::Relaxed);
                            let act = s.active.load(Ordering::Relaxed);
                            if act {
                                active = active.saturating_add(1);
                            }
                            sum += dl;
                            snaps.push(SegmentState {
                                index: s.index,
                                start: s.start,
                                end: s.end.load(Ordering::Relaxed),
                                downloaded: dl,
                                done: s.done.load(Ordering::Relaxed),
                                active: act,
                                speed_bps: s.speed_bps.load(Ordering::Relaxed),
                            });
                        }
                        (snaps, sum, active)
                    };

                    let elapsed = last_time.elapsed().as_secs_f64().max(0.05);
                    let delta = current_total.saturating_sub(prev_total);
                    let speed = (delta as f64 / elapsed) as u64;
                    prev_total = current_total;
                    last_time = Instant::now();

                    {
                        let mut tasks = engine.tasks.write().await;
                        if let Some(t) = tasks.iter_mut().find(|t| t.id == task_id) {
                            t.downloaded_bytes = current_total.min(total_bytes);
                            t.speed_bps = speed;
                            t.active_connections = active_conns;
                            t.segments = seg_snapshots;
                            t.eta_seconds = if speed > 0 && total_bytes > current_total {
                                Some((total_bytes - current_total) / speed)
                            } else {
                                None
                            };
                        }
                    }

                    engine.emit_state().await;
                    tick_count = tick_count.wrapping_add(1);
                    if tick_count % 4 == 0 {
                        engine.persist().await;
                    }
                }
            })
        };

        // Spawn parallel workers with dynamic segment claiming & splitting
        let mut handles = Vec::with_capacity(worker_count);
        for _ in 0..worker_count {
            let client = self.client.clone();
            let url = task.url.clone();
            let part_path = task.part_path.clone();
            let headers = headers.clone();
            let segs = Arc::clone(&live_segments);
            let err_slot = Arc::clone(&shared_error);
            let mut rx = cancel_rx.clone();
            let engine_ref = Arc::clone(self);

            handles.push(tokio::spawn(async move {
                loop {
                    if *rx.borrow() || err_slot.lock().await.is_some() {
                        break;
                    }

                    // Claim an unclaimed unfinished segment, or dynamically split the largest active one!
                    let seg_opt = claim_or_split_segment(&segs).await;
                    let Some(seg) = seg_opt else {
                        break;
                    };

                    let res = download_segment(
                        &client,
                        &url,
                        &part_path,
                        &headers,
                        &seg,
                        &mut rx,
                        &engine_ref,
                        worker_count,
                    )
                    .await;

                    seg.active.store(false, Ordering::Relaxed);
                    seg.speed_bps.store(0, Ordering::Relaxed);

                    if let Err(e) = res {
                        let mut slot = err_slot.lock().await;
                        if slot.is_none() {
                            *slot = Some(e);
                        }
                        break;
                    }
                }
            }));
        }

        for h in handles {
            let _ = h.await;
        }

        reporter_stop.store(true, Ordering::Relaxed);
        let _ = reporter_handle.await;

        // Sync final segment snapshot into task
        let (final_segs, final_downloaded, all_done) = {
            let guard = live_segments.lock().await;
            let mut snaps = Vec::with_capacity(guard.len());
            let mut sum = 0u64;
            let mut done_all = true;
            for s in guard.iter() {
                let dl = s.downloaded.load(Ordering::Relaxed);
                let end = s.end.load(Ordering::Relaxed);
                let d = s.done.load(Ordering::Relaxed) || (s.start + dl > end);
                if !d {
                    done_all = false;
                }
                sum += dl;
                snaps.push(SegmentState {
                    index: s.index,
                    start: s.start,
                    end,
                    downloaded: dl,
                    done: d,
                    active: false,
                    speed_bps: 0,
                });
            }
            (snaps, sum, done_all)
        };

        {
            let mut tasks = self.tasks.write().await;
            if let Some(t) = tasks.iter_mut().find(|t| t.id == id) {
                t.downloaded_bytes = final_downloaded.min(total_bytes);
                t.segments = final_segs;
                t.active_connections = 0;
                t.speed_bps = 0;
                t.eta_seconds = None;
            }
        }

        if *cancel_rx.borrow() {
            return Ok(());
        }

        if let Some(err) = shared_error.lock().await.take() {
            return Err(err);
        }

        if !all_done || final_downloaded < total_bytes {
            return Err(format!(
                "Incomplete download ({final_downloaded}/{total_bytes} bytes). Click Refresh Link or Resume."
            ));
        }

        self.finalize_task(id, &task.part_path, &task.final_path, total_bytes)
            .await
    }

    async fn finalize_task(
        &self,
        id: &str,
        part_path: &str,
        final_path: &str,
        total_written: u64,
    ) -> Result<(), String> {
        {
            let mut tasks = self.tasks.write().await;
            if let Some(t) = tasks.iter_mut().find(|t| t.id == id) {
                t.status = DownloadStatus::Assembling;
                t.speed_bps = 0;
                t.active_connections = 0;
            }
        }
        self.emit_state().await;

        // Instant same-drive rename!
        if Path::new(final_path).exists() {
            let _ = fs::remove_file(final_path).await;
        }
        fs::rename(part_path, final_path)
            .await
            .map_err(|e| format!("Failed to finalize file: {e}"))?;

        {
            let mut tasks = self.tasks.write().await;
            if let Some(t) = tasks.iter_mut().find(|t| t.id == id) {
                t.status = DownloadStatus::Completed;
                t.downloaded_bytes = total_written;
                if t.total_bytes.is_none() {
                    t.total_bytes = Some(total_written);
                }
                t.speed_bps = 0;
                t.eta_seconds = Some(0);
                t.active_connections = 0;
                t.completed_at = Some(Utc::now().to_rfc3339());
                t.error = None;
            }
        }
        Ok(())
    }
}

async fn claim_or_split_segment(
    segs: &Arc<Mutex<Vec<Arc<LiveSegment>>>>,
) -> Option<Arc<LiveSegment>> {
    let mut guard = segs.lock().await;

    // 1. Grab any idle unfinished segment first
    for s in guard.iter() {
        if !s.done.load(Ordering::Relaxed) && !s.active.load(Ordering::Relaxed) {
            s.active.store(true, Ordering::Relaxed);
            return Some(Arc::clone(s));
        }
    }

    // 2. Dynamic IDM-style segment splitting: find active segment with largest remaining bytes
    let mut best_idx: Option<usize> = None;
    let mut best_rem: u64 = 0;
    for (idx, s) in guard.iter().enumerate() {
        if s.done.load(Ordering::Relaxed) {
            continue;
        }
        let end = s.end.load(Ordering::Relaxed);
        let cur = s.start + s.downloaded.load(Ordering::Relaxed);
        if cur <= end {
            let rem = end - cur + 1;
            if rem > best_rem {
                best_rem = rem;
                best_idx = Some(idx);
            }
        }
    }

    if let Some(idx) = best_idx {
        if best_rem >= MIN_SPLIT_REMAINING * 2 {
            let donor = Arc::clone(&guard[idx]);
            let old_end = donor.end.load(Ordering::Relaxed);
            let cur = donor.start + donor.downloaded.load(Ordering::Relaxed);
            let half = (old_end - cur) / 2;
            let split_point = cur + half;
            if split_point > cur && split_point < old_end {
                donor.end.store(split_point, Ordering::Relaxed);
                let new_seg = Arc::new(LiveSegment {
                    index: guard.len(),
                    start: split_point + 1,
                    end: Arc::new(AtomicU64::new(old_end)),
                    downloaded: Arc::new(AtomicU64::new(0)),
                    done: Arc::new(AtomicBool::new(false)),
                    active: Arc::new(AtomicBool::new(true)),
                    speed_bps: Arc::new(AtomicU64::new(0)),
                });
                guard.push(Arc::clone(&new_seg));
                return Some(new_seg);
            }
        }
    }

    None
}

#[allow(clippy::too_many_arguments)]
async fn download_segment(
    client: &Client,
    url: &str,
    part_path: &str,
    base_headers: &HeaderMap,
    seg: &Arc<LiveSegment>,
    cancel_rx: &mut watch::Receiver<bool>,
    engine: &Arc<DownloadEngine>,
    worker_count: usize,
) -> Result<(), String> {
    let mut attempt = 0usize;

    loop {
        if *cancel_rx.borrow() {
            return Ok(());
        }

        let cur_offset = seg.start + seg.downloaded.load(Ordering::Relaxed);
        let cur_end = seg.end.load(Ordering::Relaxed);
        if cur_offset > cur_end {
            seg.done.store(true, Ordering::Relaxed);
            return Ok(());
        }

        let mut headers = base_headers.clone();
        headers.insert(
            RANGE,
            HeaderValue::from_str(&format!("bytes={cur_offset}-{cur_end}")).unwrap(),
        );

        let resp_res = client.get(url).headers(headers).send().await;
        let resp = match resp_res {
            Ok(r) => r,
            Err(e) => {
                attempt += 1;
                if attempt > MAX_RETRIES {
                    return Err(format!("Connection failed after retries: {e}"));
                }
                tokio::time::sleep(Duration::from_millis(600 * attempt as u64)).await;
                continue;
            }
        };

        let status = resp.status().as_u16();
        if status == 403 || status == 401 || status == 410 {
            return Err(format!(
                "Link expired or unauthorized (HTTP {status}). Use 'Refresh Link' to continue without losing progress!"
            ));
        }
        if status != 206 && status != 200 {
            attempt += 1;
            if attempt > MAX_RETRIES {
                return Err(format!("Server returned HTTP {status}"));
            }
            tokio::time::sleep(Duration::from_millis(800 * attempt as u64)).await;
            continue;
        }

        let mut file = OpenOptions::new()
            .write(true)
            .open(part_path)
            .await
            .map_err(|e| format!("Failed opening part file: {e}"))?;
        file.seek(SeekFrom::Start(cur_offset))
            .await
            .map_err(|e| format!("File seek failed: {e}"))?;

        let mut stream = resp.bytes_stream();
        let mut tick_time = Instant::now();
        let mut tick_bytes = 0u64;
        let mut stream_failed = false;

        loop {
            tokio::select! {
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        let _ = file.flush().await;
                        return Ok(());
                    }
                }
                item = stream.next() => {
                    match item {
                        Some(Ok(chunk)) => {
                            let target_end = seg.end.load(Ordering::Relaxed);
                            let written_so_far = seg.start + seg.downloaded.load(Ordering::Relaxed);
                            if written_so_far > target_end {
                                break;
                            }
                            let remaining = (target_end - written_so_far + 1) as usize;
                            let to_write = chunk.len().min(remaining);
                            if to_write > 0 {
                                file.write_all(&chunk[..to_write])
                                    .await
                                    .map_err(|e| format!("Disk write error: {e}"))?;
                                seg.downloaded.fetch_add(to_write as u64, Ordering::Relaxed);
                                tick_bytes += to_write as u64;

                                let limit_kbps = engine.settings.read().await.speed_limit_kbps;
                                if limit_kbps > 0 {
                                    let per_worker_bps = ((limit_kbps * 1024) / worker_count.max(1) as u64).max(1024);
                                    let wait_ms = (to_write as f64 / per_worker_bps as f64) * 1000.0;
                                    if wait_ms >= 1.0 {
                                        tokio::time::sleep(Duration::from_millis(wait_ms as u64)).await;
                                    }
                                }
                            }

                            let elapsed = tick_time.elapsed();
                            if elapsed >= Duration::from_millis(250) {
                                let spd = (tick_bytes as f64 / elapsed.as_secs_f64()) as u64;
                                seg.speed_bps.store(spd, Ordering::Relaxed);
                                tick_bytes = 0;
                                tick_time = Instant::now();
                            }

                            if to_write < chunk.len() {
                                // Segment end was shrunk by a dynamic split and we hit the new boundary
                                break;
                            }
                        }
                        Some(Err(_)) => {
                            stream_failed = true;
                            break;
                        }
                        None => break,
                    }
                }
            }
        }

        let _ = file.flush().await;

        let now_offset = seg.start + seg.downloaded.load(Ordering::Relaxed);
        let now_end = seg.end.load(Ordering::Relaxed);
        if now_offset > now_end {
            seg.done.store(true, Ordering::Relaxed);
            return Ok(());
        }

        if stream_failed || now_offset <= now_end {
            attempt += 1;
            if attempt > MAX_RETRIES {
                return Err(format!(
                    "Segment {} dropped before completion ({}/{})",
                    seg.index + 1,
                    now_offset - seg.start,
                    now_end - seg.start + 1
                ));
            }
            tokio::time::sleep(Duration::from_millis(600 * attempt as u64)).await;
        }
    }
}

fn build_initial_segments(total_bytes: u64, count: usize) -> Vec<SegmentState> {
    let n = count.clamp(1, 16) as u64;
    let chunk = total_bytes / n;
    let mut segs = Vec::with_capacity(n as usize);
    for i in 0..n {
        let start = i * chunk;
        let end = if i == n - 1 {
            total_bytes - 1
        } else {
            (i + 1) * chunk - 1
        };
        segs.push(SegmentState {
            index: i as usize,
            start,
            end,
            downloaded: 0,
            done: false,
            active: false,
            speed_bps: 0,
        });
    }
    segs
}

fn parse_content_range_total(header: &str) -> Option<u64> {
    // e.g. "bytes 0-0/3410092875"
    let slash = header.rfind('/')?;
    let total_part = header[slash + 1..].trim();
    if total_part == "*" {
        return None;
    }
    total_part.parse::<u64>().ok()
}

fn parse_content_disposition(header: &str) -> Option<String> {
    // Handle RFC 5987 filename*=UTF-8''... first
    for part in header.split(';') {
        let trimmed = part.trim();
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("filename*=") {
            let val = trimmed[10..].trim().trim_matches('"');
            if let Some(pos) = val.find("''") {
                let encoded = &val[pos + 2..];
                let decoded = percent_decode_str(encoded).decode_utf8_lossy().to_string();
                if !decoded.trim().is_empty() {
                    return Some(decoded);
                }
            }
        }
    }
    for part in header.split(';') {
        let trimmed = part.trim();
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("filename=") {
            let val = trimmed[9..].trim().trim_matches('"');
            let decoded = percent_decode_str(val).decode_utf8_lossy().to_string();
            if !decoded.trim().is_empty() {
                return Some(decoded);
            }
        }
    }
    None
}

fn filename_from_url(url_str: &str) -> Option<String> {
    let parsed = Url::parse(url_str).ok()?;
    let seg = parsed.path_segments()?.rev().find(|s| !s.is_empty())?;
    let decoded = percent_decode_str(seg).decode_utf8_lossy().to_string();
    let trimmed = decoded.trim();
    if trimmed.is_empty() || trimmed == "download" {
        return None;
    }
    Some(trimmed.to_string())
}

fn sanitize_filename(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(name);
    let cleaned: String = base
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            _ => c,
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "download.bin".to_string()
    } else {
        trimmed.to_string()
    }
}

fn uniquify_filename(dir: &Path, filename: &str) -> String {
    let candidate = dir.join(filename);
    let candidate_part = dir.join(format!("{filename}.ndmpart"));
    if !candidate.exists() && !candidate_part.exists() {
        return filename.to_string();
    }

    let path = Path::new(filename);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(filename);
    let ext = path.extension().and_then(|s| s.to_str());

    for n in 1..1000u32 {
        let next = match ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        if !dir.join(&next).exists() && !dir.join(format!("{next}.ndmpart")).exists() {
            return next;
        }
    }
    format!("{}_{}", Uuid::new_v4(), filename)
}

fn route_category(settings: &AppSettings, filename: &str) -> (String, String) {
    let ext = Path::new(filename)
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    for rule in &settings.categories {
        if rule.extensions.iter().any(|e| e.eq_ignore_ascii_case(&ext)) {
            return (rule.name.clone(), rule.folder.clone());
        }
    }
    ("General".into(), settings.default_save_dir.clone())
}
