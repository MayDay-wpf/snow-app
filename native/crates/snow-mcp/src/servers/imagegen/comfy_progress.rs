//! 进度仅随当前调用推送，不进入任务快照、日志或模型回执。终态只认 HTTP。
use super::{queue_prompt_id, BashStreamCallback, BashStreamChunk};
use crate::comfyui::client::is_loopback_endpoint;
use futures::StreamExt;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use serde_json::{json, Value};
use std::future::Future;
use std::time::{Duration, Instant};
use tokio_tungstenite::{
    connect_async_with_config, tungstenite::protocol::WebSocketConfig, tungstenite::Message,
    MaybeTlsStream, WebSocketStream,
};

#[derive(Clone, Copy, Default)]
pub(super) struct Progress<'a> {
    pub callback: Option<&'a BashStreamCallback>,
    pub task_id: &'a str,
    pub index: usize,
    pub total: usize,
    pub timeout_secs: u64,
}

impl Progress<'_> {
    pub fn phase(&self, phase: &str) {
        self.emit(phase, json!({}));
    }

    fn emit(&self, phase: &str, mut event: Value) {
        let Some(callback) = self.callback else {
            return;
        };
        event["type"] = json!("comfy_progress");
        event["taskId"] = json!(self.task_id);
        event["index"] = json!(self.index);
        event["total"] = json!(self.total);
        event["phase"] = json!(phase);
        event["timeoutSecs"] = json!(self.timeout_secs);
        callback.call(
            BashStreamChunk {
                stream: "imagegen".into(),
                data: event.to_string(),
            },
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    }
}

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

// 只对本机直连；不能绕过远程渠道的代理或把 URL 凭据附带到新连接。
fn socket_url(base: &str, client_id: &str) -> Option<url::Url> {
    let mut url = url::Url::parse(base).ok()?;
    if !is_loopback_endpoint(base)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    url.set_scheme(if url.scheme() == "https" { "wss" } else { "ws" })
        .ok()?;
    url.path_segments_mut().ok()?.pop_if_empty().push("ws");
    url.query_pairs_mut().append_pair("clientId", client_id);
    Some(url)
}

pub(super) async fn connect(base: &str, client_id: &str) -> Option<Socket> {
    let url = socket_url(base, client_id)?;
    let config = WebSocketConfig {
        max_message_size: Some(1024 * 1024),
        max_frame_size: Some(1024 * 1024),
        ..Default::default()
    };
    // 在 /prompt 前订阅，快速工作流也能收到第一步。握手失败不阻止提交。
    let handshake = connect_async_with_config(url.as_str(), Some(config), false);
    let (socket, _) = tokio::time::timeout(Duration::from_millis(500), handshake)
        .await
        .ok()?
        .ok()?;
    Some(socket)
}

#[derive(Debug, PartialEq)]
enum Update {
    Steps(u32, u32),
    Executing,
}

fn parse_frame(text: &str, prompt_id: &str) -> Option<Update> {
    let event: Value = serde_json::from_str(text).ok()?;
    let data = event.get("data")?;
    if data.get("prompt_id")?.as_str()? != prompt_id {
        return None;
    }
    match event.get("type")?.as_str()? {
        "progress" => {
            let value = u32::try_from(data.get("value")?.as_u64()?).ok()?;
            let max = u32::try_from(data.get("max")?.as_u64()?).ok()?;
            (max > 0 && value <= max).then_some(Update::Steps(value, max))
        }
        "executing" | "execution_start" => Some(Update::Executing),
        _ => None,
    }
}

pub(super) struct Monitor<'a> {
    progress: Progress<'a>,
    prompt_id: &'a str,
    socket: Option<Socket>,
    last_step: Option<Instant>,
    last_queue: Option<(&'static str, usize, usize)>,
}

impl<'a> Monitor<'a> {
    pub fn new(progress: Progress<'a>, prompt_id: &'a str, socket: Option<Socket>) -> Self {
        progress.phase("pending");
        Self {
            progress,
            prompt_id,
            socket,
            last_step: None,
            last_queue: None,
        }
    }

    pub fn queue(&mut self, snapshot: Option<&Value>) {
        let state = snapshot.and_then(|queue| {
            let running = queue.get("queue_running")?.as_array()?;
            let queued = queue.get("queue_pending")?.as_array()?;
            let ours = |entry: &Value| queue_prompt_id(entry) == Some(self.prompt_id);
            let phase = if running.iter().any(ours) {
                "running"
            } else if queued.iter().any(ours) {
                "queued"
            } else {
                return None;
            };
            Some((phase, queued.len(), running.len()))
        });
        if self.last_queue != state {
            self.last_queue = state;
            if self.last_step.is_none() {
                self.show_queue();
            }
        }
    }

    fn show_queue(&self) {
        if let Some((phase, queued, running)) = self.last_queue {
            self.progress
                .emit(phase, json!({"queued":queued, "running":running}));
        } else {
            self.progress.phase("pending");
        }
    }

    // 同一 future 同时消费 WS 与 HTTP，不派生后台任务。HTTP、取消和截止时间优先，
    // 新帧不会重启请求或轮询计时器；断线、终态或取消时直接释放连接。
    pub async fn observe<F: Future>(&mut self, work: F) -> F::Output {
        tokio::pin!(work);
        loop {
            let Some(socket) = &mut self.socket else {
                return work.await;
            };
            let frame = tokio::select! {
                biased;
                result = &mut work => return result,
                frame = socket.next() => frame,
            };
            match frame {
                Some(Ok(Message::Text(text))) => match parse_frame(&text, self.prompt_id) {
                    Some(Update::Steps(value, max)) => {
                        if value != max
                            && self
                                .last_step
                                .is_some_and(|t| t.elapsed() < Duration::from_millis(100))
                        {
                            continue;
                        }
                        self.last_step = Some(Instant::now());
                        self.progress
                            .emit("sampling", json!({"value":value,"max":max}));
                    }
                    Some(Update::Executing) => {
                        // 新节点开始，不能继续展示前一个节点的末步。
                        if self.last_step.take().is_some()
                            || !matches!(self.last_queue, Some(("running", _, _)))
                        {
                            if matches!(self.last_queue, Some(("running", _, _))) {
                                self.show_queue();
                            } else {
                                self.last_queue = None;
                                self.progress.phase("running");
                            }
                        }
                    }
                    None => {}
                },
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                    self.socket = None;
                    if self.last_step.take().is_some() {
                        self.show_queue();
                    }
                    return work.await;
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrade_stays_on_local_endpoint_and_preserves_prefix() {
        let endpoint = socket_url("https://[::1]:8188/api/", "task&1").unwrap();
        assert_eq!(
            endpoint.as_str(),
            "wss://[::1]:8188/api/ws?clientId=task%261"
        );
        for url in [
            "http://localhost.example",
            "http://user@localhost",
            "http://127.0.0.1/?key=test",
            "file:///local",
        ] {
            assert!(socket_url(url, "client").is_none());
        }
    }

    #[test]
    fn only_accept_scoped_finite_steps() {
        let mut frame = json!({"type":"progress", "data":{"prompt_id":"ours","value":2,"max":4}});
        assert_eq!(
            parse_frame(&frame.to_string(), "ours"),
            Some(Update::Steps(2, 4))
        );
        assert_eq!(parse_frame(&frame.to_string(), "other"), None);
        for value in [json!(-1), json!(1.5), json!(5), json!("2"), Value::Null] {
            frame["data"]["value"] = value;
            assert_eq!(parse_frame(&frame.to_string(), "ours"), None);
        }
        frame["type"] = json!("executing");
        assert_eq!(
            parse_frame(&frame.to_string(), "ours"),
            Some(Update::Executing)
        );
        assert_eq!(parse_frame("not-json", "ours"), None);
    }

    #[test]
    fn queue_counts_are_not_positions_or_client_id_matches() {
        let mut monitor = Monitor::new(Progress::default(), "ours", None);
        let mut queue = json!({"queue_running":[[1,"other",{},{"client_id":"ours"}]],"queue_pending":[[2,"ours"],[3,"another"]]});
        monitor.queue(Some(&queue));
        assert_eq!(monitor.last_queue, Some(("queued", 2, 1)));
        queue["queue_pending"] = json!([]);
        monitor.queue(Some(&queue));
        assert_eq!(monitor.last_queue, None);
        queue["queue_running"] = json!([[2, "ours"]]);
        monitor.queue(Some(&queue));
        assert_eq!(monitor.last_queue, Some(("running", 0, 1)));
        monitor.queue(None);
        assert_eq!(monitor.last_queue, None);
    }
}
