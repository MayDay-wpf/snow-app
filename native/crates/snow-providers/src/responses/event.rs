//! Responses API stream-event helpers — SSE block parsing, token usage
//! extraction, reasoning text collection, tool-call collection, and output
//! text extraction.

use std::collections::HashMap;

use serde_json::{json, Value};

use crate::api::common::read_first_i64;
use crate::api::failure::ProviderFailure;
use crate::native_tools::{
    normalize_image_data_url, sanitize_raw_item, NativeToolActivity, NativeToolCitation,
    NativeToolCitationKind, NativeToolDiscoveredTool, NativeToolKind, NativeToolOutputItem,
    NativeToolOutputType, NativeToolProvider, NativeToolSource, NativeToolStatus,
    NativeToolTracker,
};
use crate::storage::services::chat_conversations::ChatTokenUsage;

/// Small, bounded error metadata; never retain the full error object in diagnostics.
#[derive(Debug, Clone)]
pub(super) struct ResponsesFailure {
    pub(super) detail: ProviderFailure,
    transport_failure: bool,
    /// 服务端声明当前 WebSocket 连接已到期（60 分钟寿命上限），需换新连接继续。
    connection_expired: bool,
    /// 网关限流/并发/过载类失败对应的重试策略关键词（"rate limit" / "overloaded"）。
    throttle_reason: Option<&'static str>,
    retry_veto: bool,
}

/// 已识别传输层失败归一化后的重试策略关键词（命中 network / stream error 类别）。
pub(super) const TRANSPORT_FAILURE_POLICY_REASON: &str = "network stream error";

/// 服务端 WebSocket 连接寿命到期的错误码。
const CONNECTION_EXPIRED_CODE: &str = "websocket_connection_limit_reached";
/// 连接到期错误允许携带的错误类型（官方信封为 `invalid_request_error`）。
const CONNECTION_EXPIRED_TYPES: &[&str] = &["invalid_request_error"];

/// 识别限流、并发上限、过载类错误标识。
fn throttle_identifier(text: &str) -> Option<&'static str> {
    let lower = text.trim().to_ascii_lowercase();
    if lower.contains("overload") {
        Some("overloaded")
    } else if lower.contains("concurrency_limit")
        || lower.contains("rate_limit")
        || lower == "too_many_requests"
    {
        Some("rate limit")
    } else {
        None
    }
}

impl ResponsesFailure {
    pub(super) fn from_event(event: &Value) -> Self {
        let response = event.get("response").unwrap_or(event);
        // Inspect both error branches and every nested error before selecting
        // bounded diagnostics. An inner transport code cannot hide an outer
        // business rejection. Wrapper `type` describes the protocol event only.
        let mut details = Vec::new();
        for root in [response.get("error"), event.get("error")]
            .into_iter()
            .flatten()
        {
            let mut current = Some(root);
            while let Some(detail) = current.filter(|value| !value.is_null()) {
                details.push((detail, true));
                current = detail.get("error");
            }
        }
        details.extend([(response, false), (event, false)]);

        const ALLOWED_CODES: &[&str] = &[
            "",
            "upstream_error",
            "server_error",
            "internal_error",
            "upstream_http2_stream_error",
            "websocket_connection_limit_reached",
        ];
        const ALLOWED_TYPES: &[&str] = &[
            "",
            "error",
            "upstream_error",
            "server_error",
            "internal_error",
            "http2_error",
            "upstream_http2_stream_error",
        ];
        let allowed_identifier = |value: Option<&Value>, allowed: &[&str]| {
            value.is_none_or(|value| {
                value.is_null()
                    || value.as_str().is_some_and(|text| {
                        allowed.contains(&text.trim().to_ascii_lowercase().as_str())
                    })
            })
        };
        let identifier_is = |detail: &Value, expected: &str| {
            detail
                .get("code")
                .and_then(Value::as_str)
                .is_some_and(|code| code.trim().eq_ignore_ascii_case(expected))
        };
        // 连接到期的官方信封是 invalid_request_error：只在同一层错误对象自身的
        // code 就是到期码时放行这一 type，其余 invalid_request_error（参数、鉴权、
        // 审核等业务拒绝）仍会否决重试。
        let type_safe = |detail: &Value, error_object: bool| {
            !error_object
                || allowed_identifier(detail.get("type"), ALLOWED_TYPES)
                || (identifier_is(detail, CONNECTION_EXPIRED_CODE)
                    && allowed_identifier(detail.get("type"), CONNECTION_EXPIRED_TYPES))
        };
        let identifiers_safe = details.iter().all(|(detail, error_object)| {
            allowed_identifier(detail.get("code"), ALLOWED_CODES)
                && type_safe(detail, *error_object)
        });
        let connection_expired = identifiers_safe
            && details
                .iter()
                .any(|(detail, _)| identifier_is(detail, CONNECTION_EXPIRED_CODE));
        let transport_failure = connection_expired
            || (identifiers_safe
                && details.iter().any(|(detail, _)| {
                    identifier_is(detail, "upstream_http2_stream_error")
                        || detail
                            .as_str()
                            .or_else(|| detail.get("message").and_then(Value::as_str))
                            .is_some_and(|message| {
                                message
                                    .trim()
                                    .trim_end_matches('.')
                                    .eq_ignore_ascii_case("Upstream HTTP/2 stream failed")
                            })
                }));
        // 限流类：所有标识须为白名单或限流标识，避免掩盖其他业务拒绝。
        let throttle_or_allowed = |value: Option<&Value>, allowed: &[&str]| {
            allowed_identifier(value, allowed)
                || value
                    .and_then(Value::as_str)
                    .is_some_and(|text| throttle_identifier(text).is_some())
        };
        let throttle_safe = details.iter().all(|(detail, error_object)| {
            throttle_or_allowed(detail.get("code"), ALLOWED_CODES)
                && (!error_object || throttle_or_allowed(detail.get("type"), ALLOWED_TYPES))
        });
        let throttle_reason = if throttle_safe && !transport_failure {
            details.iter().find_map(|(detail, error_object)| {
                [
                    detail.get("code").and_then(Value::as_str),
                    if *error_object {
                        detail.get("type").and_then(Value::as_str)
                    } else {
                        None
                    },
                ]
                .into_iter()
                .flatten()
                .find_map(throttle_identifier)
            })
        } else {
            None
        };
        // Preserve the global policy's strong cancellation veto from raw
        // metadata: truncation/redaction must not erase it before normalization.
        let retry_veto = details.iter().any(|(detail, error_object)| {
            [
                detail.as_str(),
                detail.get("message").and_then(Value::as_str),
                detail.get("code").and_then(Value::as_str),
                if *error_object {
                    detail.get("type").and_then(Value::as_str)
                } else {
                    None
                },
            ]
            .into_iter()
            .flatten()
            .any(|text| {
                let lower = text.to_ascii_lowercase();
                lower.contains("aborted") || lower.contains("cancel")
            })
        });
        Self {
            detail: ProviderFailure::from_event(event),
            transport_failure,
            connection_expired,
            throttle_reason,
            retry_veto,
        }
    }

    pub(super) fn reason(&self) -> String {
        // Empty is a policy input only; UI fallback belongs to its dictionary.
        self.detail.reason().unwrap_or_default()
    }

    pub(super) fn retry_vetoed(&self) -> bool {
        self.retry_veto
    }

    /// Classify raw error layers, never the independently selected diagnostics.
    /// Recovery must also check `retry_vetoed` before positive policy matching.
    pub(super) fn retry_policy_reason(&self) -> Option<&'static str> {
        if self.transport_failure {
            Some(TRANSPORT_FAILURE_POLICY_REASON)
        } else {
            self.throttle_reason
        }
    }

    /// 仅传输层故障意味着连接不可复用；限流类连接仍健康。
    pub(super) fn is_transport(&self) -> bool {
        self.transport_failure
    }

    /// 服务端声明连接寿命到期：重试时必须换一条新连接。
    pub(super) fn is_connection_expired(&self) -> bool {
        self.connection_expired
    }
}

/// Which representation of a reasoning item's text has been seen for one
/// `output_index`. The full-text stream and the summary stream are two
/// representations of the SAME text, so at most one may be counted; tracking
/// the mode per index (instead of one global flag) keeps multiple reasoning
/// items in a single response independent.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ReasoningStreamMode {
    FullText,
    Summary,
}
// ---------------------------------------------------------------------------
// SSE block parsing
// ---------------------------------------------------------------------------

/// Process a raw SSE event block (text between two separators) for the
/// Responses API streaming protocol.
///
/// Each `data:` line is parsed independently as a JSON object, then dispatched
/// to the appropriate handler based on the `type` field. The caller passes
/// mutable references to all accumulation buffers so this function can update
/// them in place.
///
/// Returns a tuple of `(content_delta, thinking_delta, native_tool_updated)`
/// — the text fragments and native-tool-activity update flag produced during
/// this block — so the caller can emit streaming chunks to the frontend
/// without re-scanning the buffers.
#[allow(clippy::too_many_arguments)]
pub(super) fn process_responses_sse_event_block(
    event_block: &str,
    content_chunks: &mut Vec<String>,
    thinking_chunks: &mut Vec<String>,
    tool_calls: &mut Vec<Value>,
    reasoning_items: &mut Vec<Value>,
    streaming_tool_items: &mut HashMap<u64, (Value, String)>,
    tool_args_delta_out: &mut String,
    response_id: &mut String,
    response_model: &mut String,
    response_status: &mut String,
    token_usage: &mut ChatTokenUsage,
    completed_response: &mut Option<Value>,
    stream_completed_normally: &mut bool,
    reasoning_stream_mode: &mut HashMap<u64, ReasoningStreamMode>,
    failure_reason: &mut Option<ResponsesFailure>,
    replay_unsafe: &mut bool,
    native_tool_tracker: &mut NativeToolTracker,
) -> (String, String, bool) {
    let mut content_delta_out = String::new();
    let mut thinking_delta_out = String::new();
    let mut native_tool_updated = false;

    for line in event_block.lines() {
        let trimmed = line.trim_start();
        let Some(data) = trimmed.strip_prefix("data:") else {
            continue;
        };
        let data = data.trim_start();

        if data.is_empty() {
            continue;
        }

        let Ok(event) = serde_json::from_str::<Value>(data) else {
            // Malformed JSON — skip this line and continue processing the
            // rest of the stream.
            continue;
        };

        let event_type = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();

        // WS frames reach this parser only after stale-response filtering.
        // Protocol event IDs are not response IDs; retain the known ID when absent.
        let event_response_id = event
            .get("response")
            .and_then(|response| response.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .or_else(|| {
                event.get("response_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|id| !id.is_empty())
            });
        if let Some(id) = event_response_id {
            *response_id = id.to_string();
        }

        // Latch output/tool activity before terminal cleanup can erase it.
        // Reasoning alone is safe to discard for an identified transport failure.
        if event_type.starts_with("response.function_call")
            || event_type.starts_with("response.custom_tool_call")
            || event_type.starts_with("response.apply_patch_call")
            || event_type.starts_with("response.web_search_call.")
            || event_type.starts_with("response.file_search_call.")
            || event_type.starts_with("response.code_interpreter_call.")
            || event_type.starts_with("response.image_generation_call.")
            || event_type.starts_with("response.mcp_call.")
            || event_type.starts_with("response.mcp_call_arguments.")
            || event_type.starts_with("response.mcp_list_tools.")
            || event_type.starts_with("response.video_read_call.")
            || event_type.starts_with("response.tool_search_call.")
            || (event_type.starts_with("response.")
                && (event_type.contains("_call.") || event_type.starts_with("response.mcp_")))
            || matches!(
                event_type,
                "response.output_text.delta" | "response.output_text.done"
            ) && event
                .get("delta")
                .or_else(|| event.get("text"))
                .and_then(Value::as_str)
                .is_some_and(|text| !text.is_empty())
            || matches!(
                event_type,
                "response.output_item.added" | "response.output_item.done"
            ) && event
                .get("item")
                .and_then(|item| item.get("type"))
                .and_then(Value::as_str)
                != Some("reasoning")
            || event
                .get("response")
                .and_then(|response| response.get("output"))
                .is_some_and(|output| {
                    !output.is_null()
                        && !output.as_array().is_some_and(|items| {
                            items.iter().all(|item| {
                                item.get("type").and_then(Value::as_str) == Some("reasoning")
                            })
                        })
                })
        {
            *replay_unsafe = true;
        }

        match event_type {
            "response.output_text.delta" => {
                let content_delta = read_stream_text_delta(event.get("delta"));
                if !content_delta.is_empty() {
                    content_chunks.push(content_delta.clone());
                    content_delta_out.push_str(&content_delta);
                }
            }
            // Full reasoning text delta. This is the primary thinking stream
            // for reasoning models: it arrives BEFORE any
            // `response.output_text.delta` (reasoning happens first), so it
            // must be pushed to the frontend in real time — otherwise the
            // thinking block only appears after the entire response has
            // finished rendering.
            "response.reasoning_text.delta" => {
                let index = event
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                // The summary is a re-statement of the full text. If a summary
                // was already counted for this index, counting the full text
                // too would duplicate the thinking block regardless of the
                // order in which the two arrive.
                if reasoning_stream_mode.insert(index, ReasoningStreamMode::FullText)
                    != Some(ReasoningStreamMode::Summary)
                {
                    let thinking_delta = read_stream_text_delta(event.get("delta"));
                    if !thinking_delta.is_empty() {
                        thinking_chunks.push(thinking_delta.clone());
                        thinking_delta_out.push_str(&thinking_delta);
                    }
                }
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_summary.delta" => {
                let index = event
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                // Mutual exclusion with the full-text stream (and, for the two
                // summary event names, with each other): only the first
                // representation wins for a given output index.
                if reasoning_stream_mode.insert(index, ReasoningStreamMode::Summary)
                    != Some(ReasoningStreamMode::FullText)
                {
                    let thinking_delta = match event_type {
                        "response.reasoning_summary_text.delta" => {
                            read_stream_text_delta(event.get("delta"))
                        }
                        _ => {
                            let mut delta_chunks = Vec::new();
                            if let Some(delta) = event.get("delta") {
                                collect_text_values(delta, &mut delta_chunks);
                            }
                            delta_chunks.join("")
                        }
                    };
                    if !thinking_delta.is_empty() {
                        thinking_chunks.push(thinking_delta.clone());
                        thinking_delta_out.push_str(&thinking_delta);
                    }
                }
            }
            // Tool-call argument deltas. The Responses API streams function
            // arguments as they are generated.
            //
            // Accumulate argument fragments per output item index as pending
            // state. The collector uses this map only to block usable partial;
            // it is never promoted unless `output_item.done` finalizes it.
            "response.function_call_arguments.delta" => {
                let args_delta = read_stream_text_delta(event.get("delta"));
                if !args_delta.is_empty() {
                    // 累积工具参数增量用于实时 token 计数（仅计数，不进入
                    // 消息正文；与 chat/anthropic/gemini provider 的
                    // tool_args_delta 行为一致）。
                    tool_args_delta_out.push_str(&args_delta);
                    if let Some(index) = event
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .or_else(|| event.get("index").and_then(Value::as_u64))
                    {
                        streaming_tool_items
                            .entry(index)
                            .and_modify(|(_, args)| args.push_str(&args_delta))
                            .or_insert_with(|| (Value::Null, args_delta));
                    }
                }
            }
            // Track newly added client tool_call output items in the pending map.
            // Only `response.output_item.done` moves a client tool into `tool_calls`.
            // Server-side native tools (`web_search_call`, `code_interpreter_call`,
            // `mcp_call`, etc.) are tracked strictly in `native_tool_tracker`.
            "response.output_item.added" => {
                let output_index = event
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .or_else(|| event.get("index").and_then(Value::as_u64));
                if let Some(item) = event.get("item") {
                    let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();

                    // Capture reasoning items (with encrypted_content) as
                    // early as possible.
                    if item_type == "reasoning" {
                        reasoning_items.push(item.clone());
                    }

                    if matches!(
                        item_type,
                        "function_call" | "tool_call" | "custom_tool_call" | "apply_patch_call"
                    ) {
                        if let Some(index) = output_index {
                            streaming_tool_items
                                .entry(index)
                                .and_modify(|(stored, _)| *stored = item.clone())
                                .or_insert_with(|| (item.clone(), String::new()));
                        }
                    } else if let Some(activity) = parse_responses_native_tool_item(
                        item,
                        output_index,
                        NativeToolStatus::InProgress,
                    ) {
                        native_tool_tracker.upsert_activity(activity);
                        native_tool_updated = true;
                    }
                }
            }
            "response.output_item.done" => {
                let output_index = event
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .or_else(|| event.get("index").and_then(Value::as_u64));
                // Capture reasoning items (with encrypted_content) for
                // round-tripping when store:false.
                if let Some(item) = event.get("item") {
                    let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();
                    if item_type == "reasoning" {
                        // Replace any prior entry from `added` with the
                        // finalised `done` version, or push if not already
                        // tracked.
                        if let Some(pos) = reasoning_items.iter().position(|existing| {
                            existing.get("id").and_then(Value::as_str)
                                == item.get("id").and_then(Value::as_str)
                        }) {
                            reasoning_items[pos] = item.clone();
                        } else {
                            reasoning_items.push(item.clone());
                        }
                    } else if item_type == "message" {
                        if collect_citations_from_item(item, native_tool_tracker) {
                            native_tool_updated = true;
                        }
                    } else if let Some(activity) = parse_responses_native_tool_item(
                        item,
                        output_index,
                        NativeToolStatus::Completed,
                    ) {
                        native_tool_tracker.upsert_activity(activity);
                        native_tool_updated = true;
                    }
                }
                collect_tool_calls(event.get("item"), tool_calls);
                // Remove from the streaming map once finalized.
                if let Some(index) = output_index {
                    streaming_tool_items.remove(&index);
                }
            }
            "response.output_text.annotation.added" => {
                if let Some(annotation) = event.get("annotation") {
                    if let Some(citation) = parse_responses_citation(annotation) {
                        if native_tool_tracker.add_citation(citation) {
                            native_tool_updated = true;
                        }
                    }
                }
            }
            "response.code_interpreter_call.code.delta" => {
                let delta = read_stream_text_delta(event.get("delta"));
                if !delta.is_empty() {
                    let output_index = event
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .or_else(|| event.get("index").and_then(Value::as_u64))
                        .unwrap_or(0);
                    let id = NativeToolTracker::responses_item_id(
                        event.get("item_id").and_then(Value::as_str),
                        output_index,
                    );
                    if let Some(existing) = native_tool_tracker.get_activity_mut(&id) {
                        let code = existing.code.get_or_insert_with(String::new);
                        code.push_str(&delta);
                    } else {
                        let mut activity = empty_native_activity(
                            id,
                            NativeToolKind::CodeInterpreter,
                            "code_interpreter_call",
                            NativeToolStatus::InProgress,
                            Some(output_index),
                        );
                        activity.code = Some(delta);
                        native_tool_tracker.upsert_activity(activity);
                    }
                    native_tool_updated = true;
                }
            }
            "response.code_interpreter_call.code.done" => {
                let output_index = event
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .or_else(|| event.get("index").and_then(Value::as_u64))
                    .unwrap_or(0);
                let id = NativeToolTracker::responses_item_id(
                    event.get("item_id").and_then(Value::as_str),
                    output_index,
                );
                let code_str = event
                    .get("code")
                    .and_then(Value::as_str)
                    .map(ToString::to_string);
                if let Some(existing) = native_tool_tracker.get_activity_mut(&id) {
                    if code_str.is_some() {
                        existing.code = code_str;
                        native_tool_updated = true;
                    }
                } else if let Some(code) = code_str {
                    let mut activity = empty_native_activity(
                        id,
                        NativeToolKind::CodeInterpreter,
                        "code_interpreter_call",
                        NativeToolStatus::InProgress,
                        Some(output_index),
                    );
                    activity.code = Some(code);
                    native_tool_tracker.upsert_activity(activity);
                    native_tool_updated = true;
                }
            }
            "response.image_generation_call.partial_image" => {
                let b64 = event
                    .get("partial_image_b64")
                    .or_else(|| event.get("partial_image"))
                    .or_else(|| event.get("b64_json"))
                    .or_else(|| event.get("result"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                if let Some(raw_image) = b64 {
                    let output_index = event
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .or_else(|| event.get("index").and_then(Value::as_u64))
                        .unwrap_or(0);
                    let id = NativeToolTracker::responses_item_id(
                        event.get("item_id").and_then(Value::as_str),
                        output_index,
                    );
                    let outputs = vec![NativeToolOutputItem {
                        item_type: NativeToolOutputType::Image,
                        text: None,
                        url: None,
                        mime_type: None,
                        file_id: None,
                        filename: None,
                        data_url: Some(normalize_image_data_url(raw_image)),
                        path: None,
                    }];
                    if let Some(existing) = native_tool_tracker.get_activity_mut(&id) {
                        existing.outputs = Some(outputs);
                    } else {
                        let mut activity = empty_native_activity(
                            id,
                            NativeToolKind::ImageGeneration,
                            "image_generation_call",
                            NativeToolStatus::InProgress,
                            Some(output_index),
                        );
                        activity.outputs = Some(outputs);
                        native_tool_tracker.upsert_activity(activity);
                    }
                    native_tool_updated = true;
                }
            }
            "response.mcp_call.arguments.delta" | "response.mcp_call_arguments.delta" => {
                let delta = read_stream_text_delta(event.get("delta"));
                if !delta.is_empty() {
                    let output_index = event
                        .get("output_index")
                        .and_then(Value::as_u64)
                        .or_else(|| event.get("index").and_then(Value::as_u64))
                        .unwrap_or(0);
                    let id = NativeToolTracker::responses_item_id(
                        event.get("item_id").and_then(Value::as_str),
                        output_index,
                    );
                    if let Some(existing) = native_tool_tracker.get_activity_mut(&id) {
                        let args = existing.arguments_json.get_or_insert_with(String::new);
                        args.push_str(&delta);
                    } else {
                        let mut activity = empty_native_activity(
                            id,
                            NativeToolKind::McpCall,
                            "mcp_call",
                            NativeToolStatus::InProgress,
                            Some(output_index),
                        );
                        activity.arguments_json = Some(delta);
                        native_tool_tracker.upsert_activity(activity);
                    }
                    native_tool_updated = true;
                }
            }
            "response.mcp_call.arguments.done" | "response.mcp_call_arguments.done" => {
                let output_index = event
                    .get("output_index")
                    .and_then(Value::as_u64)
                    .or_else(|| event.get("index").and_then(Value::as_u64))
                    .unwrap_or(0);
                let id = NativeToolTracker::responses_item_id(
                    event.get("item_id").and_then(Value::as_str),
                    output_index,
                );
                let args = read_string_or_json(event.get("arguments"));
                if let Some(existing) = native_tool_tracker.get_activity_mut(&id) {
                    if args.is_some() {
                        existing.arguments_json = args;
                        native_tool_updated = true;
                    }
                } else if let Some(args) = args {
                    let mut activity = empty_native_activity(
                        id,
                        NativeToolKind::McpCall,
                        "mcp_call",
                        NativeToolStatus::InProgress,
                        Some(output_index),
                    );
                    activity.arguments_json = Some(args);
                    native_tool_tracker.upsert_activity(activity);
                    native_tool_updated = true;
                }
            }
            "response.web_search_call.in_progress"
            | "response.web_search_call.searching"
            | "response.web_search_call.completed"
            | "response.file_search_call.in_progress"
            | "response.file_search_call.searching"
            | "response.file_search_call.completed"
            | "response.code_interpreter_call.in_progress"
            | "response.code_interpreter_call.interpreting"
            | "response.code_interpreter_call.completed"
            | "response.image_generation_call.in_progress"
            | "response.image_generation_call.generating"
            | "response.image_generation_call.completed"
            | "response.video_read_call.in_progress"
            | "response.video_read_call.reading"
            | "response.video_read_call.completed"
            | "response.tool_search_call.in_progress"
            | "response.tool_search_call.searching"
            | "response.tool_search_call.completed"
            | "response.mcp_call.in_progress"
            | "response.mcp_call.completed"
            | "response.mcp_call.failed"
            | "response.mcp_list_tools.in_progress"
            | "response.mcp_list_tools.completed"
            | "response.mcp_list_tools.failed" => {
                if handle_native_tool_status_event(event_type, &event, native_tool_tracker) {
                    native_tool_updated = true;
                }
            }
            "response.completed" | "response.incomplete" | "response.failed" => {
                *stream_completed_normally = true;
                *response_status = match event_type {
                    "response.incomplete" => "incomplete",
                    "response.failed" => "failed",
                    _ => "completed",
                }
                .to_string();
                if let Some(response) = event.get("response") {
                    *response_model = read_response_string(response, "model")
                        .unwrap_or_else(|| response_model.clone());
                    if let Some(status) =
                        read_response_string(response, "status").filter(|status| {
                            matches!(status.as_str(), "completed" | "incomplete" | "failed")
                        })
                    {
                        // The explicit failure event wins over an inconsistent snapshot.
                        if event_type != "response.failed" { *response_status = status; }
                    }
                    // Classify the complete envelope so response.error and a
                    // sibling event.error can both veto unsafe transport replay.
                    if *response_status == "failed" {
                        *failure_reason = extract_response_failure_reason(&event)
                            .or_else(|| Some(ResponsesFailure::from_event(&event)));
                    }
                    *token_usage = extract_token_usage(response);
                    if *response_status != "failed" {
                        let fallback_status = if *response_status == "completed" {
                            NativeToolStatus::Completed
                        } else {
                            NativeToolStatus::Incomplete
                        };
                        if let Some(output_items) = response.get("output").and_then(Value::as_array) {
                            for (idx, item) in output_items.iter().enumerate() {
                                if let Some(activity) = parse_responses_native_tool_item(
                                    item,
                                    Some(idx as u64),
                                    fallback_status,
                                ) {
                                    native_tool_tracker.upsert_activity(activity);
                                    native_tool_updated = true;
                                }
                                if collect_citations_from_item(item, native_tool_tracker) {
                                    native_tool_updated = true;
                                }
                            }
                        }
                    }
                    if *response_status == "failed" {
                        // Keep only actual display output, never an error envelope.
                        if content_chunks.is_empty() {
                            let content = extract_output_text(response);
                            if !content.is_empty() { content_chunks.push(content); }
                        }
                        if thinking_chunks.is_empty() {
                            let thinking = extract_response_thinking(response);
                            if !thinking.is_empty() { thinking_chunks.push(thinking); }
                        }
                        *completed_response = None;
                    } else {
                        let mut snapshot = response.clone();
                        if let Some(object) = snapshot.as_object_mut() { object.remove("error"); }
                        *completed_response = Some(snapshot);
                    }
                }
                if *response_status == "failed" && failure_reason.is_none() {
                    *failure_reason = Some(ResponsesFailure::from_event(&event));
                }
                let had_in_progress = native_tool_tracker
                    .activities()
                    .iter()
                    .any(|a| a.status == NativeToolStatus::InProgress);
                native_tool_tracker.settle_in_progress(
                    *response_status == "failed",
                    *response_status == "completed",
                );
                if had_in_progress {
                    native_tool_updated = true;
                }
            }
            "error" => {
                // Surface the error as a completed response with failed
                // status. The stream loop will see stream_completed_normally
                // and stop.
                *stream_completed_normally = true;
                *response_status = String::from("failed");
                let failure = ResponsesFailure::from_event(&event);
                *completed_response = None;
                *failure_reason = Some(failure);
                let had_in_progress = native_tool_tracker
                    .activities()
                    .iter()
                    .any(|a| a.status == NativeToolStatus::InProgress);
                native_tool_tracker.settle_in_progress(true, false);
                if had_in_progress {
                    native_tool_updated = true;
                }
            }
            _ => {}
        }

        if *stream_completed_normally {
            break;
        }
    }

    (content_delta_out, thinking_delta_out, native_tool_updated)
}

// ---------------------------------------------------------------------------
// Token usage extraction
// ---------------------------------------------------------------------------

/// Read a streaming text delta from a Responses API event.
pub(super) fn read_stream_text_delta(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(ToString::to_string)
        .unwrap_or_default()
}

/// Extract token usage from a Responses API `response` JSON object.
pub fn extract_token_usage(response: &Value) -> ChatTokenUsage {
    let usage = response.get("usage").unwrap_or(response);

    ChatTokenUsage {
        input_tokens: read_first_i64(
            usage,
            &[
                &["input_tokens"],
                &["prompt_tokens"],
                &["total_input_tokens"],
            ],
        ),
        output_tokens: read_first_i64(
            usage,
            &[
                &["output_tokens"],
                &["completion_tokens"],
                &["total_output_tokens"],
            ],
        ),
        cache_creation_input_tokens: read_first_i64(
            usage,
            &[
                &["cache_creation_input_tokens"],
                &["prompt_cache_creation_tokens"],
                &["input_tokens_details", "cache_creation_input_tokens"],
                &["input_tokens_details", "cache_creation_tokens"],
                &["prompt_tokens_details", "cache_creation_input_tokens"],
                &["prompt_tokens_details", "cache_creation_tokens"],
            ],
        ),
        cache_read_input_tokens: read_first_i64(
            usage,
            &[
                &["cache_read_input_tokens"],
                &["cache_hit_input_tokens"],
                &["cache_hit_tokens"],
                &["prompt_cache_hit_tokens"],
                &["cached_tokens"],
                &["input_tokens_details", "cache_read_input_tokens"],
                &["input_tokens_details", "cache_hit_tokens"],
                &["input_tokens_details", "cached_tokens"],
                &["prompt_tokens_details", "cache_read_input_tokens"],
                &["prompt_tokens_details", "cache_hit_tokens"],
                &["prompt_tokens_details", "cached_tokens"],
            ],
        ),
    }
}

// ---------------------------------------------------------------------------
// Reasoning text / items
// ---------------------------------------------------------------------------

/// Extract thinking/reasoning text from a completed Responses API response.
pub(super) fn extract_response_thinking(response: &Value) -> String {
    let mut chunks = Vec::new();
    collect_reasoning_text(response.get("output"), &mut chunks);
    chunks.join("\n").trim().to_string()
}

/// Recursively collect reasoning text from a Responses API output tree.
pub(super) fn collect_reasoning_text(value: Option<&Value>, chunks: &mut Vec<String>) {
    let Some(value) = value else {
        return;
    };

    match value {
        Value::Array(items) => {
            for item in items {
                collect_reasoning_text(Some(item), chunks);
            }
        }
        Value::Object(object) => {
            let is_reasoning = object
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|value| value == "reasoning");
            if is_reasoning {
                collect_text_values(value, chunks);
                return;
            }

            collect_reasoning_text(object.get("summary"), chunks);
            collect_reasoning_text(object.get("content"), chunks);
        }
        _ => {}
    }
}

/// Collect text values from a JSON tree, handling strings, arrays, and
/// objects with text-like fields.
pub(super) fn collect_text_values(value: &Value, chunks: &mut Vec<String>) {
    match value {
        Value::String(text) => {
            let text = text.trim();
            if !text.is_empty() {
                chunks.push(text.to_string());
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_text_values(item, chunks);
            }
        }
        Value::Object(object) => {
            for key in ["text", "summary_text", "content", "value"] {
                if let Some(text) = object
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    chunks.push(text.to_string());
                }
            }

            for key in ["summary", "content"] {
                if let Some(child) = object.get(key) {
                    collect_text_values(child, chunks);
                }
            }
        }
        _ => {}
    }
}

/// Read bounded, redacted metadata from the complete failed-event envelope.
/// The caller supplies a generic failure when both error fields are absent/null.
pub(super) fn extract_response_failure_reason(event: &Value) -> Option<ResponsesFailure> {
    let response = event.get("response").unwrap_or(event);
    response
        .get("error")
        .filter(|error| !error.is_null())
        .or_else(|| event.get("error").filter(|error| !error.is_null()))?;
    Some(ResponsesFailure::from_event(event))
}

// ---------------------------------------------------------------------------
// Tool calls
// ---------------------------------------------------------------------------

/// Collect tool calls from a Responses API JSON tree.
///
/// Detects items whose `type` is one of the known tool-call variants, or
/// objects that have a `call_id` plus `name`/`arguments` shape.
pub(super) fn collect_tool_calls(value: Option<&Value>, calls: &mut Vec<Value>) {
    let Some(value) = value else {
        return;
    };

    match value {
        Value::Array(items) => {
            for item in items {
                collect_tool_calls(Some(item), calls);
            }
        }
        Value::Object(object) => {
            let item_type = object.get("type").and_then(Value::as_str);
            if item_type == Some("apply_patch_call") {
                let call_id = object
                    .get("call_id")
                    .or_else(|| object.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let operation = object
                    .get("operation")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let file_path = operation
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let args = json!({
                    "filePath": file_path,
                    "operation": operation,
                });
                calls.push(json!({
                    "type": "apply_patch_call",
                    "id": object.get("id").cloned().unwrap_or_else(|| json!(call_id)),
                    "call_id": call_id,
                    "name": "filesystem-apply_patch",
                    "arguments": args.to_string(),
                    "operation": operation,
                }));
                return;
            }
            let is_tool_call = item_type.is_some_and(|value| {
                matches!(value, "function_call" | "tool_call" | "custom_tool_call")
            });
            let has_call_shape = item_type.is_none_or(|value| {
                matches!(value, "function_call" | "tool_call" | "custom_tool_call")
            }) && object.contains_key("call_id")
                && (object.contains_key("name") || object.contains_key("arguments"));

            if is_tool_call || has_call_shape {
                calls.push(value.clone());
                return;
            }

            collect_tool_calls(object.get("content"), calls);
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Reasoning items
// ---------------------------------------------------------------------------

/// Collect reasoning output items from a Responses API output tree.
///
/// Unlike `collect_reasoning_text` (which extracts text only), this function
/// clones the entire reasoning item so it can be round-tripped verbatim on
/// the next request when `store: false`. Recursively traverses arrays and
/// nested objects (e.g. `content`, `summary`) to find all items with
/// `type == "reasoning"`.
pub(super) fn collect_reasoning_items(value: Option<&Value>, items: &mut Vec<Value>) {
    let Some(value) = value else {
        return;
    };

    match value {
        Value::Array(elements) => {
            for element in elements {
                collect_reasoning_items(Some(element), items);
            }
        }
        Value::Object(object) => {
            let is_reasoning = object
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|value| value == "reasoning");
            if is_reasoning {
                items.push(value.clone());
                return;
            }

            collect_reasoning_items(object.get("content"), items);
            collect_reasoning_items(object.get("summary"), items);
            collect_reasoning_items(object.get("output"), items);
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Output text
// ---------------------------------------------------------------------------

/// Read a string field from a Responses API response object.
pub(super) fn read_response_string(response: &Value, key: &str) -> Option<String> {
    response
        .get(key)
        .and_then(Value::as_str)
        .map(ToString::to_string)
}

/// Extract output text from a completed Responses API response.
pub(super) fn extract_output_text(response: &Value) -> String {
    if let Some(output_text) = response
        .get("output_text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return output_text.to_string();
    }

    let mut chunks = Vec::new();
    collect_output_text(response.get("output"), &mut chunks);

    chunks.join("\n").trim().to_string()
}

/// Recursively collect output text from a Responses API output tree.
pub(super) fn collect_output_text(value: Option<&Value>, chunks: &mut Vec<String>) {
    let Some(value) = value else {
        return;
    };

    match value {
        Value::Array(items) => {
            for item in items {
                collect_output_text(Some(item), chunks);
            }
        }
        Value::Object(object) => {
            for key in ["text", "output_text", "value"] {
                if let Some(text) = object
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                {
                    chunks.push(text.to_string());
                    return;
                }
            }

            collect_output_text(object.get("content"), chunks);
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Native tool activities & citations
// ---------------------------------------------------------------------------

fn empty_native_activity(
    id: String,
    kind: NativeToolKind,
    raw_type: &str,
    status: NativeToolStatus,
    output_index: Option<u64>,
) -> NativeToolActivity {
    NativeToolActivity {
        id,
        kind,
        raw_type: raw_type.to_string(),
        provider: NativeToolProvider::Responses,
        status,
        output_index,
        action: None,
        query: None,
        queries: None,
        target_url: None,
        pattern: None,
        sources: None,
        code: None,
        container_id: None,
        outputs: None,
        server_label: None,
        tool_name: None,
        arguments_json: None,
        tools: None,
        error: None,
        prompt: None,
        raw_item: None,
    }
}

fn read_non_empty_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn read_string_or_json(value: Option<&Value>) -> Option<String> {
    let value = value?;
    match value {
        Value::Null => None,
        Value::String(text) => {
            if text.is_empty() {
                None
            } else {
                Some(text.clone())
            }
        }
        other => serde_json::to_string(other).ok(),
    }
}

fn extract_error_text(value: Option<&Value>) -> Option<String> {
    let value = value?;
    if value.is_null() {
        return None;
    }
    if let Some(text) = value.as_str() {
        let trimmed = text.trim();
        return (!trimmed.is_empty()).then(|| trimmed.to_string());
    }
    if let Some(obj) = value.as_object() {
        if let Some(msg) = read_non_empty_str(obj.get("message")) {
            return Some(msg);
        }
        if let Some(code) = read_non_empty_str(obj.get("code")) {
            return Some(code);
        }
        return serde_json::to_string(obj).ok();
    }
    serde_json::to_string(value).ok()
}

fn parse_status_value(
    item: &Value,
    default_status: NativeToolStatus,
    has_error: bool,
) -> NativeToolStatus {
    if has_error {
        return NativeToolStatus::Failed;
    }
    match item
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
    {
        "completed" => NativeToolStatus::Completed,
        "failed" => NativeToolStatus::Failed,
        "incomplete" => NativeToolStatus::Incomplete,
        "in_progress" | "searching" | "generating" | "interpreting" | "reading" => {
            NativeToolStatus::InProgress
        }
        _ => default_status,
    }
}

fn parse_string_array(value: Option<&Value>) -> Option<Vec<String>> {
    let arr = value?.as_array()?;
    let items: Vec<String> = arr
        .iter()
        .filter_map(|v| read_non_empty_str(Some(v)))
        .collect();
    (!items.is_empty()).then_some(items)
}

fn handle_native_tool_status_event(
    event_type: &str,
    event: &Value,
    tracker: &mut NativeToolTracker,
) -> bool {
    let Some(rest) = event_type.strip_prefix("response.") else {
        return false;
    };
    let Some((raw_type, phase)) = rest.split_once('.') else {
        return false;
    };
    let kind = match raw_type {
        "web_search_call" => NativeToolKind::WebSearch,
        "file_search_call" => NativeToolKind::FileSearch,
        "code_interpreter_call" => NativeToolKind::CodeInterpreter,
        "image_generation_call" => NativeToolKind::ImageGeneration,
        "video_read_call" => NativeToolKind::VideoRead,
        "tool_search_call" | "tool_search_output" => NativeToolKind::ToolSearch,
        "mcp_call" => NativeToolKind::McpCall,
        "mcp_list_tools" => NativeToolKind::McpListTools,
        _ => return false,
    };
    let status = match phase {
        "completed" => NativeToolStatus::Completed,
        "failed" => NativeToolStatus::Failed,
        _ => NativeToolStatus::InProgress,
    };
    let output_index = event
        .get("output_index")
        .and_then(Value::as_u64)
        .or_else(|| event.get("index").and_then(Value::as_u64))
        .unwrap_or(0);
    let raw_id = if matches!(raw_type, "tool_search_call" | "tool_search_output") {
        event
            .get("call_id")
            .and_then(Value::as_str)
            .or_else(|| event.get("item_id").and_then(Value::as_str))
    } else {
        event.get("item_id").and_then(Value::as_str)
    };
    let id = NativeToolTracker::responses_item_id(raw_id, output_index);
    let error = extract_error_text(event.get("error"));

    if let Some(existing) = tracker.get_activity_mut(&id) {
        existing.status = if error.is_some() {
            NativeToolStatus::Failed
        } else {
            status
        };
        if error.is_some() {
            existing.error = error;
        }
    } else {
        let mut activity = empty_native_activity(
            id,
            kind,
            raw_type,
            if error.is_some() {
                NativeToolStatus::Failed
            } else {
                status
            },
            Some(output_index),
        );
        activity.error = error;
        tracker.upsert_activity(activity);
    }
    true
}

pub(super) fn parse_responses_native_tool_item(
    item: &Value,
    output_index: Option<u64>,
    default_status: NativeToolStatus,
) -> Option<NativeToolActivity> {
    let item_type = item.get("type").and_then(Value::as_str)?.trim();
    if item_type.is_empty()
        || matches!(
            item_type,
            "reasoning"
                | "message"
                | "function_call"
                | "tool_call"
                | "custom_tool_call"
                | "apply_patch_call"
        )
    {
        return None;
    }

    let raw_id = if matches!(item_type, "tool_search_call" | "tool_search_output") {
        item.get("call_id")
            .and_then(Value::as_str)
            .or_else(|| item.get("id").and_then(Value::as_str))
    } else {
        item.get("id").and_then(Value::as_str)
    };
    let id = NativeToolTracker::responses_item_id(raw_id, output_index.unwrap_or(0));
    let error = extract_error_text(item.get("error"));
    let status = parse_status_value(item, default_status, error.is_some());

    match item_type {
        "web_search_call" => {
            let action_obj = item.get("action").unwrap_or(&Value::Null);
            let action = read_non_empty_str(action_obj.get("type"))
                .or_else(|| read_non_empty_str(item.get("action_type")));
            let mut query = read_non_empty_str(action_obj.get("query"))
                .or_else(|| read_non_empty_str(item.get("query")));
            let queries = parse_string_array(action_obj.get("queries"))
                .or_else(|| parse_string_array(item.get("queries")));
            if query.is_none() {
                query = queries.as_ref().and_then(|q| q.first().cloned());
            }
            let target_url = read_non_empty_str(action_obj.get("url"))
                .or_else(|| read_non_empty_str(item.get("url")));
            let pattern = read_non_empty_str(action_obj.get("pattern"))
                .or_else(|| read_non_empty_str(item.get("pattern")));
            let sources = action_obj
                .get("sources")
                .or_else(|| item.get("sources"))
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|s| {
                            let url = read_non_empty_str(s.get("url"))?;
                            Some(NativeToolSource {
                                title: read_non_empty_str(s.get("title")),
                                domain: None,
                                snippet: read_non_empty_str(
                                    s.get("snippet").or_else(|| s.get("text")),
                                ),
                                url,
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .filter(|s| !s.is_empty());

            let mut activity =
                empty_native_activity(id, NativeToolKind::WebSearch, item_type, status, output_index);
            activity.action = action;
            activity.query = query;
            activity.queries = queries;
            activity.target_url = target_url;
            activity.pattern = pattern;
            activity.sources = sources;
            activity.error = error;
            Some(activity)
        }
        "code_interpreter_call" => {
            let outputs = item
                .get("outputs")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|o| {
                            let o_type = o.get("type").and_then(Value::as_str).unwrap_or("logs");
                            match o_type {
                                "logs" => {
                                    let text = o
                                        .get("logs")
                                        .or_else(|| o.get("text"))
                                        .and_then(Value::as_str)
                                        .map(ToString::to_string)?;
                                    Some(NativeToolOutputItem {
                                        item_type: NativeToolOutputType::Logs,
                                        text: Some(text),
                                        url: None,
                                        mime_type: None,
                                        file_id: None,
                                        filename: None,
                                        data_url: None,
                                        path: None,
                                    })
                                }
                                "image" => {
                                    let url = read_non_empty_str(
                                        o.get("url").or_else(|| o.get("image_url")),
                                    );
                                    let data_url = read_non_empty_str(
                                        o.get("data_url")
                                            .or_else(|| o.get("b64_json"))
                                            .or_else(|| o.get("data")),
                                    )
                                    .map(|raw| normalize_image_data_url(&raw))
                                    .or_else(|| url.as_deref().map(normalize_image_data_url));
                                    if url.is_none() && data_url.is_none() {
                                        return None;
                                    }
                                    Some(NativeToolOutputItem {
                                        item_type: NativeToolOutputType::Image,
                                        text: None,
                                        url,
                                        mime_type: read_non_empty_str(o.get("mime_type")),
                                        file_id: read_non_empty_str(o.get("file_id")),
                                        filename: read_non_empty_str(o.get("filename")),
                                        data_url,
                                        path: None,
                                    })
                                }
                                "file" => Some(NativeToolOutputItem {
                                    item_type: NativeToolOutputType::File,
                                    text: read_non_empty_str(o.get("text")),
                                    url: read_non_empty_str(o.get("url")),
                                    mime_type: read_non_empty_str(o.get("mime_type")),
                                    file_id: read_non_empty_str(o.get("file_id")),
                                    filename: read_non_empty_str(o.get("filename")),
                                    data_url: None,
                                    path: None,
                                }),
                                _ => read_non_empty_str(o.get("text")).map(|text| {
                                    NativeToolOutputItem {
                                        item_type: NativeToolOutputType::Text,
                                        text: Some(text),
                                        url: None,
                                        mime_type: None,
                                        file_id: None,
                                        filename: None,
                                        data_url: None,
                                        path: None,
                                    }
                                }),
                            }
                        })
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty());

            let mut activity = empty_native_activity(
                id,
                NativeToolKind::CodeInterpreter,
                item_type,
                status,
                output_index,
            );
            activity.container_id = read_non_empty_str(item.get("container_id"));
            activity.code = item
                .get("code")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            activity.outputs = outputs;
            activity.error = error;
            Some(activity)
        }
        "image_generation_call" => {
            let result = read_non_empty_str(
                item.get("result")
                    .or_else(|| item.get("partial_image_b64"))
                    .or_else(|| item.get("b64_json")),
            );
            let outputs = result.map(|raw| {
                vec![NativeToolOutputItem {
                    item_type: NativeToolOutputType::Image,
                    text: None,
                    url: None,
                    mime_type: None,
                    file_id: None,
                    filename: None,
                    data_url: Some(normalize_image_data_url(&raw)),
                    path: None,
                }]
            });
            let mut activity = empty_native_activity(
                id,
                NativeToolKind::ImageGeneration,
                item_type,
                status,
                output_index,
            );
            activity.prompt =
                read_non_empty_str(item.get("revised_prompt").or_else(|| item.get("prompt")));
            activity.outputs = outputs;
            activity.error = error;
            Some(activity)
        }
        "file_search_call" => {
            let queries = parse_string_array(item.get("queries"));
            let query = queries.as_ref().and_then(|q| q.first().cloned());
            let outputs = item
                .get("results")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(|r| NativeToolOutputItem {
                            item_type: NativeToolOutputType::File,
                            text: read_non_empty_str(r.get("text").or_else(|| r.get("content")))
                                .or_else(|| {
                                    r.get("attributes")
                                        .filter(|v| !v.is_null())
                                        .and_then(|v| serde_json::to_string(v).ok())
                                }),
                            url: None,
                            mime_type: None,
                            file_id: read_non_empty_str(r.get("file_id")),
                            filename: read_non_empty_str(r.get("filename")),
                            data_url: None,
                            path: None,
                        })
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty());

            let mut activity = empty_native_activity(
                id,
                NativeToolKind::FileSearch,
                item_type,
                status,
                output_index,
            );
            activity.query = query;
            activity.queries = queries;
            activity.outputs = outputs;
            activity.error = error;
            Some(activity)
        }
        "video_read_call" => {
            let query = read_non_empty_str(item.get("query").or_else(|| item.get("prompt")));
            let target_url = read_non_empty_str(
                item.get("url")
                    .or_else(|| item.get("target_url"))
                    .or_else(|| item.get("targetUrl"))
                    .or_else(|| item.get("path")),
            );
            let text_output = read_string_or_json(
                item.get("output")
                    .or_else(|| item.get("result"))
                    .or_else(|| item.get("transcript"))
                    .or_else(|| item.get("summary")),
            );
            let outputs = text_output.map(|text| {
                vec![NativeToolOutputItem {
                    item_type: NativeToolOutputType::Text,
                    text: Some(text),
                    url: None,
                    mime_type: None,
                    file_id: None,
                    filename: None,
                    data_url: None,
                    path: None,
                }]
            });

            let mut activity = empty_native_activity(
                id,
                NativeToolKind::VideoRead,
                item_type,
                status,
                output_index,
            );
            activity.query = query;
            activity.target_url = target_url;
            activity.outputs = outputs;
            activity.error = error;
            Some(activity)
        }
        "mcp_call" => {
            let output_text = read_string_or_json(item.get("output"));
            let outputs = output_text.map(|text| {
                vec![NativeToolOutputItem {
                    item_type: NativeToolOutputType::Text,
                    text: Some(text),
                    url: None,
                    mime_type: None,
                    file_id: None,
                    filename: None,
                    data_url: None,
                    path: None,
                }]
            });

            let mut activity =
                empty_native_activity(id, NativeToolKind::McpCall, item_type, status, output_index);
            activity.server_label = read_non_empty_str(item.get("server_label"));
            activity.tool_name = read_non_empty_str(item.get("name"));
            activity.arguments_json = read_string_or_json(item.get("arguments"));
            activity.outputs = outputs;
            activity.error = error;
            Some(activity)
        }
        "mcp_list_tools" => {
            let tools = item
                .get("tools")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| {
                            let name = read_non_empty_str(t.get("name"))?;
                            Some(NativeToolDiscoveredTool {
                                name,
                                description: read_non_empty_str(t.get("description")),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty());

            let mut activity = empty_native_activity(
                id,
                NativeToolKind::McpListTools,
                item_type,
                status,
                output_index,
            );
            activity.server_label = read_non_empty_str(item.get("server_label"));
            activity.tools = tools;
            activity.error = error;
            Some(activity)
        }
        "tool_search_call" | "tool_search_output" => {
            let args_obj = item.get("arguments").unwrap_or(&Value::Null);
            let mut query = read_non_empty_str(args_obj.get("query"))
                .or_else(|| read_non_empty_str(item.get("query")));
            let queries = parse_string_array(args_obj.get("queries"))
                .or_else(|| parse_string_array(item.get("queries")));
            if query.is_none() {
                query = queries.as_ref().and_then(|q| q.first().cloned());
            }
            let tools = item
                .get("tools")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|t| {
                            let name = read_non_empty_str(
                                t.get("name").or_else(|| t.get("server_label")),
                            )?;
                            Some(NativeToolDiscoveredTool {
                                name,
                                description: read_non_empty_str(t.get("description")),
                            })
                        })
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty());

            let mut activity = empty_native_activity(
                id,
                NativeToolKind::ToolSearch,
                item_type,
                status,
                output_index,
            );
            activity.query = query;
            activity.queries = queries;
            activity.tools = tools;
            activity.error = error;
            Some(activity)
        }
        other if other == "mcp_approval_request" || other.ends_with("_call") => {
            let mut activity =
                empty_native_activity(id, NativeToolKind::Unknown, other, status, output_index);
            activity.server_label = read_non_empty_str(item.get("server_label"));
            activity.tool_name = read_non_empty_str(item.get("name"));
            activity.arguments_json = read_string_or_json(item.get("arguments"));
            activity.error = error;
            activity.raw_item = sanitize_raw_item(item);
            Some(activity)
        }
        _ => None,
    }
}

fn collect_citations_from_item(item: &Value, tracker: &mut NativeToolTracker) -> bool {
    let mut added_any = false;
    let Some(content_items) = item.get("content").and_then(Value::as_array) else {
        return false;
    };
    for content in content_items {
        let Some(annotations) = content.get("annotations").and_then(Value::as_array) else {
            continue;
        };
        for annotation in annotations {
            if let Some(citation) = parse_responses_citation(annotation) {
                if tracker.add_citation(citation) {
                    added_any = true;
                }
            }
        }
    }
    added_any
}

fn parse_responses_citation(annotation: &Value) -> Option<NativeToolCitation> {
    let kind = match annotation.get("type").and_then(Value::as_str)? {
        "url_citation" => NativeToolCitationKind::UrlCitation,
        "file_citation" => NativeToolCitationKind::FileCitation,
        "file_path" => NativeToolCitationKind::FilePath,
        "container_file_citation" => NativeToolCitationKind::ContainerFileCitation,
        _ => return None,
    };
    let start_index = annotation
        .get("start_index")
        .or_else(|| annotation.get("index"))
        .and_then(Value::as_u64);
    let end_index = annotation.get("end_index").and_then(Value::as_u64);
    Some(NativeToolCitation {
        id: String::new(),
        kind,
        url: read_non_empty_str(annotation.get("url")),
        title: read_non_empty_str(annotation.get("title")),
        domain: None,
        file_id: read_non_empty_str(annotation.get("file_id")),
        filename: read_non_empty_str(annotation.get("filename")),
        container_id: read_non_empty_str(annotation.get("container_id")),
        start_index,
        end_index,
        quote: read_non_empty_str(annotation.get("quote").or_else(|| annotation.get("cited_text"))),
        text: read_non_empty_str(annotation.get("text")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn collect_tool_calls_strictly_isolates_client_tools_from_mcp_and_native_calls() {
        let output = json!([
            { "type": "web_search_call", "id": "ws_1", "call_id": "ws_1", "name": "web_search" },
            { "type": "mcp_call", "id": "mcp_1", "call_id": "mcp_1", "name": "ask", "arguments": "{}" },
            { "type": "custom_future_call", "id": "fut_1", "call_id": "fut_1", "name": "future", "arguments": "{}" },
            { "type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "fs_read", "arguments": "{}" },
            { "type": "custom_tool_call", "id": "ctc_1", "call_id": "call_2", "name": "apply_patch", "arguments": "{}" },
            { "call_id": "call_3", "name": "legacy_no_type", "arguments": "{}" }
        ]);
        let mut calls = Vec::new();
        collect_tool_calls(Some(&output), &mut calls);
        assert_eq!(calls.len(), 3);
        let names: Vec<&str> = calls
            .iter()
            .filter_map(|c| c.get("name").and_then(Value::as_str))
            .collect();
        assert_eq!(names, vec!["fs_read", "apply_patch", "legacy_no_type"]);
    }

    #[test]
    fn processes_all_native_tools_unknown_fallback_citations_and_replay_unsafe() {
        let events = [
            json!({
                "type": "response.output_item.added",
                "output_index": 0,
                "item": {
                    "type": "web_search_call",
                    "id": "ws_1",
                    "status": "in_progress",
                    "action": { "type": "search", "query": "snow app" }
                }
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 0,
                "item": {
                    "type": "web_search_call",
                    "id": "ws_1",
                    "status": "completed",
                    "action": {
                        "type": "search",
                        "queries": ["snow app", "responses api"],
                        "sources": [{ "url": "https://www.example.com/docs", "title": "Docs", "snippet": "Guide" }]
                    }
                }
            }),
            json!({
                "type": "response.output_item.added",
                "output_index": 1,
                "item": {
                    "type": "code_interpreter_call",
                    "id": "ci_1",
                    "status": "in_progress",
                    "container_id": "cntr_1",
                    "code": "print("
                }
            }),
            json!({
                "type": "response.code_interpreter_call.code.delta",
                "output_index": 1,
                "item_id": "ci_1",
                "delta": "1 + 1)"
            }),
            json!({
                "type": "response.code_interpreter_call.code.done",
                "output_index": 1,
                "item_id": "ci_1",
                "code": "print(1 + 1)"
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 1,
                "item": {
                    "type": "code_interpreter_call",
                    "id": "ci_1",
                    "status": "completed",
                    "container_id": "cntr_1",
                    "code": "print(1 + 1)",
                    "outputs": [
                        { "type": "logs", "logs": "2\n" },
                        { "type": "image", "url": "https://example.com/plot.png" }
                    ]
                }
            }),
            json!({
                "type": "response.image_generation_call.partial_image",
                "output_index": 2,
                "item_id": "ig_1",
                "partial_image_b64": "AQID"
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 2,
                "item": {
                    "type": "image_generation_call",
                    "id": "ig_1",
                    "status": "completed",
                    "result": "BAUG"
                }
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 3,
                "item": {
                    "type": "file_search_call",
                    "id": "fs_1",
                    "status": "completed",
                    "queries": ["auth flow"],
                    "results": [{ "file_id": "file_1", "filename": "auth.md", "text": "OAuth details" }]
                }
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 4,
                "item": {
                    "type": "video_read_call",
                    "id": "vr_1",
                    "status": "completed",
                    "query": "summarize clip",
                    "url": "upload/clip.mp4",
                    "output": "A person explains the architecture."
                }
            }),
            json!({
                "type": "response.output_item.added",
                "output_index": 5,
                "item": {
                    "type": "mcp_call",
                    "id": "mcp_1",
                    "status": "in_progress",
                    "server_label": "deepwiki",
                    "name": "ask_question"
                }
            }),
            json!({
                "type": "response.mcp_call.arguments.delta",
                "output_index": 5,
                "item_id": "mcp_1",
                "delta": "{\"q\":\"hi\"}"
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 5,
                "item": {
                    "type": "mcp_call",
                    "id": "mcp_1",
                    "status": "completed",
                    "server_label": "deepwiki",
                    "name": "ask_question",
                    "arguments": "{\"q\":\"hi\"}",
                    "output": "hello"
                }
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 6,
                "item": {
                    "type": "mcp_list_tools",
                    "id": "mlt_1",
                    "status": "completed",
                    "server_label": "deepwiki",
                    "tools": [{ "name": "ask_question", "description": "Ask wiki" }]
                }
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 7,
                "item": {
                    "type": "future_search_call",
                    "id": "unk_1",
                    "status": "completed",
                    "name": "future_tool",
                    "arguments": "{\"x\":1}",
                    "extra": "metadata"
                }
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 8,
                "item": {
                    "type": "web_search_call",
                    "id": "ws_open",
                    "status": "completed",
                    "action": { "type": "open_page", "url": "https://docs.rs/tokio" }
                }
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 9,
                "item": {
                    "type": "web_search_call",
                    "id": "ws_find",
                    "status": "completed",
                    "action": { "type": "find_in_page", "url": "https://docs.rs/tokio", "pattern": "spawn" }
                }
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 10,
                "item": {
                    "type": "mcp_call",
                    "id": "mcp_err",
                    "server_label": "deepwiki",
                    "name": "broken_tool",
                    "error": { "message": "upstream timeout" }
                }
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 11,
                "item": {
                    "type": "mcp_approval_request",
                    "id": "mcpa_1",
                    "server_label": "github",
                    "name": "create_issue",
                    "arguments": "{\"title\":\"bug\"}"
                }
            }),
            json!({
                "type": "response.output_text.annotation.added",
                "annotation": {
                    "type": "url_citation",
                    "url": "https://www.example.com/docs",
                    "title": "Docs",
                    "start_index": 0,
                    "end_index": 10
                }
            }),
            json!({
                "type": "response.completed",
                "response": {
                    "id": "resp_1",
                    "model": "gpt-5.4",
                    "status": "completed",
                    "output": [
                        {
                            "type": "message",
                            "content": [{
                                "type": "output_text",
                                "text": "Done",
                                "annotations": [
                                    {
                                        "type": "url_citation",
                                        "url": "https://www.example.com/docs",
                                        "title": "Docs",
                                        "start_index": 0,
                                        "end_index": 10
                                    },
                                    {
                                        "type": "file_citation",
                                        "file_id": "file_1",
                                        "filename": "auth.md",
                                        "index": 5
                                    },
                                    {
                                        "type": "file_path",
                                        "file_id": "file_2",
                                        "index": 10
                                    },
                                    {
                                        "type": "container_file_citation",
                                        "container_id": "cntr_1",
                                        "file_id": "cfile_1",
                                        "filename": "plot.png",
                                        "start_index": 11,
                                        "end_index": 20
                                    }
                                ]
                            }]
                        }
                    ]
                }
            }),
        ];

        let mut content_chunks = Vec::new();
        let mut thinking_chunks = Vec::new();
        let mut tool_calls = Vec::new();
        let mut reasoning_items = Vec::new();
        let mut streaming_tool_items = HashMap::new();
        let mut tool_args_delta_out = String::new();
        let mut response_id = String::new();
        let mut response_model = String::new();
        let mut response_status = String::new();
        let mut token_usage = ChatTokenUsage::default();
        let mut completed_response = None;
        let mut stream_completed_normally = false;
        let mut reasoning_stream_mode = HashMap::new();
        let mut failure_reason = None;
        let mut replay_unsafe = false;
        let mut tracker = NativeToolTracker::default();

        for event in events {
            let block = format!("data: {event}\n\n");
            process_responses_sse_event_block(
                &block,
                &mut content_chunks,
                &mut thinking_chunks,
                &mut tool_calls,
                &mut reasoning_items,
                &mut streaming_tool_items,
                &mut tool_args_delta_out,
                &mut response_id,
                &mut response_model,
                &mut response_status,
                &mut token_usage,
                &mut completed_response,
                &mut stream_completed_normally,
                &mut reasoning_stream_mode,
                &mut failure_reason,
                &mut replay_unsafe,
                &mut tracker,
            );
        }

        assert!(replay_unsafe);
        assert!(tool_calls.is_empty(), "native/mcp calls must never enter client tool_calls");
        assert!(streaming_tool_items.is_empty());
        assert_eq!(tracker.activities().len(), 12);
        assert_eq!(tracker.activities()[0].kind, NativeToolKind::WebSearch);
        assert_eq!(tracker.activities()[0].sources.as_ref().unwrap()[0].domain.as_deref(), Some("example.com"));
        assert_eq!(tracker.activities()[1].kind, NativeToolKind::CodeInterpreter);
        assert_eq!(tracker.activities()[1].code.as_deref(), Some("print(1 + 1)"));
        assert_eq!(tracker.activities()[2].kind, NativeToolKind::ImageGeneration);
        assert_eq!(
            tracker.activities()[2].outputs.as_ref().unwrap()[0].data_url.as_deref(),
            Some("data:image/png;base64,BAUG")
        );
        assert_eq!(tracker.activities()[3].kind, NativeToolKind::FileSearch);
        assert_eq!(tracker.activities()[4].kind, NativeToolKind::VideoRead);
        assert_eq!(tracker.activities()[5].kind, NativeToolKind::McpCall);
        assert_eq!(tracker.activities()[6].kind, NativeToolKind::McpListTools);
        assert_eq!(tracker.activities()[7].kind, NativeToolKind::Unknown);
        assert_eq!(tracker.activities()[7].raw_type, "future_search_call");
        assert!(tracker.activities()[7].raw_item.is_some());
        assert_eq!(tracker.activities()[8].action.as_deref(), Some("open_page"));
        assert_eq!(tracker.activities()[8].target_url.as_deref(), Some("https://docs.rs/tokio"));
        assert_eq!(tracker.activities()[9].action.as_deref(), Some("find_in_page"));
        assert_eq!(tracker.activities()[9].pattern.as_deref(), Some("spawn"));
        assert_eq!(tracker.activities()[10].status, NativeToolStatus::Failed);
        assert_eq!(tracker.activities()[10].error.as_deref(), Some("upstream timeout"));
        assert_eq!(tracker.activities()[11].kind, NativeToolKind::Unknown);
        assert_eq!(tracker.activities()[11].raw_type, "mcp_approval_request");

        // Url citation deduplicated across annotation.added and response.completed
        assert_eq!(tracker.citations().len(), 4);
        assert_eq!(tracker.citations()[0].kind, NativeToolCitationKind::UrlCitation);
        assert_eq!(tracker.citations()[1].kind, NativeToolCitationKind::FileCitation);
        assert_eq!(tracker.citations()[2].kind, NativeToolCitationKind::FilePath);
        assert_eq!(tracker.citations()[3].kind, NativeToolCitationKind::ContainerFileCitation);
    }

    #[test]
    fn replay_unsafe_latches_on_native_tool_delta_events() {
        for event_type in [
            "response.web_search_call.searching",
            "response.file_search_call.searching",
            "response.code_interpreter_call.code.delta",
            "response.image_generation_call.partial_image",
            "response.mcp_call.arguments.delta",
            "response.mcp_list_tools.in_progress",
            "response.video_read_call.in_progress",
            "response.future_tool_call.progress",
        ] {
            let mut content_chunks = Vec::new();
            let mut thinking_chunks = Vec::new();
            let mut tool_calls = Vec::new();
            let mut reasoning_items = Vec::new();
            let mut streaming_tool_items = HashMap::new();
            let mut tool_args_delta_out = String::new();
            let mut response_id = String::new();
            let mut response_model = String::new();
            let mut response_status = String::new();
            let mut token_usage = ChatTokenUsage::default();
            let mut completed_response = None;
            let mut stream_completed_normally = false;
            let mut reasoning_stream_mode = HashMap::new();
            let mut failure_reason = None;
            let mut replay_unsafe = false;
            let mut tracker = NativeToolTracker::default();

            let event = json!({ "type": event_type, "output_index": 0, "delta": "x" });
            process_responses_sse_event_block(
                &format!("data: {event}\n\n"),
                &mut content_chunks,
                &mut thinking_chunks,
                &mut tool_calls,
                &mut reasoning_items,
                &mut streaming_tool_items,
                &mut tool_args_delta_out,
                &mut response_id,
                &mut response_model,
                &mut response_status,
                &mut token_usage,
                &mut completed_response,
                &mut stream_completed_normally,
                &mut reasoning_stream_mode,
                &mut failure_reason,
                &mut replay_unsafe,
                &mut tracker,
            );
            assert!(replay_unsafe, "expected replay_unsafe for {event_type}");
        }
    }

    #[test]
    fn parses_tool_search_and_normalizes_apply_patch_call() {
        let mut tracker = NativeToolTracker::default();
        let search_done = json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {
                "type": "tool_search_output",
                "id": "ts_1",
                "status": "completed",
                "arguments": { "query": "calendar events" },
                "tools": [
                    { "type": "function", "name": "gcal_list_events", "description": "List events" }
                ]
            }
        });
        let mut content: Vec<String> = Vec::new();
        let mut thinking: Vec<String> = Vec::new();
        let mut calls = Vec::new();
        let mut reasoning = Vec::new();
        let mut streaming_items = HashMap::new();
        let mut args_delta = String::new();
        let mut rid = String::new();
        let mut rmodel = String::new();
        let mut rstatus = String::new();
        let mut usage = ChatTokenUsage::default();
        let mut completed = None;
        let mut completed_norm = false;
        let mut rmode = HashMap::new();
        let mut failure = None;
        let mut replay_unsafe = false;

        process_responses_sse_event_block(
            &format!("data: {search_done}\n\n"),
            &mut content,
            &mut thinking,
            &mut calls,
            &mut reasoning,
            &mut streaming_items,
            &mut args_delta,
            &mut rid,
            &mut rmodel,
            &mut rstatus,
            &mut usage,
            &mut completed,
            &mut completed_norm,
            &mut rmode,
            &mut failure,
            &mut replay_unsafe,
            &mut tracker,
        );
        assert_eq!(tracker.activities().len(), 1);
        assert_eq!(tracker.activities()[0].kind, NativeToolKind::ToolSearch);
        assert_eq!(tracker.activities()[0].query.as_deref(), Some("calendar events"));
        assert_eq!(
            tracker.activities()[0].tools.as_ref().unwrap()[0].name,
            "gcal_list_events"
        );

        let patch_output = json!([
            {
                "type": "apply_patch_call",
                "id": "apc_1",
                "call_id": "call_patch_1",
                "operation": {
                    "type": "update_file",
                    "path": "src/main.rs",
                    "diff": "@@\n-old\n+new"
                }
            }
        ]);
        let mut patch_calls = Vec::new();
        collect_tool_calls(Some(&patch_output), &mut patch_calls);
        assert_eq!(patch_calls.len(), 1);
        assert_eq!(patch_calls[0]["type"], "apply_patch_call");
        assert_eq!(patch_calls[0]["name"], "filesystem-apply_patch");
        assert_eq!(patch_calls[0]["call_id"], "call_patch_1");
        assert_eq!(patch_calls[0]["operation"]["path"], "src/main.rs");
        assert!(parse_responses_native_tool_item(&patch_output[0], Some(0), NativeToolStatus::Completed).is_none());
    }

    #[test]
    fn merges_tool_search_call_and_output_by_call_id() {
        let mut tracker = NativeToolTracker::default();
        let call_item = json!({
            "type": "tool_search_call",
            "id": "tsc_1",
            "call_id": "call_ts_shared",
            "status": "completed",
            "arguments": { "query": "database SQL" }
        });
        let output_item = json!({
            "type": "tool_search_output",
            "id": "tso_1",
            "call_id": "call_ts_shared",
            "status": "completed",
            "tools": [
                { "type": "function", "name": "dbx_query", "description": "Run SQL" }
            ]
        });

        let a1 = parse_responses_native_tool_item(&call_item, Some(0), NativeToolStatus::Completed)
            .unwrap();
        tracker.upsert_activity(a1);
        let a2 = parse_responses_native_tool_item(&output_item, Some(1), NativeToolStatus::Completed)
            .unwrap();
        tracker.upsert_activity(a2);

        assert_eq!(tracker.activities().len(), 1);
        assert_eq!(tracker.activities()[0].kind, NativeToolKind::ToolSearch);
        assert_eq!(tracker.activities()[0].query.as_deref(), Some("database SQL"));
        assert_eq!(
            tracker.activities()[0].tools.as_ref().unwrap()[0].name,
            "dbx_query"
        );
    }
}
