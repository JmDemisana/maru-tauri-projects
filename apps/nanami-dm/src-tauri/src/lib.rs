mod engine;
mod ipc;
mod models;

use engine::DownloadEngine;
use models::{
    AddDownloadRequest, AppSettings, ProbeRequest, ProbeResult, RefreshLinkRequest, StateSnapshot,
};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

struct AppState {
    engine: Arc<DownloadEngine>,
}

#[tauri::command]
async fn get_state(state: State<'_, AppState>) -> Result<StateSnapshot, String> {
    Ok(state.engine.snapshot().await)
}

#[tauri::command]
async fn probe_url(
    state: State<'_, AppState>,
    req: ProbeRequest,
) -> Result<ProbeResult, String> {
    state.engine.probe_url(req).await
}

#[tauri::command]
async fn add_download(
    state: State<'_, AppState>,
    req: AddDownloadRequest,
) -> Result<models::DownloadTask, String> {
    state.engine.add_download(req).await
}

#[tauri::command]
async fn pause_download(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.engine.pause_task(&id).await
}

#[tauri::command]
async fn resume_download(state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.engine.resume_task(&id).await
}

#[tauri::command]
async fn pause_all(state: State<'_, AppState>) -> Result<(), String> {
    state.engine.pause_all().await;
    Ok(())
}

#[tauri::command]
async fn resume_all(state: State<'_, AppState>) -> Result<(), String> {
    state.engine.resume_all().await;
    Ok(())
}

#[tauri::command]
async fn refresh_link(
    state: State<'_, AppState>,
    req: RefreshLinkRequest,
) -> Result<(), String> {
    state.engine.refresh_link(req).await
}

#[tauri::command]
async fn remove_download(
    state: State<'_, AppState>,
    id: String,
    delete_files: bool,
) -> Result<(), String> {
    state.engine.remove_task(&id, delete_files).await
}

#[tauri::command]
async fn clear_completed(state: State<'_, AppState>) -> Result<(), String> {
    state.engine.clear_completed().await;
    Ok(())
}

#[tauri::command]
async fn update_settings(
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    Ok(state.engine.update_settings(settings).await)
}

#[tauri::command]
async fn pick_folder(
    app: AppHandle,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut builder = app.dialog().file();
    if let Some(dir) = initial_dir {
        let p = PathBuf::from(&dir);
        if p.exists() {
            builder = builder.set_directory(p);
        }
    }
    builder.pick_folder(move |picked| {
        let _ = tx.send(picked.map(|p| p.to_string()));
    });
    rx.await.map_err(|_| "Folder picker canceled".to_string())
}

#[tauri::command]
async fn open_file(app: AppHandle, path: String) -> Result<(), String> {
    app.opener()
        .open_path(&path, None::<&str>)
        .map_err(|e| format!("Could not open file: {e}"))
}

#[tauri::command]
async fn reveal_in_folder(app: AppHandle, path: String) -> Result<(), String> {
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| format!("Could not open folder: {e}"))
}

#[tauri::command]
async fn get_extension_dir(app: AppHandle) -> Result<String, String> {
    if let Ok(res_dir) = app.path().resource_dir() {
        let bundled = res_dir.join("extension");
        if bundled.exists() {
            return Ok(bundled.to_string_lossy().to_string());
        }
    }
    let dev_path = PathBuf::from(r"D:\projects\maru-tauri-projects\apps\nanami-dm\extension");
    if dev_path.exists() {
        return Ok(dev_path.to_string_lossy().to_string());
    }
    Err("Bundled extension folder not found".into())
}

#[tauri::command]
async fn open_extension_folder(app: AppHandle) -> Result<String, String> {
    let dir = get_extension_dir(app.clone()).await?;
    app.opener()
        .open_path(&dir, None::<&str>)
        .map_err(|e| format!("Could not open extension folder: {e}"))?;
    Ok(dir)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let engine = DownloadEngine::new(handle.clone());
            let ipc_port = tauri::async_runtime::block_on(async {
                engine.get_settings().await.ipc_port
            });

            ipc::spawn_ipc_server(handle.clone(), Arc::clone(&engine), ipc_port);

            // System tray with classic IDM-style quick actions
            let show_item = MenuItem::with_id(app, "show", "Open Nanami Download Manager", true, None::<&str>)?;
            let pause_all_item = MenuItem::with_id(app, "pause_all", "Pause All Downloads", true, None::<&str>)?;
            let resume_all_item = MenuItem::with_id(app, "resume_all", "Resume All Downloads", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &pause_all_item, &resume_all_item, &quit_item])?;

            let tray_engine = Arc::clone(&engine);
            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("Nanami Download Manager")
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "pause_all" => {
                        let eng = Arc::clone(&tray_engine);
                        tauri::async_runtime::spawn(async move {
                            eng.pause_all().await;
                        });
                    }
                    "resume_all" => {
                        let eng = Arc::clone(&tray_engine);
                        tauri::async_runtime::spawn(async move {
                            eng.resume_all().await;
                        });
                    }
                    "quit" => {
                        let eng = Arc::clone(&tray_engine);
                        let app_clone = app.clone();
                        tauri::async_runtime::spawn(async move {
                            eng.pause_all().await;
                            app_clone.exit(0);
                        });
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
                            let _ = w.unminimize();
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                });

            if let Ok(icon) = Image::from_bytes(include_bytes!("../icons/32x32.png")) {
                tray_builder = tray_builder.icon(icon);
            }
            let _ = tray_builder.build(app)?;

            app.manage(AppState {
                engine: Arc::clone(&engine),
            });

            // Close-to-tray handler (lock-free atomic check on UI thread)
            if let Some(win) = app.get_webview_window("main") {
                let win_clone = win.clone();
                let eng = Arc::clone(&engine);
                win.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        if eng.should_close_to_tray() {
                            api.prevent_close();
                            let _ = win_clone.hide();
                        }
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_state,
            probe_url,
            add_download,
            pause_download,
            resume_download,
            pause_all,
            resume_all,
            refresh_link,
            remove_download,
            clear_completed,
            update_settings,
            pick_folder,
            open_file,
            reveal_in_folder,
            get_extension_dir,
            open_extension_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running Nanami Download Manager");
}
