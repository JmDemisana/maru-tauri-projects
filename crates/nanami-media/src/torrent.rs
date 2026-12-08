use axum::body::Body;
use axum::extract::{Path as AxumPath, State as AxumState};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use librqbit::api::TorrentIdOrHash;
use librqbit::{AddTorrent, AddTorrentOptions, Api, Session, SessionOptions};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::io::SeekFrom;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt};
use tokio::sync::Mutex;
use tokio_util::io::ReaderStream;

const VIDEO_EXTS: &[&str] = &["mkv", "mp4", "webm", "m4v", "avi", "ts", "mov"];

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveStreamInfo {
    pub torrent_id: usize,
    pub file_idx: usize,
    pub stream_url: String,
    pub file_name: String,
    pub file_size: u64,
}

#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActiveStreamStats {
    pub progress_bytes: u64,
    pub total_bytes: u64,
    pub percent: f64,
    pub download_speed_mbps: f64,
    pub peers: usize,
    pub state: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub bytes: u64,
    pub total: u64,
    pub speed_bps: u64,
    pub peers: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadItem {
    pub key: String,
    pub series_id: String,
    pub title: String,
    pub kind: String,
    pub poster: Option<String>,
    pub season: Option<i32>,
    pub episode: Option<i32>,
    pub episode_title: Option<String>,
    pub state: String, // QUEUED | DOWNLOADING | COMPLETE | FAILED | CANCELLED
    pub message: Option<String>,
    pub file_path: Option<String>,
    pub progress: Option<DownloadProgress>,
    pub covered_episodes: Vec<i32>,
    pub segment_label: Option<String>,
    pub source_key: Option<String>,
    pub requested_at: u64,
    #[serde(default)]
    pub metadata: serde_json::Value,
}

struct EngineInner {
    session: Arc<Session>,
    api: Api,
    http_port: u16,
    active_stream_torrent: Option<usize>,
    vault_dir: PathBuf,
    downloads: Vec<DownloadItem>,
}

pub struct TorrentEngine {
    cache_dir: PathBuf,
    vault_dir: PathBuf,
    inner: Arc<Mutex<Option<EngineInner>>>,
    stream_gen: Arc<AtomicU64>,
}

impl TorrentEngine {
    pub fn new(app_data_dir: PathBuf) -> Self {
        let cache_dir = app_data_dir.join("stream_cache");
        let vault_dir = app_data_dir.join("offline_vault");
        Self {
            cache_dir,
            vault_dir,
            inner: Arc::new(Mutex::new(None)),
            stream_gen: Arc::new(AtomicU64::new(0)),
        }
    }

    async fn ensure_started(&self) -> Result<(), String> {
        let mut guard = self.inner.lock().await;
        if guard.is_some() {
            return Ok(());
        }
        let _ = std::fs::create_dir_all(&self.cache_dir);
        let _ = std::fs::create_dir_all(&self.vault_dir);

        let mut opts = SessionOptions::default();
        opts.fastresume = false;
        opts.persistence = None;

        let session = Session::new_with_opts(self.cache_dir.clone(), opts)
            .await
            .map_err(|e| format!("Could not start torrent engine: {e}"))?;
        let api = Api::new(session.clone(), None);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Could not bind local streaming server: {e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("Could not read streaming port: {e}"))?
            .port();
        let router = Router::new()
            .route("/torrents/{id}/stream/{file_id}", get(handle_stream_request))
            .with_state(api.clone());
        tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });

        let mut downloads = load_vault_index(&self.vault_dir);
        for d in &mut downloads {
            if d.state == "DOWNLOADING" || d.state == "QUEUED" {
                d.state = "FAILED".into();
                d.message = Some("Download interrupted. Click Retry to resume.".into());
            } else if d.state == "COMPLETE" {
                let valid = d
                    .file_path
                    .as_deref()
                    .map(|p| Path::new(p).is_file())
                    .unwrap_or(false);
                if !valid {
                    d.state = "FAILED".into();
                    d.message = Some("Saved file missing on disk.".into());
                }
            }
        }
        let _ = save_vault_index(&self.vault_dir, &downloads);

        *guard = Some(EngineInner {
            session,
            api,
            http_port: port,
            active_stream_torrent: None,
            vault_dir: self.vault_dir.clone(),
            downloads,
        });
        Ok(())
    }

    pub async fn start_stream(
        &self,
        magnet_uri: String,
        preferred_file_idx: Option<usize>,
        filename_hint: Option<String>,
        season: Option<i32>,
        episode: Option<i32>,
    ) -> Result<ActiveStreamInfo, String> {
        self.ensure_started().await?;
        let my_gen = self.stream_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let (api, session, port, prev_id) = {
            let mut guard = self.inner.lock().await;
            let eng = guard.as_mut().ok_or("Torrent engine unavailable")?;
            (
                eng.api.clone(),
                eng.session.clone(),
                eng.http_port,
                eng.active_stream_torrent.take(),
            )
        };

        if let Some(old_id) = prev_id {
            let _ = session.delete(TorrentIdOrHash::Id(old_id), true).await;
        }

        // Step 1: Fetch metadata only to inspect files and select the exact video file.
        let list_opts = AddTorrentOptions {
            list_only: true,
            ..Default::default()
        };
        let listed = api
            .api_add_torrent(AddTorrent::from_url(&magnet_uri), Some(list_opts))
            .await
            .map_err(|e| format!("Could not resolve torrent metadata: {e}"))?;

        if self.stream_gen.load(Ordering::SeqCst) != my_gen {
            return Err("Stream cancelled.".into());
        }

        let files = listed.details.files.unwrap_or_default();
        let chosen_idx = choose_video_file_index(
            &files
                .iter()
                .map(|f| (f.name.as_str(), f.length))
                .collect::<Vec<_>>(),
            preferred_file_idx,
            filename_hint.as_deref(),
            season,
            episode,
        )?;
        let chosen_name = files
            .get(chosen_idx)
            .map(|f| f.name.clone())
            .unwrap_or_else(|| "video.mkv".into());
        let chosen_size = files.get(chosen_idx).map(|f| f.length).unwrap_or(0);

        // Step 2: Add the torrent selecting ONLY the chosen episode file for streaming!
        let add_opts = AddTorrentOptions {
            overwrite: true,
            only_files: Some(vec![chosen_idx]),
            ..Default::default()
        };
        let added = api
            .api_add_torrent(AddTorrent::from_url(&magnet_uri), Some(add_opts))
            .await
            .map_err(|e| format!("Could not start torrent stream: {e}"))?;
        let torrent_id = added
            .id
            .ok_or_else(|| "Torrent engine did not return a stream ID.".to_string())?;

        if self.stream_gen.load(Ordering::SeqCst) != my_gen {
            let _ = session.delete(TorrentIdOrHash::Id(torrent_id), true).await;
            return Err("Stream cancelled.".into());
        }

        {
            let mut guard = self.inner.lock().await;
            if let Some(eng) = guard.as_mut() {
                if self.stream_gen.load(Ordering::SeqCst) != my_gen {
                    drop(guard);
                    let _ = session.delete(TorrentIdOrHash::Id(torrent_id), true).await;
                    return Err("Stream cancelled.".into());
                }
                eng.active_stream_torrent = Some(torrent_id);
            }
        }

        Ok(ActiveStreamInfo {
            torrent_id,
            file_idx: chosen_idx,
            stream_url: format!("http://127.0.0.1:{port}/torrents/{torrent_id}/stream/{chosen_idx}"),
            file_name: chosen_name,
            file_size: chosen_size,
        })
    }

    pub async fn stop_stream(&self) -> Result<(), String> {
        self.stream_gen.fetch_add(1, Ordering::SeqCst);
        let (session, prev_id) = {
            let mut guard = self.inner.lock().await;
            let Some(eng) = guard.as_mut() else {
                return Ok(());
            };
            (eng.session.clone(), eng.active_stream_torrent.take())
        };
        if let Some(id) = prev_id {
            let _ = session.delete(TorrentIdOrHash::Id(id), true).await;
        }
        Ok(())
    }

    pub async fn stream_stats(&self, torrent_id: usize) -> Result<ActiveStreamStats, String> {
        let api = {
            let guard = self.inner.lock().await;
            let eng = guard.as_ref().ok_or("Torrent engine not started")?;
            eng.api.clone()
        };
        let stats = api
            .api_stats_v1(TorrentIdOrHash::Id(torrent_id))
            .map_err(|e| format!("Stats unavailable: {e}"))?;
        let total = stats.total_bytes.max(1);
        let pct = ((stats.progress_bytes as f64 / total as f64) * 100.0).clamp(0.0, 100.0);
        let (speed_mbps, peers) = stats
            .live
            .as_ref()
            .map(|l| (l.download_speed.mbps, l.snapshot.peer_stats.live as usize))
            .unwrap_or((0.0, 0));
        Ok(ActiveStreamStats {
            progress_bytes: stats.progress_bytes,
            total_bytes: stats.total_bytes,
            percent: pct,
            download_speed_mbps: speed_mbps,
            peers,
            state: format!("{:?}", stats.state),
        })
    }

    pub async fn list_downloads(&self) -> Result<Vec<DownloadItem>, String> {
        self.ensure_started().await?;
        let guard = self.inner.lock().await;
        Ok(guard
            .as_ref()
            .map(|e| e.downloads.clone())
            .unwrap_or_default())
    }

    pub async fn get_completed_file(
        &self,
        key: &str,
        series_id: &str,
        season: Option<i32>,
        episode: Option<i32>,
    ) -> Result<Option<DownloadItem>, String> {
        self.ensure_started().await?;
        let guard = self.inner.lock().await;
        let Some(eng) = guard.as_ref() else {
            return Ok(None);
        };
        let has_file = |d: &DownloadItem| {
            d.file_path
                .as_deref()
                .map(|p| Path::new(p).is_file())
                .unwrap_or(false)
        };
        if let Some(exact) = eng
            .downloads
            .iter()
            .find(|d| d.key == key && d.state == "COMPLETE" && has_file(d))
        {
            return Ok(Some(exact.clone()));
        }
        if let Some(ep) = episode {
            if !series_id.is_empty() {
                if let Some(multi) = eng.downloads.iter().find(|d| {
                    d.state == "COMPLETE"
                        && d.series_id == series_id
                        && (season.is_none() || d.season == season)
                        && d.covered_episodes.contains(&ep)
                        && has_file(d)
                }) {
                    return Ok(Some(multi.clone()));
                }
            }
        }
        Ok(None)
    }

    pub async fn start_download(
        &self,
        mut item: DownloadItem,
        magnet_uri: Option<String>,
        direct_url: Option<String>,
        preferred_file_idx: Option<usize>,
        filename_hint: Option<String>,
    ) -> Result<DownloadItem, String> {
        self.ensure_started().await?;
        // Check 2-in-1 source deduplication before downloading!
        {
            let mut guard = self.inner.lock().await;
            let eng = guard.as_mut().ok_or("Torrent engine unavailable")?;
            if let (Some(src_key), Some(s), Some(ep)) =
                (item.source_key.as_deref(), item.season, item.episode)
            {
                if let Some(existing) = eng.downloads.iter_mut().find(|d| {
                    d.state == "COMPLETE"
                        && d.series_id == item.series_id
                        && d.season == Some(s)
                        && d.source_key.as_deref() == Some(src_key)
                }) {
                    if let Some(base_ep) = existing.episode {
                        if !existing.covered_episodes.contains(&base_ep) {
                            existing.covered_episodes.push(base_ep);
                        }
                    }
                    if !existing.covered_episodes.contains(&ep) {
                        existing.covered_episodes.push(ep);
                    }
                    existing.covered_episodes.sort();
                    existing.covered_episodes.dedup();
                    let cloned = existing.clone();
                    let _ = save_vault_index(&eng.vault_dir, &eng.downloads);
                    return Ok(cloned);
                }
            }
            item.state = "DOWNLOADING".into();
            item.message = Some("Connecting to source…".into());
            eng.downloads.retain(|d| d.key != item.key);
            eng.downloads.insert(0, item.clone());
            let _ = save_vault_index(&eng.vault_dir, &eng.downloads);
        }

        let inner_arc = self.inner.clone();
        let vault_dir = self.vault_dir.clone();
        let key = item.key.clone();
        let season = item.season;
        let episode = item.episode;

        tokio::spawn(async move {
            let result = if let Some(url) = direct_url {
                download_direct_to_vault(&vault_dir, &key, &url, inner_arc.clone()).await
            } else if let Some(magnet) = magnet_uri {
                download_torrent_to_vault(
                    inner_arc.clone(),
                    &vault_dir,
                    &key,
                    &magnet,
                    preferred_file_idx,
                    filename_hint.as_deref(),
                    season,
                    episode,
                )
                .await
            } else {
                Err("No downloadable stream URL or magnet provided.".into())
            };

            let mut guard = inner_arc.lock().await;
            if let Some(eng) = guard.as_mut() {
                if let Some(entry) = eng.downloads.iter_mut().find(|d| d.key == key) {
                    match result {
                        Ok((saved_path, size)) => {
                            entry.state = "COMPLETE".into();
                            entry.message = None;
                            entry.file_path = Some(saved_path.to_string_lossy().into_owned());
                            entry.progress = Some(DownloadProgress {
                                bytes: size,
                                total: size,
                                speed_bps: 0,
                                peers: 0,
                            });
                        }
                        Err(err) => {
                            entry.state = "FAILED".into();
                            entry.message = Some(err);
                        }
                    }
                }
                let _ = save_vault_index(&eng.vault_dir, &eng.downloads);
            }
        });

        Ok(item)
    }

    pub async fn delete_download(&self, key: &str) -> Result<bool, String> {
        self.ensure_started().await?;
        let mut guard = self.inner.lock().await;
        let eng = guard.as_mut().ok_or("Vault unavailable")?;
        if let Some(pos) = eng.downloads.iter().position(|d| d.key == key) {
            let removed = eng.downloads.remove(pos);
            if let Some(path) = removed.file_path {
                let _ = std::fs::remove_file(&path);
            }
            let _ = save_vault_index(&eng.vault_dir, &eng.downloads);
            return Ok(true);
        }
        Ok(false)
    }

    pub async fn delete_series_downloads(&self, series_id: &str) -> Result<usize, String> {
        self.ensure_started().await?;
        let mut guard = self.inner.lock().await;
        let eng = guard.as_mut().ok_or("Vault unavailable")?;
        let mut removed_count = 0usize;
        eng.downloads.retain(|d| {
            if d.series_id == series_id {
                if let Some(path) = &d.file_path {
                    let _ = std::fs::remove_file(path);
                }
                removed_count += 1;
                false
            } else {
                true
            }
        });
        let _ = save_vault_index(&eng.vault_dir, &eng.downloads);
        Ok(removed_count)
    }
}

async fn download_direct_to_vault(
    vault_dir: &Path,
    key: &str,
    url: &str,
    inner_arc: Arc<Mutex<Option<EngineInner>>>,
) -> Result<(PathBuf, u64), String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3600))
        .build()
        .map_err(|e| e.to_string())?;
    let mut resp = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }
    let total = resp.content_length().unwrap_or(0);
    let safe_key = key.replace([':', '/', '\\', '*', '?', '"', '<', '>', '|'], "_");
    let dest = vault_dir.join(format!("{safe_key}.mp4"));
    let mut file = tokio::fs::File::create(&dest)
        .await
        .map_err(|e| e.to_string())?;
    use tokio::io::AsyncWriteExt;
    let mut written: u64 = 0;
    let mut chunks_since_check: u32 = 0;
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        chunks_since_check += 1;
        if chunks_since_check >= 8 {
            chunks_since_check = 0;
            let still_active = {
                let guard = inner_arc.lock().await;
                guard
                    .as_ref()
                    .map(|e| e.downloads.iter().any(|d| d.key == key && d.state == "DOWNLOADING"))
                    .unwrap_or(false)
            };
            if !still_active {
                drop(file);
                let _ = tokio::fs::remove_file(&dest).await;
                return Err("Download canceled.".into());
            }
        }
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        written += chunk.len() as u64;
        if let Ok(mut guard) = inner_arc.try_lock() {
            if let Some(eng) = guard.as_mut() {
                if let Some(d) = eng.downloads.iter_mut().find(|d| d.key == key) {
                    let denom = total.max(written).max(1);
                    let pct = ((written as f64 / denom as f64) * 100.0).clamp(0.0, 100.0) as u64;
                    d.message = Some(format!("Downloading… {pct}%"));
                    d.progress = Some(DownloadProgress {
                        bytes: written,
                        total: total.max(written),
                        speed_bps: 0,
                        peers: 1,
                    });
                }
            }
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    Ok((dest, written))
}

#[allow(clippy::too_many_arguments)]
async fn download_torrent_to_vault(
    inner_arc: Arc<Mutex<Option<EngineInner>>>,
    vault_dir: &Path,
    key: &str,
    magnet: &str,
    preferred_file_idx: Option<usize>,
    filename_hint: Option<&str>,
    season: Option<i32>,
    episode: Option<i32>,
) -> Result<(PathBuf, u64), String> {
    let (api, session) = {
        let guard = inner_arc.lock().await;
        let eng = guard.as_ref().ok_or("Engine unavailable")?;
        (eng.api.clone(), eng.session.clone())
    };
    let listed = api
        .api_add_torrent(
            AddTorrent::from_url(magnet),
            Some(AddTorrentOptions {
                list_only: true,
                ..Default::default()
            }),
        )
        .await
        .map_err(|e| format!("Could not read torrent metadata: {e}"))?;
    let files = listed.details.files.unwrap_or_default();
    let chosen_idx = choose_video_file_index(
        &files
            .iter()
            .map(|f| (f.name.as_str(), f.length))
            .collect::<Vec<_>>(),
        preferred_file_idx,
        filename_hint,
        season,
        episode,
    )?;
    let chosen_name = files
        .get(chosen_idx)
        .map(|f| f.name.clone())
        .unwrap_or_else(|| "video.mkv".into());
    let ext = Path::new(&chosen_name)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("mkv")
        .to_lowercase();

    let safe_key = key.replace([':', '/', '\\', '*', '?', '"', '<', '>', '|'], "_");
    let staging = vault_dir.join(format!(".dl_{safe_key}"));
    let _ = std::fs::create_dir_all(&staging);

    let added = api
        .api_add_torrent(
            AddTorrent::from_url(magnet),
            Some(AddTorrentOptions {
                overwrite: true,
                only_files: Some(vec![chosen_idx]),
                output_folder: Some(staging.to_string_lossy().into_owned()),
                ..Default::default()
            }),
        )
        .await
        .map_err(|e| format!("Could not start download: {e}"))?;
    let tid = added.id.ok_or("Missing download torrent ID")?;

    loop {
        tokio::time::sleep(std::time::Duration::from_millis(900)).await;
        let still_exists = {
            let guard = inner_arc.lock().await;
            guard
                .as_ref()
                .map(|e| e.downloads.iter().any(|d| d.key == key && d.state == "DOWNLOADING"))
                .unwrap_or(false)
        };
        if !still_exists {
            let _ = session.delete(TorrentIdOrHash::Id(tid), true).await;
            let _ = std::fs::remove_dir_all(&staging);
            return Err("Download canceled.".into());
        }
        let stats = api
            .api_stats_v1(TorrentIdOrHash::Id(tid))
            .map_err(|e| format!("Download interrupted: {e}"))?;
        let (speed_bps, peers) = stats
            .live
            .as_ref()
            .map(|l| {
                (
                    (l.download_speed.mbps * 125_000.0) as u64,
                    l.snapshot.peer_stats.live as usize,
                )
            })
            .unwrap_or((0, 0));
        {
            let mut guard = inner_arc.lock().await;
            if let Some(eng) = guard.as_mut() {
                if let Some(d) = eng.downloads.iter_mut().find(|d| d.key == key) {
                    let pct = if stats.total_bytes > 0 {
                        ((stats.progress_bytes as f64 / stats.total_bytes as f64) * 100.0) as u64
                    } else {
                        0
                    };
                    d.message = Some(format!("Downloading… {pct}%"));
                    d.progress = Some(DownloadProgress {
                        bytes: stats.progress_bytes,
                        total: stats.total_bytes,
                        speed_bps,
                        peers,
                    });
                }
            }
        }
        if stats.finished {
            break;
        }
    }

    let _ = session.delete(TorrentIdOrHash::Id(tid), false).await;
    let source_file = find_largest_video_in_dir(&staging)
        .ok_or_else(|| "Downloaded video file not found.".to_string())?;
    let size = std::fs::metadata(&source_file)
        .map(|m| m.len())
        .unwrap_or(0);
    let final_dest = vault_dir.join(format!("{safe_key}.{ext}"));
    let _ = std::fs::remove_file(&final_dest);
    std::fs::rename(&source_file, &final_dest)
        .or_else(|_| std::fs::copy(&source_file, &final_dest).map(|_| ()))
        .map_err(|e| format!("Failed to save downloaded video: {e}"))?;
    let _ = std::fs::remove_dir_all(&staging);
    Ok((final_dest, size))
}

fn find_largest_video_in_dir(dir: &Path) -> Option<PathBuf> {
    let mut best: Option<(PathBuf, u64)> = None;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&cur) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.is_file() {
                let ext = path
                    .extension()
                    .and_then(|s| s.to_str())
                    .unwrap_or("")
                    .to_lowercase();
                if VIDEO_EXTS.contains(&ext.as_str()) {
                    let len = entry.metadata().map(|m| m.len()).unwrap_or(0);
                    if best.as_ref().map(|(_, b)| len > *b).unwrap_or(true) {
                        best = Some((path, len));
                    }
                }
            }
        }
    }
    best.map(|(p, _)| p)
}

pub fn choose_video_file_index(
    files: &[(&str, u64)],
    preferred_file_idx: Option<usize>,
    filename_hint: Option<&str>,
    season: Option<i32>,
    episode: Option<i32>,
) -> Result<usize, String> {
    let videos: Vec<usize> = files
        .iter()
        .enumerate()
        .filter_map(|(idx, (name, len))| {
            let ext = name.rsplit('.').next().unwrap_or("").to_lowercase();
            if *len > 0 && VIDEO_EXTS.contains(&ext.as_str()) {
                Some(idx)
            } else {
                None
            }
        })
        .collect();
    if videos.is_empty() {
        return Err("This torrent has no supported video files.".into());
    }
    if let Some(idx) = preferred_file_idx {
        if videos.contains(&idx) {
            return Ok(idx);
        }
    }
    if let Some(hint) = filename_hint {
        let base = hint.rsplit(['/', '\\']).next().unwrap_or(hint);
        if let Some(&idx) = videos.iter().find(|&&i| {
            let fname = files[i].0.rsplit(['/', '\\']).next().unwrap_or(files[i].0);
            fname.eq_ignore_ascii_case(base)
        }) {
            return Ok(idx);
        }
    }
    if let (Some(s), Some(ep)) = (season, episode) {
        if let Some(idx) = videos
            .iter()
            .copied()
            .filter(|&i| matches_episode_filename(files[i].0, s, ep))
            .max_by_key(|&i| files[i].1)
        {
            return Ok(idx);
        }
    }
    videos
        .into_iter()
        .max_by_key(|&i| files[i].1)
        .ok_or_else(|| "Could not pick a video file.".into())
}

fn matches_episode_filename(name: &str, season: i32, episode: i32) -> bool {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let exact = format!(
        r"(?i)(?:^|[^a-z0-9])(?:s0*{season}[ ._\-]*e0*{episode}|0*{season}x0*{episode})(?:$|[^0-9])"
    );
    if Regex::new(&exact).map(|r| r.is_match(base)).unwrap_or(false) {
        return true;
    }
    // Also match multi-episode ranges like S01E01-E02, S01E01E02, 1x01-02
    if let Ok(re) = Regex::new(
        r"(?i)(?:^|[^a-z0-9])s0*(\d{1,3})[ ._\-]*e0*(\d{1,3})\s*(?:[-–+&]|to)\s*(?:e0*)?(\d{1,3})(?:$|[^0-9])",
    ) {
        if let Some(cap) = re.captures(base) {
            let s: i32 = cap[1].parse().unwrap_or(-1);
            let a: i32 = cap[2].parse().unwrap_or(-1);
            let b: i32 = cap[3].parse().unwrap_or(-1);
            if s == season && b > a && (b - a) <= 3 && episode >= a && episode <= b {
                return true;
            }
        }
    }
    if let Ok(re) = Regex::new(r"(?i)(?:^|[^a-z0-9])s0*(\d{1,3})((?:[ ._\-]*e0*\d{1,3}){2,4})(?:$|[^0-9])") {
        if let Some(cap) = re.captures(base) {
            let s: i32 = cap[1].parse().unwrap_or(-1);
            if s == season {
                if let Ok(tok) = Regex::new(r"(?i)e0*(\d{1,3})") {
                    let nums: Vec<i32> = tok
                        .captures_iter(&cap[2])
                        .filter_map(|c| c[1].parse().ok())
                        .collect();
                    if let (Some(&min), Some(&max)) = (nums.iter().min(), nums.iter().max()) {
                        if max > min && (max - min) <= 3 && episode >= min && episode <= max {
                            return true;
                        }
                    }
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::{choose_video_file_index, matches_episode_filename};

    #[test]
    fn episode_filename_matching_works_without_lookahead() {
        assert!(matches_episode_filename("Show.S01E01.1080p.mkv", 1, 1));
        assert!(matches_episode_filename("Show.1x02.720p.mkv", 1, 2));
        assert!(!matches_episode_filename("Show.S01E10.1080p.mkv", 1, 1));
        assert!(matches_episode_filename("Show.S01E01-E02.mkv", 1, 2));
        assert!(matches_episode_filename("Show.S02E05E06.mkv", 2, 6));
        let files = [
            ("Season 1/Show.S01E01.mkv", 1_000_000_000u64),
            ("Season 1/Show.S01E02.mkv", 500_000_000u64),
        ];
        assert_eq!(
            choose_video_file_index(&files, None, None, Some(1), Some(2)).unwrap(),
            1
        );
    }
}

async fn handle_stream_request(
    AxumState(api): AxumState<Api>,
    AxumPath((id, file_id)): AxumPath<(usize, usize)>,
    headers: HeaderMap,
) -> Response {
    let tid = TorrentIdOrHash::Id(id);
    let mut stream = match api.api_stream(tid, file_id).await {
        Ok(s) => s,
        Err(e) => return (StatusCode::NOT_FOUND, format!("Stream error: {e}")).into_response(),
    };
    let total_len = stream.len();
    let mut out_headers = HeaderMap::new();
    out_headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Ok(mime) = api.torrent_file_mime_type(tid, file_id) {
        out_headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));
    } else {
        out_headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        );
    }

    let range = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("bytes="))
        .and_then(|v| v.split_once('-'))
        .and_then(|(s, e)| {
            let start = s.parse::<u64>().ok()?;
            let end = if e.is_empty() {
                None
            } else {
                Some(e.parse::<u64>().ok()?.saturating_add(1))
            };
            Some((start, end))
        });

    let (status, reader): (StatusCode, Box<dyn AsyncRead + Send + Unpin>) =
        if let Some((start, end_opt)) = range {
            if start >= total_len || end_opt.is_some_and(|e| e <= start || e > total_len) {
                return StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            }
            let end = end_opt.unwrap_or(total_len);
            if stream.seek(SeekFrom::Start(start)).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            let to_take = end - start;
            if let Ok(v) = HeaderValue::from_str(&to_take.to_string()) {
                out_headers.insert(header::CONTENT_LENGTH, v);
            }
            if let Ok(v) = HeaderValue::from_str(&format!(
                "bytes {}-{}/{}",
                start,
                end.saturating_sub(1),
                total_len
            )) {
                out_headers.insert(header::CONTENT_RANGE, v);
            }
            (StatusCode::PARTIAL_CONTENT, Box::new(stream.take(to_take)))
        } else {
            if let Ok(v) = HeaderValue::from_str(&total_len.to_string()) {
                out_headers.insert(header::CONTENT_LENGTH, v);
            }
            (StatusCode::OK, Box::new(stream))
        };

    let body_stream = ReaderStream::with_capacity(reader, 65536);
    (status, out_headers, Body::from_stream(body_stream)).into_response()
}

fn load_vault_index(vault_dir: &Path) -> Vec<DownloadItem> {
    let idx = vault_dir.join("index.json");
    let Ok(raw) = std::fs::read_to_string(idx) else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_vault_index(vault_dir: &Path, items: &[DownloadItem]) -> Result<(), String> {
    let _ = std::fs::create_dir_all(vault_dir);
    let idx = vault_dir.join("index.json");
    let tmp = vault_dir.join("index.json.tmp");
    let json = serde_json::to_string_pretty(items).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &idx)
        .or_else(|_| std::fs::copy(&tmp, &idx).map(|_| ()))
        .map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&tmp);
    Ok(())
}
