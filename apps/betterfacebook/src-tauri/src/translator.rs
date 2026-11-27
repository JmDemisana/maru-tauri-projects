use crate::settings::BetterFacebookSettings;
use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::Duration;

fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(12))
            .build()
            .unwrap_or_default()
    })
}

pub async fn translate(
    cfg: &BetterFacebookSettings,
    direction: &str,
    text: &str,
) -> Result<Option<String>, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }

    match direction {
        "incoming" => detect_and_translate_to_english(cfg, trimmed).await,
        "outgoing" => translate_to_japanese(cfg, trimmed).await,
        "test" => test_translate_sample(cfg, trimmed).await,
        _ => Err("Unknown translation direction".to_string()),
    }
}

async fn detect_and_translate_to_english(
    cfg: &BetterFacebookSettings,
    text: &str,
) -> Result<Option<String>, String> {
    match cfg.translate_provider.as_str() {
        "mymemory" => mymemory_detect_en(cfg, text).await,
        "deepl" => deepl_translate(&cfg.key_deepl, text, "EN", false).await,
        "google" => google_translate(&cfg.key_google, text, "en", None).await,
        "libretranslate" => libre_translate(&cfg.libre_url, &cfg.key_libre, text, "auto", "en").await,
        "openai" | "gemini" | "claude" => {
            let prompt = format!(
                "You are a translator in a chat app. Detect the language of this message.\n\
                 - If it is already English, reply with exactly: ENGLISH\n\
                 - If it is NOT English, translate it to natural, conversational English.\n\
                 Return ONLY \"ENGLISH\" or the translation, with no explanations.\n\nMessage: {text}"
            );
            let reply = ai_call(cfg, &prompt).await?;
            match reply {
                Some(r) if r.trim().eq_ignore_ascii_case("ENGLISH") => Ok(None),
                Some(r) => Ok(Some(r.trim().to_string())),
                None => Ok(None),
            }
        }
        _ => Ok(None),
    }
}

async fn translate_to_japanese(
    cfg: &BetterFacebookSettings,
    text: &str,
) -> Result<Option<String>, String> {
    match cfg.translate_provider.as_str() {
        "mymemory" => mymemory_pair(cfg, text, "en", "ja").await,
        "deepl" => deepl_translate(&cfg.key_deepl, text, "JA", true).await,
        "google" => google_translate(&cfg.key_google, text, "ja", Some("en")).await,
        "libretranslate" => libre_translate(&cfg.libre_url, &cfg.key_libre, text, "en", "ja").await,
        "openai" | "gemini" | "claude" => {
            let prompt = format!(
                "Translate this chat message to natural, casual Japanese for a private conversation.\n\
                 Match the tone (casual, enthusiastic, etc.) of the original.\n\
                 Return ONLY the Japanese text, with no explanations, no romaji, and no quotes.\n\nMessage: {text}"
            );
            let reply = ai_call(cfg, &prompt).await?;
            Ok(reply.map(|r| r.trim().to_string()).filter(|r| !r.is_empty()))
        }
        _ => Ok(None),
    }
}

async fn test_translate_sample(
    cfg: &BetterFacebookSettings,
    text: &str,
) -> Result<Option<String>, String> {
    match cfg.translate_provider.as_str() {
        "mymemory" => mymemory_detect_en(cfg, text).await,
        "deepl" => deepl_translate(&cfg.key_deepl, text, "EN", true).await,
        "google" => google_translate(&cfg.key_google, text, "en", None).await,
        "libretranslate" => libre_translate(&cfg.libre_url, &cfg.key_libre, text, "auto", "en").await,
        "openai" | "gemini" | "claude" => {
            let prompt = format!("Translate this to English: \"{text}\"\nReturn ONLY the translation.");
            ai_call(cfg, &prompt).await
        }
        other => Err(format!("Unsupported provider: {other}")),
    }
}

async fn mymemory_detect_en(
    cfg: &BetterFacebookSettings,
    text: &str,
) -> Result<Option<String>, String> {
    let mut query = vec![
        ("q", text.to_string()),
        ("langpair", "autodetect|en".to_string()),
    ];
    if !cfg.my_memory_email.trim().is_empty() {
        query.push(("de", cfg.my_memory_email.trim().to_string()));
    }
    let res = http_client()
        .get("https://api.mymemory.translated.net/get")
        .query(&query)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let data: Value = res.json().await.map_err(|e| e.to_string())?;
    if data.get("responseStatus").and_then(Value::as_i64) != Some(200) {
        return Ok(None);
    }
    let detected = data
        .pointer("/matches/0/de")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    if detected.starts_with("en") {
        return Ok(None);
    }
    let out = data
        .pointer("/responseData/translatedText")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if out.is_empty() || out.eq_ignore_ascii_case(text) {
        Ok(None)
    } else {
        Ok(Some(out.to_string()))
    }
}

async fn mymemory_pair(
    cfg: &BetterFacebookSettings,
    text: &str,
    from: &str,
    to: &str,
) -> Result<Option<String>, String> {
    let mut query = vec![
        ("q", text.to_string()),
        ("langpair", format!("{from}|{to}")),
    ];
    if !cfg.my_memory_email.trim().is_empty() {
        query.push(("de", cfg.my_memory_email.trim().to_string()));
    }
    let res = http_client()
        .get("https://api.mymemory.translated.net/get")
        .query(&query)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let data: Value = res.json().await.map_err(|e| e.to_string())?;
    if data.get("responseStatus").and_then(Value::as_i64) != Some(200) {
        return Ok(None);
    }
    Ok(data
        .pointer("/responseData/translatedText")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned))
}

async fn deepl_translate(
    key: &str,
    text: &str,
    target_lang: &str,
    skip_detect: bool,
) -> Result<Option<String>, String> {
    let key = key.trim();
    if key.is_empty() {
        return Err("DeepL API key is missing".to_string());
    }
    let base = if key.ends_with(":fx") {
        "https://api-free.deepl.com"
    } else {
        "https://api.deepl.com"
    };
    let params = [
        ("auth_key", key),
        ("text", text),
        ("target_lang", target_lang),
    ];
    let res = http_client()
        .post(format!("{base}/v2/translate"))
        .form(&params)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    let data: Value = res.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        let msg = data
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("DeepL request failed");
        return Err(msg.to_string());
    }
    let Some(first) = data.pointer("/translations/0") else {
        return Ok(None);
    };
    if !skip_detect {
        let detected = first
            .get("detected_source_language")
            .and_then(Value::as_str)
            .unwrap_or("");
        if detected.to_ascii_uppercase().starts_with("EN") {
            return Ok(None);
        }
    }
    Ok(first
        .get("text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned))
}

async fn google_translate(
    key: &str,
    text: &str,
    target: &str,
    source: Option<&str>,
) -> Result<Option<String>, String> {
    let key = key.trim();
    if key.is_empty() {
        return Err("Google Cloud API key is missing".to_string());
    }
    let mut query = vec![
        ("q", text),
        ("target", target),
        ("key", key),
        ("format", "text"),
    ];
    if let Some(src) = source {
        query.push(("source", src));
    }
    let res = http_client()
        .get("https://translation.googleapis.com/language/translate/v2")
        .query(&query)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let data: Value = res.json().await.map_err(|e| e.to_string())?;
    if let Some(err) = data.pointer("/error/message").and_then(Value::as_str) {
        return Err(err.to_string());
    }
    let Some(first) = data.pointer("/data/translations/0") else {
        return Ok(None);
    };
    if source.is_none() {
        let dl = first
            .get("detectedSourceLanguage")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        if dl.starts_with("en") {
            return Ok(None);
        }
    }
    Ok(first
        .get("translatedText")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned))
}

async fn libre_translate(
    libre_url: &str,
    key: &str,
    text: &str,
    source: &str,
    target: &str,
) -> Result<Option<String>, String> {
    let base = if libre_url.trim().is_empty() {
        "https://libretranslate.com"
    } else {
        libre_url.trim().trim_end_matches('/')
    };
    let mut body = json!({
        "q": text,
        "source": source,
        "target": target,
        "format": "text"
    });
    if !key.trim().is_empty() {
        body["api_key"] = Value::String(key.trim().to_string());
    }
    let res = http_client()
        .post(format!("{base}/translate"))
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let data: Value = res.json().await.map_err(|e| e.to_string())?;
    if let Some(err) = data.get("error").and_then(Value::as_str) {
        return Err(err.to_string());
    }
    if source == "auto" {
        let dl = data
            .pointer("/detectedLanguage/language")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        if dl.starts_with("en") {
            return Ok(None);
        }
    }
    let out = data
        .get("translatedText")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if out.is_empty() || out == text {
        Ok(None)
    } else {
        Ok(Some(out.to_string()))
    }
}

async fn ai_call(cfg: &BetterFacebookSettings, prompt: &str) -> Result<Option<String>, String> {
    match cfg.translate_provider.as_str() {
        "openai" => {
            let key = cfg.key_openai.trim();
            if key.is_empty() {
                return Err("OpenAI API key is missing".to_string());
            }
            let model = if cfg.model_openai.trim().is_empty() {
                "gpt-4o-mini"
            } else {
                cfg.model_openai.trim()
            };
            let res = http_client()
                .post("https://api.openai.com/v1/chat/completions")
                .bearer_auth(key)
                .json(&json!({
                    "model": model,
                    "messages": [{ "role": "user", "content": prompt }],
                    "max_tokens": 512,
                    "temperature": 0.3
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let data: Value = res.json().await.map_err(|e| e.to_string())?;
            if let Some(err) = data.pointer("/error/message").and_then(Value::as_str) {
                return Err(err.to_string());
            }
            Ok(data
                .pointer("/choices/0/message/content")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned))
        }
        "gemini" => {
            let key = cfg.key_gemini.trim();
            if key.is_empty() {
                return Err("Gemini API key is missing".to_string());
            }
            let model = if cfg.model_gemini.trim().is_empty() {
                "gemini-2.5-flash"
            } else {
                cfg.model_gemini.trim()
            };
            let url = format!(
                "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
            );
            let res = http_client()
                .post(url)
                .query(&[("key", key)])
                .json(&json!({
                    "contents": [{ "parts": [{ "text": prompt }] }],
                    "generationConfig": { "temperature": 0.3, "maxOutputTokens": 512 }
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let data: Value = res.json().await.map_err(|e| e.to_string())?;
            if let Some(err) = data.pointer("/error/message").and_then(Value::as_str) {
                return Err(err.to_string());
            }
            Ok(data
                .pointer("/candidates/0/content/parts/0/text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned))
        }
        "claude" => {
            let key = cfg.key_claude.trim();
            if key.is_empty() {
                return Err("Anthropic API key is missing".to_string());
            }
            let model = if cfg.model_claude.trim().is_empty() {
                "claude-haiku-4-5"
            } else {
                cfg.model_claude.trim()
            };
            let res = http_client()
                .post("https://api.anthropic.com/v1/messages")
                .header("x-api-key", key)
                .header("anthropic-version", "2023-06-01")
                .json(&json!({
                    "model": model,
                    "max_tokens": 512,
                    "messages": [{ "role": "user", "content": prompt }]
                }))
                .send()
                .await
                .map_err(|e| e.to_string())?;
            let data: Value = res.json().await.map_err(|e| e.to_string())?;
            if let Some(err) = data.pointer("/error/message").and_then(Value::as_str) {
                return Err(err.to_string());
            }
            Ok(data
                .pointer("/content/0/text")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned))
        }
        _ => Ok(None),
    }
}
