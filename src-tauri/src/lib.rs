use serde::{Deserialize, Serialize};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::OnceLock;
use std::time::Duration;
use tauri_plugin_http::reqwest;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CollabHttpRequest {
    url: String,
    method: String,
    content_type: Option<String>,
    body: Option<String>,
    timeout_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CollabHttpResponse {
    status: u16,
    body: String,
}

static IPV4_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
static DEFAULT_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn ipv4_client() -> Result<&'static reqwest::Client, String> {
    if let Some(c) = IPV4_HTTP_CLIENT.get() {
        return Ok(c);
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .local_address(IpAddr::V4(Ipv4Addr::UNSPECIFIED))
        .http1_only()
        .user_agent("PrincipiaNotes/0.1")
        .build()
        .map_err(|e| format!("Failed to build IPv4 HTTP client: {e}"))?;
    Ok(IPV4_HTTP_CLIENT.get_or_init(|| client))
}

fn default_client() -> Result<&'static reqwest::Client, String> {
    if let Some(c) = DEFAULT_HTTP_CLIENT.get() {
        return Ok(c);
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(8))
        .http1_only()
        .user_agent("PrincipiaNotes/0.1")
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))?;
    Ok(DEFAULT_HTTP_CLIENT.get_or_init(|| client))
}

fn validate_worker_endpoint(raw: &str) -> Result<(), String> {
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Worker endpoint URL contains invalid whitespace or control characters.".into());
    }
    let rest = if let Some(r) = raw.strip_prefix("https://") {
        r
    } else if let Some(r) = raw.strip_prefix("http://") {
        let host_port = r.split('/').next().unwrap_or("");
        let host = host_port.split(':').next().unwrap_or("");
        if host != "localhost" && host != "127.0.0.1" {
            return Err("Only https:// or http://localhost Worker URLs are permitted.".into());
        }
        r
    } else {
        return Err("Worker URL must start with https:// or http://localhost.".into());
    };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err("Invalid Worker URL host or embedded credentials.".into());
    }
    Ok(())
}

async fn send_with_client(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    content_type: Option<&str>,
    body: Option<String>,
    timeout: Duration,
) -> Result<CollabHttpResponse, reqwest::Error> {
    let mut req = client.request(method, url).timeout(timeout);
    if let Some(ct) = content_type {
        req = req.header("Content-Type", ct);
    }
    if let Some(payload) = body {
        req = req.body(payload);
    }
    let res = req.send().await?;
    let status = res.status().as_u16();
    let text = res.text().await?;
    Ok(CollabHttpResponse { status, body: text })
}

#[tauri::command]
async fn collab_http_request(req: CollabHttpRequest) -> Result<CollabHttpResponse, String> {
    validate_worker_endpoint(&req.url)?;
    let method = match req.method.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        _ => return Err(format!("Unsupported HTTP method: {}", req.method)),
    };
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(15_000).clamp(1_000, 60_000));

    match send_with_client(
        ipv4_client()?,
        method.clone(),
        &req.url,
        req.content_type.as_deref(),
        req.body.clone(),
        timeout,
    )
    .await
    {
        Ok(resp) => Ok(resp),
        Err(ipv4_err) => {
            match send_with_client(
                default_client()?,
                method,
                &req.url,
                req.content_type.as_deref(),
                req.body,
                timeout,
            )
            .await
            {
                Ok(resp) => Ok(resp),
                Err(default_err) => Err(format!(
                    "Desktop HTTP request failed (ipv4: {ipv4_err}; default: {default_err})"
                )),
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .invoke_handler(tauri::generate_handler![collab_http_request])
        .run(tauri::generate_context!())
        .expect("error while running Principia Notes desktop application");
}
