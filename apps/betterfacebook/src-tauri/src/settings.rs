use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DEFAULT_FB_ORIGIN: &str = "https://www.facebook.com";
const E2EE_CLEAN_MARKER: &str = ".bf-e2ee-v3-clean";
const LEGACY_E2EE_CLEAN_MARKER: &str = ".bf-e2ee-v2-clean";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountProfile {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BetterFacebookSettings {
    // Multi-Account Isolated Sessions
    pub active_account_id: String,
    pub accounts: Vec<AccountProfile>,
    pub preferred_fb_origin: String,

    // Feed Layout & Cleanliness
    pub feed_columns: u8,
    pub block_ads: bool,
    pub hide_suggested: bool,
    pub hide_reels: bool,
    pub hide_stories: bool,

    // Playback & System Behavior
    pub block_autoplay: bool,
    pub close_to_tray: bool,
}

impl Default for BetterFacebookSettings {
    fn default() -> Self {
        Self {
            active_account_id: "account-1".to_string(),
            accounts: vec![AccountProfile {
                id: "account-1".to_string(),
                name: "Account 1".to_string(),
            }],
            preferred_fb_origin: DEFAULT_FB_ORIGIN.to_string(),
            feed_columns: 1,
            block_ads: true,
            hide_suggested: true,
            hide_reels: true,
            hide_stories: false,
            block_autoplay: true,
            close_to_tray: true,
        }
    }
}

pub fn normalize_fb_origin(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/').to_ascii_lowercase();
    if trimmed == "https://web.facebook.com" || trimmed == "web.facebook.com" {
        "https://web.facebook.com".to_string()
    } else {
        DEFAULT_FB_ORIGIN.to_string()
    }
}

pub fn config_dir_early() -> PathBuf {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        PathBuf::from(appdata).join("com.maru.betterfacebook")
    } else if let Some(home) = std::env::var_os("USERPROFILE") {
        PathBuf::from(home)
            .join("AppData")
            .join("Roaming")
            .join("com.maru.betterfacebook")
    } else {
        PathBuf::from(".betterfacebook")
    }
}

pub fn local_data_dir_early() -> PathBuf {
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        PathBuf::from(local).join("com.maru.betterfacebook")
    } else {
        config_dir_early().join("local")
    }
}

pub fn profile_webview_dir(account_id: &str) -> PathBuf {
    let base = local_data_dir_early();
    let safe_id: String = account_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if safe_id.is_empty() || safe_id == "account-1" {
        // Preserves existing default session at %LOCALAPPDATA%\com.maru.betterfacebook\EBWebView
        base
    } else {
        base.join("profiles").join(safe_id)
    }
}

pub fn eb_webview_dir(account_id: &str) -> PathBuf {
    profile_webview_dir(account_id).join("EBWebView")
}

fn is_valid_account_id(id: &str) -> bool {
    id.strip_prefix("account-")
        .is_some_and(|number| !number.is_empty() && number.bytes().all(|c| c.is_ascii_digit()))
}

fn remove_dir_all_retry(path: &Path) -> Result<(), String> {
    for attempt in 0..15 {
        match fs::remove_dir_all(path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e)
                if attempt < 14
                    && (e.kind() == ErrorKind::PermissionDenied
                        || matches!(e.raw_os_error(), Some(32) | Some(5))) =>
            {
                std::thread::sleep(Duration::from_millis(160));
            }
            Err(e) => return Err(format!("Could not remove {}: {e}", path.display())),
        }
    }
    Ok(())
}

pub fn wipe_profile(id: &str) -> Result<(), String> {
    if !is_valid_account_id(id) {
        return Err("Invalid account profile ID".to_string());
    }
    let dir = if id == "account-1" {
        eb_webview_dir(id)
    } else {
        profile_webview_dir(id)
    };
    remove_dir_all_retry(&dir).map_err(|e| format!("Could not clear the account session: {e}"))
}

pub fn repair_e2ee_storage(account_id: &str) -> Result<(), String> {
    if !is_valid_account_id(account_id) {
        return Err("Invalid account profile ID".to_string());
    }
    let eb = eb_webview_dir(account_id);
    let default_dir = eb.join("Default");
    // Preserve login cookies (Network/Cookies), Preferences, and Local State keys while clearing
    // IndexedDB, Service Worker, Local/Session Storage, OPFS File System, and stale caches so
    // Messenger E2EE Secure Storage cleanly re-bootstraps and prompts for the 6-digit PIN.
    for subdir in [
        "IndexedDB",
        "Service Worker",
        "Local Storage",
        "Session Storage",
        "File System",
        "WebStorage",
        "blob_storage",
        "Shared Dictionary",
        "Cache",
        "Code Cache",
    ] {
        remove_dir_all_retry(&default_dir.join(subdir))?;
    }
    let _ = fs::remove_file(eb.join(LEGACY_E2EE_CLEAN_MARKER));
    fs::create_dir_all(&eb).map_err(|e| format!("Could not create WebView directory: {e}"))?;
    fs::write(eb.join(E2EE_CLEAN_MARKER), b"ok")
        .map_err(|e| format!("Could not write E2EE marker: {e}"))?;
    Ok(())
}

pub fn clean_ephemeral_worker_caches(account_id: &str) {
    if !is_valid_account_id(account_id) {
        return;
    }
    let default_dir = eb_webview_dir(account_id).join("Default");
    if !default_dir.exists() {
        return;
    }
    // Clear Service Worker (`sw?s=push` `$__swbundle__` interceptor), Zstd Shared Dictionary,
    // V8 Code Cache, and Session Storage while keeping IndexedDB, Local Storage, and Cookies intact
    // so Messenger E2EE Module Workers never deadlock on subsequent launches and never re-ask for PIN.
    for subdir in [
        "Service Worker",
        "Shared Dictionary",
        "Code Cache",
        "Session Storage",
    ] {
        let _ = remove_dir_all_retry(&default_dir.join(subdir));
    }
}

pub fn ensure_e2ee_migrated(account_id: &str) {
    if !is_valid_account_id(account_id) {
        return;
    }
    let eb = eb_webview_dir(account_id);
    let marker = eb.join(E2EE_CLEAN_MARKER);
    if !marker.exists() {
        if eb.join("Default").exists() {
            let _ = repair_e2ee_storage(account_id);
        } else {
            let _ = fs::create_dir_all(&eb);
            let _ = fs::write(&marker, b"ok");
        }
    } else {
        clean_ephemeral_worker_caches(account_id);
    }
}

pub fn ensure_all_e2ee_migrated(settings: &BetterFacebookSettings) {
    ensure_e2ee_migrated("account-1");
    ensure_e2ee_migrated(&settings.active_account_id);
    for account in &settings.accounts {
        ensure_e2ee_migrated(&account.id);
    }
}

pub fn settings_file_path() -> PathBuf {
    let dir = config_dir_early();
    let _ = fs::create_dir_all(&dir);
    dir.join("settings.json")
}

pub fn load_early() -> BetterFacebookSettings {
    let path = settings_file_path();
    let Ok(raw) = fs::read_to_string(path) else {
        return BetterFacebookSettings::default();
    };
    let mut cfg: BetterFacebookSettings = serde_json::from_str(&raw).unwrap_or_default();
    let mut seen = HashSet::new();
    cfg.accounts
        .retain(|account| is_valid_account_id(&account.id) && seen.insert(account.id.clone()));
    if cfg.accounts.is_empty() {
        cfg.accounts.push(AccountProfile {
            id: "account-1".to_string(),
            name: "Account 1".to_string(),
        });
    }
    if !cfg.accounts.iter().any(|a| a.id == cfg.active_account_id) {
        cfg.active_account_id = cfg.accounts[0].id.clone();
    }
    cfg.preferred_fb_origin = normalize_fb_origin(&cfg.preferred_fb_origin);
    if cfg.preferred_fb_origin == DEFAULT_FB_ORIGIN
        && eb_webview_dir(&cfg.active_account_id)
            .join("Default")
            .join("IndexedDB")
            .join("https_web.facebook.com_0.indexeddb.leveldb")
            .exists()
    {
        cfg.preferred_fb_origin = "https://web.facebook.com".to_string();
        let _ = save_early(&cfg);
    }
    cfg.feed_columns = cfg.feed_columns.clamp(1, 3);
    cfg
}

pub fn save_early(settings: &BetterFacebookSettings) -> Result<(), String> {
    let path = settings_file_path();
    let temp = path.with_extension(format!("{}.tmp", std::process::id()));
    let raw = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    if let Err(error) = fs::write(&temp, raw).and_then(|()| fs::rename(&temp, &path)) {
        let _ = fs::remove_file(temp);
        return Err(error.to_string());
    }
    Ok(())
}
