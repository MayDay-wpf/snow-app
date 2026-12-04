//! 代理出口探测：通过指定代理请求 IP 回显服务，返回出口 IP 与耗时。
//!
//! 用于设置页的「测试出口」按钮：代理参数直接来自编辑中的表单，
//! 不读写数据库；请求走与应用 API 相同的 reqwest 代理栈。

use std::time::{Duration, Instant};

use crate::http_client::{app_user_agent, ProxyConfig};

/// 单个探测请求的超时；多个候选服务依次尝试。
const PROBE_TIMEOUT: Duration = Duration::from_secs(8);

/// 依次尝试的出口 IP 服务（优先 JSON，末尾为国内可达的纯文本服务）。
const PROBE_URLS: [&str; 3] = [
    "https://api.ipify.org?format=json",
    "http://ip-api.com/json/?fields=query",
    "https://myip.ipip.net/",
];

#[derive(Debug, Clone)]
pub struct ProxyProbeResult {
    pub ok: bool,
    pub ip: String,
    pub latency_ms: u32,
    pub error: String,
}

fn failure(error: impl Into<String>) -> ProxyProbeResult {
    ProxyProbeResult {
        ok: false,
        ip: String::new(),
        latency_ms: 0,
        error: error.into(),
    }
}

/// 用给定代理探测出口 IP；失败时保留最后一次错误原因。
pub async fn probe_proxy(
    protocol: &str,
    host: &str,
    port: u16,
    username: &str,
    password: &str,
) -> ProxyProbeResult {
    let config = ProxyConfig {
        enabled: true,
        protocol: match protocol.trim().to_lowercase().as_str() {
            "socks5" => "socks5".to_string(),
            "https" => "https".to_string(),
            _ => "http".to_string(),
        },
        host: host.trim().to_string(),
        port,
        username: username.trim().to_string(),
        password: password.to_string(),
        no_proxy: Vec::new(),
    };

    let builder = reqwest::Client::builder()
        .user_agent(app_user_agent())
        .timeout(PROBE_TIMEOUT);
    let builder = match config.apply(builder) {
        Ok(builder) => builder,
        Err(error) => return failure(format!("Invalid proxy settings: {error}")),
    };
    let client = match builder.build() {
        Ok(client) => client,
        Err(error) => return failure(format!("Failed to create HTTP client: {error}")),
    };

    let started = Instant::now();
    let mut last_error = String::from("No probe endpoint reachable");
    for url in PROBE_URLS {
        match client.get(url).send().await {
            Ok(response) => {
                if !response.status().is_success() {
                    last_error = format!("{url} returned HTTP {}", response.status());
                    continue;
                }
                match response.text().await {
                    Ok(text) => match extract_ip(&text) {
                        Some(ip) => {
                            let latency_ms =
                                started.elapsed().as_millis().min(u32::MAX as u128) as u32;
                            return ProxyProbeResult {
                                ok: true,
                                ip,
                                latency_ms,
                                error: String::new(),
                            };
                        }
                        None => last_error = format!("{url} returned no IP address"),
                    },
                    Err(error) => last_error = format!("{url}: {error}"),
                }
            }
            Err(error) => last_error = format!("{url}: {error}"),
        }
    }

    failure(last_error)
}

/// 从 JSON 或纯文本响应中提取出口 IP。
fn extract_ip(text: &str) -> Option<String> {
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(text) {
        for key in ["ip", "query", "origin"] {
            if let Some(ip) = value.get(key).and_then(serde_json::Value::as_str) {
                let trimmed = ip.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }

    text.split(|character: char| !character.is_ascii_digit() && character != '.')
        .find(|token| is_ipv4(token))
        .map(str::to_string)
}

fn is_ipv4(value: &str) -> bool {
    let mut count = 0;
    for part in value.split('.') {
        count += 1;
        if count > 4 || part.is_empty() || part.len() > 3 {
            return false;
        }
        if part.parse::<u16>().map(|number| number > 255).unwrap_or(true) {
            return false;
        }
    }
    count == 4
}
