//! Gemini streaming response collection — HTTP request, retry loop, and
//! SSE event dispatch.
//!
//! The whole request+stream cycle lives in a single retry loop (matching
//! Anthropic/Chat). Non-SSE responses (HTTP 200 with a JSON error envelope
//! instead of a valid SSE stream) are retried in Rust so transient relay
//! failures can recover without bouncing back to the JS agent loop.

use std::collections::HashMap;
use std::path::PathBuf;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT_ENCODING, CONTENT_TYPE};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::api::common::{
    emit_native_tool_chunk, emit_stream_chunk, emit_tool_args_probe, inject_custom_headers,
    ThinkingStreamTracker,
};
use crate::api::common::StreamSink;
use crate::api::responses::ResponsesApiStreamChunk;
use crate::api::retry::{
    attempt_has_payload, decide_stream_recovery, should_retry, should_retry_empty_response, retry_backoff_ms,
    log_retry_attempt, send_failure_cause, visible_content_char_count, wait_before_retry,
    RetryOptions, StreamAttemptProgress, StreamEndCause, StreamInterruptionReason,
    StreamRecoveryDecision, StreamRecoveryOutcome, StreamTimeouts, EMPTY_RESPONSE_RETRY_ERROR,
};
use crate::api::oauth::plugin::response as plugin_response;
use crate::api::request_proxy;
use crate::api::sse::{read_sse_stream_until_terminal, SseStreamEnd};
use crate::native_tools::{NativeToolProvider, NativeToolTracker};
use crate::storage::services::chat_conversations::ChatTokenUsage;

pub(super) struct GeminiStreamResult {
    pub id: String,
    pub content: String,
    pub thinking: String,
    pub thinking_blocks_json: String,
    pub content_blocks_json: String,
    pub native_tool_events_json: Option<String>,
    pub model: String,
    pub status: String,
    pub interruption_reason: Option<StreamInterruptionReason>,
    pub recovery_outcome: Option<StreamRecoveryOutcome>,
    pub token_usage: ChatTokenUsage,
    pub tool_calls_json: String,
    /// Thinking-only token count accumulated during this stream.
    pub thinking_token_count: i64,
    /// Wall-clock duration between the first and last thinking delta.
    pub thinking_duration_ms: i64,
    pub total_duration_ms: i64,
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn collect_gemini_stream(
    client: &reqwest::Client,
    database_path: PathBuf,
    endpoint: &str,
    custom_headers: &HashMap<String, String>,
    payload: Value,
    tool_guard: &crate::api::plugin_tool_guard::PluginToolGuard,
    on_chunk: StreamSink<'_>,
    cancel_token: &CancellationToken,
    retry_options: &RetryOptions,
    stream_idle_timeout_sec: u64,
) -> Result<GeminiStreamResult> {
    let payload = request_proxy::transform_request("gemini", payload).await;
    tool_guard.validate(&payload)?;
    let mut attempt: u32 = 0;
    let mut stream_token_count: usize = 0;
    let mut thinking_tracker = ThinkingStreamTracker::default();
    let stream_start = std::time::Instant::now();
    let mut ttft_ms: i64 = 0;
    let timeouts = StreamTimeouts::for_payload(stream_idle_timeout_sec, &payload);

    macro_rules! retry_empty_attempt {
        () => {{
            on_chunk.call(
                ResponsesApiStreamChunk {
                    content_delta: String::new(),
                    thinking_delta: String::new(),
                    content: String::new(),
                    thinking: String::new(),
                    retrying: true,
                    retry_attempt: Some((attempt + 1) as i32),
                    retry_error: Some(EMPTY_RESPONSE_RETRY_ERROR.to_string()),
                    stream_token_count: stream_token_count as i64,
                    thinking_token_count: thinking_tracker.token_count as i64,
                    thinking_duration_ms: thinking_tracker.duration_ms(),
                    elapsed_ms: stream_start.elapsed().as_millis() as i64,
                    ttft_ms,
                    vision_status: None,
                    retry_backoff_ms: Some(retry_backoff_ms(retry_options, attempt)),
                    native_tool_events_json: None,
                },
                ThreadsafeFunctionCallMode::NonBlocking,
            );

            // 空响应重试同样留痕：事后可对账「是否重试过、重试了几次」。
            log_retry_attempt(
                &database_path,
                "create_gemini_response_stream",
                "gemini",
                "gemini",
                "empty_response",
                attempt,
                endpoint,
                EMPTY_RESPONSE_RETRY_ERROR,
                retry_backoff_ms(retry_options, attempt),
            )
            .await;

            wait_before_retry(retry_options, cancel_token, attempt).await?;
            attempt += 1;
        }};
    }

    'attempt_loop: loop {
        if cancel_token.is_cancelled() {
            return Ok(GeminiStreamResult {
                id: String::new(),
                content: String::new(),
                thinking: String::new(),
                thinking_blocks_json: "[]".to_string(),
                content_blocks_json: "[]".to_string(),
                native_tool_events_json: None,
                model: String::new(),
                status: String::from("cancelled"),
                interruption_reason: None,
                recovery_outcome: None,
                token_usage: ChatTokenUsage::default(),
                tool_calls_json: "[]".to_string(),
                thinking_token_count: thinking_tracker.token_count as i64,
                thinking_duration_ms: thinking_tracker.duration_ms(),
                total_duration_ms: stream_start.elapsed().as_millis() as i64,
            });
        }

        let upstream = loop {
            if cancel_token.is_cancelled() {
                return Ok(GeminiStreamResult {
                    id: String::new(),
                    content: String::new(),
                    thinking: String::new(),
                    thinking_blocks_json: "[]".to_string(),
                    content_blocks_json: "[]".to_string(),
                    native_tool_events_json: None,
                    model: String::new(),
                    status: String::from("cancelled"),
                    interruption_reason: None,
                    recovery_outcome: None,
                    token_usage: ChatTokenUsage::default(),
                    tool_calls_json: "[]".to_string(),
                    thinking_token_count: thinking_tracker.token_count as i64,
                    thinking_duration_ms: thinking_tracker.duration_ms(),
                    total_duration_ms: stream_start.elapsed().as_millis() as i64,
                });
            }

            // 声明 fetch 钩子的插件在此接管传输层，后续仍走同一套解析与记账。
            if let Some(body) = plugin_response::takeover(cancel_token).await? {
                break plugin_response::UpstreamBody::Synthetic(body);
            }

            let send_future = client
                .post(endpoint)
                .headers(build_header_map(custom_headers)?)
                .json(&payload)
                .send();

            let result = tokio::select! {
                biased;
                _ = cancel_token.cancelled() => {
                    return Ok(GeminiStreamResult {
                        id: String::new(),
                        content: String::new(),
                        thinking: String::new(),
                        thinking_blocks_json: "[]".to_string(),
                        content_blocks_json: "[]".to_string(),
                        native_tool_events_json: None,
                        model: String::new(),
                        status: String::from("cancelled"),
                        interruption_reason: None,
                        recovery_outcome: None,
                        token_usage: ChatTokenUsage::default(),
                        tool_calls_json: "[]".to_string(),
                        thinking_token_count: thinking_tracker.token_count as i64,
                        thinking_duration_ms: thinking_tracker.duration_ms(),
                        total_duration_ms: stream_start.elapsed().as_millis() as i64,
                    });
                }
                result = send_future => {
                    result.map_err(|error| Error::from_reason(format!("Failed to create Gemini stream: {error}")))
                }
                // 半开连接下响应头可能永远不到：以首字节窗口（按请求体体积放宽、
                // 随空闲超时次数递增）兜底，超时后按重试策略重试并留痕。
                _ = tokio::time::sleep(timeouts.first_byte()) => {
                    Err(timeouts.send_timeout_error())
                }
            };

            match result {
                Ok(response) => {
                    let status = response.status();
                    if !status.is_success() {
                        let error_body = response.text().await.unwrap_or_default();
                        let error = Error::from_reason(format!(
                            "Gemini streamGenerateContent request failed: {} {}",
                            status, error_body
                        ));

                        if !should_retry(&error, attempt, retry_options) {
                            return Err(error);
                        }

                        // Emit retry status to frontend
                        on_chunk.call(
                            ResponsesApiStreamChunk {
                                content_delta: String::new(),
                                thinking_delta: String::new(),
                                content: String::new(),
                                thinking: String::new(),
                                retrying: true,
                                retry_attempt: Some((attempt + 1) as i32),
                                retry_error: Some(error.reason.clone()),
                                stream_token_count: stream_token_count as i64,
                                thinking_token_count: thinking_tracker.token_count as i64,
                                thinking_duration_ms: thinking_tracker.duration_ms(),
                                elapsed_ms: stream_start.elapsed().as_millis() as i64,
                                ttft_ms,
                                vision_status: None,
                                retry_backoff_ms: Some(retry_backoff_ms(retry_options, attempt)),
                                native_tool_events_json: None,
                            },
                            ThreadsafeFunctionCallMode::NonBlocking,
                        );

                        // 记录重试到本地日志：即使后续重试成功也留痕，便于
                        // 事后对账「上游抖动过几次、最后一次错误是什么」。
                        log_retry_attempt(
                            &database_path,
                            "create_gemini_response_stream",
                            "gemini",
                            "gemini",
                            "http_status",
                            attempt,
                            endpoint,
                            &error.reason,
                            retry_backoff_ms(retry_options, attempt),
                        )
                        .await;

                        match wait_before_retry(retry_options, cancel_token, attempt).await {
                            Ok(()) => {
                                attempt += 1;
                                continue;
                            }
                            Err(e) => return Err(e),
                        }
                    }
                    break plugin_response::UpstreamBody::Http(response);
                }
                Err(error) => {
                    if !should_retry(&error, attempt, retry_options) {
                        return Err(error);
                    }

                    // Emit retry status to frontend
                    on_chunk.call(
                        ResponsesApiStreamChunk {
                            content_delta: String::new(),
                            thinking_delta: String::new(),
                            content: String::new(),
                            thinking: String::new(),
                            retrying: true,
                            retry_attempt: Some((attempt + 1) as i32),
                            retry_error: Some(error.reason.clone()),
                            stream_token_count: stream_token_count as i64,
                            thinking_token_count: thinking_tracker.token_count as i64,
                            thinking_duration_ms: thinking_tracker.duration_ms(),
                            elapsed_ms: stream_start.elapsed().as_millis() as i64,
                            ttft_ms,
                            vision_status: None,
                            retry_backoff_ms: Some(retry_backoff_ms(retry_options, attempt)),
                            native_tool_events_json: None,
                        },
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );

                    // 连接层失败（DNS / TCP / TLS / 超时）同样必须留痕。
                    log_retry_attempt(
                        &database_path,
                        "create_gemini_response_stream",
                        "gemini",
                        "gemini",
                        send_failure_cause(&error),
                        attempt,
                        endpoint,
                        &error.reason,
                        retry_backoff_ms(retry_options, attempt),
                    )
                    .await;

                    match wait_before_retry(retry_options, cancel_token, attempt).await {
                        Ok(()) => {
                            attempt += 1;
                            continue;
                        }
                        Err(e) => return Err(e),
                    }
                }
            }
        };

        // ---- Phase 2: read one complete Provider attempt ----
        // All accumulators are local to this attempt, so retrying cannot mix
        // content, thinking, tools, usage, or terminal state.
        let mut content_chunks = Vec::new();
        let mut thinking_chunks = Vec::new();
        let mut tool_calls = Vec::new();
        let mut signature_parts = Vec::new();
        let mut native_tool_tracker = NativeToolTracker::default();
        let mut response_id = String::new();
        let mut response_model = String::new();
        let mut response_status = String::from("completed");
        let mut token_usage = ChatTokenUsage::default();
        let mut byte_buffer: Vec<u8> = Vec::new();
        let mut stream_finished = false;
        let mut interruption_reason = None;
        let mut recovery_outcome = None;
        let mut stream = plugin_response::wrap_stream("gemini", upstream, cancel_token.clone());
        let mut end_cause: Option<(StreamEndCause, String)> = None;

        macro_rules! process_event_block {
            ($event_block:expr) => {{
                let content_start_index = content_chunks.len();
                let thinking_start_index = thinking_chunks.len();
                let prev_native_snapshot = native_tool_tracker.to_snapshot_json();
                let mut tool_args_delta = String::new();
                super::event::process_gemini_sse_event_block(
                    $event_block,
                    &mut content_chunks,
                    &mut thinking_chunks,
                    &mut tool_calls,
                    &mut signature_parts,
                    &mut native_tool_tracker,
                    &mut response_id,
                    &mut response_model,
                    &mut response_status,
                    &mut token_usage,
                    &mut tool_args_delta,
                    &mut stream_finished,
                );
                let content_delta = content_chunks[content_start_index..].join("");
                let thinking_delta = thinking_chunks[thinking_start_index..].join("");
                if ttft_ms == 0 {
                    ttft_ms = stream_start.elapsed().as_millis() as i64;
                }
                let elapsed_ms = stream_start.elapsed().as_millis() as i64;
                emit_stream_chunk(
                    on_chunk,
                    content_delta,
                    thinking_delta,
                    &mut stream_token_count,
                    &mut thinking_tracker,
                    elapsed_ms,
                    ttft_ms,
                );
                emit_tool_args_probe(
                    on_chunk,
                    &mut stream_token_count,
                    &thinking_tracker,
                    &tool_args_delta,
                    elapsed_ms,
                    ttft_ms,
                );
                let next_native_snapshot = native_tool_tracker.to_snapshot_json();
                if next_native_snapshot.is_some() && next_native_snapshot != prev_native_snapshot {
                    emit_native_tool_chunk(
                        on_chunk,
                        next_native_snapshot,
                        stream_token_count,
                        &thinking_tracker,
                        elapsed_ms,
                        ttft_ms,
                    );
                }
            }};
        }

        let stream_end = read_sse_stream_until_terminal(
            &mut stream,
            &mut byte_buffer,
            cancel_token,
            timeouts.first_byte(),
            timeouts.idle(),
            |event_block| {
                process_event_block!(event_block);
                stream_finished
            },
        )
        .await;

        match stream_end {
            SseStreamEnd::ProviderTerminal => {}
            SseStreamEnd::ReadError(error) => {
                end_cause = Some((StreamEndCause::ReadError, error.to_string()));
            }
            SseStreamEnd::UnexpectedEof => {
                end_cause = Some((
                    StreamEndCause::UnexpectedEof,
                    "Stream ended before a Gemini terminal event".to_string(),
                ));
            }
            SseStreamEnd::IdleTimeout => {
                end_cause = Some((StreamEndCause::IdleTimeout, timeouts.read_timeout_reason()));
            }
            SseStreamEnd::Cancelled => {
                response_status = String::from("cancelled");
            }
        }

        if response_status == "cancelled" || cancel_token.is_cancelled() {
            response_status = String::from("cancelled");
            tool_calls.clear();
            signature_parts.clear();
            interruption_reason = None;
            recovery_outcome = None;
        } else if stream_finished {
            // finishReason is an authoritative Provider terminal. In
            // particular, MAX_TOKENS is output-limit metadata, not a transport
            // retry trigger.
            if response_status != "max_tokens"
                && should_retry_empty_response(
                    attempt,
                    retry_options,
                    attempt_has_payload(
                        &content_chunks,
                        &thinking_chunks,
                        !tool_calls.is_empty() || !native_tool_tracker.is_empty(),
                    ),
                )
            {
                retry_empty_attempt!();
                continue 'attempt_loop;
            }
            if response_status == "max_tokens" {
                interruption_reason = Some(StreamInterruptionReason::OutputLimit);
            }
            recovery_outcome = None;
        } else {
            let (cause, retry_error) = end_cause.unwrap_or((
                StreamEndCause::UnexpectedEof,
                "Stream ended before a Gemini terminal event".to_string(),
            ));
            let progress = StreamAttemptProgress {
                visible_content_chars: visible_content_char_count(&content_chunks),
                has_tool_state: !tool_calls.is_empty() || !native_tool_tracker.is_empty(),
                has_pending_tool_fragments: false,
                provider_terminal: stream_finished,
                user_cancelled: cancel_token.is_cancelled(),
            };
            let decision = decide_stream_recovery(cause, attempt, retry_options, progress);

            match decision {
                StreamRecoveryDecision::Cancelled => {
                    response_status = String::from("cancelled");
                    tool_calls.clear();
                    signature_parts.clear();
                    interruption_reason = None;
                    recovery_outcome = None;
                }
                StreamRecoveryDecision::FinishProviderResult => {}
                StreamRecoveryDecision::Retry => {
                    on_chunk.call(
                        ResponsesApiStreamChunk {
                            content_delta: String::new(),
                            thinking_delta: String::new(),
                            content: String::new(),
                            thinking: String::new(),
                        retrying: true,
                        retry_attempt: Some((attempt + 1) as i32),
                        retry_error: Some(retry_error.clone()),
                        stream_token_count: stream_token_count as i64,
                        thinking_token_count: thinking_tracker.token_count as i64,
                        thinking_duration_ms: thinking_tracker.duration_ms(),
                        elapsed_ms: stream_start.elapsed().as_millis() as i64,
                            ttft_ms,
                            vision_status: None,
                            retry_backoff_ms: Some(retry_backoff_ms(retry_options, attempt)),
                            native_tool_events_json: None,
                        },
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );

                    // 流中断恢复重试同样留痕：重试成功时终态是正常完成，中断原因
                    // 不会进入结果，只有这条日志能证明「中途断过一次」。
                    log_retry_attempt(
                        &database_path,
                        "create_gemini_response_stream",
                        "gemini",
                        "gemini",
                        cause.interruption_reason().as_code(),
                        attempt,
                        endpoint,
                        &retry_error,
                        retry_backoff_ms(retry_options, attempt),
                    )
                    .await;

                    match wait_before_retry(retry_options, cancel_token, attempt).await {
                        Ok(()) => {
                            attempt += 1;
                            continue 'attempt_loop;
                        }
                        Err(_wait_error) if cancel_token.is_cancelled() => {
                            response_status = String::from("cancelled");
                            tool_calls.clear();
                            signature_parts.clear();
                            interruption_reason = None;
                            recovery_outcome = None;
                        }
                        Err(wait_error) => return Err(wait_error),
                    }
                }
                StreamRecoveryDecision::KeepUsablePartial
                | StreamRecoveryDecision::SurfaceInterrupted => {
                    response_status = String::from("incomplete");
                    interruption_reason = Some(cause.interruption_reason());
                    recovery_outcome = decision.recovery_outcome();
                    if matches!(decision, StreamRecoveryDecision::SurfaceInterrupted) {
                        tool_calls.clear();
                        signature_parts.clear();
                    }
                }
            }
        }

        let failed = response_status == "failed";
        let completed = response_status == "completed";
        native_tool_tracker.settle_in_progress(failed, completed);
        let native_tool_events_json = native_tool_tracker.to_snapshot_json();
        let content_blocks_json =
            native_tool_tracker.to_content_blocks_json(NativeToolProvider::Gemini);

        let content = content_chunks.join("").trim().to_string();
        let thinking = thinking_chunks.join("").trim().to_string();
        let tool_calls_json =
            serde_json::to_string(&tool_calls).unwrap_or_else(|_| "[]".to_string());
        let thinking_blocks_json =
            serde_json::to_string(&signature_parts).unwrap_or_else(|_| "[]".to_string());

        return Ok(GeminiStreamResult {
            id: response_id,
            content,
            thinking,
            thinking_blocks_json,
            content_blocks_json,
            native_tool_events_json,
            model: response_model,
            status: response_status,
            interruption_reason,
            recovery_outcome,
            token_usage,
            tool_calls_json,
            thinking_token_count: thinking_tracker.token_count as i64,
            thinking_duration_ms: thinking_tracker.duration_ms(),
            total_duration_ms: stream_start.elapsed().as_millis() as i64,
        });
    }
}

/// Build the HTTP header map for a Gemini request.
///
/// Gemini authenticates via the API key in the URL query string, so no
/// `Authorization` header is needed. User-supplied custom headers are
/// injected afterwards, except `content-type` and `accept-encoding` which
/// are reserved.
pub(super) fn build_header_map(custom_headers: &HashMap<String, String>) -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));

    inject_custom_headers(
        &mut headers,
        custom_headers,
        &["content-type", "accept-encoding"],
    )?;

    Ok(headers)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_tools::{NativeToolStatus, SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE};

    #[test]
    fn gemini_native_tool_counts_as_payload_and_settles_at_stream_end() {
        let mut content_chunks = Vec::new();
        let mut thinking_chunks = Vec::new();
        let mut tool_calls = Vec::new();
        let mut signature_parts = Vec::new();
        let mut tracker = NativeToolTracker::default();
        let mut response_id = String::new();
        let mut response_model = String::new();
        let mut response_status = String::from("completed");
        let mut token_usage = ChatTokenUsage::default();
        let mut tool_args_delta = String::new();
        let mut stream_finished = false;

        let chunk = r#"data: {"candidates":[{"groundingMetadata":{"webSearchQueries":["snow app"]}}]}"#;
        super::super::event::process_gemini_sse_event_block(
            chunk,
            &mut content_chunks,
            &mut thinking_chunks,
            &mut tool_calls,
            &mut signature_parts,
            &mut tracker,
            &mut response_id,
            &mut response_model,
            &mut response_status,
            &mut token_usage,
            &mut tool_args_delta,
            &mut stream_finished,
        );

        assert!(!tracker.is_empty());
        assert!(attempt_has_payload(
            &content_chunks,
            &thinking_chunks,
            !tool_calls.is_empty() || !tracker.is_empty(),
        ));
        assert_eq!(tracker.activities()[0].status, NativeToolStatus::InProgress);

        // Stream finishes without finishReason -> incomplete on transport cut, completed on completed
        tracker.settle_in_progress(false, false);
        assert_eq!(tracker.activities()[0].status, NativeToolStatus::Incomplete);

        let blocks: Value =
            serde_json::from_str(&tracker.to_content_blocks_json(NativeToolProvider::Gemini))
                .unwrap();
        assert_eq!(
            blocks[0]["type"].as_str(),
            Some(SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE)
        );
        assert_eq!(blocks[0]["provider"].as_str(), Some("gemini"));
    }
}
