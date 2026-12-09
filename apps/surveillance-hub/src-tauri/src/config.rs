use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubConfig {
    #[serde(default)]
    pub camera_names: HashMap<String, String>,
    #[serde(default)]
    pub camera_privacy: HashMap<String, bool>,
    #[serde(default)]
    pub camera_night_mode: HashMap<String, u32>,
    #[serde(default)]
    pub camera_flip_mode: HashMap<String, u32>,
    #[serde(default)]
    pub camera_resolution: HashMap<String, u32>,
    #[serde(default)]
    pub known_receiver_ips: Vec<String>,
}

impl HubConfig {
    pub fn config_path() -> PathBuf {
        let base = std::env::var("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("."));
        base.join("SurveillanceCameraHub").join("config.json")
    }

    pub fn load() -> Self {
        let p = Self::config_path();
        if let Ok(raw) = fs::read_to_string(&p) {
            if let Ok(cfg) = serde_json::from_str::<HubConfig>(&raw) {
                return cfg;
            }
        }
        Self::default()
    }

    pub fn save(&self) {
        let p = Self::config_path();
        if let Some(parent) = p.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(self) {
            let _ = fs::write(p, json);
        }
    }

    pub fn snapshot_dir() -> PathBuf {
        let base = std::env::var("USERPROFILE")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("."));
        let dir = base.join("Pictures").join("SurveillanceCamera");
        let _ = fs::create_dir_all(&dir);
        dir
    }

    pub fn videos_dir() -> PathBuf {
        let base = std::env::var("USERPROFILE")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("."));
        let dir = base.join("Videos").join("SurveillanceCamera");
        let _ = fs::create_dir_all(&dir);
        dir
    }
}
