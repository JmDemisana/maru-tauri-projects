mod config;
mod dito;

use config::{load_config, save_config, AppConfig};
use dito::{normalize_mac, DitoClient, DitoRouterState};
use serde::{Deserialize, Serialize};
use std::net::UdpSocket;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::Mutex;

struct AppState {
    dito: Mutex<DitoClient>,
    cfg: Mutex<AppConfig>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapInfo {
    config: AppConfig,
    local_ip: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WifiBlockChange {
    mac: String,
    block: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InternetBlockChange {
    mac: String,
    hostname: String,
    block: bool,
}

fn detect_local_ip() -> String {
    let sock = match UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(_) => return String::new(),
    };
    if sock.connect("192.168.8.1:80").is_ok() || sock.connect("8.8.8.8:80").is_ok() {
        if let Ok(addr) = sock.local_addr() {
            return addr.ip().to_string();
        }
    }
    String::new()
}

#[tauri::command]
async fn get_bootstrap(state: State<'_, AppState>) -> Result<BootstrapInfo, String> {
    let cfg = state.cfg.lock().await.clone();
    Ok(BootstrapInfo {
        config: cfg,
        local_ip: detect_local_ip(),
    })
}

#[tauri::command]
async fn dito_connect(
    state: State<'_, AppState>,
    router_url: String,
    username: String,
    password: String,
    remember: bool,
) -> Result<DitoRouterState, String> {
    let url = if router_url.trim().is_empty() {
        "http://192.168.8.1".to_string()
    } else {
        router_url.trim().trim_end_matches('/').to_string()
    };

    {
        let mut client = state.dito.lock().await;
        client.login(&url, &username, &password).await?;
    }

    {
        let mut cfg = state.cfg.lock().await;
        cfg.router_url = url;
        cfg.username = username.trim().to_string();
        cfg.password = if remember { password.trim().to_string() } else { String::new() };
        cfg.remember_credentials = remember;
        let _ = save_config(&cfg);
    }

    let mut client = state.dito.lock().await;
    client.get_state().await
}

#[tauri::command]
async fn dito_refresh(state: State<'_, AppState>) -> Result<DitoRouterState, String> {
    let mut client = state.dito.lock().await;
    client.get_state().await
}

#[tauri::command]
async fn dito_set_wifi_blocks(
    state: State<'_, AppState>,
    changes: Vec<WifiBlockChange>,
) -> Result<DitoRouterState, String> {
    let pairs: Vec<(String, bool)> = changes.into_iter().map(|c| (c.mac, c.block)).collect();
    let mut client = state.dito.lock().await;
    client.set_wifi_blocks(&pairs).await
}

#[tauri::command]
async fn dito_set_internet_blocks(
    state: State<'_, AppState>,
    changes: Vec<InternetBlockChange>,
) -> Result<DitoRouterState, String> {
    let tuples: Vec<(String, String, bool)> = changes
        .into_iter()
        .map(|c| (c.mac, c.hostname, c.block))
        .collect();
    let mut client = state.dito.lock().await;
    client.set_internet_blocks(&tuples).await
}

#[tauri::command]
async fn set_device_nickname(
    state: State<'_, AppState>,
    mac: String,
    nickname: String,
) -> Result<AppConfig, String> {
    let norm = normalize_mac(&mac)?;
    let mut cfg = state.cfg.lock().await;
    let trimmed = nickname.trim().to_string();
    if trimmed.is_empty() {
        cfg.device_names.remove(&norm);
    } else {
        cfg.device_names.insert(norm, trimmed);
    }
    save_config(&cfg)?;
    Ok(cfg.clone())
}

#[tauri::command]
async fn open_dito_admin(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("dito-admin") {
        let _ = existing.show();
        let _ = existing.unminimize();
        let _ = existing.set_focus();
        return Ok(());
    }
    let router_url = state.cfg.lock().await.router_url.clone();
    let full = format!("{}/common/home.html", router_url.trim_end_matches('/'));
    let parsed: tauri::Url = full.parse().map_err(|e| format!("Invalid router URL: {e}"))?;
    WebviewWindowBuilder::new(&app, "dito-admin", WebviewUrl::External(parsed))
        .title("DITO Router Admin (Raw Web UI)")
        .inner_size(1120.0, 760.0)
        .min_inner_size(820.0, 560.0)
        .build()
        .map_err(|e| format!("Failed to open DITO Admin window: {e}"))?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_cfg = load_config();
    let initial_url = initial_cfg.router_url.clone();

    tauri::Builder::default()
        .manage(AppState {
            dito: Mutex::new(DitoClient::new(initial_url)),
            cfg: Mutex::new(initial_cfg),
        })
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Open Dito Wireless Management", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("Dito Wireless Management")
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
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.unminimize();
                            let _ = w.set_focus();
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_bootstrap,
            dito_connect,
            dito_refresh,
            dito_set_wifi_blocks,
            dito_set_internet_blocks,
            set_device_nickname,
            open_dito_admin,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Dito Wireless Management");
}
