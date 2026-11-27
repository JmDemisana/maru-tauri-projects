use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BetterFacebookSettings {
    // Native iPad App Shell
    pub ipad_shell: bool,
    pub sidebar_expanded: bool,

    // Feed & Ads
    pub block_ads: bool,
    pub hide_suggested: bool,
    pub hide_reels: bool,
    pub hide_stories: bool,
    pub hide_right_sidebar: bool,
    pub strip_tracking: bool,
    pub auto_expand_text: bool,
    pub chronological_feed: bool,

    // Performance & App Behavior
    pub block_autoplay: bool,
    pub potato_mode: bool,
    pub close_to_tray: bool,
    pub suspend_on_minimize: bool,

    // Messenger Translate
    pub translate_incoming: bool,
    pub translate_outgoing: bool,
    pub translate_provider: String,
    pub my_memory_email: String,
    pub libre_url: String,
    pub key_deepl: String,
    pub key_google: String,
    pub key_libre: String,
    pub key_openai: String,
    pub key_gemini: String,
    pub key_claude: String,
    pub model_openai: String,
    pub model_gemini: String,
    pub model_claude: String,
}

impl Default for BetterFacebookSettings {
    fn default() -> Self {
        Self {
            ipad_shell: true,
            sidebar_expanded: false,

            block_ads: true,
            hide_suggested: true,
            hide_reels: true,
            hide_stories: false,
            hide_right_sidebar: true,
            strip_tracking: true,
            auto_expand_text: false,
            chronological_feed: false,

            block_autoplay: true,
            potato_mode: true,
            close_to_tray: true,
            suspend_on_minimize: true,

            translate_incoming: true,
            translate_outgoing: false,
            translate_provider: "mymemory".to_string(),
            my_memory_email: String::new(),
            libre_url: String::new(),
            key_deepl: String::new(),
            key_google: String::new(),
            key_libre: String::new(),
            key_openai: String::new(),
            key_gemini: String::new(),
            key_claude: String::new(),
            model_openai: "gpt-4o-mini".to_string(),
            model_gemini: "gemini-2.5-flash".to_string(),
            model_claude: "claude-haiku-4-5".to_string(),
        }
    }
}

pub fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("settings.json"))
}

pub fn load_from_disk(app: &AppHandle) -> BetterFacebookSettings {
    let Ok(path) = settings_path(app) else {
        return BetterFacebookSettings::default();
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return BetterFacebookSettings::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub fn save_to_disk(app: &AppHandle, settings: &BetterFacebookSettings) -> Result<(), String> {
    let path = settings_path(app)?;
    let raw = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    fs::write(path, raw).map_err(|e| e.to_string())
}
