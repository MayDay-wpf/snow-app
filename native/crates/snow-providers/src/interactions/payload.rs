//! Google Interactions API payload construction and endpoint resolution.

use std::collections::{HashMap, VecDeque};
use std::path::Path;

use napi::bindgen_prelude::*;
use serde_json::{json, Value};

use crate::api::config::{
    effective_max_tokens, normalize_base_url, resolve_sdk_api_base_url, DEFAULT_OPENAI_BASE_URL,
};
use crate::api::conversation::images::{
    append_unsupported_media_fallback_text, guard_inline_images, ChatMediaKind,
};
use crate::api::conversation::parse_chat_message_content;
use crate::api::conversation::tool_messages::{
    normalize_tool_calls, parse_tool_results_with_images,
};
use crate::api::gemini::payload::{
    build_gemini_thinking_config, should_include_gemini_google_search_for_request,
};
use crate::api::responses::ResponsesApiRequest;
use crate::storage::services::chat_conversations::ChatContextMessage;
use crate::storage::ApiConfigRecord;

pub const DEFAULT_INTERACTIONS_BASE_URL: &str = "https://generativelanguage.googleapis.com";

pub fn resolve_interactions_endpoint(api_config: &ApiConfigRecord, api_key: &str) -> String {
    let normalized_base_url = normalize_base_url(&api_config.base_url);
    let base_url =
        if normalized_base_url.is_empty() || normalized_base_url == DEFAULT_OPENAI_BASE_URL {
            DEFAULT_INTERACTIONS_BASE_URL.to_string()
        } else {
            normalized_base_url
        };

    let resolved_base = if api_config.base_url_mode == "endpoint" {
        base_url
    } else {
        resolve_sdk_api_base_url(&base_url, &api_config.base_url_mode)
    };

    let base_trimmed = resolved_base.trim_end_matches('/');
    let mut url = if base_trimmed.ends_with("/interactions") {
        format!("{base_trimmed}?alt=sse")
    } else if base_trimmed.ends_with("/v1beta") || base_trimmed.ends_with("/v1") {
        format!("{base_trimmed}/interactions?alt=sse")
    } else {
        format!("{base_trimmed}/v1beta/interactions?alt=sse")
    };

    if !api_key.is_empty() && !url.contains("&key=") && !url.contains("?key=") {
        url.push_str(&format!("&key={}", api_key));
    }

    url
}

pub(super) fn build_interactions_payload(
    messages: &[ChatContextMessage],
    database_path: &Path,
    request: &ResponsesApiRequest,
    api_config: &ApiConfigRecord,
    tools: Option<Value>,
    user_system_prompts: &[String],
    host_system_prompts: &[String],
) -> Result<Value> {
    let selected_model = request
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(api_config.advanced_model.as_str());
    let clean_model = selected_model
        .strip_prefix("models/")
        .unwrap_or(selected_model);

    // The proxy may route this request through ordinary Gemini, so replay
    // complete call/result pairs instead of relying only on interaction state.
    let mut input_parts = Vec::new();
    let paired_tools = pair_interactions_tool_history(messages, database_path, request);

    for (message_index, message) in messages.iter().enumerate() {
        let content = message.content.trim();
        let role = message.role.trim();

        if role == "tool" {
            continue;
        }

        if content.is_empty() && !paired_tools.pairs.contains_key(&message_index) {
            continue;
        }

        if !content.is_empty() {
            let parsed_content = parse_chat_message_content(content, database_path)?;
            let (parsed_text, parsed_images) = guard_inline_images(
                parsed_content.text,
                parsed_content.images,
                api_config.supports_vision,
            );
            let mut emitted_media = Vec::new();
            let mut omitted_assistant = Vec::new();
            let mut omitted_vision = Vec::new();
            for item in parsed_content.media {
                if role == "assistant" {
                    omitted_assistant.push(item);
                } else if item.kind == ChatMediaKind::Audio || api_config.supports_vision {
                    emitted_media.push(item);
                } else {
                    omitted_vision.push(item);
                }
            }
            let parsed_text =
                append_unsupported_media_fallback_text(parsed_text, &omitted_assistant, "assistant turn");
            let parsed_text =
                append_unsupported_media_fallback_text(parsed_text, &omitted_vision, "vision disabled");
            if !parsed_text.is_empty() {
                input_parts.push(json!({
                    "type": "text",
                    "text": parsed_text,
                    "role": role,
                }));
            }
            for image in &parsed_images {
                input_parts.push(json!({
                    "type": "image",
                    "inline_data": {
                        "mime_type": image.media_type,
                        "data": image.data,
                    }
                }));
            }
            for media in &emitted_media {
                input_parts.push(json!({
                    "type": match media.kind {
                        ChatMediaKind::Video => "video",
                        ChatMediaKind::Audio => "audio",
                    },
                    "inline_data": {
                        "mime_type": media.media_type,
                        "data": media.data,
                    }
                }));
            }
        }

        if let Some(pairs) = paired_tools.pairs.get(&message_index) {
            for pair in pairs {
                let call = &pair.call;
                input_parts.push(json!({
                    "type": "function_call",
                    "id": call.id,
                    "name": call.name,
                    "arguments": call.arguments,
                }));
                let result = &pair.result;
                let (result_text_raw, result_images) = guard_inline_images(
                    result.text.clone(),
                    result.images.clone(),
                    api_config.supports_vision,
                );
                let result_text = if result_text_raw.is_empty() {
                    if result_images.is_empty() {
                        "ok"
                    } else {
                        "[image attached]"
                    }
                } else {
                    result_text_raw.as_str()
                };
                input_parts.push(json!({
                    "type": "function_result",
                    "call_id": result.call_id,
                    "name": result.name,
                    "result": { "result": result_text },
                }));
                for image in &result_images {
                    input_parts.push(json!({
                        "type": "image",
                        "inline_data": {
                            "mime_type": image.media_type,
                            "data": image.data,
                        }
                    }));
                }
            }
        }
    }

    if input_parts.is_empty() {
        return Err(Error::from_reason("Chat message content is required"));
    }

    let mut payload = json!({
        "model": clean_model,
        "stream": true,
        "input": input_parts,
    });

    // Previous interaction ID (for stateful continuity)
    if !paired_tools.has_pairs() {
        if let Some(prev_id) = request
            .previous_response_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            payload["previous_interaction_id"] = json!(prev_id);
        }
    }

    // The configured proxy accepts a single snake_case Gemini Tool object.
    let mut tool_entries = Vec::new();
    if let Some(tools_val) = tools {
        if let Some(arr) = tools_val.as_array() {
            tool_entries.extend(arr.iter().cloned());
        }
    }

    // A duplicate-read recovery deliberately has no provider tools at all.
    // Google Search is a provider tool too, even though it is configured
    // independently from MCP function declarations.
    let google_search_enabled =
        should_include_gemini_google_search_for_request(&api_config.config_json, request);
    let is_cli_proxy_api = api_config
        .base_url
        .to_ascii_lowercase()
        .contains("cliproxyapi");
    let has_function_tools = tool_entries.iter().any(|entry| {
        entry
            .get("function_declarations")
            .and_then(Value::as_array)
            .is_some_and(|declarations| !declarations.is_empty())
    });
    let include_google_search = google_search_enabled && !(is_cli_proxy_api && has_function_tools);
    if include_google_search {
        // Keep server-side and function tools as separate Tool objects. CPA
        // rejects a single object that mixes google_search with function
        // declarations even when tool_config is present.
        tool_entries.push(json!({ "google_search": {} }));
    }

    if !tool_entries.is_empty() {
        payload["tools"] = Value::Array(tool_entries);
    }

    if (include_google_search && has_function_tools) || (is_cli_proxy_api && has_function_tools) {
        payload["tool_config"] = json!({
            "include_server_side_tool_invocations": true
        });
        payload["toolConfig"] = json!({
            "includeServerSideToolInvocations": true
        });
    }

    // System instruction
    let mut system_instruction_parts = user_system_prompts.to_vec();
    // Host facts belong to system_instruction, never to role=user input.
    system_instruction_parts.extend(host_system_prompts.iter().cloned());
    if let Some(prompt) = request
        .internal_recovery_prompt
        .as_deref()
        .map(str::trim)
        .filter(|prompt| !prompt.is_empty())
    {
        system_instruction_parts.push(prompt.to_string());
    }
    if !system_instruction_parts.is_empty() {
        payload["system_instruction"] = json!({
            "parts": [{ "text": system_instruction_parts.join("\n\n") }]
        });
    }

    // Generation configuration (thinking, max output tokens, etc.)
    let mut generation_config = json!({});
    if let Some(mut thinking_config) = build_gemini_thinking_config(&api_config.config_json) {
        if let Some(level) = thinking_config
            .get("thinkingLevel")
            .and_then(Value::as_str)
            .map(str::to_string)
        {
            thinking_config["thinking_level"] = json!(level.clone());
            generation_config["thinking_level"] = json!(level);
        }
        generation_config["thinking_summaries"] = json!("auto");
        generation_config["thinking_config"] = thinking_config;
    }
    if let Some(max_tokens) = effective_max_tokens(api_config, clean_model) {
        if max_tokens > 0 {
            generation_config["max_output_tokens"] = json!(max_tokens);
        }
    }

    if generation_config
        .as_object()
        .map_or(false, |o| !o.is_empty())
    {
        payload["generation_config"] = generation_config;
    }

    Ok(payload)
}

#[derive(Default)]
struct PairedToolHistory {
    pairs: HashMap<usize, Vec<PairedFunctionExchange>>,
}

impl PairedToolHistory {
    fn has_pairs(&self) -> bool {
        !self.pairs.is_empty()
    }
}

struct PairedFunctionExchange {
    call: PairedFunctionCall,
    result: PairedFunctionResult,
}

struct PairedFunctionCall {
    id: String,
    name: String,
    arguments: Value,
}

struct PairedFunctionResult {
    call_id: String,
    name: String,
    text: String,
    images: Vec<crate::api::conversation::ChatImage>,
}

fn pair_interactions_tool_history(
    messages: &[ChatContextMessage],
    database_path: &Path,
    request: &ResponsesApiRequest,
) -> PairedToolHistory {
    let mut pending: HashMap<(String, String), VecDeque<(usize, usize)>> = HashMap::new();
    let mut calls_by_message = HashMap::new();
    let mut matched_results: HashMap<(usize, usize), PairedFunctionResult> = HashMap::new();

    for (message_index, message) in messages.iter().enumerate() {
        match message.role.trim() {
            "assistant" => {
                // A new model turn cannot complete calls left unresolved by an
                // earlier model turn.
                pending.clear();
                let calls = message
                    .tool_calls_json
                    .as_deref()
                    .map(normalize_tool_calls)
                    .unwrap_or_default();
                for (call_index, call) in calls.iter().enumerate() {
                    if !call.has_valid_name || !call.has_valid_input {
                        continue;
                    }
                    pending
                        .entry((call.id.clone(), call.name.clone()))
                        .or_default()
                        .push_back((message_index, call_index));
                }
                calls_by_message.insert(message_index, calls);
            }
            "tool" => {
                let results = message
                    .tool_results_json
                    .as_deref()
                    .map(|raw| {
                        parse_tool_results_with_images(
                            raw,
                            database_path,
                            request.skips_inline_image_parsing(),
                        )
                    })
                    .unwrap_or_default();
                for result in results {
                    if !result.has_valid_shape {
                        continue;
                    }
                    let key = (result.call_id.clone(), result.name.clone());
                    if key.0.trim().is_empty() || key.1.trim().is_empty() {
                        continue;
                    }
                    let Some(call_position) = pending.get_mut(&key).and_then(VecDeque::pop_front)
                    else {
                        continue;
                    };
                    matched_results.insert(
                        call_position,
                        PairedFunctionResult {
                            call_id: result.call_id,
                            name: result.name,
                            text: result.text,
                            images: result.images,
                        },
                    );
                }
            }
            _ => pending.clear(),
        }
    }

    let pairs = calls_by_message
        .into_iter()
        .filter_map(|(message_index, calls)| {
            let matched = calls
                .into_iter()
                .enumerate()
                .filter_map(|(call_index, call)| {
                    let result = matched_results.remove(&(message_index, call_index))?;
                    Some(PairedFunctionExchange {
                        call: PairedFunctionCall {
                            id: call.id,
                            name: call.name,
                            arguments: call.input,
                        },
                        result,
                    })
                })
                .collect::<Vec<_>>();
            (!matched.is_empty()).then_some((message_index, matched))
        })
        .collect();

    PairedToolHistory { pairs }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::config::DEFAULT_GEMINI_BASE_URL;

    fn test_api_config(config_json: &str) -> ApiConfigRecord {
        ApiConfigRecord {
            id: "cfg-int".to_string(),
            profile_name: "interactions".to_string(),
            display_name: "Interactions".to_string(),
            is_active: true,
            base_url: DEFAULT_GEMINI_BASE_URL.to_string(),
            base_url_mode: "custom".to_string(),
            api_key: "key".to_string(),
            request_method: "interactions".to_string(),
            advanced_model: "gemini-2.5-pro".to_string(),
            basic_model: "gemini-2.5-flash".to_string(),
            supports_vision: true,
            vision_base_url: String::new(),
            vision_base_url_mode: "auto".to_string(),
            vision_api_key: String::new(),
            vision_request_method: "interactions".to_string(),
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
    fn interactions_payload_respects_google_search_guards_and_overrides() {
        let api_cfg = test_api_config(r#"{"snowcfg":{"googleSearch":true}}"#);
        let messages = vec![ChatContextMessage {
            role: "user".to_string(),
            origin: "user".to_string(),
            content: "search rust".to_string(),
            tool_calls_json: None,
            tool_results_json: None,
            thinking: None,
            thinking_blocks_json: None,
            content_blocks_json: None,
        }];

        let mut skip_req = base_request();
        skip_req.skip_context = Some(true);
        let skipped = build_interactions_payload(
            &messages,
            Path::new("test.db"),
            &skip_req,
            &api_cfg,
            None,
            &[],
            &[],
        )
        .unwrap();
        assert!(skipped.get("tools").is_none());

        let normal = build_interactions_payload(
            &messages,
            Path::new("test.db"),
            &base_request(),
            &api_cfg,
            None,
            &[],
            &[],
        )
        .unwrap();
        assert_eq!(normal["tools"], json!([{ "google_search": {} }]));

        let mut override_off = base_request();
        override_off.responses_native_tools_json = Some(r#"{"webSearch":"off"}"#.to_string());
        let overridden = build_interactions_payload(
            &messages,
            Path::new("test.db"),
            &override_off,
            &api_cfg,
            None,
            &[],
            &[],
        )
        .unwrap();
        assert!(overridden.get("tools").is_none());
    }

    #[test]
    fn interactions_emits_video_and_audio_inline_data_on_user_turn() {
        use base64::Engine;

        let mp4_b64 = base64::engine::general_purpose::STANDARD
            .encode(b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2");
        let wav_b64 = base64::engine::general_purpose::STANDARD.encode(b"RIFF\x24\x00\x00\x00WAVEfmt ");
        let mut api_cfg = test_api_config("{}");
        api_cfg.supports_vision = true;
        let messages = vec![ChatContextMessage {
            role: "user".to_string(),
            origin: "user".to_string(),
            content: format!(
                "Check @@media:data:video/mp4;base64,{mp4_b64}@@ and @@media:data:audio/wav;base64,{wav_b64}@@"
            ),
            tool_calls_json: None,
            tool_results_json: None,
            thinking: None,
            thinking_blocks_json: None,
            content_blocks_json: None,
        }];

        let payload = build_interactions_payload(
            &messages,
            Path::new("test.db"),
            &base_request(),
            &api_cfg,
            None,
            &[],
            &[],
        )
        .unwrap();
        let inputs = payload["input"].as_array().unwrap();
        assert!(inputs
            .iter()
            .any(|p| p["type"] == "video" && p["inline_data"]["mime_type"] == "video/mp4"));
        assert!(inputs
            .iter()
            .any(|p| p["type"] == "audio" && p["inline_data"]["mime_type"] == "audio/wav"));
    }
}
