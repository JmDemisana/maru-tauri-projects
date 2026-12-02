use crate::engine::DownloadEngine;
use crate::models::{AddDownloadRequest, BrowserCapturePayload};
use axum::extract::State;
use axum::http::{HeaderValue, Method, Request, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone)]
struct IpcState {
    app: AppHandle,
    engine: Arc<DownloadEngine>,
}

async fn cors_layer(req: Request<axum::body::Body>, next: Next) -> Response {
    if req.method() == Method::OPTIONS {
        let mut resp = StatusCode::NO_CONTENT.into_response();
        apply_cors(&mut resp);
        return resp;
    }
    let mut resp = next.run(req).await;
    apply_cors(&mut resp);
    resp
}

fn apply_cors(resp: &mut Response) {
    let headers = resp.headers_mut();
    headers.insert("Access-Control-Allow-Origin", HeaderValue::from_static("*"));
    headers.insert(
        "Access-Control-Allow-Methods",
        HeaderValue::from_static("GET, POST, OPTIONS"),
    );
    headers.insert(
        "Access-Control-Allow-Headers",
        HeaderValue::from_static("Content-Type"),
    );
}

async fn ping(State(state): State<IpcState>) -> impl IntoResponse {
    let settings = state.engine.get_settings().await;
    Json(json!({
        "ok": true,
        "app": "Nanami Download Manager",
        "version": env!("CARGO_PKG_VERSION"),
        "port": settings.ipc_port
    }))
}

async fn capture(
    State(state): State<IpcState>,
    Json(payload): Json<BrowserCapturePayload>,
) -> impl IntoResponse {
    let settings = state.engine.get_settings().await;

    if settings.auto_start_captured {
        let res = state
            .engine
            .add_download(AddDownloadRequest {
                url: payload.url.clone(),
                filename: payload.filename.clone(),
                save_dir: None,
                category: None,
                connections: None,
                referer: payload.referer.clone(),
                cookie: payload.cookie.clone(),
                user_agent: payload.user_agent.clone(),
                start_now: Some(true),
            })
            .await;

        return match res {
            Ok(task) => (
                StatusCode::OK,
                Json(json!({ "ok": true, "mode": "auto_started", "id": task.id })),
            ),
            Err(e) => (
                StatusCode::BAD_REQUEST,
                Json(json!({ "ok": false, "error": e })),
            ),
        };
    }

    // Bring main window to front and open the Add Download modal pre-filled!
    if let Some(win) = state.app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
    let _ = state.app.emit("ndm://capture", &payload);

    (
        StatusCode::OK,
        Json(json!({ "ok": true, "mode": "prompted" })),
    )
}

pub fn spawn_ipc_server(app: AppHandle, engine: Arc<DownloadEngine>, port: u16) {
    tauri::async_runtime::spawn(async move {
        let state = IpcState { app, engine };
        let router = Router::new()
            .route("/api/ping", get(ping))
            .route("/api/capture", post(capture))
            .layer(middleware::from_fn(cors_layer))
            .with_state(state);

        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        if let Ok(listener) = tokio::net::TcpListener::bind(addr).await {
            let _ = axum::serve(listener, router).await;
        }
    });
}
