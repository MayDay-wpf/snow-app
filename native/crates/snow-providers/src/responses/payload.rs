//! Responses API payload construction and endpoint/client resolution.

use std::collections::HashMap;
use std::path::Path;

use napi::bindgen_prelude::*;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT_ENCODING, AUTHORIZATION, CONTENT_TYPE};
use serde_json::{json, Value};

use crate::api::common::inject_custom_headers;
use crate::api::config::{
    effective_max_tokens, normalize_base_url, resolve_advanced_model, resolve_sdk_api_base_url,
};
use crate::api::conversation::images::{guard_inline_images, guard_tool_result_images};
use crate::api::conversation::parse_chat_message_content;
use crate::api::responses::ResponsesApiRequest;
use crate::storage::services::chat_conversations::ChatContextMessage;
use crate::storage::ApiConfigRecord;

/// Resolve the full HTTP endpoint URL for a Responses API request.
///
/// Mirrors `resolve_chat_completions_endpoint` in the Chat module: when the
/// configured base URL is an explicit endpoint (`base_url_mode == "endpoint"`),
/// it is used verbatim; otherwise the SDK base URL is combined with the
/// `/responses` suffix.
pub(super) fn resolve_responses_endpoint(api_config: &ApiConfigRecord) -> String {
    let normalized_base_url = normalize_base_url(&api_config.base_url);
    if normalized_base_url.is_empty() {
        return normalized_base_url;
    }

    if api_config.base_url_mode == "endpoint" {
        normalized_base_url
    } else {
        format!(
            "{}/responses",
            resolve_sdk_api_base_url(&normalized_base_url, &api_config.base_url_mode)
        )
    }
}

pub(super) fn build_responses_payload(
    messages: &[ChatContextMessage],
    database_path: &Path,
    request: &ResponsesApiRequest,
    api_config: &ApiConfigRecord,
    tools: Option<Value>,
    user_system_prompts: &[String],
    host_system_prompts: &[String],
    cache_key: &str,
) -> Result<Value> {
    let model = resolve_advanced_model(request.model.as_deref(), &api_config.advanced_model)?;

    let skip_image_parsing = request.skips_inline_image_parsing();
    let mut builtin_system_parts = Vec::new();
    let mut input = Vec::new();

    for message in messages {
        let content = message.content.trim();
        let role = message.role.trim();

        // --- Tool result messages: emit as function_call_output items ---
        if role == "tool" {
            // tool 消息的正文在 tool_results_json（content 列只是摘要）：
            // 两者皆空才跳过。仅判 content 会把图片-only 的工具结果整条
            // 丢弃，断裂 tool 配对并触发上游 "missing tool_call_id" 400。
            if content.is_empty()
                && message
                    .tool_results_json
                    .as_deref()
                    .map(|raw| raw.is_empty() || raw == "{}")
                    .unwrap_or(true)
            {
                continue;
            }
            let mut results = match message.tool_results_json {
                Some(ref raw) => {
                    crate::api::conversation::tool_messages::parse_tool_results_with_images(
                        raw,
                        database_path,
                        skip_image_parsing,
                    )
                }
                None => Vec::new(),
            };
            // 模型不支持视觉、或单图内联 payload 超限时降级为文本引用。
            guard_tool_result_images(&mut results, api_config.supports_vision);
            for tool_result in &results {
                let text = if tool_result.text.is_empty() && !tool_result.images.is_empty() {
                    "[image attached]".to_string()
                } else {
                    tool_result.text.clone()
                };
                if tool_result.call_id.is_empty() {
                    // No paired call: emit text and images as a single user
                    // message with multimodal content blocks.
                    let mut content_blocks = Vec::new();
                    if !text.is_empty() {
                        content_blocks.push(json!({"type": "input_text", "text": text}));
                    }
                    content_blocks.extend(tool_result.images.iter().map(|image| {
                        json!({
                            "type": "input_image",
                            "image_url": image.data_url,
                        })
                    }));
                    // 无配对 call 且无内容时不要推送空 content 数组。
                    if content_blocks.is_empty() {
                        continue;
                    }
                    input.push(json!({
                        "type": "message",
                        "role": "user",
                        "content": content_blocks,
                    }));
                } else {
                    // Responses supports multimodal function outputs. Keep each
                    // image with its call instead of inserting user messages
                    // between the outputs of parallel tool calls.
                    let output = if tool_result.images.is_empty() {
                        json!(text)
                    } else {
                        let mut parts = Vec::with_capacity(tool_result.images.len() + 1);
                        parts.push(json!({"type": "input_text", "text": text}));
                        parts.extend(tool_result.images.iter().map(|image| {
                            json!({
                                "type": "input_image",
                                "image_url": image.data_url,
                            })
                        }));
                        json!(parts)
                    };
                    input.push(json!({
                        "type": "function_call_output",
                        "call_id": tool_result.call_id,
                        "output": output,
                    }));
                }
            }
            continue;
        }

        let has_thinking = message
            .thinking
            .as_deref()
            .map(|t| !t.is_empty())
            .unwrap_or(false);

        // Parse persisted reasoning items (with encrypted_content) so they
        // can be emitted as independent top-level items. store:false means
        // the server does not retain reasoning, so we must round-trip it.
        let reasoning_items: Vec<Value> = message
            .thinking_blocks_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
            .and_then(|v| v.as_array().map(|a| a.clone()))
            .unwrap_or_default()
            .into_iter()
            .filter(is_replayable_reasoning_item)
            .collect();
        let has_reasoning = !reasoning_items.is_empty();

        if content.is_empty()
            && message.tool_calls_json.is_none()
            && !has_thinking
            && !has_reasoning
        {
            continue;
        }

        // --- Assistant messages with tool_calls: emit as function_call items ---
        if role == "assistant" {
            if let Some(ref tool_calls_raw) = message.tool_calls_json {
                if let Ok(parsed) = serde_json::from_str::<Value>(tool_calls_raw) {
                    if let Some(calls) = parsed.as_array() {
                        if !calls.is_empty() {
                            // Emit persisted reasoning items as independent
                            // top-level items before the assistant message.
                            for item in &reasoning_items {
                                input.push(item.clone());
                            }
                            // Emit assistant message with text content.
                            if !content.is_empty() {
                                input.push(json!({
                                    "type": "message",
                                    "role": "assistant",
                                    "content": [{"type": "output_text", "text": content}],
                                }));
                            }
                            // Emit each tool call as a function_call item.
                            // Handles both Responses flat format (call_id /
                            // name / arguments at top level) and Chat
                            // Completions nested format (id / function.name /
                            // function.arguments).
                            for call in calls {
                                let call_id = call
                                    .get("call_id")
                                    .and_then(Value::as_str)
                                    .or_else(|| call.get("id").and_then(Value::as_str))
                                    .unwrap_or("")
                                    .to_string();
                                let name = call
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .or_else(|| {
                                        call.get("function")
                                            .and_then(|f| f.get("name"))
                                            .and_then(Value::as_str)
                                    })
                                    .unwrap_or("")
                                    .to_string();
                                let arguments = call
                                    .get("arguments")
                                    .and_then(Value::as_str)
                                    .or_else(|| {
                                        call.get("function")
                                            .and_then(|f| f.get("arguments"))
                                            .and_then(Value::as_str)
                                    })
                                    .unwrap_or("{}")
                                    .to_string();
                                input.push(json!({
                                    "type": "function_call",
                                    "call_id": call_id,
                                    "name": name,
                                    "arguments": arguments,
                                }));
                            }
                            continue;
                        }
                    }
                }
            }
        }

        // --- System/developer messages: collect into instructions ---
        if role == "system" || role == "developer" {
            if content.is_empty() {
                continue;
            }
            builtin_system_parts.push(content.to_string());
            continue;
        }

        // --- Regular user/assistant messages ---
        if content.is_empty() && !has_thinking && !has_reasoning {
            continue;
        }

        // Build content blocks: user uses input_text, assistant uses output_text.
        let mut content_blocks = Vec::new();

        if !content.is_empty() {
            if skip_image_parsing {
                let block_type = if role == "assistant" {
                    "output_text"
                } else {
                    "input_text"
                };
                content_blocks.push(json!({"type": block_type, "text": content}));
            } else {
                // 统一解析消息内容：@@image: 拆分为图片块，
                // @@review: / @@element: / @@conversation: 标签展开为文本
                // （conversation 标签展开为被引用会话的精简对话记录）。
                // 不能像旧实现那样仅在含图片时解析——否则无图消息里的
                // 标签会原样进入请求。
                let parsed_content = parse_chat_message_content(content, database_path)?;
                let (parsed_text, parsed_images) = guard_inline_images(
                    parsed_content.text,
                    parsed_content.images,
                    api_config.supports_vision,
                );
                if !parsed_text.is_empty() {
                    let block_type = if role == "assistant" {
                        "output_text"
                    } else {
                        "input_text"
                    };
                    content_blocks.push(json!({"type": block_type, "text": parsed_text}));
                }
                for image in &parsed_images {
                    content_blocks.push(json!({
                        "type": "input_image",
                        "image_url": image.data_url,
                    }));
                }
            }
        }

        // 推理项先回放（store:false 需手动带回 encrypted_content），
        // 正文没有任何内容块时只保留推理项、不追加空 message。
        if role == "assistant" {
            for item in &reasoning_items {
                input.push(item.clone());
            }
        }

        // 无任何内容块时不追加普通 message 项：正文为空、仅含推理的取消回合
        // 曾推送 content: []，兼容网关转成空 parts 后 400。
        if content_blocks.is_empty() {
            continue;
        }

        input.push(json!({
            "type": "message",
            "role": normalize_message_role(role),
            "content": content_blocks,
        }));
    }

    // Build `instructions` field. User-configured system prompts take
    // precedence; otherwise the built-in system prompt parts are used. When
    // user system prompts are present, the built-in prompt is demoted to a
    // leading user message (Snow CLI PR #127).
    let mut instructions: Option<String> = None;
    if !user_system_prompts.is_empty() {
        instructions = Some(user_system_prompts.join("\n\n"));

        if !builtin_system_parts.is_empty() {
            let builtin_text = builtin_system_parts.join("\n\n");
            let builtin_message = json!({
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": builtin_text}],
            });
            input.insert(0, builtin_message);
        }
    } else if !builtin_system_parts.is_empty() {
        instructions = Some(builtin_system_parts.join("\n\n"));
    }
    // Host facts never participate in the user-prompt precedence decision.
    if !host_system_prompts.is_empty() {
        let host_text = host_system_prompts.join("\n\n");
        instructions = Some(match instructions {
            Some(existing) => format!("{existing}\n\n{host_text}"),
            None => host_text,
        });
    }
    if let Some(prompt) = request
        .internal_recovery_prompt
        .as_deref()
        .map(str::trim)
        .filter(|prompt| !prompt.is_empty())
    {
        instructions = Some(match instructions {
            Some(existing) => format!("{existing}\n\n{prompt}"),
            None => prompt.to_string(),
        });
    }

    if input.is_empty() {
        return Err(Error::from_reason("Chat message content is required"));
    }

    let mut payload = json!({
        "model": model,
        "input": input,
        "stream": true,
        "store": false,
        "include": ["reasoning.encrypted_content"],
    });

    if let Some(ref instructions) = instructions {
        payload["instructions"] = json!(instructions);
    }

    if let Some(max_tokens) = effective_max_tokens(api_config, &model) {
        if max_tokens > 0 {
            payload["max_output_tokens"] = json!(max_tokens);
        }
    }

    if let Some(reasoning) = build_responses_reasoning(&api_config.config_json) {
        payload["reasoning"] = reasoning;
    }

    if let Some(text) = build_responses_text_config(&api_config.config_json) {
        payload["text"] = text;
    }

    if let Some(service_tier) = build_responses_service_tier(&api_config.config_json) {
        payload["service_tier"] = json!(service_tier);
    }

    if let Some(tools) = tools {
        if tools.as_array().is_some_and(|items| !items.is_empty()) {
            payload["tools"] = tools;
        }
    }

    // Use the resolved conversation ID so the first main request is cacheable too.
    if !cache_key.is_empty() {
        payload["prompt_cache_key"] = json!(cache_key);
    }

    Ok(payload)
}

/// 可回放的 reasoning 项：必须带 encrypted_content 或摘要/正文文本。
/// 取消回合遗留的 `{"type":"reasoning","status":"in_progress","summary":[]}`
/// 只是占位符，回放会被兼容网关转成空 parts 并 400。
fn is_replayable_reasoning_item(item: &Value) -> bool {
    let Some(object) = item.as_object() else {
        return false;
    };
    // 非 reasoning 条目（如跨供应商遗留的历史块）保持原样。
    if object.get("type").and_then(Value::as_str) != Some("reasoning") {
        return true;
    }
    if object
        .get("encrypted_content")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim().is_empty())
    {
        return true;
    }
    ["summary", "content", "reasoning_text"]
        .iter()
        .any(|key| object.get(*key).is_some_and(has_text_payload))
}

fn has_text_payload(value: &Value) -> bool {
    match value {
        Value::String(text) => !text.trim().is_empty(),
        Value::Array(items) => items.iter().any(has_text_payload),
        Value::Object(object) => ["text", "summary_text", "content", "value"]
            .iter()
            .any(|key| object.get(*key).is_some_and(has_text_payload)),
        _ => false,
    }
}

fn normalize_message_role(role: &str) -> &str {
    match role.trim() {
        "assistant" => "assistant",
        "system" => "system",
        "developer" => "developer",
        _ => "user",
    }
}

pub fn build_responses_reasoning(config_json: &str) -> Option<Value> {
    let parsed = serde_json::from_str::<Value>(config_json).ok()?;
    let responses_reasoning = parsed
        .get("snowcfg")?
        .get("responsesReasoning")?
        .as_object()?;

    let enabled = responses_reasoning
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !enabled {
        return None;
    }

    let effort = responses_reasoning
        .get("effort")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != "none")?;

    Some(json!({
        "effort": effort,
        "summary": "auto",
    }))
}

fn build_responses_text_config(config_json: &str) -> Option<Value> {
    let parsed = serde_json::from_str::<Value>(config_json).ok()?;
    let verbosity = parsed
        .get("snowcfg")?
        .get("responsesVerbosity")?
        .as_str()?
        .trim();

    match verbosity {
        "low" | "medium" | "high" => Some(json!({
            "verbosity": verbosity,
        })),
        _ => None,
    }
}

fn build_responses_service_tier(config_json: &str) -> Option<&'static str> {
    let parsed = serde_json::from_str::<Value>(config_json).ok()?;
    let tier = match parsed.get("snowcfg")?.get("responsesFastMode")? {
        Value::Bool(true) => "fast",
        Value::String(text) => text.trim(),
        _ => return None,
    };

    match tier {
        "fast" => Some("priority"),
        "ultrafast" => Some("ultrafast"),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// HTTP header building
// ---------------------------------------------------------------------------

/// Build the HTTP header map for a Responses API request.
///
/// Sets `Authorization: Bearer` plus user-supplied custom headers (except
/// `authorization`, `content-type`, and `accept-encoding` which are
/// reserved).
pub(super) fn build_header_map(
    api_key: &str,
    custom_headers: &HashMap<String, String>,
) -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    headers.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {}", api_key)).map_err(|error| {
            Error::from_reason(format!("Invalid authorization header value: {}", error))
        })?,
    );

    inject_custom_headers(
        &mut headers,
        custom_headers,
        &["content-type", "accept-encoding", "authorization"],
    )?;

    Ok(headers)
}
