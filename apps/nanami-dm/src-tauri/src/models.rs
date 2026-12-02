use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub const DEFAULT_IPC_PORT: u16 = 48921;
pub const DEFAULT_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DownloadStatus {
    Queued,
    Connecting,
    Downloading,
    Paused,
    Assembling,
    Completed,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentState {
    pub index: usize,
    pub start: u64,
    pub end: u64,
    pub downloaded: u64,
    pub done: bool,
    pub active: bool,
    pub speed_bps: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTask {
    pub id: String,
    pub url: String,
    pub filename: String,
    pub save_dir: String,
    pub final_path: String,
    pub part_path: String,
    pub category: String,
    pub status: DownloadStatus,
    pub total_bytes: Option<u64>,
    pub downloaded_bytes: u64,
    pub speed_bps: u64,
    pub eta_seconds: Option<u64>,
    pub supports_ranges: bool,
    pub max_connections: u8,
    pub active_connections: u8,
    pub segments: Vec<SegmentState>,
    pub referer: Option<String>,
    pub cookie: Option<String>,
    pub user_agent: Option<String>,
    pub mime_type: Option<String>,
    pub etag: Option<String>,
    pub error: Option<String>,
    pub created_at: String,
    pub completed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryRule {
    pub name: String,
    pub folder: String,
    pub extensions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub default_save_dir: String,
    pub default_connections: u8,
    pub max_concurrent_downloads: u8,
    pub speed_limit_kbps: u64,
    pub close_to_tray: bool,
    pub auto_start_captured: bool,
    pub ipc_port: u16,
    pub categories: Vec<CategoryRule>,
}

impl Default for AppSettings {
    fn default() -> Self {
        let base_dl = default_base_download_dir();
        let vn_dir = PathBuf::from(r"D:\vn");
        let archives_dir = if vn_dir.exists() {
            vn_dir.to_string_lossy().to_string()
        } else {
            PathBuf::from(&base_dl)
                .join("Archives")
                .to_string_lossy()
                .to_string()
        };

        Self {
            default_save_dir: base_dl.clone(),
            default_connections: 8,
            max_concurrent_downloads: 3,
            speed_limit_kbps: 0,
            close_to_tray: true,
            auto_start_captured: false,
            ipc_port: DEFAULT_IPC_PORT,
            categories: vec![
                CategoryRule {
                    name: "Archives".into(),
                    folder: archives_dir,
                    extensions: vec![
                        "zip", "rar", "7z", "tar", "gz", "bz2", "xz", "iso", "cab",
                    ]
                    .into_iter()
                    .map(String::from)
                    .collect(),
                },
                CategoryRule {
                    name: "Video".into(),
                    folder: PathBuf::from(&base_dl).join("Video").to_string_lossy().to_string(),
                    extensions: vec!["mp4", "mkv", "webm", "avi", "mov", "flv", "m4v", "ts"]
                        .into_iter()
                        .map(String::from)
                        .collect(),
                },
                CategoryRule {
                    name: "Music".into(),
                    folder: PathBuf::from(&base_dl).join("Music").to_string_lossy().to_string(),
                    extensions: vec!["mp3", "flac", "wav", "m4a", "ogg", "opus", "aac"]
                        .into_iter()
                        .map(String::from)
                        .collect(),
                },
                CategoryRule {
                    name: "Programs".into(),
                    folder: PathBuf::from(&base_dl).join("Programs").to_string_lossy().to_string(),
                    extensions: vec!["exe", "msi", "apk", "msix", "bat", "dmg", "deb", "appimage"]
                        .into_iter()
                        .map(String::from)
                        .collect(),
                },
                CategoryRule {
                    name: "Documents".into(),
                    folder: PathBuf::from(&base_dl).join("Documents").to_string_lossy().to_string(),
                    extensions: vec!["pdf", "docx", "doc", "xlsx", "pptx", "txt", "epub", "csv"]
                        .into_iter()
                        .map(String::from)
                        .collect(),
                },
            ],
        }
    }
}

fn default_base_download_dir() -> String {
    let d_drive = PathBuf::from(r"D:\");
    if d_drive.exists() {
        return r"D:\Downloads".to_string();
    }
    if let Some(dl) = dirs::download_dir() {
        return dl.to_string_lossy().to_string();
    }
    r"C:\Downloads".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersistedState {
    pub settings: AppSettings,
    pub tasks: Vec<DownloadTask>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StateSnapshot {
    pub settings: AppSettings,
    pub tasks: Vec<DownloadTask>,
    pub total_speed_bps: u64,
    pub active_count: usize,
    pub ipc_port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeRequest {
    pub url: String,
    pub referer: Option<String>,
    pub cookie: Option<String>,
    pub user_agent: Option<String>,
    pub suggested_filename: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub final_url: String,
    pub filename: String,
    pub total_bytes: Option<u64>,
    pub supports_ranges: bool,
    pub mime_type: Option<String>,
    pub etag: Option<String>,
    pub suggested_category: String,
    pub suggested_save_dir: String,
    pub status_code: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddDownloadRequest {
    pub url: String,
    pub filename: Option<String>,
    pub save_dir: Option<String>,
    pub category: Option<String>,
    pub connections: Option<u8>,
    pub referer: Option<String>,
    pub cookie: Option<String>,
    pub user_agent: Option<String>,
    pub start_now: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshLinkRequest {
    pub id: String,
    pub new_url: String,
    pub cookie: Option<String>,
    pub referer: Option<String>,
    pub user_agent: Option<String>,
    pub auto_resume: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserCapturePayload {
    pub url: String,
    pub filename: Option<String>,
    pub referer: Option<String>,
    pub cookie: Option<String>,
    pub user_agent: Option<String>,
    pub file_size: Option<u64>,
}
