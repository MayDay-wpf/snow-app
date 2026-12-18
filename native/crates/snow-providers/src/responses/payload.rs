//! Responses API payload construction and endpoint/client resolution.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use napi::bindgen_prelude::*;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT_ENCODING, AUTHORIZATION, CONTENT_TYPE};
use serde_json::{json, Value};

use crate::api::common::inject_custom_headers;
use crate::api::config::{
    effective_max_tokens, normalize_base_url, resolve_advanced_model, resolve_sdk_api_base_url,
};
use crate::api::conversation::images::{
    append_unsupported_media_fallback_text, guard_inline_images, guard_tool_result_images,
    ChatMediaKind,
};
use crate::api::conversation::parse_chat_message_content;
use crate::api::oauth::provider::{OAuthProfileMetadata, OAuthProviderId};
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
    let video_read_enabled =
        crate::native_tools::is_video_read_enabled_for_request(api_config, request);
    let mut builtin_system_parts = Vec::new();
    let mut input = Vec::new();
    let mut has_video_input = false;
    let mut apply_patch_call_ids: HashSet<String> = HashSet::new();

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
                    let is_apply_patch = apply_patch_call_ids.contains(&tool_result.call_id);
                    if is_apply_patch {
                        let failed = serde_json::from_str::<Value>(&text)
                            .ok()
                            .is_some_and(|val| {
                                val.get("success").and_then(Value::as_bool) == Some(false)
                                    || val.get("isError").and_then(Value::as_bool) == Some(true)
                                    || val
                                        .get("error")
                                        .and_then(Value::as_str)
                                        .is_some_and(|s| !s.trim().is_empty())
                            });
                        input.push(json!({
                            "type": "apply_patch_call_output",
                            "call_id": tool_result.call_id,
                            "status": if failed { "failed" } else { "completed" },
                            "output": text,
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
                                let is_apply_patch_call = call
                                    .get("type")
                                    .and_then(Value::as_str)
                                    == Some("apply_patch_call");
                                let operation = if is_apply_patch_call {
                                    call.get("operation").cloned().or_else(|| {
                                        serde_json::from_str::<Value>(&arguments)
                                            .ok()
                                            .and_then(|v| v.get("operation").cloned())
                                    })
                                } else {
                                    None
                                };
                                if let Some(operation) = operation {
                                    if !call_id.is_empty() {
                                        apply_patch_call_ids.insert(call_id.clone());
                                    }
                                    input.push(json!({
                                        "type": "apply_patch_call",
                                        "call_id": call_id,
                                        "status": "completed",
                                        "operation": operation,
                                    }));
                                } else {
                                    input.push(json!({
                                        "type": "function_call",
                                        "call_id": call_id,
                                        "name": name,
                                        "arguments": arguments,
                                    }));
                                }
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
                let inline_media = video_read_enabled && role != "assistant";
                let parsed_text = if inline_media {
                    parsed_text
                } else {
                    append_unsupported_media_fallback_text(
                        parsed_text,
                        &parsed_content.media,
                        if role == "assistant" {
                            "assistant turn"
                        } else {
                            "video_read disabled"
                        },
                    )
                };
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
                if inline_media {
                    for media in &parsed_content.media {
                        match media.kind {
                            ChatMediaKind::Video => {
                                has_video_input = true;
                                content_blocks.push(json!({
                                    "type": "input_video",
                                    "video_url": media.data_url,
                                }));
                            }
                            ChatMediaKind::Audio => {
                                content_blocks.push(json!({
                                    "type": "input_audio",
                                    "input_audio": {
                                        "data": media.data,
                                        "format": media.format,
                                    },
                                }));
                            }
                        }
                    }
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
        // Sign in with ChatGPT omits the automatic limit; explicit overrides run later.
        let is_builtin_chatgpt = OAuthProfileMetadata::from_config_json(&api_config.config_json)
            .is_some_and(|metadata| metadata.provider == OAuthProviderId::ChatGpt)
            && !crate::api::oauth::plugin::is_plugin_profile(&api_config.config_json);
        if max_tokens > 0 && !is_builtin_chatgpt {
            payload["max_output_tokens"] = json!(max_tokens);
        }
    }

    if let Some(text) = build_responses_text_config(&api_config.config_json) {
        payload["text"] = text;
    }

    if let Some(service_tier) = build_responses_service_tier(&api_config.config_json) {
        payload["service_tier"] = json!(service_tier);
    }

    let mut merged_tools: Vec<Value> = tools
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default();
    let native_tools = crate::native_tools::build_responses_native_tools(
        api_config,
        request,
        has_video_input,
    );
    for tool in native_tools {
        let is_duplicate_function = tool.get("type").and_then(Value::as_str) == Some("function")
            && tool
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| {
                    merged_tools.iter().any(|existing| {
                        existing.get("type").and_then(Value::as_str) == Some("function")
                            && existing.get("name").and_then(Value::as_str) == Some(name)
                    })
                });
        if !is_duplicate_function {
            merged_tools.push(tool);
        }
    }
    if crate::native_tools::resolve_effective_responses_native_tools(api_config, request)
        .is_some_and(|cfg| cfg.tool_search)
    {
        crate::native_tools::apply_responses_tool_search_deferral(&mut merged_tools);
    }
    crate::native_tools::prune_tool_search_without_deferred_tools(&mut merged_tools);
    if !merged_tools.is_empty() {
        payload["tools"] = Value::Array(merged_tools);
    }

    apply_responses_reasoning(&mut payload, &api_config.config_json);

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
    let item_type = object.get("type").and_then(Value::as_str);
    if item_type == Some(crate::native_tools::SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE) {
        return false;
    }
    // 非 reasoning 条目（如跨供应商遗留的历史块）保持原样。
    if item_type != Some("reasoning") {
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

    if effort == "persistent" {
        return Some(json!({"experimental": {"persistent": {"deadline": "24h"}}}));
    }
    Some(json!({
        "effort": effort,
        "summary": "auto",
    }))
}

pub fn apply_responses_reasoning(payload: &mut Value, config_json: &str) {
    let Some(reasoning) = build_responses_reasoning(config_json) else {
        return;
    };
    if reasoning.pointer("/experimental/persistent").is_some() {
        if let Some(tools) = payload["tools"].as_array_mut() {
            if !tools.iter().any(|tool| tool["type"] == "clock") {
                tools.push(json!({"type": "clock"}));
            }
        } else {
            payload["tools"] = json!([{"type": "clock"}]);
        }
    }
    payload["reasoning"] = reasoning;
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

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    fn test_api_config(config_json: &str) -> ApiConfigRecord {
        ApiConfigRecord {
            id: "cfg-1".to_string(),
            profile_name: "test".to_string(),
            display_name: "Test".to_string(),
            is_active: true,
            base_url: "https://api.openai.com/v1".to_string(),
            base_url_mode: "custom".to_string(),
            api_key: "sk-test".to_string(),
            request_method: "responses".to_string(),
            advanced_model: "gpt-5.4".to_string(),
            basic_model: "gpt-5.4-mini".to_string(),
            supports_vision: true,
            vision_base_url: String::new(),
            vision_base_url_mode: "auto".to_string(),
            vision_api_key: String::new(),
            vision_request_method: "responses".to_string(),
            vision_model: String::new(),
            max_context_tokens: None,
            max_tokens: None,
            stream_idle_timeout_sec: None,
            enable_auto_compress: true,
            auto_compress_threshold: None,
            max_retries: None,
            retry_base_delay_ms: None,
            partial_retry_max_chars: None,
            system_prompt_ids_json: String::new(),
            custom_header_scheme_id: String::new(),
            proxy_id: String::new(),
            config_json: config_json.to_string(),
            source: "manual".to_string(),
            sort_order: 0,
            updated_at: String::new(),
        }
    }

    fn test_request() -> ResponsesApiRequest {
        ResponsesApiRequest {
            messages: Vec::new(),
            model: None,
            api_profile: None,
            conversation_id: None,
            previous_response_id: None,
            directory_id: None,
            analysis_workspace_root: None,
            checkpoint_id: None,
            context_compaction: None,
            context_fold: None,
            resume_after_compaction: None,
            compaction_tail_messages: None,
            retry_failed_response: None,
            sub_agent_tools_json: None,
            sub_agent_system_prompt: None,
            sub_agent_config_profile: None,
            skip_context: None,
            parse_inline_images: None,
            disable_tools: None,
            internal_recovery_prompt: None,
            goal_mode: None,
            worktree_mode: None,
            workflow_mode: None,
            swarm_mode: None,
            thinking_strength: None,
            responses_fast_mode: None,
            remote_role_content: None,
            remote_include_global_rules: None,
            remote_override_builtin_prompt: None,
            execution_workspace_root: None,
            worktree_id: None,
            allowed_tools_json: None,
            plugin_tool_ids_json: None,
            responses_native_tools_json: None,
        }
    }

    fn user_msg(content: &str) -> ChatContextMessage {
        ChatContextMessage {
            role: "user".to_string(),
            origin: "user".to_string(),
            content: content.to_string(),
            tool_calls_json: None,
            tool_results_json: None,
            thinking: None,
            thinking_blocks_json: None,
            content_blocks_json: None,
        }
    }

    #[test]
    fn only_builtin_chatgpt_omits_automatic_max_output_tokens() {
        let model = "gpt-6.3-astra";
        let msgs = [user_msg("hello")];
        let db = Path::new("snow.db");
        let request = test_request();
        let build = |config: &Value, budget| {
            let mut cfg = test_api_config(&config.to_string());
            cfg.advanced_model = model.to_string();
            cfg.max_tokens = Some(128_000);
            assert_eq!(effective_max_tokens(&cfg, model), Some(budget));
            let mut payload =
                build_responses_payload(&msgs, db, &request, &cfg, None, &[], &[], "conv-1")
                    .unwrap();
            crate::param_override::apply_api_config_param_override(&cfg, model, &mut payload)
                .unwrap();
            assert_eq!(payload["model"], model);
            assert_eq!(payload["stream"], true);
            assert_eq!(payload["store"], false);
            payload
        };

        let mut config = json!({"snowcfg": {
            "maxTokensFollowModel": true, "responsesWebSocket": false, "responsesFastMode": false
        }});
        assert_eq!(build(&config, 128_000)["max_output_tokens"], 128_000);
        config["oauth"] = json!({"provider": "codex"});
        assert_eq!(build(&config, 128_000)["max_output_tokens"], 128_000);

        config["oauth"] = json!({"provider": "chatgpt"});
        let mut plugin = config.clone();
        plugin["oauthPlugin"] = json!({"provider": "custom"});
        assert_eq!(build(&plugin, 128_000)["max_output_tokens"], 128_000);
        assert_eq!(build(&config, 128_000).get("max_output_tokens"), None);

        config["snowcfg"]["modelOverrides"] = json!({(model): {"maxTokens": 8192}});
        assert_eq!(build(&config, 8192).get("max_output_tokens"), None);
        let api_key = json!({"snowcfg": config["snowcfg"]});
        assert_eq!(build(&api_key, 8192)["max_output_tokens"], 8192);
        config["snowcfg"]["paramOverride"] = json!({"max_output_tokens": 512});
        assert_eq!(build(&config, 8192)["max_output_tokens"], 512);
    }

    #[test]
    fn injects_native_tools_and_respects_guards() {
        let cfg = test_api_config(
            r#"{"snowcfg":{"responsesNativeTools":{"webSearch":"live","imageGeneration":true,"toolSearch":true,"applyPatch":true,"videoRead":true}}}"#,
        );
        let db = Path::new("snow.db");
        let msgs = vec![user_msg("hello")];
        let mcp_tools = Some(json!([{"type": "function", "name": "fs_read", "parameters": {}}]));

        let payload = build_responses_payload(
            &msgs,
            db,
            &test_request(),
            &cfg,
            mcp_tools.clone(),
            &[],
            &[],
            "conv-1",
        )
        .unwrap();
        let tools = payload["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 5);
        assert_eq!(tools[0]["name"], "fs_read");
        assert_eq!(tools[1]["type"], "web_search");
        assert_eq!(tools[2]["type"], "image_generation");
        assert_eq!(tools[3]["type"], "tool_search");
        assert_eq!(tools[4]["type"], "apply_patch");

        for mut guarded in [
            {
                let mut r = test_request();
                r.skip_context = Some(true);
                r
            },
            {
                let mut r = test_request();
                r.disable_tools = Some(true);
                r
            },
            {
                let mut r = test_request();
                r.context_compaction = Some(true);
                r
            },
            {
                let mut r = test_request();
                r.allowed_tools_json = Some(r#"["fs_read"]"#.to_string());
                r
            },
        ] {
            let guarded_payload =
                build_responses_payload(&msgs, db, &guarded, &cfg, None, &[], &[], "conv-1")
                    .unwrap();
            assert!(
                guarded_payload.get("tools").is_none(),
                "expected no native tools for guarded request"
            );
            guarded.responses_native_tools_json = Some(r#"{"webSearch":"cached"}"#.to_string());
            // Only allowed_tools_json with explicit override re-enables native tools;
            // skip_context/disable_tools/context_compaction stay guarded.
            let override_payload =
                build_responses_payload(&msgs, db, &guarded, &cfg, None, &[], &[], "conv-1")
                    .unwrap();
            if guarded.allowed_tools_json.is_some() {
                assert_eq!(
                    override_payload["tools"],
                    json!([{"type": "web_search", "external_web_access": false}])
                );
            } else {
                assert!(override_payload.get("tools").is_none());
            }
        }
    }

    #[test]
    fn never_replays_snow_native_tool_snapshot_blocks() {
        let cfg = test_api_config("{}");
        let db = Path::new("snow.db");
        let snapshot_json = serde_json::to_string(&json!([
            {
                "type": "snow_native_tool_snapshot",
                "provider": "responses",
                "activities": [{ "id": "ws_1", "kind": "web_search", "rawType": "web_search_call", "provider": "responses", "status": "completed" }],
                "citations": []
            }
        ]))
        .unwrap();
        let msgs = vec![
            user_msg("search rust"),
            ChatContextMessage {
                role: "assistant".to_string(),
                origin: "assistant".to_string(),
                content: "Here is what I found.".to_string(),
                tool_calls_json: None,
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: Some(snapshot_json.clone()),
                content_blocks_json: Some(snapshot_json),
            },
            user_msg("follow up"),
        ];
        let payload =
            build_responses_payload(&msgs, db, &test_request(), &cfg, None, &[], &[], "conv-1")
                .unwrap();
        let serialized = payload.to_string();
        assert!(!serialized.contains("snow_native_tool_snapshot"));
        assert!(!serialized.contains("web_search_call"));
    }

    #[test]
    fn emits_input_video_and_audio_when_video_read_enabled_and_degrades_when_disabled() {
        let mp4_b64 = base64::engine::general_purpose::STANDARD
            .encode(b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41");
        let wav_b64 = base64::engine::general_purpose::STANDARD.encode(b"RIFF\x24\x00\x00\x00WAVEfmt ");
        let content = format!(
            "Inspect @@media:data:video/mp4;base64,{mp4_b64}@@ and @@media:data:audio/wav;base64,{wav_b64}@@"
        );
        let msgs = vec![user_msg(&content)];
        let db = Path::new("snow.db");

        let enabled_cfg =
            test_api_config(r#"{"snowcfg":{"responsesNativeTools":{"videoRead":true}}}"#);
        let enabled_payload = build_responses_payload(
            &msgs,
            db,
            &test_request(),
            &enabled_cfg,
            None,
            &[],
            &[],
            "conv-1",
        )
        .unwrap();
        let parts = enabled_payload["input"][0]["content"].as_array().unwrap();
        assert!(parts.iter().any(|p| p["type"] == "input_video"
            && p["video_url"] == format!("data:video/mp4;base64,{mp4_b64}")));
        assert!(parts.iter().any(|p| p["type"] == "input_audio"
            && p["input_audio"]["format"] == "wav"
            && p["input_audio"]["data"] == wav_b64));
        assert_eq!(enabled_payload["tools"], json!([{"type": "video_read"}]));

        let audio_only_msgs = vec![user_msg(&format!(
            "Listen @@media:data:audio/wav;base64,{wav_b64}@@"
        ))];
        let audio_only_payload = build_responses_payload(
            &audio_only_msgs,
            db,
            &test_request(),
            &enabled_cfg,
            None,
            &[],
            &[],
            "conv-1",
        )
        .unwrap();
        let audio_parts = audio_only_payload["input"][0]["content"].as_array().unwrap();
        assert!(audio_parts.iter().any(|p| p["type"] == "input_audio"));
        assert!(audio_only_payload.get("tools").is_none());

        let disabled_cfg =
            test_api_config(r#"{"snowcfg":{"responsesNativeTools":{"videoRead":false}}}"#);
        let disabled_payload = build_responses_payload(
            &msgs,
            db,
            &test_request(),
            &disabled_cfg,
            None,
            &[],
            &[],
            "conv-1",
        )
        .unwrap();
        assert!(disabled_payload.get("tools").is_none());
        let parts = disabled_payload["input"][0]["content"].as_array().unwrap();
        assert!(!parts.iter().any(|p| p["type"] == "input_video" || p["type"] == "input_audio"));
        let text = parts[0]["text"].as_str().unwrap();
        assert!(text.contains("Media attachment #1 omitted (video_read disabled)"));
        assert!(text.contains("Media attachment #2 omitted (video_read disabled)"));
    }

    #[test]
    fn round_trips_apply_patch_call_and_output_items() {
        let msgs = vec![
            ChatContextMessage {
                role: "assistant".to_string(),
                origin: "assistant".to_string(),
                content: String::new(),
                tool_calls_json: Some(
                    json!([
                        {
                            "type": "apply_patch_call",
                            "call_id": "call_ap_1",
                            "name": "filesystem-apply_patch",
                            "arguments": "{}",
                            "operation": {
                                "type": "update_file",
                                "path": "a.txt",
                                "diff": "@@\n-old\n+new"
                            }
                        }
                    ])
                    .to_string(),
                ),
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: None,
            },
            ChatContextMessage {
                role: "tool".to_string(),
                origin: "tool".to_string(),
                content: String::new(),
                tool_calls_json: None,
                tool_results_json: Some(
                    json!([
                        {
                            "callId": "call_ap_1",
                            "toolName": "filesystem-apply_patch",
                            "result": r#"{"success":true,"summary":"[Update] a.txt"}"#
                        }
                    ])
                    .to_string(),
                ),
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: None,
            },
        ];

        let payload = build_responses_payload(
            &msgs,
            Path::new("test.db"),
            &test_request(),
            &test_api_config("{}"),
            None,
            &[],
            &[],
            "conv-ap",
        )
        .unwrap();
        let items = payload["input"].as_array().unwrap();
        assert_eq!(items[0]["type"], "apply_patch_call");
        assert_eq!(items[0]["call_id"], "call_ap_1");
        assert_eq!(items[0]["operation"]["path"], "a.txt");
        assert_eq!(items[1]["type"], "apply_patch_call_output");
        assert_eq!(items[1]["call_id"], "call_ap_1");
        assert_eq!(items[1]["status"], "completed");
    }

    #[test]
    fn tool_search_auto_defers_secondary_tools_and_omits_when_none_deferred() {
        let cfg = test_api_config(r#"{"snowcfg":{"responsesNativeTools":{"toolSearch":true}}}"#);
        let msgs = vec![ChatContextMessage {
            role: "user".to_string(),
            origin: "user".to_string(),
            content: "hello".to_string(),
            tool_calls_json: None,
            tool_results_json: None,
            thinking: None,
            thinking_blocks_json: None,
            content_blocks_json: None,
        }];
        let tools = json!([
            {"type": "function", "name": "filesystem-read", "parameters": {}},
            {"type": "function", "name": "browser-open", "parameters": {}},
            {"type": "function", "name": "mcp_github-list_issues", "parameters": {}}
        ]);

        let payload = build_responses_payload(
            &msgs,
            Path::new("test.db"),
            &test_request(),
            &cfg,
            Some(tools),
            &[],
            &[],
            "conv-ts-1",
        )
        .unwrap();
        let out_tools = payload["tools"].as_array().unwrap();
        assert_eq!(out_tools.len(), 4);
        assert!(out_tools[0].get("defer_loading").is_none());
        assert_eq!(out_tools[1]["defer_loading"], true);
        assert_eq!(out_tools[2]["defer_loading"], true);
        assert_eq!(out_tools[3]["type"], "tool_search");

        // Case B: only core eager tool or no tools -> tool_search is omitted
        let core_only = json!([
            {"type": "function", "name": "filesystem-read", "parameters": {}}
        ]);
        let payload_core_only = build_responses_payload(
            &msgs,
            Path::new("test.db"),
            &test_request(),
            &cfg,
            Some(core_only),
            &[],
            &[],
            "conv-ts-2",
        )
        .unwrap();
        let core_tools = payload_core_only["tools"].as_array().unwrap();
        assert_eq!(core_tools.len(), 1);
        assert!(!core_tools.iter().any(|t| t["type"] == "tool_search"));

        let payload_empty = build_responses_payload(
            &msgs,
            Path::new("test.db"),
            &test_request(),
            &cfg,
            None,
            &[],
            &[],
            "conv-ts-3",
        )
        .unwrap();
        assert!(payload_empty.get("tools").is_none());
    }

    #[test]
    fn replays_function_call_apply_patch_as_function_call_not_native_apply_patch() {
        let msgs = vec![
            ChatContextMessage {
                role: "assistant".to_string(),
                origin: "assistant".to_string(),
                content: String::new(),
                tool_calls_json: Some(
                    json!([
                        {
                            "type": "function_call",
                            "call_id": "call_fn_ap",
                            "name": "filesystem-apply_patch",
                            "arguments": "{\"operation\":{\"type\":\"update_file\",\"path\":\"a.txt\",\"diff\":\"@@\\n-a\\n+b\"}}"
                        }
                    ])
                    .to_string(),
                ),
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: None,
            },
            ChatContextMessage {
                role: "tool".to_string(),
                origin: "tool".to_string(),
                content: String::new(),
                tool_calls_json: None,
                tool_results_json: Some(
                    json!([
                        {
                            "callId": "call_fn_ap",
                            "toolName": "filesystem-apply_patch",
                            "result": r#"{"success":true,"summary":"[Update] a.txt"}"#
                        }
                    ])
                    .to_string(),
                ),
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: None,
            },
        ];

        let payload = build_responses_payload(
            &msgs,
            Path::new("test.db"),
            &test_request(),
            &test_api_config("{}"),
            None,
            &[],
            &[],
            "conv-fn-ap",
        )
        .unwrap();
        let items = payload["input"].as_array().unwrap();
        assert_eq!(items[0]["type"], "function_call");
        assert_eq!(items[0]["call_id"], "call_fn_ap");
        assert_eq!(items[0]["name"], "filesystem-apply_patch");
        assert_eq!(items[1]["type"], "function_call_output");
        assert_eq!(items[1]["call_id"], "call_fn_ap");
    }
}
