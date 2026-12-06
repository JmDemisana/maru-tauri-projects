use axum::{extract::Query, response::Html, routing::get, Router};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{oneshot, Mutex};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthCallbackResult {
    pub code: Option<String>,
    pub state: Option<String>,
    pub token: Option<String>,
    pub error: Option<String>,
}

/// Starts a temporary localhost HTTP callback server on a free port (or specified port),
/// returns `(redirect_uri, future_that_resolves_with_callback_query)`.
pub async fn start_loopback_callback(
    path: &str,
    preferred_port: Option<u16>,
    app_label: &str,
) -> Result<(String, oneshot::Receiver<OAuthCallbackResult>), String> {
    let bind_addr = format!("127.0.0.1:{}", preferred_port.unwrap_or(0));
    let listener = match tokio::net::TcpListener::bind(&bind_addr).await {
        Ok(l) => l,
        Err(_) => tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("Could not open local auth port: {e}"))?,
    };
    let port = listener
        .local_addr()
        .map_err(|e| format!("Could not read local auth port: {e}"))?
        .port();
    let clean_path = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };
    let redirect_uri = format!("http://127.0.0.1:{port}{clean_path}");

    let (tx, rx) = oneshot::channel::<OAuthCallbackResult>();
    let tx_holder = Arc::new(Mutex::new(Some(tx)));
    let label = app_label.to_string();

    let route_handler = {
        let tx_holder = tx_holder.clone();
        move |Query(params): Query<HashMap<String, String>>| {
            let tx_holder = tx_holder.clone();
            let label = label.clone();
            async move {
                let res = OAuthCallbackResult {
                    code: params.get("code").cloned(),
                    state: params.get("state").cloned(),
                    token: params.get("access_token").cloned(),
                    error: params.get("error").cloned(),
                };
                if let Some(sender) = tx_holder.lock().await.take() {
                    let _ = sender.send(res);
                }
                Html(format!(
                    "<!doctype html><html><head><meta charset='utf-8'><title>{label}</title>\
                    <style>body{{background:#0b0c0f;color:#fff;font-family:Segoe UI,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}}\
                    .card{{background:#14151c;border:1px solid #2a2c38;border-radius:12px;padding:28px 34px;text-align:center;max-width:420px}}\
                    h2{{margin:0 0 8px}}p{{color:#b4b8c8;margin:0;font-size:14px}}</style></head>\
                    <body><div class='card'><h2>Connected to {label}</h2><p>You can close this browser tab and return to the app.</p></div></body></html>"
                ))
            }
        }
    };

    let app = Router::new().route(&clean_path, get(route_handler));
    tokio::spawn(async move {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(300),
            axum::serve(listener, app),
        )
        .await;
    });

    Ok((redirect_uri, rx))
}
