use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    #[serde(default = "default_router_url")]
    pub router_url: String,
    #[serde(default = "default_username")]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub remember_credentials: bool,
    #[serde(default)]
    pub device_names: HashMap<String, String>,
}

fn default_router_url() -> String {
    "http://192.168.8.1".to_string()
}

fn default_username() -> String {
    "admin".to_string()
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            router_url: default_router_url(),
            username: default_username(),
            password: String::new(),
            remember_credentials: false,
            device_names: HashMap::new(),
        }
    }
}

pub fn config_path() -> PathBuf {
    let base = std::env::var("LOCALAPPDATA")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(base)
        .join("DitoWirelessManagement")
        .join("config.json")
}

pub fn load_config() -> AppConfig {
    let path = config_path();
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(cfg) = serde_json::from_str::<AppConfig>(&raw) {
            return cfg;
        }
    }
    AppConfig::default()
}

pub fn save_config(cfg: &AppConfig) -> Result<(), String> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut to_write = cfg.clone();
    if !to_write.remember_credentials {
        to_write.password.clear();
    }
    let json = serde_json::to_string_pretty(&to_write).map_err(|e| e.to_string())?;
    fs::write(&path, json).map_err(|e| e.to_string())
}
