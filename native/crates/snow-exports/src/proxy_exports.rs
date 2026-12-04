//! 代理出口自检的 NAPI 导出（实现见 `snow-net::proxy_probe`）。
//!
//! 设置页传入编辑中的代理参数（可以尚未保存），Rust 侧异步探测出口 IP，
//! 不阻塞 Node.js 主线程。

use napi::bindgen_prelude::*;
use napi_derive::napi;

#[napi(object)]
pub struct ProxyProbeInput {
    /// http / https / socks5
    pub protocol: String,
    pub host: String,
    pub port: u32,
    pub username: String,
    pub password: String,
}

#[napi(object)]
pub struct ProxyProbeResult {
    pub ok: bool,
    pub ip: String,
    pub latency_ms: u32,
    pub error: String,
}

#[napi]
pub async fn test_proxy(input: ProxyProbeInput) -> Result<ProxyProbeResult> {
    if input.host.trim().is_empty() {
        return Err(Error::from_reason("Proxy host is required"));
    }
    let port: u16 = input
        .port
        .try_into()
        .ok()
        .filter(|port| *port > 0)
        .ok_or_else(|| Error::from_reason("Proxy port must be between 1 and 65535"))?;

    let result = snow_net::proxy_probe::probe_proxy(
        &input.protocol,
        &input.host,
        port,
        &input.username,
        &input.password,
    )
    .await;

    Ok(ProxyProbeResult {
        ok: result.ok,
        ip: result.ip,
        latency_ms: result.latency_ms,
        error: result.error,
    })
}
