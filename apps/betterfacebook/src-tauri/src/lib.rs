pub mod settings;
pub mod translator;

use settings::{load_from_disk, save_to_disk, BetterFacebookSettings};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Mutex,
};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{NewWindowResponse, PageLoadEvent},
    AppHandle, Manager, State, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;

const FACEBOOK_HOME_URL: &str = "https://www.facebook.com/";
const FACEBOOK_CHRONO_URL: &str = "https://www.facebook.com/?sk=h_chr";
const MESSENGER_URL: &str = "https://www.facebook.com/messages/t/";

const TRACKING_PARAMS: &[&str] = &[
    "fbclid",
    "mibextid",
    "utm_source",
    "utm_medium",
    "utm_campaign",
    "utm_term",
    "utm_content",
    "hrc",
    "__tn__",
];

static POPUP_COUNTER: AtomicUsize = AtomicUsize::new(0);
static QUITTING: AtomicBool = AtomicBool::new(false);

struct AppState {
    settings: Mutex<BetterFacebookSettings>,
}

fn is_internal_facebook_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    if h == "l.facebook.com" || h == "lm.facebook.com" {
        return false;
    }
    h == "facebook.com"
        || h.ends_with(".facebook.com")
        || h == "messenger.com"
        || h.ends_with(".messenger.com")
}

fn unwrap_and_clean_url(raw: &Url, strip_tracking: bool) -> Url {
    let mut resolved = raw.clone();
    if let Some(host) = resolved.host_str() {
        let h = host.to_ascii_lowercase();
        let p = resolved.path().to_ascii_lowercase();
        let is_shim_host = h == "l.facebook.com" || h == "lm.facebook.com";
        let is_shim_path = (h == "facebook.com"
            || h.ends_with(".facebook.com")
            || h.ends_with(".messenger.com"))
            && (p == "/l.php" || p.starts_with("/flx/warn"));

        if is_shim_host || is_shim_path {
            let extracted = resolved
                .query_pairs()
                .find(|(k, _)| k == "u" || k == "href")
                .map(|(_, v)| v.into_owned());
            if let Some(target) = extracted {
                if let Ok(parsed) = Url::parse(&target) {
                    resolved = parsed;
                }
            }
        }
    }

    if strip_tracking && matches!(resolved.scheme(), "http" | "https") {
        let kept: Vec<(String, String)> = resolved
            .query_pairs()
            .filter(|(k, _)| {
                let lower = k.to_ascii_lowercase();
                !TRACKING_PARAMS.contains(&lower.as_str())
            })
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();

        if kept.is_empty() {
            resolved.set_query(None);
        } else {
            let mut pairs = resolved.query_pairs_mut();
            pairs.clear();
            for (k, v) in kept {
                pairs.append_pair(&k, &v);
            }
        }
    }

    resolved
}

fn is_allowed_in_app_url(url: &Url) -> bool {
    match url.scheme() {
        "about" | "blob" | "data" | "tauri" => true,
        "http" | "https" => {
            let Some(host) = url.host_str() else {
                return false;
            };
            if host == "tauri.localhost" {
                return true;
            }
            let p = url.path().to_ascii_lowercase();
            if p == "/l.php" || p.starts_with("/flx/warn") {
                return false;
            }
            is_internal_facebook_host(host)
        }
        _ => false,
    }
}

fn current_settings(app: &AppHandle) -> BetterFacebookSettings {
    app.try_state::<AppState>()
        .and_then(|s| s.settings.lock().ok().map(|g| g.clone()))
        .unwrap_or_default()
}

fn open_in_default_browser(app: &AppHandle, raw: &Url) {
    let strip = current_settings(app).strip_tracking;
    let cleaned = unwrap_and_clean_url(raw, strip);
    if matches!(cleaned.scheme(), "http" | "https") {
        let _ = app.opener().open_url(cleaned.as_str(), None::<&str>);
    }
}

fn build_inject_bundle(settings: &BetterFacebookSettings) -> String {
    let json = serde_json::to_string(settings).unwrap_or_else(|_| "{}".to_string());
    format!(
        "window.__BF_INITIAL_SETTINGS__ = {json};\n{}",
        include_str!("inject.js")
    )
}

#[cfg(target_os = "windows")]
fn trim_process_working_set() {
    use windows::Win32::System::Memory::{
        SetProcessWorkingSetSizeEx, SETPROCESSWORKINGSETSIZEEX_FLAGS,
    };
    use windows::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let _ = SetProcessWorkingSetSizeEx(
            GetCurrentProcess(),
            usize::MAX,
            usize::MAX,
            SETPROCESSWORKINGSETSIZEEX_FLAGS::default(),
        );
    }
}

#[cfg(not(target_os = "windows"))]
fn trim_process_working_set() {}

#[cfg(target_os = "windows")]
fn set_webview_suspended(window: &WebviewWindow, suspend: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_3;
    use windows::core::Interface;

    if suspend {
        let _ = window.eval("window.__bfOnSuspend?.();");
    }

    let _ = window.with_webview(move |wv| unsafe {
        let controller = wv.controller();
        if suspend {
            let _ = controller.SetIsVisible(false);
            if let Ok(core) = controller.CoreWebView2() {
                if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                    let _ = core3.TrySuspend(None);
                }
            }
        } else {
            if let Ok(core) = controller.CoreWebView2() {
                if let Ok(core3) = core.cast::<ICoreWebView2_3>() {
                    let _ = core3.Resume();
                }
            }
            let _ = controller.SetIsVisible(true);
        }
    });

    if suspend {
        trim_process_working_set();
    }
}

#[cfg(not(target_os = "windows"))]
fn set_webview_suspended(window: &WebviewWindow, suspend: bool) {
    if suspend {
        let _ = window.eval("window.__bfOnSuspend?.();");
    }
}

fn restore_and_focus_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        set_webview_suspended(&window, false);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> Result<BetterFacebookSettings, String> {
    state
        .settings
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "Failed to lock settings".to_string())
}

#[tauri::command]
fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: BetterFacebookSettings,
) -> Result<(), String> {
    save_to_disk(&app, &settings)?;
    if let Ok(mut guard) = state.settings.lock() {
        *guard = settings.clone();
    }

    if let Ok(json) = serde_json::to_string(&settings) {
        let script = format!("window.__bfApplySettings?.({json});");
        for (_, win) in app.webview_windows() {
            let _ = win.eval(&script);
        }
    }
    Ok(())
}

#[tauri::command]
fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = Url::parse(&url).map_err(|e| e.to_string())?;
    let strip = current_settings(&app).strip_tracking;
    let cleaned = unwrap_and_clean_url(&parsed, strip);
    if !matches!(cleaned.scheme(), "http" | "https") {
        return Err("Only HTTP(S) external URLs are permitted".to_string());
    }
    app.opener()
        .open_url(cleaned.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn translate_text(
    state: State<'_, AppState>,
    direction: String,
    text: String,
) -> Result<Option<String>, String> {
    let cfg = state
        .settings
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "Failed to read settings".to_string())?;
    translator::translate(&cfg, &direction, &text).await
}

#[tauri::command]
async fn test_translation(
    state: State<'_, AppState>,
    settings: Option<BetterFacebookSettings>,
) -> Result<Option<String>, String> {
    let cfg = match settings {
        Some(s) => s,
        None => state
            .settings
            .lock()
            .map(|s| s.clone())
            .map_err(|_| "Failed to read settings".to_string())?,
    };
    translator::translate(&cfg, "test", "おはようございます、元気ですか？").await
}

#[tauri::command]
fn toggle_main_fullscreen(app: AppHandle) -> Result<bool, String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "Main window unavailable".to_string())?;
    let next = !window.is_fullscreen().map_err(|e| e.to_string())?;
    window.set_fullscreen(next).map_err(|e| e.to_string())?;
    Ok(next)
}

#[tauri::command]
fn trim_memory(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.eval("window.__bfOnSuspend?.();");
    }
    trim_process_working_set();
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    QUITTING.store(true, Ordering::SeqCst);
    app.exit(0);
}

fn handle_new_window(
    app: &AppHandle,
    url: Url,
    features: tauri::webview::NewWindowFeatures,
) -> NewWindowResponse<tauri::Wry> {
    // Unwrap external links immediately and route to OS default browser
    if url.as_str() != "about:blank" && !is_allowed_in_app_url(&url) {
        open_in_default_browser(app, &url);
        return NewWindowResponse::Deny;
    }

    // Internal Facebook links without explicit popup geometry (e.g. target="_blank" posts/photos)
    // navigate cleanly inside the main window instead of spawning extra windows
    let path_lower = url.path().to_ascii_lowercase();
    let is_call_popup = path_lower.contains("call")
        || path_lower.contains("rtc")
        || features.size().is_some();

    if url.as_str() != "about:blank" && !is_call_popup {
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.navigate(url);
            let _ = main.set_focus();
        }
        return NewWindowResponse::Deny;
    }

    let id = POPUP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let label = format!("bf-popup-{id}");
    let popup_label = label.clone();
    let app_for_nav = app.clone();
    let app_for_nested = app.clone();
    let app_for_load = app.clone();
    let init_cfg = current_settings(app);

    let mut builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .window_features(features)
        .title("BetterFacebook")
        .initialization_script(build_inject_bundle(&init_cfg))
        .on_navigation(move |target| {
            if is_allowed_in_app_url(target) {
                true
            } else {
                open_in_default_browser(&app_for_nav, target);
                if let Some(w) = app_for_nav.get_webview_window(&popup_label) {
                    let _ = w.close();
                }
                false
            }
        })
        .on_new_window(move |target, feat| handle_new_window(&app_for_nested, target, feat))
        .on_page_load(move |webview, payload| {
            if payload.event() == PageLoadEvent::Finished && is_allowed_in_app_url(payload.url()) {
                let latest = current_settings(&app_for_load);
                let _ = webview.eval(&build_inject_bundle(&latest));
                if let Ok(json) = serde_json::to_string(&latest) {
                    let _ = webview.eval(&format!("window.__bfApplySettings?.({json});"));
                }
            }
        });

    if builder_needs_default_size(&label) {
        builder = builder.inner_size(920.0, 700.0).center();
    }

    match builder.build() {
        Ok(window) => {
            let _ = window.show();
            let _ = window.set_focus();
            NewWindowResponse::Create { window }
        }
        Err(_) => NewWindowResponse::Deny,
    }
}

fn builder_needs_default_size(_label: &str) -> bool {
    false
}

pub fn run() {
    let args: Vec<String> = std::env::args().collect();
    let start_minimized = args.iter().any(|a| a == "--minimized" || a == "--tray");

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_settings,
            open_external_url,
            translate_text,
            test_translation,
            toggle_main_fullscreen,
            trim_memory,
            quit_app
        ])
        .setup(move |app| {
            let initial_settings = load_from_disk(app.handle());
            app.manage(AppState {
                settings: Mutex::new(initial_settings.clone()),
            });

            // System Tray setup
            if let Some(icon) = app.default_window_icon().cloned() {
                let show_item =
                    MenuItem::with_id(app, "show", "Show BetterFacebook", true, None::<&str>)?;
                let settings_item = MenuItem::with_id(
                    app,
                    "settings",
                    "BetterFacebook Settings (Ctrl+,)",
                    true,
                    None::<&str>,
                )?;
                let messenger_item =
                    MenuItem::with_id(app, "messenger", "Open Messenger", true, None::<&str>)?;
                let ram_item =
                    MenuItem::with_id(app, "trim_ram", "Free RAM Now", true, None::<&str>)?;
                let sep = PredefinedMenuItem::separator(app)?;
                let quit_item =
                    MenuItem::with_id(app, "quit", "Quit BetterFacebook", true, None::<&str>)?;

                let menu = Menu::with_items(
                    app,
                    &[
                        &show_item,
                        &settings_item,
                        &messenger_item,
                        &ram_item,
                        &sep,
                        &quit_item,
                    ],
                )?;

                let _tray = TrayIconBuilder::new()
                    .icon(icon)
                    .tooltip("BetterFacebook")
                    .menu(&menu)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "show" => restore_and_focus_main(app),
                        "settings" => {
                            restore_and_focus_main(app);
                            if let Some(w) = app.get_webview_window("main") {
                                let _ = w.eval("window.__bfOpenSettings?.();");
                            }
                        }
                        "messenger" => {
                            restore_and_focus_main(app);
                            if let Some(w) = app.get_webview_window("main") {
                                if let Ok(url) = Url::parse(MESSENGER_URL) {
                                    let _ = w.navigate(url);
                                }
                            }
                        }
                        "trim_ram" => {
                            if let Some(w) = app.get_webview_window("main") {
                                let _ = w.eval("window.__bfOnSuspend?.();");
                            }
                            trim_process_working_set();
                        }
                        "quit" => {
                            QUITTING.store(true, Ordering::SeqCst);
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
                                let visible = w.is_visible().unwrap_or(false)
                                    && !w.is_minimized().unwrap_or(false);
                                if visible {
                                    let _ = w.hide();
                                    if current_settings(app).suspend_on_minimize {
                                        set_webview_suspended(&w, true);
                                    }
                                } else {
                                    restore_and_focus_main(app);
                                }
                            }
                        }
                    })
                    .build(app)?;
            }

            let start_url_str = if initial_settings.chronological_feed {
                FACEBOOK_CHRONO_URL
            } else {
                FACEBOOK_HOME_URL
            };
            let start_url = Url::parse(start_url_str).expect("valid Facebook start URL");

            let app_for_nav = app.handle().clone();
            let app_for_new_win = app.handle().clone();
            let app_for_load = app.handle().clone();

            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(start_url))
                .title("BetterFacebook")
                .inner_size(1280.0, 840.0)
                .min_inner_size(760.0, 520.0)
                .center()
                .visible(!start_minimized)
                .initialization_script(build_inject_bundle(&initial_settings))
                .on_navigation(move |target| {
                    if is_allowed_in_app_url(target) {
                        true
                    } else {
                        open_in_default_browser(&app_for_nav, target);
                        false
                    }
                })
                .on_new_window(move |target, features| {
                    handle_new_window(&app_for_new_win, target, features)
                })
                .on_page_load(move |webview, payload| {
                    if payload.event() == PageLoadEvent::Finished
                        && is_allowed_in_app_url(payload.url())
                    {
                        let latest = current_settings(&app_for_load);
                        let _ = webview.eval(&build_inject_bundle(&latest));
                        if let Ok(json) = serde_json::to_string(&latest) {
                            let _ = webview.eval(&format!("window.__bfApplySettings?.({json});"));
                        }
                    }
                })
                .build()?;

            if start_minimized && initial_settings.suspend_on_minimize {
                set_webview_suspended(&window, true);
            }

            let app_for_events = app.handle().clone();
            window.on_window_event(move |event| match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if QUITTING.load(Ordering::SeqCst) {
                        return;
                    }
                    let cfg = current_settings(&app_for_events);
                    if cfg.close_to_tray {
                        api.prevent_close();
                        if let Some(w) = app_for_events.get_webview_window("main") {
                            let _ = w.hide();
                            if cfg.suspend_on_minimize {
                                set_webview_suspended(&w, true);
                            }
                        }
                    }
                }
                WindowEvent::Resized(_) => {
                    let Some(w) = app_for_events.get_webview_window("main") else {
                        return;
                    };
                    let cfg = current_settings(&app_for_events);
                    if !cfg.suspend_on_minimize {
                        return;
                    }
                    if w.is_minimized().unwrap_or(false) {
                        set_webview_suspended(&w, true);
                    } else if w.is_visible().unwrap_or(false) {
                        set_webview_suspended(&w, false);
                    }
                }
                _ => {}
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running BetterFacebook");
}
