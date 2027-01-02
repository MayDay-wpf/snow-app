//! 已完成的 history 只能重读图片，不能重提工作流。逐项保留原序号，失败不回显引擎响应。
use super::{
    user_cancelled, wait_cancel, workflow, CancellationToken, ComfyUiClient, Duration, RunReceipt,
    Value, REMOTE_IMAGE_TIMEOUT_SECS,
};

pub(super) type IndexedOutput = (usize, workflow::OutputImage);

pub(super) const DOWNLOAD_FAILED: &str = "ComfyUI /view download failed";
pub(super) const DOWNLOAD_TIMEOUT: &str = "ComfyUI /view download timed out";
pub(super) const INVALID_IMAGE: &str = "invalid or unsupported image data";

async fn view(
    client: &ComfyUiClient,
    reference: &Value,
    cancel: Option<&CancellationToken>,
    runtime: Option<&CancellationToken>,
) -> Result<Vec<u8>, &'static str> {
    let field = |key: &str| {
        reference
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
    };
    let filename = field("filename");
    let subfolder = field("subfolder");
    let kind = match field("type") {
        "" => "output",
        kind => kind,
    };
    for attempt in 0..2 {
        if user_cancelled(cancel, runtime) {
            return Err("cancelled during download");
        }
        let fetch = client.view_image(filename, subfolder, kind);
        tokio::pin!(fetch);
        // 取消时给在途响应短暂的收尾时间，不让已到达的图片输给停止信号。
        let result = tokio::select! {
            biased;
            response = &mut fetch => response,
            _ = wait_cancel(cancel, runtime) => {
                tokio::time::timeout(Duration::from_millis(500), &mut fetch).await
                    .map_err(|_| "cancelled during download")?
            }
        };
        if let Ok(bytes) = result {
            return Ok(bytes);
        }
        if user_cancelled(cancel, runtime) {
            return Err("cancelled during download");
        }
        if attempt == 0 {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    Err(DOWNLOAD_FAILED)
}

/// `decode` 保留原有动图判定；对已启用解码器的格式还要排除仅有文件头的损坏图片。
fn decode(bytes: &[u8], node: &str, preview: bool) -> Option<(workflow::OutputImage, Value)> {
    match super::reference_image::detect_image_mime(bytes)? {
        "image/png" | "image/jpeg" => {
            image::load_from_memory(bytes).ok()?;
        }
        "image/gif" if bytes.len() < 14 => return None,
        "image/webp" if bytes.len() < 20 => return None,
        "image/bmp" if bytes.len() < 26 => return None,
        _ => {}
    }
    workflow::OutputImage::decode(bytes, node, preview)
}

pub(super) async fn download(
    client: &ComfyUiClient,
    graph: &Value,
    media: &workflow::OutputMedia,
    cancel: Option<&CancellationToken>,
    runtime: Option<&CancellationToken>,
    receipt: &mut RunReceipt,
) -> (Vec<Value>, Vec<IndexedOutput>) {
    // 停止与引擎完成同时发生：只为已确认的整组结果保留一个有界的回收窗口。
    // 正常下载途中才停止则只收尾在途响应，后续文件交给 view 的取消检查。
    let recovery = user_cancelled(cancel, runtime)
        .then(|| tokio::time::Instant::now() + Duration::from_secs(1));
    let mut blocks = Vec::with_capacity(media.images.len());
    let mut outputs = Vec::with_capacity(media.images.len());
    for (index, (reference, node)) in media.images.iter().zip(&media.image_nodes).enumerate() {
        let preview = reference["type"].as_str().map(str::trim) == Some("temp")
            || graph[node.as_str()]["class_type"]
                .as_str()
                .is_some_and(|class| class.to_ascii_lowercase().contains("preview"));
        let (timeout, cancel, runtime) = if let Some(deadline) = recovery {
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                receipt.missing(Some(node), Some(index), "cancelled during download");
                continue;
            }
            (left, None, None)
        } else {
            (
                Duration::from_secs(REMOTE_IMAGE_TIMEOUT_SECS),
                cancel,
                runtime,
            )
        };
        let fetched = tokio::time::timeout(timeout, view(client, reference, cancel, runtime))
            .await
            .unwrap_or(Err(DOWNLOAD_TIMEOUT));
        let result = match fetched {
            Ok(bytes) => {
                // 高分辨率解码不要阻塞异步取消/轮询；坏图或解码器异常只影响这一项。
                let id = node.clone();
                tokio::task::spawn_blocking(move || decode(&bytes, &id, preview))
                    .await
                    .ok()
                    .flatten()
                    .ok_or(INVALID_IMAGE)
            }
            Err(reason) => Err(reason),
        };
        match result {
            Ok((output, block)) => {
                outputs.push((index, output));
                blocks.push(block);
            }
            Err(reason) => receipt.missing(Some(node), Some(index), reason),
        }
    }
    (blocks, outputs)
}
