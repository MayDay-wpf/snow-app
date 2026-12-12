//! Anthropic SSE event block parsing and individual event processing.

use std::collections::HashMap;

use napi::bindgen_prelude::*;
use crate::diagnostic as eprintln;
use serde_json::Value;

use crate::api::common::{push_trimmed_string, read_path_i64, read_string, truncate_utf8_safe};
use crate::native_tools::{
    sanitize_raw_item, NativeToolActivity, NativeToolCitation, NativeToolCitationKind,
    NativeToolKind, NativeToolProvider, NativeToolSource, NativeToolStatus, NativeToolTracker,
};
use crate::storage::services::chat_conversations::ChatTokenUsage;

/// Read the SSE content block index carried by start/stop/delta events.
fn event_block_index(event: &Value) -> Option<usize> {
    event
        .get("index")
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
}

/// Resolve the accumulated block for one SSE index. Blocks keep the exact
/// order the provider emitted them in, so replay can stay byte-for-byte.
fn block_at_index<'a>(
    content_blocks: &'a mut [Value],
    block_positions_by_index: &HashMap<usize, usize>,
    index: usize,
) -> Option<&'a mut Value> {
    block_positions_by_index
        .get(&index)
        .and_then(|position| content_blocks.get_mut(*position))
}

/// Append streamed text to one string field of a content block.
fn append_block_text(block: &mut Value, field: &str, text: &str) {
    if let Some(object) = block.as_object_mut() {
        let existing = object.get(field).and_then(Value::as_str).unwrap_or_default();
        object.insert(field.to_string(), Value::String(format!("{existing}{text}")));
    }
}

/// Process a raw SSE event block (text between two separators) for the
/// Anthropic streaming protocol. Each `data:` line is parsed independently.
#[allow(clippy::too_many_arguments)]
pub(super) fn process_anthropic_sse_event_block(
    event_block: &str,
    content_chunks: &mut Vec<String>,
    thinking_chunks: &mut Vec<String>,
    content_blocks: &mut Vec<Value>,
    block_positions_by_index: &mut HashMap<usize, usize>,
    tool_input_json_by_index: &mut HashMap<usize, String>,
    server_tool_block_indices: &mut HashMap<usize, String>,
    native_tool_tracker: &mut NativeToolTracker,
    response_id: &mut String,
    response_model: &mut String,
    response_status: &mut String,
    token_usage: &mut ChatTokenUsage,
    tool_args_delta: &mut String,
    tool_parse_errors: &mut Vec<String>,
    stream_finished: &mut bool,
) {
    // Process each `data:` line independently as a separate SSE event.
    // This matches the TypeScript reference implementation where each line
    // is parsed on its own. Joining multiple data lines into one string
    // (the old behavior) produces invalid JSON when a proxy or server
    // batches multiple events within a single block, causing tool-call
    // deltas to be silently dropped.
    let mut found_data_line = false;
    for line in event_block.lines() {
        let trimmed = line.trim_start();
        let Some(data) = trimmed.strip_prefix("data:") else {
            continue;
        };
        found_data_line = true;
        let data = data.trim_start();

        if data.is_empty() {
            continue;
        }

        let event = match serde_json::from_str::<Value>(data) {
            Ok(event) => event,
            Err(error) => {
                eprintln!(
                    "Anthropic stream event parse error (skipping line): {}",
                    error
                );
                continue;
            }
        };

        // Detect message_stop to signal normal stream completion.
        let event_type = event
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if event_type == "message_stop" {
            *stream_finished = true;
            return;
        }

        if let Err(process_error) = process_anthropic_event(
            &event,
            content_chunks,
            thinking_chunks,
            content_blocks,
            block_positions_by_index,
            tool_input_json_by_index,
            server_tool_block_indices,
            native_tool_tracker,
            response_id,
            response_model,
            response_status,
            token_usage,
            tool_args_delta,
            tool_parse_errors,
            stream_finished,
        ) {
            eprintln!(
                "Anthropic stream event processing error (terminal provider error): {}",
                process_error.reason
            );
            *response_status = String::from("failed");
            *stream_finished = true;
            return;
        }
        if *stream_finished {
            return;
        }
    }

    // Fallback: some providers return a complete JSON response without SSE
    // `data:` framing. If no `data:` lines were found, try parsing the
    // entire block as raw JSON.
    if !found_data_line {
        let trimmed_block = event_block.trim();
        if trimmed_block.is_empty() || trimmed_block.starts_with(':') {
            return;
        }
        if let Ok(event) = serde_json::from_str::<Value>(trimmed_block) {
            let event_type = event
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if event_type == "message_stop" {
                *stream_finished = true;
                return;
            }
            if let Err(process_error) = process_anthropic_event(
                &event,
                content_chunks,
                thinking_chunks,
                content_blocks,
                block_positions_by_index,
                tool_input_json_by_index,
                server_tool_block_indices,
                native_tool_tracker,
                response_id,
                response_model,
                response_status,
                token_usage,
                tool_args_delta,
                tool_parse_errors,
                stream_finished,
            ) {
                eprintln!(
                    "Anthropic stream event processing error (terminal provider error): {}",
                    process_error.reason
                );
                *response_status = String::from("failed");
                *stream_finished = true;
                return;
            }
        }
    }
}

/// message_start 携带的用量（输入与缓存）。
pub fn apply_message_start_usage(usage: &Value, token_usage: &mut ChatTokenUsage) {
    if let Some(input_tokens) = read_path_i64(usage, &["input_tokens"]) {
        token_usage.input_tokens = input_tokens;
    }
    if let Some(cache_creation) = read_path_i64(usage, &["cache_creation_input_tokens"]) {
        token_usage.cache_creation_input_tokens = cache_creation;
    }
    if let Some(cache_read) = read_path_i64(usage, &["cache_read_input_tokens"]) {
        token_usage.cache_read_input_tokens = cache_read;
    }
}

/// message_delta 携带的用量：输出必更新，其余只在非零时覆盖。
pub fn apply_message_delta_usage(usage: &Value, token_usage: &mut ChatTokenUsage) {
    if let Some(output_tokens) = read_path_i64(usage, &["output_tokens"]) {
        token_usage.output_tokens = output_tokens;
    }
    if let Some(input_tokens) = read_path_i64(usage, &["input_tokens"]).filter(|n| *n > 0) {
        token_usage.input_tokens = input_tokens;
    }
    if let Some(cache_creation) =
        read_path_i64(usage, &["cache_creation_input_tokens"]).filter(|n| *n > 0)
    {
        token_usage.cache_creation_input_tokens = cache_creation;
    }
    if let Some(cache_read) = read_path_i64(usage, &["cache_read_input_tokens"]).filter(|n| *n > 0)
    {
        token_usage.cache_read_input_tokens = cache_read;
    }
}

/// Process a single parsed Anthropic SSE event.
#[allow(clippy::too_many_arguments)]
fn process_anthropic_event(
    event: &Value,
    content_chunks: &mut Vec<String>,
    thinking_chunks: &mut Vec<String>,
    content_blocks: &mut Vec<Value>,
    block_positions_by_index: &mut HashMap<usize, usize>,
    tool_input_json_by_index: &mut HashMap<usize, String>,
    server_tool_block_indices: &mut HashMap<usize, String>,
    native_tool_tracker: &mut NativeToolTracker,
    response_id: &mut String,
    response_model: &mut String,
    response_status: &mut String,
    token_usage: &mut ChatTokenUsage,
    tool_args_delta: &mut String,
    tool_parse_errors: &mut Vec<String>,
    stream_finished: &mut bool,
) -> Result<()> {
    let event_type = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();

    match event_type {
        "message_start" => {
            if let Some(message) = event.get("message") {
                if let Some(id) = read_string(message, "id") {
                    *response_id = id;
                }
                if let Some(model) = read_string(message, "model") {
                    *response_model = model;
                }
                if let Some(usage) = message.get("usage").filter(|v| !v.is_null()) {
                    apply_message_start_usage(usage, token_usage);
                }
            }
        }
        "content_block_start" => {
            if let (Some(index), Some(content_block)) =
                (event_block_index(event), event.get("content_block"))
            {
                let block_type = content_block
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if block_type == "server_tool_use" {
                    // Strictly isolate server-side tool use from client tool_calls
                    // and tool_input_json_by_index.
                    let activity_id = NativeToolTracker::anthropic_server_tool_id(
                        content_block.get("id").and_then(Value::as_str),
                        index,
                    );
                    server_tool_block_indices.insert(index, activity_id.clone());
                    let tool_name = content_block
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    let kind = if tool_name == "web_search" {
                        NativeToolKind::WebSearch
                    } else {
                        NativeToolKind::Unknown
                    };
                    let input_obj = content_block.get("input").and_then(Value::as_object);
                    let initial_arguments_json = input_obj
                        .filter(|obj| !obj.is_empty())
                        .and_then(|obj| serde_json::to_string(obj).ok());
                    let initial_query = input_obj
                        .and_then(|obj| obj.get("query"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(ToString::to_string);

                    native_tool_tracker.upsert_activity(NativeToolActivity {
                        id: activity_id,
                        kind,
                        raw_type: "server_tool_use".to_string(),
                        provider: NativeToolProvider::Anthropic,
                        status: NativeToolStatus::InProgress,
                        output_index: Some(index as u64),
                        action: (kind == NativeToolKind::WebSearch).then(|| "search".to_string()),
                        query: initial_query.clone(),
                        queries: initial_query.map(|q| vec![q]),
                        target_url: None,
                        pattern: None,
                        sources: None,
                        code: None,
                        container_id: None,
                        outputs: None,
                        server_label: None,
                        tool_name: (!tool_name.is_empty()).then(|| tool_name.to_string()),
                        arguments_json: initial_arguments_json,
                        tools: None,
                        error: None,
                        prompt: None,
                        raw_item: (kind == NativeToolKind::Unknown)
                            .then(|| sanitize_raw_item(content_block))
                            .flatten(),
                    });
                } else if block_type == "web_search_tool_result" {
                    let tool_use_id = content_block
                        .get("tool_use_id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|value| !value.is_empty());
                    let activity_id = NativeToolTracker::anthropic_server_tool_id(tool_use_id, index);
                    let existing = native_tool_tracker.get_activity(&activity_id).cloned();
                    let raw_type = existing
                        .as_ref()
                        .map(|item| item.raw_type.clone())
                        .filter(|value| !value.is_empty())
                        .unwrap_or_else(|| "web_search_tool_result".to_string());

                    let (status, sources, error) =
                        parse_web_search_tool_result_content(content_block.get("content"));

                    native_tool_tracker.upsert_activity(NativeToolActivity {
                        id: activity_id,
                        kind: NativeToolKind::WebSearch,
                        raw_type,
                        provider: NativeToolProvider::Anthropic,
                        status,
                        output_index: existing
                            .as_ref()
                            .and_then(|item| item.output_index)
                            .or(Some(index as u64)),
                        action: Some("search".to_string()),
                        query: None,
                        queries: None,
                        target_url: None,
                        pattern: None,
                        sources,
                        code: None,
                        container_id: None,
                        outputs: None,
                        server_label: None,
                        tool_name: existing
                            .as_ref()
                            .and_then(|item| item.tool_name.clone())
                            .or_else(|| Some("web_search".to_string())),
                        arguments_json: None,
                        tools: None,
                        error,
                        prompt: None,
                        raw_item: None,
                    });
                } else if matches!(
                    block_type,
                    "text" | "thinking" | "redacted_thinking" | "tool_use"
                ) {
                    // Only replayable Anthropic blocks are captured. Server-side
                    // native tool blocks and unknown block types are never pushed
                    // into content_blocks or block_positions_by_index.
                    block_positions_by_index.insert(index, content_blocks.len());
                    content_blocks.push(content_block.clone());
                    if block_type == "text" {
                        if let Some(citations) =
                            content_block.get("citations").and_then(Value::as_array)
                        {
                            for citation in citations {
                                extract_anthropic_citation(citation, native_tool_tracker);
                            }
                        }
                    }
                }
            }
        }
        "content_block_stop" => {
            // Finalize tool input: parse the accumulated JSON fragments and
            // update the tool_use block's "input" field. input_json_delta only
            // sets "input" when the accumulated string already happens to be
            // valid JSON, so the authoritative value only exists once every
            // delta has arrived.
            let Some(index) = event_block_index(event) else {
                return Ok(());
            };
            if let Some(activity_id) = server_tool_block_indices.get(&index) {
                if let Some(activity) = native_tool_tracker.get_activity_mut(activity_id) {
                    sync_server_tool_query_from_arguments(activity);
                }
                return Ok(());
            }
            let Some(accumulated) = tool_input_json_by_index.get(&index) else {
                return Ok(());
            };
            match serde_json::from_str::<Value>(accumulated.as_str()) {
                Ok(input) => {
                    if let Some(block) =
                        block_at_index(content_blocks, block_positions_by_index, index)
                    {
                        if let Some(object) = block.as_object_mut() {
                            object.insert("input".to_string(), input);
                        }
                    }
                }
                Err(parse_err) => {
                    let tool_name = block_at_index(content_blocks, block_positions_by_index, index)
                        .and_then(|block| block.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("unknown");
                    tool_parse_errors.push(format!(
                        "tool={}, index={}, error={}, raw={}",
                        tool_name,
                        index,
                        parse_err,
                        truncate_utf8_safe(accumulated, 200)
                    ));
                }
            }
        }
        "content_block_delta" => {
            if let Some(delta) = event.get("delta") {
                let delta_type = delta
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let index = event_block_index(event);
                match delta_type {
                    "text_delta" => {
                        push_trimmed_string(delta.get("text"), content_chunks);
                        if let (Some(index), Some(text)) =
                            (index, delta.get("text").and_then(Value::as_str))
                        {
                            if let Some(block) =
                                block_at_index(content_blocks, block_positions_by_index, index)
                            {
                                append_block_text(block, "text", text);
                            }
                        }
                    }
                    "thinking_delta" => {
                        push_trimmed_string(delta.get("thinking"), thinking_chunks);
                        if let (Some(index), Some(text)) =
                            (index, delta.get("thinking").and_then(Value::as_str))
                        {
                            if let Some(block) =
                                block_at_index(content_blocks, block_positions_by_index, index)
                            {
                                append_block_text(block, "thinking", text);
                            }
                        }
                    }
                    "signature_delta" => {
                        // The signature must stay attached to the exact block it
                        // was issued for: the API rejects any reissue.
                        if let (Some(index), Some(signature)) = (
                            index,
                            delta
                                .get("signature")
                                .and_then(Value::as_str)
                                .filter(|signature| !signature.is_empty()),
                        ) {
                            if let Some(block) =
                                block_at_index(content_blocks, block_positions_by_index, index)
                            {
                                if let Some(object) = block.as_object_mut() {
                                    object.insert(
                                        "signature".to_string(),
                                        Value::String(signature.to_string()),
                                    );
                                }
                            }
                        }
                    }
                    "input_json_delta" => {
                        if let Some(index) = index {
                            if let Some(partial_json) = delta
                                .get("partial_json")
                                .and_then(Value::as_str)
                                .filter(|value| !value.is_empty())
                            {
                                tool_args_delta.push_str(partial_json);
                                if let Some(activity_id) = server_tool_block_indices.get(&index) {
                                    if let Some(activity) =
                                        native_tool_tracker.get_activity_mut(activity_id)
                                    {
                                        let buf =
                                            activity.arguments_json.get_or_insert_with(String::new);
                                        buf.push_str(partial_json);
                                        sync_server_tool_query_from_arguments(activity);
                                    }
                                    return Ok(());
                                }

                                let input_json = tool_input_json_by_index.entry(index).or_default();
                                input_json.push_str(partial_json);

                                // Best-effort intermediate parse for early UI
                                // updates; content_block_stop is authoritative.
                                if let Ok(input) =
                                    serde_json::from_str::<Value>(input_json.as_str())
                                {
                                    if let Some(block) = block_at_index(
                                        content_blocks,
                                        block_positions_by_index,
                                        index,
                                    ) {
                                        if let Some(object) = block.as_object_mut() {
                                            object.insert("input".to_string(), input);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    "citations_delta" => {
                        if let Some(citation) = delta.get("citation") {
                            extract_anthropic_citation(citation, native_tool_tracker);
                        }
                    }
                    _ => {}
                }
            }
        }
        "message_delta" => {
            if let Some(delta) = event.get("delta") {
                if let Some(stop_reason) = delta
                    .get("stop_reason")
                    .and_then(Value::as_str)
                    .filter(|value| !value.is_empty())
                {
                    *stream_finished = true;
                    *response_status = if stop_reason == "end_turn" {
                        "completed".to_string()
                    } else {
                        stop_reason.to_string()
                    };
                }
            }
            if let Some(usage) = event.get("usage").filter(|v| !v.is_null()) {
                apply_message_delta_usage(usage, token_usage);
            }
        }
        "error" => {
            let message = event
                .get("error")
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("Anthropic stream failed");
            return Err(Error::from_reason(message.to_string()));
        }
        _ => {}
    }

    Ok(())
}

fn sync_server_tool_query_from_arguments(activity: &mut NativeToolActivity) {
    let Some(raw) = activity.arguments_json.as_deref() else {
        return;
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(raw) else {
        return;
    };
    if let Some(query) = map
        .get("query")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        activity.query = Some(query.to_string());
        let queries = activity.queries.get_or_insert_with(Vec::new);
        if !queries.iter().any(|existing| existing == query) {
            queries.push(query.to_string());
        }
    }
}

fn parse_web_search_tool_result_content(
    content: Option<&Value>,
) -> (
    NativeToolStatus,
    Option<Vec<NativeToolSource>>,
    Option<String>,
) {
    match content {
        Some(Value::Array(items)) => {
            let mut sources = Vec::new();
            for item in items {
                let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();
                if !item_type.is_empty() && item_type != "web_search_result" {
                    continue;
                }
                let Some(url) = item
                    .get("url")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                else {
                    continue;
                };
                let title = item
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(ToString::to_string);
                let snippet = item
                    .get("snippet")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(ToString::to_string);
                sources.push(NativeToolSource {
                    title,
                    url: url.to_string(),
                    domain: None,
                    snippet,
                });
            }
            (
                NativeToolStatus::Completed,
                (!sources.is_empty()).then_some(sources),
                None,
            )
        }
        Some(Value::Object(err))
            if err.get("type").and_then(Value::as_str) == Some("web_search_tool_result_error")
                || err.get("error_code").is_some() =>
        {
            let error_code = err
                .get("error_code")
                .and_then(Value::as_str)
                .or_else(|| err.get("message").and_then(Value::as_str))
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .unwrap_or("web_search_tool_result_error")
                .to_string();
            (NativeToolStatus::Failed, None, Some(error_code))
        }
        _ => (NativeToolStatus::Completed, None, None),
    }
}

fn extract_anthropic_citation(citation: &Value, tracker: &mut NativeToolTracker) {
    let citation_type = citation
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if citation_type != "web_search_result_location" && citation.get("url").is_none() {
        return;
    }
    let url = citation
        .get("url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);
    let title = citation
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);
    let cited_text = citation
        .get("cited_text")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string);
    if url.is_none() && cited_text.is_none() {
        return;
    }
    tracker.add_citation(NativeToolCitation {
        id: String::new(),
        kind: NativeToolCitationKind::WebSearchResultLocation,
        url,
        title,
        domain: None,
        file_id: None,
        filename: None,
        container_id: None,
        start_index: None,
        end_index: None,
        quote: cited_text,
        text: None,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_tool_use_is_isolated_from_tool_calls_and_handles_results_and_citations() {
        let mut content_chunks = Vec::new();
        let mut thinking_chunks = Vec::new();
        let mut content_blocks = Vec::new();
        let mut block_positions_by_index = HashMap::new();
        let mut tool_input_json_by_index = HashMap::new();
        let mut server_tool_block_indices = HashMap::new();
        let mut tracker = NativeToolTracker::default();
        let mut response_id = String::new();
        let mut response_model = String::new();
        let mut response_status = String::from("completed");
        let mut token_usage = ChatTokenUsage::default();
        let mut tool_args_delta = String::new();
        let mut tool_parse_errors = Vec::new();
        let mut stream_finished = false;

        let sse = [
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_1","name":"web_search","input":{}}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"rust"}}"#,
            r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":" 2024\"}"}}"#,
            r#"data: {"type":"content_block_stop","index":0}"#,
            r#"data: {"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","tool_use_id":"srvtoolu_1","content":[{"type":"web_search_result","url":"https://www.rust-lang.org/","title":"Rust Programming Language","encrypted_content":"opaque"}]}}"#,
            r#"data: {"type":"content_block_stop","index":1}"#,
            r#"data: {"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}"#,
            r#"data: {"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Rust 2024 is available."}}"#,
            r#"data: {"type":"content_block_delta","index":2,"delta":{"type":"citations_delta","citation":{"type":"web_search_result_location","url":"https://www.rust-lang.org/","title":"Rust Programming Language","cited_text":"Rust 2024"}}}"#,
            r#"data: {"type":"content_block_stop","index":2}"#,
            r#"data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}"#,
        ];

        for block in sse {
            process_anthropic_sse_event_block(
                block,
                &mut content_chunks,
                &mut thinking_chunks,
                &mut content_blocks,
                &mut block_positions_by_index,
                &mut tool_input_json_by_index,
                &mut server_tool_block_indices,
                &mut tracker,
                &mut response_id,
                &mut response_model,
                &mut response_status,
                &mut token_usage,
                &mut tool_args_delta,
                &mut tool_parse_errors,
                &mut stream_finished,
            );
        }

        assert!(stream_finished);
        assert!(tool_input_json_by_index.is_empty());
        assert!(tool_parse_errors.is_empty());
        assert_eq!(content_blocks.len(), 1);
        assert_eq!(content_blocks[0]["type"], "text");
        assert_eq!(content_blocks[0]["text"], "Rust 2024 is available.");

        assert_eq!(tracker.activities().len(), 1);
        let activity = &tracker.activities()[0];
        assert_eq!(activity.id, "srvtoolu_1");
        assert_eq!(activity.kind, NativeToolKind::WebSearch);
        assert_eq!(activity.raw_type, "server_tool_use");
        assert_eq!(activity.status, NativeToolStatus::Completed);
        assert_eq!(activity.query.as_deref(), Some("rust 2024"));
        assert_eq!(activity.sources.as_ref().unwrap().len(), 1);
        assert_eq!(
            activity.sources.as_ref().unwrap()[0].url,
            "https://www.rust-lang.org/"
        );

        assert_eq!(tracker.citations().len(), 1);
        assert_eq!(
            tracker.citations()[0].kind,
            NativeToolCitationKind::WebSearchResultLocation
        );
        assert_eq!(
            tracker.citations()[0].url.as_deref(),
            Some("https://www.rust-lang.org/")
        );
        assert_eq!(tracker.citations()[0].quote.as_deref(), Some("Rust 2024"));
    }

    #[test]
    fn web_search_tool_result_error_and_inline_citations_and_mixed_client_tool_use() {
        let mut content_chunks = Vec::new();
        let mut thinking_chunks = Vec::new();
        let mut content_blocks = Vec::new();
        let mut block_positions_by_index = HashMap::new();
        let mut tool_input_json_by_index = HashMap::new();
        let mut server_tool_block_indices = HashMap::new();
        let mut tracker = NativeToolTracker::default();
        let mut response_id = String::new();
        let mut response_model = String::new();
        let mut response_status = String::from("completed");
        let mut token_usage = ChatTokenUsage::default();
        let mut tool_args_delta = String::new();
        let mut tool_parse_errors = Vec::new();
        let mut stream_finished = false;

        let sse = [
            r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_err","name":"web_search","input":{"query":"fail"}}}"#,
            r#"data: {"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","tool_use_id":"srvtoolu_err","content":{"type":"web_search_tool_result_error","error_code":"too_many_requests"}}}"#,
            r#"data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_client","name":"filesystem-read","input":{}}}"#,
            r#"data: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"README.md\"}"}}"#,
            r#"data: {"type":"content_block_stop","index":2}"#,
            r#"data: {"type":"content_block_start","index":3,"content_block":{"type":"text","text":"Check","citations":[{"type":"web_search_result_location","url":"https://example.com","title":"Example","cited_text":"Example snippet"}]}}"#,
        ];

        for block in sse {
            process_anthropic_sse_event_block(
                block,
                &mut content_chunks,
                &mut thinking_chunks,
                &mut content_blocks,
                &mut block_positions_by_index,
                &mut tool_input_json_by_index,
                &mut server_tool_block_indices,
                &mut tracker,
                &mut response_id,
                &mut response_model,
                &mut response_status,
                &mut token_usage,
                &mut tool_args_delta,
                &mut tool_parse_errors,
                &mut stream_finished,
            );
        }

        assert!(tool_parse_errors.is_empty());
        assert_eq!(content_blocks.len(), 2);
        assert_eq!(content_blocks[0]["type"], "tool_use");
        assert_eq!(content_blocks[0]["id"], "toolu_client");
        assert_eq!(content_blocks[1]["type"], "text");

        assert_eq!(tracker.activities().len(), 1);
        assert_eq!(tracker.activities()[0].status, NativeToolStatus::Failed);
        assert_eq!(
            tracker.activities()[0].error.as_deref(),
            Some("too_many_requests")
        );
        assert_eq!(tracker.citations().len(), 1);
        assert_eq!(
            tracker.citations()[0].url.as_deref(),
            Some("https://example.com")
        );
    }
}