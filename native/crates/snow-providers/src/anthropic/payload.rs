//! Anthropic payload construction and endpoint resolution.

use std::collections::HashMap;
use std::path::Path;

use napi::bindgen_prelude::*;
use serde_json::{json, Value};
use std::sync::OnceLock;
use uuid::Uuid;

use crate::api::config::{
    effective_max_tokens, normalize_base_url, resolve_advanced_model, resolve_sdk_api_base_url,
    DEFAULT_ANTHROPIC_BASE_URL, DEFAULT_OPENAI_BASE_URL,
};
use crate::api::conversation::images::{
    append_unsupported_media_fallback_text, guard_inline_images, guard_tool_result_images,
};
use crate::api::conversation::parse_chat_message_content;
use crate::api::responses::ResponsesApiRequest;
use crate::storage::services::chat_conversations::ChatContextMessage;
use crate::storage::ApiConfigRecord;

/// Process-level persistent Anthropic user_id.
///
/// Mirrors Snow CLI's `getPersistentUserId`: the value is generated once per
/// application session and reused for every request, matching Anthropic's
/// expected `user_<hash>_account__session_<uuid>` format for tracking and
/// prompt-cache routing.
static PERSISTENT_USER_ID: OnceLock<String> = OnceLock::new();

/// Anthropic beta header value that declares 1M-token context support.
///
/// Claude Code 生态约定：模型名带 `[1M]` 后缀（如 `claude-sonnet-4-6[1M]`）
/// 表示该渠道/模型声明 100 万上下文能力。请求上游前需要剥离该本地标记，
/// 并附带此 beta 头向网关（含各类中转）显式启用 1M 上下文 —— 与
/// cc-switch 的转发行为保持一致。
pub const ANTHROPIC_ONE_M_CONTEXT_BETA: &str = "context-1m-2025-08-07";

/// 本地 1M 上下文标记（模型名后缀，大小写不敏感）。
const ONE_M_CONTEXT_MARKER: &str = "[1m]";

/// 判断模型名是否携带 `[1M]` 上下文标记（忽略尾部空格、大小写不敏感）。
pub fn has_one_m_context_marker(model: &str) -> bool {
    let trimmed = model.trim_end();
    let marker = ONE_M_CONTEXT_MARKER.as_bytes();
    let bytes = trimmed.as_bytes();
    bytes.len() >= marker.len() && bytes[bytes.len() - marker.len()..].eq_ignore_ascii_case(marker)
}

/// 剥离模型名末尾的 `[1M]` 上下文标记（上游 API 不接受该本地标记）。
pub fn strip_one_m_context_marker(model: &str) -> String {
    if !has_one_m_context_marker(model) {
        return model.to_string();
    }
    let trimmed = model.trim_end();
    trimmed[..trimmed.len() - ONE_M_CONTEXT_MARKER.len()]
        .trim_end()
        .to_string()
}

/// 读取配置中的 1M 上下文开关（snowcfg.enable1mContext）。
///
/// 与模型名 `[1M]` 标记互为兜底：任一成立即向网关声明 1M 上下文，
/// 这样即使会话选定的模型名没有携带标记（例如纯 `claude-opus-5`），
/// 只要档案开关开启，请求依然会注入 context-1m beta 头。
pub fn config_json_enables_one_m_context(config_json: &str) -> bool {
    let Ok(parsed) = serde_json::from_str::<Value>(config_json) else {
        return false;
    };
    parsed
        .get("snowcfg")
        .and_then(|value| value.get("enable1mContext"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// 读取 prompt 缓存 TTL（snowcfg.anthropicCacheTtl），仅支持 5m / 1h，默认 5m。
pub fn config_json_cache_ttl(config_json: &str) -> &'static str {
    let ttl = serde_json::from_str::<Value>(config_json)
        .ok()
        .and_then(|parsed| {
            parsed
                .get("snowcfg")?
                .get("anthropicCacheTtl")?
                .as_str()
                .map(str::to_string)
        });
    match ttl.as_deref().map(str::trim) {
        Some("1h") => "1h",
        _ => "5m",
    }
}

/// Fast Mode beta 头（Opus 5 / 4.8 必需，GA 模型携带无副作用）。
pub const ANTHROPIC_FAST_MODE_BETA: &str = "fast-mode-2026-02-01";

/// 读取 Fast Mode 开关，与 Responses 共用 snowcfg.responsesFastMode。
pub fn config_json_enables_fast_mode(config_json: &str) -> bool {
    let Ok(parsed) = serde_json::from_str::<Value>(config_json) else {
        return false;
    };
    match parsed
        .get("snowcfg")
        .and_then(|value| value.get("responsesFastMode"))
    {
        Some(Value::Bool(enabled)) => *enabled,
        Some(Value::String(text)) => matches!(text.trim(), "fast" | "ultrafast"),
        _ => false,
    }
}

/// 把 beta 值逗号合并进自定义 anthropic-beta 头（已存在则跳过）。
pub fn merge_anthropic_beta(headers: &mut HashMap<String, String>, beta: &str) {
    let existing_key = headers
        .keys()
        .find(|key| key.trim().eq_ignore_ascii_case("anthropic-beta"))
        .cloned();
    let Some(value) = existing_key.and_then(|key| headers.get_mut(&key)) else {
        headers.insert("anthropic-beta".to_string(), beta.to_string());
        return;
    };
    if value.split(',').any(|item| item.trim() == beta) {
        return;
    }
    if value.trim().is_empty() {
        *value = beta.to_string();
    } else {
        value.push(',');
        value.push_str(beta);
    }
}

/// 构造 cache_control 块。
pub fn anthropic_cache_control(ttl: &str) -> Value {
    json!({ "type": "ephemeral", "ttl": ttl })
}

pub fn get_persistent_user_id() -> &'static str {
    PERSISTENT_USER_ID.get_or_init(|| {
        let session_id = Uuid::new_v4();
        let hash_input = format!("anthropic_user_{session_id}");
        let hash = blake3::hash(hash_input.as_bytes()).to_hex();
        format!("user_{hash}_account__session_{session_id}")
    })
}

pub(super) fn resolve_anthropic_endpoint(api_config: &ApiConfigRecord) -> String {
    let normalized_base_url = normalize_base_url(&api_config.base_url);
    if normalized_base_url.is_empty() {
        return String::new();
    }

    let base_url = if normalized_base_url == DEFAULT_OPENAI_BASE_URL {
        DEFAULT_ANTHROPIC_BASE_URL.to_string()
    } else {
        normalized_base_url
    };

    if api_config.base_url_mode == "endpoint" {
        return base_url;
    }

    let resolved_base = resolve_sdk_api_base_url(&base_url, &api_config.base_url_mode);
    crate::api::oauth::anthropic::resolve_messages_endpoint(&resolved_base, &api_config.api_key)
}

pub(super) fn build_anthropic_payload(
    messages: &[ChatContextMessage],
    database_path: &Path,
    request: &ResponsesApiRequest,
    api_config: &ApiConfigRecord,
    tools: Option<Value>,
    user_system_prompts: &[String],
    host_system_prompts: &[String],
) -> Result<Value> {
    let configured_model =
        resolve_advanced_model(request.model.as_deref(), &api_config.advanced_model)?;
    let max_tokens = effective_max_tokens(api_config, &configured_model);
    // `[1M]` 后缀是 Claude Code 生态的本地上下文能力声明（见
    // ANTHROPIC_ONE_M_CONTEXT_BETA），上游 API 不接受该标记，发送前剥离；
    // 对应的 context-1m beta 头由调用方（api/anthropic/mod.rs）注入。
    let model = strip_one_m_context_marker(&configured_model);

    let skip_image_parsing = request.skips_inline_image_parsing();
    let cache_ttl = config_json_cache_ttl(&api_config.config_json);
    let has_user_system_prompts = !user_system_prompts.is_empty();
    // When user-configured system prompts exist, they occupy the `system`
    // slot exclusively. The built-in system prompt (already injected as a
    // `system` message by `prepare_context_request`) is demoted to a
    // leading `user` message, matching Snow CLI PR #127.
    let mut builtin_system_parts = Vec::new();
    let mut anthropic_messages = Vec::new();

    for message in messages {
        let content = message.content.trim();
        let role = message.role.trim();

        // --- Tool result messages: emit as user message with tool_result blocks ---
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
            let mut tool_result_blocks = Vec::new();
            for tool_result in &results {
                if tool_result.call_id.is_empty() {
                    // No paired call: emit text and images as sibling blocks.
                    if !tool_result.text.is_empty() {
                        tool_result_blocks.push(json!({
                            "type": "text",
                            "text": tool_result.text,
                        }));
                    }
                    for image in &tool_result.images {
                        tool_result_blocks.push(json!({
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": image.media_type,
                                "data": image.data,
                            },
                        }));
                    }
                } else {
                    // Anthropic natively accepts image content blocks inside
                    // tool_result.content, keeping the screenshot attached to
                    // its tool use instead of leaking base64 into text.
                    let mut blocks: Vec<Value> = Vec::new();
                    if !tool_result.text.is_empty() {
                        blocks.push(json!({
                            "type": "text",
                            "text": tool_result.text,
                        }));
                    }
                    for image in &tool_result.images {
                        blocks.push(json!({
                            "type": "image",
                            "source": {
                                "type": "base64",
                                "media_type": image.media_type,
                                "data": image.data,
                            },
                        }));
                    }
                    tool_result_blocks.push(json!({
                        "type": "tool_result",
                        "tool_use_id":
                            crate::api::conversation::tool_messages::anthropic_tool_id(
                                &tool_result.call_id,
                            ),
                        "content": if blocks.is_empty() {
                            Value::String(String::new())
                        } else {
                            Value::Array(blocks)
                        },
                    }));
                }
            }
            if !tool_result_blocks.is_empty() {
                anthropic_messages.push(json!({
                    "role": "user",
                    "content": tool_result_blocks,
                }));
            }
            continue;
        }

        // --- Assistant turns produced by the Anthropic adapter ---
        // Replay the stored block array verbatim. The API requires the latest
        // assistant turn's thinking blocks (text + signature + order, with no
        // merging or moving across tool boundaries) to stay identical to the
        // original response, and adaptive thinking emits interleaved
        // thinking / tool_use blocks.
        if role == "assistant" {
            let stored_blocks: Vec<Value> = message
                .content_blocks_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
                .and_then(|value| value.as_array().cloned())
                .unwrap_or_default()
                .into_iter()
                .filter(|block| {
                    matches!(
                        block.get("type").and_then(Value::as_str),
                        Some("text" | "thinking" | "redacted_thinking" | "tool_use")
                    )
                })
                .collect();
            if !stored_blocks.is_empty() {
                anthropic_messages.push(json!({
                    "role": "assistant",
                    "content": stored_blocks,
                }));
                continue;
            }
        }

        if content.is_empty() && message.tool_calls_json.is_none() {
            continue;
        }

        // --- Assistant turns produced by other protocols ---
        // They carry no signed Anthropic blocks, so the turn is rebuilt from
        // text + tool_use and its unsigned reasoning is not replayed.
        if role == "assistant" {
            if let Some(ref tool_calls_raw) = message.tool_calls_json {
                let tool_use_blocks =
                    crate::api::conversation::tool_messages::tool_calls_as_anthropic_blocks(
                        tool_calls_raw,
                    );
                if !tool_use_blocks.is_empty() {
                    let mut content_blocks = Vec::new();
                    if !content.is_empty() {
                        content_blocks.push(json!({ "type": "text", "text": content }));
                    }
                    content_blocks.extend(tool_use_blocks);
                    anthropic_messages.push(json!({
                        "role": "assistant",
                        "content": content_blocks,
                    }));
                    continue;
                }
            }
        }

        // --- System/developer messages ---
        if role == "system" || role == "developer" {
            if !content.is_empty() {
                builtin_system_parts.push(content.to_string());
            }
            continue;
        }

        // --- Regular user/assistant messages ---
        if content.is_empty() {
            continue;
        }
        if skip_image_parsing {
            anthropic_messages.push(json!({
                "role": normalize_anthropic_role(role),
                "content": content,
            }));
            continue;
        }

        let parsed_content = parse_chat_message_content(content, database_path)?;
        let (parsed_text, parsed_images) = guard_inline_images(
            parsed_content.text,
            parsed_content.images,
            api_config.supports_vision,
        );
        let parsed_text = append_unsupported_media_fallback_text(
            parsed_text,
            &parsed_content.media,
            "unsupported provider: anthropic",
        );
        let content_value = if parsed_images.is_empty() {
            Value::String(parsed_text)
        } else {
            let mut blocks = Vec::new();
            if !parsed_text.is_empty() {
                blocks.push(json!({ "type": "text", "text": parsed_text }));
            }
            blocks.extend(parsed_images.iter().map(|image| {
                json!({
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": image.media_type,
                        "data": image.data,
                    },
                })
            }));
            Value::Array(blocks)
        };

        anthropic_messages.push(json!({
            "role": normalize_anthropic_role(role),
            "content": content_value,
        }));
    }

    // When user system prompts are present, demote the built-in system
    // prompt to a leading `user` message so the `system` field can be
    // exclusively populated with user prompts (Snow CLI PR #127).
    if has_user_system_prompts && !builtin_system_parts.is_empty() {
        let builtin_text = builtin_system_parts.join("\n\n");
        let builtin_block = json!({
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": builtin_text,
                    "cache_control": anthropic_cache_control(cache_ttl)
                }
            ]
        });
        anthropic_messages.insert(0, builtin_block);
    }

    if anthropic_messages.is_empty() {
        return Err(Error::from_reason("Chat message content is required"));
    }

    let mut payload = json!({
        "model": model,
        "messages": anthropic_messages,
        "stream": true,
    });

    // max_tokens 为用户可选配置：留空（None）时不传该参数，由服务端决定默认值。
    if let Some(max_tokens) = max_tokens {
        if max_tokens > 0 {
            payload["max_tokens"] = json!(max_tokens);
        }
    }

    // Select the existing user/built-in system base, then append host facts
    // and recovery. A plain string cannot carry cache_control, so emit text
    // blocks with cache_control on the last block as before.
    let mut system_parts: Vec<String> = if has_user_system_prompts {
        user_system_prompts.to_vec()
    } else {
        builtin_system_parts
    };
    // Append host facts without making them user-configured prompts.
    system_parts.extend(host_system_prompts.iter().cloned());
    if let Some(prompt) = request
        .internal_recovery_prompt
        .as_deref()
        .map(str::trim)
        .filter(|prompt| !prompt.is_empty())
    {
        system_parts.push(prompt.to_string());
    }

    if !system_parts.is_empty() {
        let system_blocks: Vec<Value> = system_parts
            .iter()
            .enumerate()
            .map(|(index, text)| {
                let mut block = json!({ "type": "text", "text": text });
                if index == system_parts.len() - 1 {
                    block["cache_control"] = anthropic_cache_control(cache_ttl);
                }
                block
            })
            .collect();
        payload["system"] = json!(system_blocks);
    }

    // Add metadata.user_id for tracking and caching (matches snow-cli behavior).
    payload["metadata"] = json!({ "user_id": get_persistent_user_id() });

    if let Some((thinking, effort)) = build_anthropic_thinking(&api_config.config_json) {
        payload["thinking"] = thinking;
        if let Some(effort) = effort {
            payload["output_config"] = json!({ "effort": effort });
        }
    }

    let mut tool_entries = match tools {
        Some(Value::Array(items)) => items,
        _ => Vec::new(),
    };
    if crate::native_tools::resolve_effective_anthropic_web_search(api_config, request) {
        let already_has_web_search = tool_entries.iter().any(|entry| {
            entry.get("name").and_then(Value::as_str) == Some("web_search")
                || entry
                    .get("type")
                    .and_then(Value::as_str)
                    .is_some_and(|t| t == "web_search" || t.starts_with("web_search_"))
        });
        if !already_has_web_search {
            tool_entries.push(json!({
                "type": "web_search_20250305",
                "name": "web_search",
            }));
        }
    }
    if !tool_entries.is_empty() {
        payload["tools"] = Value::Array(tool_entries);
    }

    // Fast Mode：beta 头由调用方（mod.rs）合并注入。
    if config_json_enables_fast_mode(&api_config.config_json) {
        payload["speed"] = json!("fast");
    }

    // Add cache_control to the last user message's last content block.
    // This enables Anthropic to cache the conversation prefix up to and
    // including the last user turn, so subsequent tool-call rounds benefit
    // from cache hits.  Matches snow-cli's convertToAnthropicMessages logic.
    // Skip the leading built-in prompt user message (index 0) when user
    // system prompts are present, since it already carries cache_control.
    apply_last_user_message_cache_control(&mut payload, has_user_system_prompts, cache_ttl);

    Ok(payload)
}

/// Add `cache_control` to the last user message's last content block so
/// Anthropic can cache the conversation prefix up to and including the last
/// user turn. Shared by the main conversation flow and the file-search agent
/// so both send identical parameters.
pub fn apply_last_user_message_cache_control(
    payload: &mut Value,
    has_user_system_prompts: bool,
    cache_ttl: &str,
) {
    if let Some(messages) = payload.get_mut("messages").and_then(Value::as_array_mut) {
        let total = messages.len();
        for index in (0..total).rev() {
            let is_first_user_message = index == 0;
            let is_user_message =
                messages[index].get("role").and_then(Value::as_str) == Some("user");
            if !is_user_message {
                continue;
            }
            // When user system prompts are present, the first user message
            // is the demoted built-in prompt which already has cache_control;
            // skip it so we don't double-tag.
            if has_user_system_prompts && is_first_user_message {
                continue;
            }
            let msg = &mut messages[index];
            match msg.get_mut("content") {
                Some(Value::String(_)) => {
                    // Convert plain string content to structured array
                    // so we can attach cache_control.
                    let text = msg["content"].as_str().unwrap_or("").to_string();
                    msg["content"] = json!([
                        {
                            "type": "text",
                            "text": text,
                            "cache_control": anthropic_cache_control(cache_ttl)
                        }
                    ]);
                }
                Some(Value::Array(arr)) => {
                    if let Some(last_block) = arr.last_mut() {
                        last_block["cache_control"] = anthropic_cache_control(cache_ttl);
                    }
                }
                _ => {}
            }
            break;
        }
    }
}

fn normalize_anthropic_role(role: &str) -> &str {
    match role.trim() {
        "assistant" => "assistant",
        _ => "user",
    }
}

/// 组装 Messages 请求的 `thinking` 参数。
///
/// 除了 `type: adaptive`，必须显式声明 `display: "summarized"`：新模型
/// （Haiku 5.5、Opus 4.7+、Sonnet 5+ 等）的 `display` 默认为 `"omitted"`，
/// 服务端只会返回 `thinking` 文本为空的思考块（签名照常保留、token 照常
/// 计费），上层因此拿不到任何思维链。订阅（OAuth）与 API key 渠道共用本
/// 构造，避免 Claude Code 订阅登录下「思考开着却看不到思维链」。
pub fn build_anthropic_thinking(config_json: &str) -> Option<(Value, Option<String>)> {
    let parsed = serde_json::from_str::<Value>(config_json).ok()?;
    let thinking = parsed.get("snowcfg")?.get("thinking")?.as_object()?;
    let enabled = thinking
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !enabled {
        return None;
    }

    let effort = thinking
        .get("effort")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != "none")
        .map(|value| value.to_string());

    Some((
        json!({ "type": "adaptive", "display": "summarized" }),
        effort,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_api_config(config_json: &str) -> ApiConfigRecord {
        ApiConfigRecord {
            id: "cfg-anth".to_string(),
            profile_name: "anthropic".to_string(),
            display_name: "Anthropic".to_string(),
            is_active: true,
            base_url: DEFAULT_ANTHROPIC_BASE_URL.to_string(),
            base_url_mode: "custom".to_string(),
            api_key: "sk-ant-test".to_string(),
            request_method: "anthropic".to_string(),
            advanced_model: "claude-sonnet-4-6".to_string(),
            basic_model: "claude-haiku-4-5".to_string(),
            supports_vision: true,
            vision_base_url: String::new(),
            vision_base_url_mode: "auto".to_string(),
            vision_api_key: String::new(),
            vision_request_method: "anthropic".to_string(),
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

    fn base_request() -> ResponsesApiRequest {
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

    #[test]
    fn injects_web_search_20250305_with_dedup_guards_and_overrides() {
        let api_cfg = test_api_config(r#"{"snowcfg":{"anthropicWebSearch":true}}"#);
        let messages = vec![ChatContextMessage {
            role: "user".to_string(),
            origin: "user".to_string(),
            content: "latest rust".to_string(),
            tool_calls_json: None,
            tool_results_json: None,
            thinking: None,
            thinking_blocks_json: None,
            content_blocks_json: None,
        }];

        let payload = build_anthropic_payload(
            &messages,
            Path::new("test.db"),
            &base_request(),
            &api_cfg,
            None,
            &[],
            &[],
        )
        .unwrap();
        assert_eq!(
            payload["tools"],
            json!([{"type": "web_search_20250305", "name": "web_search"}])
        );

        // Deduplicates if web_search already exists
        let existing_tools = json!([
            {"name": "filesystem-read", "description": "read", "input_schema": {}},
            {"type": "web_search_20250305", "name": "web_search"}
        ]);
        let dedup_payload = build_anthropic_payload(
            &messages,
            Path::new("test.db"),
            &base_request(),
            &api_cfg,
            Some(existing_tools),
            &[],
            &[],
        )
        .unwrap();
        assert_eq!(dedup_payload["tools"].as_array().unwrap().len(), 2);

        // Skips on skip_context / disable_tools / context_compaction / strict allowlist
        for mut guarded in [
            {
                let mut r = base_request();
                r.skip_context = Some(true);
                r
            },
            {
                let mut r = base_request();
                r.disable_tools = Some(true);
                r
            },
            {
                let mut r = base_request();
                r.context_compaction = Some(true);
                r
            },
            {
                let mut r = base_request();
                r.allowed_tools_json = Some(r#"["filesystem-read"]"#.to_string());
                r
            },
        ] {
            let guarded_payload = build_anthropic_payload(
                &messages,
                Path::new("test.db"),
                &guarded,
                &api_cfg,
                None,
                &[],
                &[],
            )
            .unwrap();
            assert!(guarded_payload.get("tools").is_none());

            // Explicit override works for strict allowlist (not for lightweight guards)
            if guarded.allowed_tools_json.is_some() {
                guarded.responses_native_tools_json = Some(r#"{"webSearch":"live"}"#.to_string());
                let overridden = build_anthropic_payload(
                    &messages,
                    Path::new("test.db"),
                    &guarded,
                    &api_cfg,
                    None,
                    &[],
                    &[],
                )
                .unwrap();
                assert_eq!(
                    overridden["tools"],
                    json!([{"type": "web_search_20250305", "name": "web_search"}])
                );
            }
        }
    }

    #[test]
    fn replay_filters_snow_native_tool_snapshot_and_avoids_empty_content() {
        let api_cfg = test_api_config("{}");
        let messages = vec![
            ChatContextMessage {
                role: "user".to_string(),
                origin: "user".to_string(),
                content: "search rust".to_string(),
                tool_calls_json: None,
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: None,
            },
            // Assistant turn from Anthropic with both text and snow_native_tool_snapshot
            ChatContextMessage {
                role: "assistant".to_string(),
                origin: "assistant".to_string(),
                content: "Here are results".to_string(),
                tool_calls_json: None,
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: Some(
                    json!([
                        {"type": "text", "text": "Here are results"},
                        {"type": "snow_native_tool_snapshot", "provider": "anthropic", "activities": [], "citations": []}
                    ])
                    .to_string(),
                ),
            },
            // Cross-provider assistant turn (e.g. from Gemini/Responses) with ONLY snow_native_tool_snapshot
            ChatContextMessage {
                role: "assistant".to_string(),
                origin: "assistant".to_string(),
                content: "Gemini answer".to_string(),
                tool_calls_json: None,
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: Some(
                    json!([
                        {"type": "snow_native_tool_snapshot", "provider": "gemini", "activities": [], "citations": []}
                    ])
                    .to_string(),
                ),
            },
            // Snapshot-only turn with empty text too -> must NOT emit content: []
            ChatContextMessage {
                role: "assistant".to_string(),
                origin: "assistant".to_string(),
                content: String::new(),
                tool_calls_json: None,
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: Some(
                    json!([
                        {"type": "snow_native_tool_snapshot", "provider": "responses", "activities": [], "citations": []}
                    ])
                    .to_string(),
                ),
            },
            ChatContextMessage {
                role: "user".to_string(),
                origin: "user".to_string(),
                content: "follow up".to_string(),
                tool_calls_json: None,
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: None,
            },
        ];

        let payload = build_anthropic_payload(
            &messages,
            Path::new("test.db"),
            &base_request(),
            &api_cfg,
            None,
            &[],
            &[],
        )
        .unwrap();
        let msgs = payload["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 4);
        assert_eq!(msgs[1]["content"], json!([{"type": "text", "text": "Here are results"}]));
        assert_eq!(msgs[2]["content"], json!("Gemini answer"));
        assert_eq!(msgs[3]["role"], "user");
    }

    #[test]
    fn media_tag_falls_back_to_descriptive_text_on_anthropic() {
        use base64::Engine;
        let api_cfg = test_api_config("{}");
        let mp4_bytes = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41";
        let b64 = base64::engine::general_purpose::STANDARD.encode(mp4_bytes);
        let messages = vec![ChatContextMessage {
            role: "user".to_string(),
            origin: "user".to_string(),
            content: format!("Inspect @@media:data:video/mp4;base64,{b64}@@"),
            tool_calls_json: None,
            tool_results_json: None,
            thinking: None,
            thinking_blocks_json: None,
            content_blocks_json: None,
        }];

        let payload = build_anthropic_payload(
            &messages,
            Path::new("test.db"),
            &base_request(),
            &api_cfg,
            None,
            &[],
            &[],
        )
        .unwrap();
        let text = payload["messages"][0]["content"][0]["text"]
            .as_str()
            .unwrap();
        assert!(text.contains("Inspect"));
        assert!(text.contains("Media attachment #1 omitted (unsupported provider: anthropic)"));
        assert!(text.contains("video/mp4"));
    }
}
