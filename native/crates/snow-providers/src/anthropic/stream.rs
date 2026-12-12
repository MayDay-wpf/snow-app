//! Anthropic streaming response collection — HTTP request, retry loop,
//! idle-timeout reconnection, and SSE event dispatch.

use std::collections::HashMap;
use std::path::PathBuf;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT_ENCODING, AUTHORIZATION, CONTENT_TYPE,
};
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

pub(super) struct AnthropicStreamResult {
    pub id: String,
    pub content: String,
    pub thinking: String,
    /// JSON array of the response's content blocks in their original order
    /// (text / thinking / redacted_thinking / tool_use, plus an optional trailing
    /// `snow_native_tool_snapshot` block for UI history replay).
    pub content_blocks_json: String,
    pub native_tool_events_json: Option<String>,
    pub model: String,
    pub status: String,
    pub interruption_reason: Option<StreamInterruptionReason>,
    pub recovery_outcome: Option<StreamRecoveryOutcome>,
    pub token_usage: ChatTokenUsage,
    pub tool_calls_json: String,
    pub tool_parse_errors: Vec<String>,
    /// Thinking-only token count accumulated during this stream.
    pub thinking_token_count: i64,
    /// Wall-clock duration between the first and last thinking delta.
    pub thinking_duration_ms: i64,
    pub total_duration_ms: i64,
}

struct AnthropicAttemptState {
    content_chunks: Vec<String>,
    thinking_chunks: Vec<String>,
    /// Original ordered content blocks; the only source for replay.
    content_blocks: Vec<Value>,
    block_positions_by_index: HashMap<usize, usize>,
    tool_input_json_by_index: HashMap<usize, String>,
    server_tool_block_indices: HashMap<usize, String>,
    native_tool_tracker: NativeToolTracker,
    tool_parse_errors: Vec<String>,
    response_id: String,
    response_model: String,
    response_status: String,
    token_usage: ChatTokenUsage,
    stream_finished: bool,
    interruption_reason: Option<StreamInterruptionReason>,
    recovery_outcome: Option<StreamRecoveryOutcome>,
}

impl Default for AnthropicAttemptState {
    fn default() -> Self {
        Self {
            content_chunks: Vec::new(),
            thinking_chunks: Vec::new(),
            content_blocks: Vec::new(),
            block_positions_by_index: HashMap::new(),
            tool_input_json_by_index: HashMap::new(),
            server_tool_block_indices: HashMap::new(),
            native_tool_tracker: NativeToolTracker::default(),
            tool_parse_errors: Vec::new(),
            response_id: String::new(),
            response_model: String::new(),
            response_status: String::from("completed"),
            token_usage: ChatTokenUsage::default(),
            stream_finished: false,
            interruption_reason: None,
            recovery_outcome: None,
        }
    }
}

impl AnthropicAttemptState {
    fn process_event_block(&mut self, event_block: &str) -> (String, String, String, Option<String>) {
        let content_start_index = self.content_chunks.len();
        let thinking_start_index = self.thinking_chunks.len();
        let prev_native_snapshot = self.native_tool_tracker.to_snapshot_json();
        let mut tool_args_delta = String::new();

        super::event::process_anthropic_sse_event_block(
            event_block,
            &mut self.content_chunks,
            &mut self.thinking_chunks,
            &mut self.content_blocks,
            &mut self.block_positions_by_index,
            &mut self.tool_input_json_by_index,
            &mut self.server_tool_block_indices,
            &mut self.native_tool_tracker,
            &mut self.response_id,
            &mut self.response_model,
            &mut self.response_status,
            &mut self.token_usage,
            &mut tool_args_delta,
            &mut self.tool_parse_errors,
            &mut self.stream_finished,
        );

        let next_native_snapshot = self.native_tool_tracker.to_snapshot_json();
        let native_delta =
            if next_native_snapshot.is_some() && next_native_snapshot != prev_native_snapshot {
                next_native_snapshot
            } else {
                None
            };

        (
            self.content_chunks[content_start_index..].join(""),
            self.thinking_chunks[thinking_start_index..].join(""),
            tool_args_delta,
            native_delta,
        )
    }

    fn has_tool_use(&self) -> bool {
        self.content_blocks
            .iter()
            .any(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
    }

    fn tool_use_blocks(&self) -> Vec<Value> {
        self.content_blocks
            .iter()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"))
            .cloned()
            .collect()
    }

    fn clear_tool_state(&mut self) {
        self.content_blocks
            .retain(|block| block.get("type").and_then(Value::as_str) != Some("tool_use"));
        self.block_positions_by_index.clear();
        self.tool_input_json_by_index.clear();
        self.tool_parse_errors.clear();
    }

    fn mark_cancelled(&mut self) {
        self.response_status = String::from("cancelled");
        self.clear_tool_state();
        self.native_tool_tracker.settle_in_progress(false, false);
        self.interruption_reason = None;
        self.recovery_outcome = None;
    }

    fn finish_provider_terminal(&mut self) {
        // Pending fragments are not independently usable. For output-limit
        // results, retain the tool payload itself so the renderer can classify
        // the incomplete-like response as an unsafe tool_call and block it.
        self.tool_input_json_by_index.clear();
        let failed = self.response_status == "failed";
        let completed = self.response_status == "completed";
        self.native_tool_tracker.settle_in_progress(failed, completed);
        self.interruption_reason = if self.response_status == "max_tokens" {
            Some(StreamInterruptionReason::OutputLimit)
        } else {
            None
        };
        self.recovery_outcome = None;
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn collect_anthropic_stream(
    client: &reqwest::Client,
    database_path: PathBuf,
    endpoint: &str,
    api_key: &str,
    custom_headers: &HashMap<String, String>,
    payload: Value,
    tool_guard: &crate::api::plugin_tool_guard::PluginToolGuard,
    on_chunk: StreamSink<'_>,
    cancel_token: &CancellationToken,
    retry_options: &RetryOptions,
    stream_idle_timeout_sec: u64,
    enable_one_m_context: bool,
) -> Result<AnthropicStreamResult> {
    let payload = request_proxy::transform_request("anthropic", payload).await;
    tool_guard.validate(&payload)?;
    let mut attempt: u32 = 0;
    let mut stream_token_count: usize = 0;
    let mut thinking_tracker = ThinkingStreamTracker::default();
    let stream_start = std::time::Instant::now();
    let mut ttft_ms: i64 = 0;

    let timeouts = StreamTimeouts::for_payload(stream_idle_timeout_sec, &payload);
    let mut attempt_state: AnthropicAttemptState;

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
                "create_anthropic_response_stream",
                "anthropic",
                "anthropic",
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
        // ---- Phase 1: send the request (with retry on connect errors) ----
        let upstream = loop {
            if cancel_token.is_cancelled() {
                return Ok(AnthropicStreamResult {
                    id: String::new(),
                    content: String::new(),
                    thinking: String::new(),
                    content_blocks_json: "[]".to_string(),
                    native_tool_events_json: None,
                    model: String::new(),
                    status: String::from("cancelled"),
                    interruption_reason: None,
                    recovery_outcome: None,
                    token_usage: ChatTokenUsage::default(),
                    tool_calls_json: "[]".to_string(),
                    tool_parse_errors: Vec::new(),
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
                .headers(build_header_map(
                    api_key,
                    custom_headers,
                    enable_one_m_context,
                )?)
                .json(&payload)
                .send();

            let result = tokio::select! {
                biased;
                _ = cancel_token.cancelled() => {
                    return Ok(AnthropicStreamResult {
                        id: String::new(),
                        content: String::new(),
                        thinking: String::new(),
                        content_blocks_json: "[]".to_string(),
                        native_tool_events_json: None,
                        model: String::new(),
                        status: String::from("cancelled"),
                        interruption_reason: None,
                        recovery_outcome: None,
                        token_usage: ChatTokenUsage::default(),
                        tool_calls_json: "[]".to_string(),
                        tool_parse_errors: Vec::new(),
                        thinking_token_count: thinking_tracker.token_count as i64,
                        thinking_duration_ms: thinking_tracker.duration_ms(),
                        total_duration_ms: stream_start.elapsed().as_millis() as i64,
                    });
                }
                result = send_future => {
                    result.map_err(|error| Error::from_reason(format!("Failed to create Anthropic stream: {}", error)))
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
                            "Anthropic messages request failed: {} {}",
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
                            "create_anthropic_response_stream",
                            "anthropic",
                            "anthropic",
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
                        "create_anthropic_response_stream",
                        "anthropic",
                        "anthropic",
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
        // A fresh value per attempt makes retry reset atomic: no content,
        // thinking, tool fragments, parse errors, usage, or terminal state leaks.
        attempt_state = AnthropicAttemptState::default();
        let mut stream =
            plugin_response::wrap_stream("anthropic", upstream, cancel_token.clone());
        let mut byte_buffer = Vec::new();

        let stream_end = read_sse_stream_until_terminal(
            &mut stream,
            &mut byte_buffer,
            cancel_token,
            timeouts.first_byte(),
            timeouts.idle(),
            |event_block| {
                let (content_delta, thinking_delta, tool_args_delta, native_snapshot) =
                    attempt_state.process_event_block(event_block);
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
                if native_snapshot.is_some() {
                    emit_native_tool_chunk(
                        on_chunk,
                        native_snapshot,
                        stream_token_count,
                        &thinking_tracker,
                        elapsed_ms,
                        ttft_ms,
                    );
                }
                attempt_state.stream_finished
            },
        )
        .await;

        if matches!(&stream_end, SseStreamEnd::Cancelled) {
            attempt_state.response_status = String::from("cancelled");
        }

        // Cancellation is authoritative even if it races with a Provider
        // terminal becoming observable at the reader boundary.
        if attempt_state.response_status == "cancelled" || cancel_token.is_cancelled() {
            attempt_state.mark_cancelled();
            break 'attempt_loop;
        }

        let (cause, retry_error) = match stream_end {
            SseStreamEnd::ProviderTerminal => {
                debug_assert!(attempt_state.stream_finished);
                if attempt_state.response_status != "max_tokens"
                    && should_retry_empty_response(
                        attempt,
                        retry_options,
                        attempt_has_payload(
                            &attempt_state.content_chunks,
                            &attempt_state.thinking_chunks,
                            attempt_state.has_tool_use()
                                || !attempt_state.native_tool_tracker.is_empty(),
                        ),
                    )
                {
                    retry_empty_attempt!();
                    continue 'attempt_loop;
                }
                attempt_state.finish_provider_terminal();
                break 'attempt_loop;
            }
            SseStreamEnd::ReadError(error) => (StreamEndCause::ReadError, error.to_string()),
            SseStreamEnd::UnexpectedEof => (
                StreamEndCause::UnexpectedEof,
                "Stream ended before an Anthropic terminal event".to_string(),
            ),
            SseStreamEnd::IdleTimeout => {
                (StreamEndCause::IdleTimeout, timeouts.read_timeout_reason())
            }
            SseStreamEnd::Cancelled => {
                unreachable!("cancelled stream is finalized before recovery")
            }
        };
        let progress = StreamAttemptProgress {
            visible_content_chars: visible_content_char_count(&attempt_state.content_chunks),
            has_tool_state: attempt_state.has_tool_use()
                || !attempt_state.native_tool_tracker.is_empty(),
            has_pending_tool_fragments: !attempt_state.tool_input_json_by_index.is_empty(),
            provider_terminal: attempt_state.stream_finished,
            user_cancelled: cancel_token.is_cancelled(),
        };
        let decision = decide_stream_recovery(cause, attempt, retry_options, progress);

        match decision {
            StreamRecoveryDecision::Cancelled => {
                attempt_state.mark_cancelled();
                break 'attempt_loop;
            }
            StreamRecoveryDecision::FinishProviderResult => {
                if attempt_state.response_status != "max_tokens"
                    && should_retry_empty_response(
                        attempt,
                        retry_options,
                        attempt_has_payload(
                            &attempt_state.content_chunks,
                            &attempt_state.thinking_chunks,
                            attempt_state.has_tool_use()
                                || !attempt_state.native_tool_tracker.is_empty(),
                        ),
                    )
                {
                    retry_empty_attempt!();
                    continue 'attempt_loop;
                }
                attempt_state.finish_provider_terminal();
                break 'attempt_loop;
            }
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
                    "create_anthropic_response_stream",
                    "anthropic",
                    "anthropic",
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
                        attempt_state.mark_cancelled();
                        break 'attempt_loop;
                    }
                    Err(wait_error) => return Err(wait_error),
                }
            }
            StreamRecoveryDecision::KeepUsablePartial
            | StreamRecoveryDecision::SurfaceInterrupted => {
                attempt_state.response_status = String::from("incomplete");
                attempt_state.interruption_reason = Some(cause.interruption_reason());
                attempt_state.recovery_outcome = decision.recovery_outcome();
                if matches!(decision, StreamRecoveryDecision::SurfaceInterrupted) {
                    attempt_state.clear_tool_state();
                } else {
                    attempt_state.tool_input_json_by_index.clear();
                }
                attempt_state.native_tool_tracker.settle_in_progress(false, false);
                break 'attempt_loop;
            }
        }
    }

    let content = attempt_state.content_chunks.join("").trim().to_string();
    let thinking = attempt_state.thinking_chunks.join("").trim().to_string();
    let tool_calls_json = serde_json::to_string(&attempt_state.tool_use_blocks())
        .unwrap_or_else(|_| "[]".to_string());
    let native_tool_events_json = attempt_state.native_tool_tracker.to_snapshot_json();
    let mut persisted_blocks = attempt_state.content_blocks;
    if let Some(snapshot_block) = attempt_state
        .native_tool_tracker
        .to_snapshot_block(NativeToolProvider::Anthropic)
    {
        persisted_blocks.push(snapshot_block);
    }
    let content_blocks_json =
        serde_json::to_string(&persisted_blocks).unwrap_or_else(|_| "[]".to_string());

    // Anthropic returns input_tokens, cache_creation_input_tokens, and
    // cache_read_input_tokens as disjoint values. Normalize so input_tokens
    // includes cache tokens, matching OpenAI/Gemini semantics where
    // prompt_tokens already contains cached_tokens.
    attempt_state.token_usage.input_tokens += attempt_state.token_usage.cache_creation_input_tokens
        + attempt_state.token_usage.cache_read_input_tokens;

    Ok(AnthropicStreamResult {
        id: attempt_state.response_id,
        content,
        thinking,
        content_blocks_json,
        native_tool_events_json,
        model: attempt_state.response_model,
        status: attempt_state.response_status,
        interruption_reason: attempt_state.interruption_reason,
        recovery_outcome: attempt_state.recovery_outcome,
        token_usage: attempt_state.token_usage,
        tool_calls_json,
        tool_parse_errors: attempt_state.tool_parse_errors,
        thinking_token_count: thinking_tracker.token_count as i64,
        thinking_duration_ms: thinking_tracker.duration_ms(),
        total_duration_ms: stream_start.elapsed().as_millis() as i64,
    })
}

/// Build the HTTP header map for an Anthropic request.
///
/// Anthropic requires both `x-api-key` and `Authorization: Bearer` headers
/// (the latter for compatibility with relay proxies that expect OpenAI-style
/// auth). User-supplied custom headers are injected afterwards, except
/// `authorization` and `x-api-key` which are reserved.
///
/// When `enable_one_m_context` is set (model name carries the `[1M]` marker),
/// the `anthropic-beta: context-1m-2025-08-07` header is injected to declare
/// 1M-token context support, merged (comma-joined) with a user-supplied
/// `anthropic-beta` custom header so neither overwrites the other.
pub(super) fn build_header_map(
    api_key: &str,
    custom_headers: &HashMap<String, String>,
    enable_one_m_context: bool,
) -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    if !crate::api::oauth::anthropic::is_oauth_access_token(api_key) {
        headers.insert(
            HeaderName::from_static("x-api-key"),
            HeaderValue::from_str(api_key).map_err(|error| {
                Error::from_reason(format!("Invalid API key header value: {}", error))
            })?,
        );
    }
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", api_key)).map_err(|error| {
            Error::from_reason(format!("Invalid authorization header value: {}", error))
        })?,
    );

    let mut reserved_keys: Vec<&str> = vec![
        "authorization",
        "x-api-key",
        "content-type",
        "accept-encoding",
    ];
    if enable_one_m_context {
        reserved_keys.push("anthropic-beta");
        let user_beta = custom_headers
            .iter()
            .find(|(key, _)| key.trim().eq_ignore_ascii_case("anthropic-beta"))
            .map(|(_, value)| value.trim())
            .filter(|value| !value.is_empty());
        let beta_value = match user_beta {
            Some(extra) => format!("{},{}", super::payload::ANTHROPIC_ONE_M_CONTEXT_BETA, extra),
            None => super::payload::ANTHROPIC_ONE_M_CONTEXT_BETA.to_string(),
        };
        headers.insert(
            HeaderName::from_static("anthropic-beta"),
            HeaderValue::from_str(&beta_value).map_err(|error| {
                Error::from_reason(format!("Invalid anthropic-beta header value: {}", error))
            })?,
        );
    }

    inject_custom_headers(&mut headers, custom_headers, &reserved_keys)?;

    Ok(headers)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_tools::{NativeToolStatus, SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE};

    #[test]
    fn attempt_state_tracks_native_tool_payload_settles_and_appends_snapshot_block() {
        let mut state = AnthropicAttemptState::default();
        let (_, _, _, delta1) = state.process_event_block(
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","input":{}}}"#,
        );
        assert!(delta1.is_some());
        assert!(!state.has_tool_use());
        assert!(!state.native_tool_tracker.is_empty());
        assert!(attempt_has_payload(
            &state.content_chunks,
            &state.thinking_chunks,
            state.has_tool_use() || !state.native_tool_tracker.is_empty(),
        ));

        let (_, _, _, delta2) = state.process_event_block(
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"snow\"}"}}"#,
        );
        assert!(delta2.is_some());

        state.process_event_block(r#"data: {"type":"content_block_stop","index":0}"#);
        state.process_event_block(
            r#"data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":"Answer"}}"#,
        );
        assert!(state.tool_parse_errors.is_empty());
        assert!(state.tool_use_blocks().is_empty());

        // Settle when stream finishes normally without web_search_tool_result
        state.finish_provider_terminal();
        assert_eq!(
            state.native_tool_tracker.activities()[0].status,
            NativeToolStatus::Completed
        );

        let mut persisted_blocks = state.content_blocks.clone();
        if let Some(snapshot_block) = state
            .native_tool_tracker
            .to_snapshot_block(NativeToolProvider::Anthropic)
        {
            persisted_blocks.push(snapshot_block);
        }
        assert_eq!(persisted_blocks.len(), 2);
        assert_eq!(persisted_blocks[0]["type"], "text");
        assert_eq!(
            persisted_blocks[1]["type"],
            SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE
        );
        assert_eq!(persisted_blocks[1]["provider"], "anthropic");
    }
}
