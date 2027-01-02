//! ComfyUI HTTP 协议客户端。
//!
//! 只封装引擎公开 API，不含任何业务语义（参数映射在 `workflow`，格式转换在 `convert`）。
//! 所有方法都返回 `napi::Result`，错误信息带可操作提示，便于直接冒泡给 Agent/UI。

use std::time::Duration;

use napi::bindgen_prelude::*;
use serde_json::{json, Value};

/// 服务发现、工作台路由与 HTTP 客户端共用同一个本机范围。
pub(crate) fn is_loopback_endpoint(base_url: &str) -> bool {
    url::Url::parse(base_url).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && match url.host() {
                Some(url::Host::Domain("localhost")) => true,
                Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
                Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
                _ => false,
            }
    })
}

pub(crate) const CONNECTION_FAILED: &str = "[ComfyUI] Connection failed";
pub(crate) const REQUEST_TIMEOUT: &str = "[ComfyUI] HTTP request timed out";

// reqwest 的 Display 可能包含带凭据的 URL 或图片路径，不能用于分类或回传。
fn request_error(error: reqwest::Error) -> Error {
    Error::from_reason(if error.is_timeout() {
        REQUEST_TIMEOUT
    } else if error.is_connect() {
        CONNECTION_FAILED
    } else {
        "ComfyUI request failed"
    })
}

// 成功响应必须是有效 JSON；错误响应即使是空正文或 HTML，也应保留 HTTP 状态。
async fn response_json(response: reqwest::Response, label: &str) -> Result<Value> {
    let status = response.status();
    let body = response.json::<Value>().await;
    if !status.is_success() {
        return Err(api_error(
            &format!("ComfyUI {label} failed"),
            status.as_u16(),
            &body.unwrap_or(Value::Null),
        ));
    }
    body.map_err(|error| {
        if error.is_decode() {
            Error::from_reason(format!("Invalid ComfyUI {label} response"))
        } else {
            request_error(error)
        }
    })
}

/// 参考图负载（base64 + mime），与 imagegen 的 `ReferenceImage` 解耦，
/// 避免共享层反向依赖某个具体 provider 的私有类型。
pub struct ImagePayload {
    pub data: String,
    pub mime_type: String,
}

/// ComfyUI 客户端。`base_url` 已归一（去尾斜杠），形如 `http://127.0.0.1:8188`。
///
/// `Clone` 只复制 `String` 与 `reqwest::Client` 句柄，用于让清理守卫在
/// 生成 future 被丢弃后仍能发起一次队列清理。
#[derive(Clone)]
pub struct ComfyUiClient {
    base_url: String,
    http: reqwest::Client,
}

impl ComfyUiClient {
    pub async fn new(base_url: &str, timeout_secs: Option<u64>) -> Result<Self> {
        // 与 imagegen 全局超时口径一致：1 分钟 ~ 1 小时。
        let timeout = Duration::from_secs(timeout_secs.unwrap_or(300).clamp(60, 3600));
        Self::with_timeout(base_url, timeout).await
    }

    /// 指定精确超时（服务探测用）：不参与生图的 60s~1h 口径。
    ///
    /// 端口拒绝连接会立刻返回；但服务接了请求不回包时，探测不能等一分钟。
    pub async fn with_timeout(base_url: &str, timeout: Duration) -> Result<Self> {
        let base_url = base_url.trim().trim_end_matches('/').to_string();
        if base_url.is_empty() {
            return Err(Error::from_reason(
                "ComfyUI base URL is empty; set it to http://127.0.0.1:8188 (ComfyUI's own root, no /v1 path).",
            ));
        }
        if !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
            return Err(Error::from_reason(
                "Invalid ComfyUI base URL: only http(s) is supported",
            ));
        }
        let http = if is_loopback_endpoint(&base_url) {
            // 避免系统代理转发本机的参考图与工作流；直连请求不跟随重定向。
            reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .user_agent(crate::api::http_client::app_user_agent())
                .timeout(timeout)
                .build()
                .map_err(|_| Error::from_reason("Failed to create HTTP client"))?
        } else {
            crate::api::http_client::build_proxied_client_with_timeout(timeout)
                .await
                .map_err(|_| Error::from_reason("Failed to create HTTP client"))?
        };
        Ok(Self { base_url, http })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }

    async fn get_json(&self, path: &str, label: &str) -> Result<Value> {
        let response = self
            .http
            .get(self.url(path))
            .send()
            .await
            .map_err(request_error)?;
        response_json(response, label).await
    }

    /// `GET /system_stats`：设备 / 显存 / ComfyUI 版本。
    pub async fn system_stats(&self) -> Result<Value> {
        self.get_json("/system_stats", "system stats").await
    }

    /// `GET /queue`：运行中与排队中的任务。
    pub async fn queue(&self) -> Result<Value> {
        self.get_json("/queue", "queue").await
    }

    /// `GET /object_info`：全部节点定义（原始 JSON 文本）。
    ///
    /// 返回文本而不是 `Value`：UI→API 转换必须按节点输入的**声明顺序**映射 widget 值，
    /// 而 `serde_json::Value` 的对象键会排序，顺序信息一旦丢失就无法正确映射。
    pub async fn object_info_text(&self) -> Result<String> {
        let response = self
            .http
            .get(self.url("/object_info"))
            .send()
            .await
            .map_err(request_error)?;
        let status = response.status();
        let text = response.text().await.map_err(request_error)?;
        if !status.is_success() {
            let body: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
            return Err(api_error("ComfyUI object info failed", status.as_u16(), &body));
        }
        Ok(text)
    }

    /// `GET /userdata?dir=workflows`：用户在 ComfyUI 界面里保存的画布工作流文件名。
    pub async fn list_workflows(&self) -> Result<Vec<String>> {
        let mut url = reqwest::Url::parse(&self.url("/userdata"))
            .map_err(|error| Error::from_reason(format!("Invalid ComfyUI base URL: {error}")))?;
        url.query_pairs_mut().append_pair("dir", "workflows");
        let response = self.http.get(url).send().await.map_err(request_error)?;
        let body = response_json(response, "workflow list").await?;
        Ok(body
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default())
    }

    /// `GET /userdata/{path}`：读取一个画布工作流（UI 格式）。
    ///
    /// 注意：ComfyUI 把 userdata 路径当成**单个** URL 段解析，必须整段百分号编码
    /// （`/userdata/workflows%2Fsd15.json`）；用真斜杠 `/userdata/workflows/name`
    /// 会直接 404（实机 v0.43 已验证）。
    pub async fn get_workflow(&self, name: &str) -> Result<Value> {
        let encoded = encode_userdata_path(&format!("workflows/{name}"));
        let url = self.url(&format!("/userdata/{encoded}"));
        let response = self.http.get(url).send().await.map_err(request_error)?;
        response_json(response, "workflow read").await
    }

    /// `POST /upload/image`：把参考图放进 ComfyUI 的 input 目录，返回可写进工作流的
    /// `subfolder/name`（subfolder 为空时只返回 name）。
    pub async fn upload_image(&self, image: &ImagePayload) -> Result<String> {
        let bytes = crate::comfyui::client::decode_base64(&image.data)?;
        let file_name = format!("snow-ref-{}.{}", now_nanos(), ext_for_mime(&image.mime_type));
        let part = reqwest::multipart::Part::bytes(bytes)
            .file_name(file_name)
            .mime_str(&image.mime_type)
            .map_err(|_| Error::from_reason("Failed to build ComfyUI upload part"))?;
        let form = reqwest::multipart::Form::new()
            .part("image", part)
            .text("overwrite", "true")
            .text("type", "input");

        let response = self
            .http
            .post(self.url("/upload/image"))
            .multipart(form)
            .send()
            .await
            .map_err(request_error)?;
        let body = response_json(response, "image upload").await?;
        let name = body
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if name.is_empty() {
            return Err(Error::from_reason("ComfyUI upload response is missing `name`"));
        }
        let subfolder = body
            .get("subfolder")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        Ok(if subfolder.is_empty() {
            name.to_string()
        } else {
            format!("{subfolder}/{name}")
        })
    }

    /// `POST /prompt`：提交 API 格式工作流，返回 `prompt_id`。
    pub async fn submit_prompt(&self, graph: &Value, client_id: &str) -> Result<String> {
        let body = json!({ "prompt": graph, "client_id": client_id });
        let response = self
            .http
            .post(self.url("/prompt"))
            .json(&body)
            .send()
            .await
            .map_err(request_error)?;
        let response_body = response_json(response, "prompt").await?;
        let prompt_id = response_body
            .get("prompt_id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                Error::from_reason("ComfyUI /prompt response is missing `prompt_id`")
            })?;
        Ok(prompt_id)
    }

    /// `GET /history/{prompt_id}`：已完成任务的记录（未完成时该 id 不在响应里）。
    pub async fn history(&self, prompt_id: &str) -> Result<Value> {
        self.get_json(&format!("/history/{prompt_id}"), "history").await
    }

    /// `GET /history`：全部已结束任务（引擎只保留最近记录，重启即清空）。
    pub async fn history_all(&self) -> Result<Value> {
        self.get_json("/history", "history").await
    }

    /// `GET /view`：下载输出图片字节。
    pub async fn view_image(&self, filename: &str, subfolder: &str, kind: &str) -> Result<Vec<u8>> {
        let mut url = reqwest::Url::parse(&self.url("/view"))
            .map_err(|error| Error::from_reason(format!("Invalid ComfyUI base URL: {error}")))?;
        url.query_pairs_mut()
            .append_pair("filename", filename)
            .append_pair("subfolder", subfolder)
            .append_pair("type", kind);
        let response = self
            .http
            .get(url)
            .send()
            .await
            .map_err(request_error)?;
        let status = response.status();
        if !status.is_success() {
            let body: Value = response.json().await.unwrap_or_else(|_| json!({}));
            return Err(api_error("ComfyUI view failed", status.as_u16(), &body));
        }
        let bytes = response
            .bytes()
            .await
            .map_err(request_error)?;
        if bytes.is_empty() {
            return Err(Error::from_reason("ComfyUI returned an empty image"));
        }
        Ok(bytes.to_vec())
    }

    /// `POST /interrupt`：中断当前执行（**全局**语义，ComfyUI 没有单任务中断）。
    ///
    /// 只有用户明确要求「停掉引擎里正在跑的一切」时才该调用；按任务清理必须用
    /// [`Self::cancel_job`]，否则会把别人排队的任务一起停掉。
    pub async fn interrupt(&self) -> Result<()> {
        let response = self
            .http
            .post(self.url("/interrupt"))
            .json(&json!({}))
            .send()
            .await
            .map_err(request_error)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let body: Value = response.json().await.unwrap_or_else(|_| json!({}));
            return Err(api_error("ComfyUI interrupt failed", status, &body));
        }
        Ok(())
    }

    /// `POST /queue {"delete": [...]}`：从队列移除指定任务（排队中可删，运行中需先 interrupt）。
    pub async fn queue_delete(&self, prompt_ids: &[String]) -> Result<()> {
        let body = json!({ "delete": prompt_ids });
        let response = self
            .http
            .post(self.url("/queue"))
            .json(&body)
            .send()
            .await
            .map_err(request_error)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let body: Value = response.json().await.unwrap_or_else(|_| json!({}));
            return Err(api_error("ComfyUI queue delete failed", status, &body));
        }
        Ok(())
    }

    /// `POST /api/jobs/{id}/cancel`：按任务定向取消（运行中中断 + 排队中出队）。
    ///
    /// 引擎侧 `_cancel_job_by_id` 用 `interrupt_if_running` 做**原子**判定：只解
    /// 决「快照里这个 id 还在跑，但取消到达时可能已经换人」的竞态，所以不会误伤
    /// 后来居上的其它任务。已结束/未知 id 是幂等 no-op（`{"cancelled": false}`）。
    ///
    /// 旧引擎没有这个路由 → `Unsupported`。调用方必须回退到「不中断」，
    /// **绝不能**改用全局 `/interrupt`：那会把引擎里别人的任务一起停掉。
    pub async fn cancel_job(&self, job_id: &str) -> Result<CancelJobOutcome> {
        let job_id = job_id.trim();
        if job_id.is_empty()
            || !job_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(Error::new(
                napi::Status::InvalidArg,
                format!("ComfyUI job id \"{job_id}\" is not a plain prompt id"),
            ));
        }
        let response = self
            .http
            .post(self.url(&format!("/api/jobs/{job_id}/cancel")))
            .json(&json!({}))
            .send()
            .await
            .map_err(request_error)?;
        let status = response.status();
        // 404 = 旧引擎没这个路由；405 = 路由存在但方法不对（同样是版本差异）。
        if status.as_u16() == 404 || status.as_u16() == 405 {
            return Ok(CancelJobOutcome::Unsupported);
        }
        let body = response_json(response, "job cancel").await?;
        Ok(
            if body
                .get("cancelled")
                .and_then(Value::as_bool)
                .unwrap_or(false)
            {
                CancelJobOutcome::Cancelled
            } else {
                CancelJobOutcome::NoOp
            },
        )
    }
}

/// 单任务定向取消的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CancelJobOutcome {
    /// 运行中或排队中，引擎已受理取消。
    Cancelled,
    /// id 已知但任务已是终态（前一刻刚跑完）→ 幂等 no-op，不是错误。
    NoOp,
    /// 引擎没有 `/api/jobs/{id}/cancel` 路由（旧版本）。
    Unsupported,
}

/// 整段百分号编码（RFC 3986 unreserved 之外全部编码）。
///
/// ComfyUI 的 `/userdata/{path}` 把路径当单一 URL 段解析，斜杠必须编码成 `%2F`，
/// 中文文件名按 UTF-8 字节逐字节编码。
pub fn encode_userdata_path(path: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(path.len() * 3);
    for byte in path.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(*byte as char)
            }
            other => {
                out.push('%');
                out.push(HEX[(other >> 4) as usize] as char);
                out.push(HEX[(other & 0x0F) as usize] as char);
            }
        }
    }
    out
}

/// 把上游错误统一成可读消息（400 时附带最常见修复提示）。
pub fn api_error(prefix: &str, status: u16, response_body: &Value) -> Error {
    let message = response_body
        .get("error")
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .unwrap_or("Unknown error");
    let error_type = response_body
        .get("error")
        .and_then(|error| error.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut detail = format!("{prefix}: {status} {message}");
    if !error_type.is_empty() {
        detail.push_str(&format!(" (type: {error_type})"));
    }
    // ComfyUI 校验失败时把 node_errors 一并透出，否则用户只能看到 "Prompt outputs failed validation"。
    if let Some(node_errors) = response_body.get("node_errors") {
        if node_errors.is_object() {
            detail.push_str(&format!(" node_errors: {node_errors}"));
        }
    }
    Error::from_reason(detail)
}

/// base64 解码（容忍 `data:...;base64,` 前缀与空白字符）。
pub fn decode_base64(data: &str) -> Result<Vec<u8>> {
    use base64::Engine;
    let raw = data.trim();
    let payload = raw
        .rsplit_once(";base64,")
        .map(|(_, tail)| tail)
        .unwrap_or(raw);
    base64::engine::general_purpose::STANDARD
        .decode(payload.trim())
        .map_err(|error| Error::from_reason(format!("Invalid base64 image data: {error}")))
}

pub fn ext_for_mime(mime_type: &str) -> &'static str {
    match mime_type.trim().to_ascii_lowercase().as_str() {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/bmp" => "bmp",
        _ => "png",
    }
}

pub fn mime_for_file_name(filename: &str) -> &'static str {
    match filename
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        _ => "image/png",
    }
}

/// 纳秒时间戳（无额外随机数依赖）。
pub fn now_nanos() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0)
}

/// 随机种子：纳秒时间戳与进程 id 混合，避免 ComfyUI 命中相同图缓存。
pub fn random_seed() -> u64 {
    (now_nanos() as u64) ^ (u64::from(std::process::id()) << 32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// 极简 HTTP mock：按路径前缀返回固定响应，用于验证 provider 生命周期
    /// （submit / poll / view / queue delete / interrupt），不依赖真实 ComfyUI。
    fn spawn_mock(
        routes: Vec<(&'static str, &'static str)>,
    ) -> (String, std::thread::JoinHandle<()>) {
        let with_status: Vec<(&'static str, u16, &'static str)> = routes
            .into_iter()
            .map(|(path, body)| (path, 200u16, body))
            .collect();
        spawn_mock_status(with_status)
    }

    /// 可指定状态码的 mock（验证「旧引擎没有路由 → 404」这类版本差异）。
    fn spawn_mock_status(
        routes: Vec<(&'static str, u16, &'static str)>,
    ) -> (String, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock");
        let port = listener.local_addr().expect("mock addr").port();
        let expected = routes.len();
        let handle = std::thread::spawn(move || {
            for stream in listener.incoming().take(expected) {
                let Ok(mut stream) = stream else {
                    continue;
                };
                let mut buffer = [0u8; 16384];
                let _ = stream.read(&mut buffer);
                let request = String::from_utf8_lossy(&buffer);
                let path = request.split_whitespace().nth(1).unwrap_or("/");
                let (status, body) = routes
                    .iter()
                    .find(|(prefix, _, _)| path.starts_with(prefix))
                    .map(|(_, status, body)| (*status, *body))
                    .unwrap_or((200u16, "{}"));
                let response = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes());
                let _ = stream.flush();
            }
        });
        (format!("http://127.0.0.1:{port}"), handle)
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
    }

    #[test]
    fn local_endpoints_require_an_http_loopback_host() {
        for endpoint in ["http://localhost:8188", "https://127.0.0.1", "http://[::1]/api"] {
            assert!(is_loopback_endpoint(endpoint), "{endpoint}");
        }
        for endpoint in ["http://localhost.example.org", "https://example.org/127.0.0.1", "file://localhost/a"] {
            assert!(!is_loopback_endpoint(endpoint), "{endpoint}");
        }
    }

    #[test]
    fn malformed_success_is_not_an_empty_workflow_or_noop_cancel() {
        let (base, handle) = spawn_mock(vec![
            ("/userdata?", "not-json"),
            ("/userdata/", "not-json"),
            ("/api/jobs/p1/cancel", "not-json"),
        ]);
        runtime().block_on(async {
            let client = ComfyUiClient::new(&base, Some(5)).await.unwrap();
            assert!(client.list_workflows().await.is_err());
            assert!(client.get_workflow("test.json").await.is_err());
            assert!(client.cancel_job("p1").await.is_err());
        });
        handle.join().unwrap();
    }

    #[test]
    fn malformed_error_body_preserves_http_status() {
        let (base, handle) = spawn_mock_status(vec![("/prompt", 502, "<html>private</html>")]);
        runtime().block_on(async {
            let client = ComfyUiClient::new(&base, Some(5)).await.unwrap();
            let error = client.submit_prompt(&json!({}), "test").await.unwrap_err();
            assert!(error.reason.contains("502"));
            assert!(!error.reason.contains("private"));
        });
        handle.join().unwrap();
    }

    #[test]
    fn transport_errors_do_not_expose_the_request_url() {
        runtime().block_on(async {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let url = format!("http://{}/private?token=secret", listener.local_addr().unwrap());
            let http = reqwest::Client::builder().no_proxy().build().unwrap();
            let request = |timeout| http.get(&url).timeout(timeout).send();
            let timeout = request(Duration::from_millis(100)).await.unwrap_err();
            assert_eq!(request_error(timeout).reason, REQUEST_TIMEOUT);
            drop(listener);
            let refused = request(Duration::from_secs(10)).await.unwrap_err();
            assert_eq!(request_error(refused).reason, CONNECTION_FAILED);
        });
    }

    #[test]
    fn exercises_provider_lifecycle_over_http() {
        let (base_url, handle) = spawn_mock(vec![
            ("/prompt", r#"{"prompt_id":"p1","number":1}"#),
            (
                "/history/p1",
                r#"{"p1":{"outputs":{"9":{"images":[{"filename":"a.png","subfolder":"","type":"output"}]}}}}"#,
            ),
            ("/view", "\u{0}\u{1}\u{2}"),
            ("/queue", "{}"),
            ("/interrupt", "{}"),
        ]);
        runtime().block_on(async {
            let client = ComfyUiClient::new(&base_url, Some(5))
                .await
                .expect("client");
            let prompt_id = client
                .submit_prompt(&serde_json::json!({"1": {}}), "cid")
                .await
                .expect("submit");
            assert_eq!(prompt_id, "p1");

            let history = client.history("p1").await.expect("history");
            assert_eq!(
                history["p1"]["outputs"]["9"]["images"][0]["filename"],
                serde_json::json!("a.png")
            );

            let bytes = client
                .view_image("a.png", "", "output")
                .await
                .expect("view");
            assert_eq!(bytes, vec![0u8, 1, 2]);

            client
                .queue_delete(&["p1".to_string()])
                .await
                .expect("queue delete");
            client.interrupt().await.expect("interrupt");
        });
        handle.join().expect("mock join");
    }

    /// 定向取消：引擎受理 / 幂等 no-op / 旧引擎 404 三种结果都要区分清楚，
    /// 因为调用方只有拿到 `Unsupported` 才允许放弃中断（不能升级成全局中断）。
    #[test]
    fn distinguishes_cancel_job_outcomes() {
        // 受理取消
        let (base_url, handle) = spawn_mock(vec![(
            "/api/jobs/p1/cancel",
            r#"{"cancelled":true}"#,
        )]);
        runtime().block_on(async {
            let client = ComfyUiClient::new(&base_url, Some(5)).await.expect("client");
            assert_eq!(
                client.cancel_job("p1").await.expect("cancel"),
                CancelJobOutcome::Cancelled
            );
        });
        handle.join().expect("mock join");

        // 任务已是终态：幂等 no-op
        let (base_url, handle) = spawn_mock(vec![(
            "/api/jobs/p1/cancel",
            r#"{"cancelled":false}"#,
        )]);
        runtime().block_on(async {
            let client = ComfyUiClient::new(&base_url, Some(5)).await.expect("client");
            assert_eq!(
                client.cancel_job("p1").await.expect("cancel"),
                CancelJobOutcome::NoOp
            );
        });
        handle.join().expect("mock join");

        // 旧引擎没有这个路由
        let (base_url, handle) =
            spawn_mock_status(vec![("/api/jobs/p1/cancel", 404u16, r#"{"error":"Not Found"}"#)]);
        runtime().block_on(async {
            let client = ComfyUiClient::new(&base_url, Some(5)).await.expect("client");
            assert_eq!(
                client.cancel_job("p1").await.expect("cancel"),
                CancelJobOutcome::Unsupported
            );
        });
        handle.join().expect("mock join");
    }

    /// job id 会拼进 URL：非 prompt id 形状（含 `/`、空格等）必须直接拒绝，
    /// 不能让它变成另一个路由。
    #[test]
    fn rejects_suspicious_job_ids() {
        runtime().block_on(async {
            let client = ComfyUiClient::new("http://127.0.0.1:1", Some(1))
                .await
                .expect("client");
            for bad in ["", "p1/../../queue", "p 1", "a?b"] {
                let error = client.cancel_job(bad).await.expect_err("must reject");
                assert!(error.reason.contains("not a plain prompt id"), "{}", error.reason);
            }
        });
    }
}
