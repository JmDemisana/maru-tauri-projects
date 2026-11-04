use std::{
    fs,
    io::{BufRead, BufReader},
    path::PathBuf,
    thread,
    time::Duration,
};

use directories::ProjectDirs;
use keyring::Entry;
use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tauri::{Emitter, WebviewWindow};

const GATEWAY_URL: &str = "https://nanami-ai.pages.dev/api/v1/chat/completions";
const KEYRING_SERVICE: &str = "Nami Desk";
const KEYRING_ACCOUNT: &str = "gateway-key";

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum RouterModel {
    GeminiRouter,
    Openrouter,
}

impl RouterModel {
    fn id(self) -> &'static str {
        match self {
            Self::GeminiRouter => "gemini-router",
            Self::Openrouter => "openrouter",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Settings {
    model: RouterModel,
    workspace: Option<PathBuf>,
}

impl Default for Settings {
    fn default() -> Self {
        Self { model: RouterModel::GeminiRouter, workspace: None }
    }
}

#[derive(Debug, Deserialize)]
struct ChatTurn {
    role: String,
    content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatRequest {
    request_id: String,
    model: RouterModel,
    messages: Vec<ChatTurn>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StreamEvent {
    request_id: String,
    kind: &'static str,
    content: String,
}

#[tauri::command]
fn initial_state() -> Result<Settings, String> {
    Ok(load_settings())
}

#[tauri::command]
fn has_gateway_key() -> bool {
    gateway_key().is_some()
}

#[tauri::command]
fn save_gateway_key(key: String) -> Result<(), String> {
    let key = key.trim();
    if !key.starts_with("nmn_") {
        return Err("Nami Desk accepts a minted nmn_ gateway key.".to_owned());
    }
    credential_entry()?.set_password(key).map_err(|error| error.to_string())
}

#[tauri::command]
fn update_settings(model: RouterModel, workspace: Option<String>) -> Result<Settings, String> {
    let settings = Settings {
        model,
        workspace: workspace.filter(|path| !path.trim().is_empty()).map(PathBuf::from),
    };
    save_settings(&settings)?;
    Ok(settings)
}

#[tauri::command]
fn choose_workspace() -> Option<String> {
    rfd::FileDialog::new()
        .set_title("Choose Nami Desk workspace")
        .pick_folder()
        .map(|path| path.display().to_string())
}

#[tauri::command]
fn send_chat(window: WebviewWindow, request: ChatRequest) -> Result<(), String> {
    if request.messages.is_empty() {
        return Err("A message is required.".to_owned());
    }
    if request.messages.iter().any(|message| !matches!(message.role.as_str(), "user" | "assistant" | "system")) {
        return Err("Unsupported conversation role.".to_owned());
    }
    let key = gateway_key().ok_or("Add an nmn_ gateway key in Settings first.")?;
    let settings = load_settings();
    let request_id = request.request_id.clone();

    thread::spawn(move || {
        let result = stream_chat(&window, &request_id, key, request.model, settings.workspace, request.messages);
        if let Err(error) = result {
            emit_stream(&window, &request_id, "error", error);
        }
    });
    Ok(())
}

fn stream_chat(
    window: &WebviewWindow,
    request_id: &str,
    key: String,
    model: RouterModel,
    workspace: Option<PathBuf>,
    messages: Vec<ChatTurn>,
) -> Result<(), String> {
    let workspace_context = workspace
        .as_ref()
        .map(|path| format!(" The selected workspace is {}.", path.display()))
        .unwrap_or_else(|| " No workspace is selected.".to_owned());
    let mut payload_messages = vec![json!({
        "role": "system",
        "content": format!("You are Nami, Maru-Senpai's precise desktop coding agent.{workspace_context} This early Rust runtime has no direct file, terminal, or browser tool access yet. Never claim to have modified local files; explain the next proposed action instead."),
    })];
    payload_messages.extend(messages.into_iter().map(|message| json!({
        "role": message.role,
        "content": message.content,
    })));

    let client = Client::builder()
        .timeout(Duration::from_secs(150))
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .post(GATEWAY_URL)
        .bearer_auth(key)
        .header("Accept", "text/event-stream")
        .json(&json!({ "model": model.id(), "stream": true, "messages": payload_messages }))
        .send()
        .map_err(|error| error.to_string())?;

    if !response.status().is_success() {
        let status = response.status();
        let text = response.text().unwrap_or_default();
        return Err(format!("Gateway rejected the request ({status}): {}", text.lines().next().unwrap_or("no detail")));
    }

    emit_stream(window, request_id, "started", String::new());
    for line in BufReader::new(response).lines() {
        let line = line.map_err(|_| "The response stream ended unexpectedly.".to_owned())?;
        let Some(data) = line.strip_prefix("data: ") else { continue };
        if data == "[DONE]" {
            emit_stream(window, request_id, "finished", String::new());
            return Ok(());
        }
        let Ok(event) = serde_json::from_str::<Value>(data) else { continue };
        if let Some(content) = event.pointer("/choices/0/delta/content").and_then(Value::as_str).filter(|text| !text.is_empty()) {
            emit_stream(window, request_id, "chunk", content.to_owned());
        }
    }
    emit_stream(window, request_id, "finished", String::new());
    Ok(())
}

fn emit_stream(window: &WebviewWindow, request_id: &str, kind: &'static str, content: String) {
    let _ = window.emit("nami://stream", StreamEvent { request_id: request_id.to_owned(), kind, content });
}

fn project_dirs() -> Result<ProjectDirs, String> {
    ProjectDirs::from("dev", "Maru", "NamiDesk").ok_or("Windows local app-data path is unavailable".to_owned())
}

fn settings_path() -> Result<PathBuf, String> {
    Ok(project_dirs()?.data_local_dir().join("settings.json"))
}

fn load_settings() -> Settings {
    settings_path()
        .ok()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_settings(settings: &Settings) -> Result<(), String> {
    let path = settings_path()?;
    let parent = path.parent().ok_or("The settings path has no parent.")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let raw = serde_json::to_string_pretty(settings).map_err(|error| error.to_string())?;
    fs::write(path, raw).map_err(|error| error.to_string())
}

fn credential_entry() -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT).map_err(|error| error.to_string())
}

fn gateway_key() -> Option<String> {
    credential_entry().ok()?.get_password().ok().filter(|key| !key.trim().is_empty())
}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![initial_state, has_gateway_key, save_gateway_key, update_settings, choose_workspace, send_chat])
        .run(tauri::generate_context!())
        .expect("Nami Desk could not start");
}
