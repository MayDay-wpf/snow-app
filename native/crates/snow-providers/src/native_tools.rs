//! Canonical native tool activity & citation protocol, configuration parsing,
//! request guards, and payload injection/deduplication helpers.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use snow_tools::contract::McpTool;

use crate::api::common::truncate_utf8_safe;
use crate::api::oauth::provider::{
    detect_provider_from_base_url, OAuthProfileMetadata, OAuthProviderId,
};
use crate::api::responses::ResponsesApiRequest;
use crate::storage::ApiConfigRecord;

pub const SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE: &str = "snow_native_tool_snapshot";
const RAW_ITEM_MAX_STRING_BYTES: usize = 8 * 1024;
const RAW_ITEM_MAX_DEPTH: usize = 6;
const RAW_ITEM_MAX_KEYS: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeToolKind {
    WebSearch,
    CodeInterpreter,
    ImageGeneration,
    FileSearch,
    VideoRead,
    ToolSearch,
    McpCall,
    McpListTools,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeToolStatus {
    InProgress,
    Completed,
    Failed,
    Incomplete,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeToolProvider {
    Responses,
    Gemini,
    Anthropic,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeToolSource {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeToolOutputType {
    Logs,
    Image,
    Text,
    File,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeToolOutputItem {
    #[serde(rename = "type")]
    pub item_type: NativeToolOutputType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_url: Option<String>,
    /// Persisted media library relative path (e.g. `image/YYYY-MM-DD/img-....png`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeToolCitationKind {
    UrlCitation,
    FileCitation,
    FilePath,
    ContainerFileCitation,
    GroundingSupport,
    WebSearchResultLocation,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeToolCitation {
    pub id: String,
    pub kind: NativeToolCitationKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_index: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_index: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeToolDiscoveredTool {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeToolActivity {
    pub id: String,
    pub kind: NativeToolKind,
    pub raw_type: String,
    pub provider: NativeToolProvider,
    pub status: NativeToolStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_index: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queries: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<NativeToolSource>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub container_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outputs: Option<Vec<NativeToolOutputItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arguments_json: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<NativeToolDiscoveredTool>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_item: Option<Map<String, Value>>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeToolEventsSnapshot {
    pub activities: Vec<NativeToolActivity>,
    pub citations: Vec<NativeToolCitation>,
}

type CitationDedupKey = (
    NativeToolCitationKind,
    Option<String>,
    Option<String>,
    Option<u64>,
    Option<u64>,
    Option<String>,
);

#[derive(Clone, Debug, Default)]
pub struct NativeToolTracker {
    activities: Vec<NativeToolActivity>,
    activity_index_by_id: HashMap<String, usize>,
    citations: Vec<NativeToolCitation>,
    citation_keys: HashSet<CitationDedupKey>,
}

impl NativeToolTracker {
    pub fn responses_item_id(explicit_id: Option<&str>, output_index: u64) -> String {
        explicit_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("resp-item-{output_index}"))
    }

    pub fn gemini_google_search_id() -> String {
        "gemini-google-search".to_string()
    }

    pub fn anthropic_server_tool_id(explicit_id: Option<&str>, index: usize) -> String {
        explicit_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("anthropic-server-tool-{index}"))
    }

    pub fn is_empty(&self) -> bool {
        self.activities.is_empty() && self.citations.is_empty()
    }

    pub fn clear(&mut self) {
        self.activities.clear();
        self.activity_index_by_id.clear();
        self.citations.clear();
        self.citation_keys.clear();
    }

    pub fn activities(&self) -> &[NativeToolActivity] {
        &self.activities
    }

    pub fn citations(&self) -> &[NativeToolCitation] {
        &self.citations
    }

    pub fn get_activity(&self, id: &str) -> Option<&NativeToolActivity> {
        self.activity_index_by_id
            .get(id)
            .and_then(|idx| self.activities.get(*idx))
    }

    pub fn get_activity_mut(&mut self, id: &str) -> Option<&mut NativeToolActivity> {
        let idx = *self.activity_index_by_id.get(id)?;
        self.activities.get_mut(idx)
    }

    /// Upsert an activity by `id`, preserving insertion order and merging
    /// non-empty fields in place so incremental deltas / Gemini multi-chunk
    /// grounding updates never drop prior metadata or create duplicates.
    pub fn upsert_activity(&mut self, mut incoming: NativeToolActivity) {
        if incoming.kind != NativeToolKind::Unknown {
            incoming.raw_item = None;
        }
        if let Some(sources) = incoming.sources.as_mut() {
            for source in sources {
                if source.domain.is_none() {
                    source.domain = extract_domain(&source.url);
                }
            }
        }

        if let Some(&idx) = self.activity_index_by_id.get(&incoming.id) {
            let existing = &mut self.activities[idx];
            existing.kind = incoming.kind;
            if !incoming.raw_type.is_empty() {
                existing.raw_type = incoming.raw_type;
            }
            existing.provider = incoming.provider;
            existing.status = incoming.status;
            if incoming.output_index.is_some() {
                existing.output_index = incoming.output_index;
            }
            if incoming.action.is_some() {
                existing.action = incoming.action;
            }
            if incoming.query.as_ref().is_some_and(|q| !q.is_empty()) {
                existing.query = incoming.query;
            }
            if let Some(new_queries) = incoming.queries.filter(|q| !q.is_empty()) {
                let merged = existing.queries.get_or_insert_with(Vec::new);
                for query in new_queries {
                    if !query.is_empty() && !merged.contains(&query) {
                        merged.push(query);
                    }
                }
                if existing.query.is_none() {
                    existing.query = merged.first().cloned();
                }
            }
            if incoming.target_url.as_ref().is_some_and(|u| !u.is_empty()) {
                existing.target_url = incoming.target_url;
            }
            if incoming.pattern.as_ref().is_some_and(|p| !p.is_empty()) {
                existing.pattern = incoming.pattern;
            }
            if let Some(new_sources) = incoming.sources.filter(|s| !s.is_empty()) {
                let merged = existing.sources.get_or_insert_with(Vec::new);
                for source in new_sources {
                    if let Some(prev) = merged.iter_mut().find(|s| s.url == source.url) {
                        if prev.title.is_none() {
                            prev.title = source.title;
                        }
                        if prev.domain.is_none() {
                            prev.domain = source.domain;
                        }
                        if prev.snippet.is_none() {
                            prev.snippet = source.snippet;
                        }
                    } else {
                        merged.push(source);
                    }
                }
            }
            if incoming.code.as_ref().is_some_and(|c| !c.is_empty()) {
                existing.code = incoming.code;
            }
            if incoming.container_id.as_ref().is_some_and(|c| !c.is_empty()) {
                existing.container_id = incoming.container_id;
            }
            if incoming.outputs.as_ref().is_some_and(|o| !o.is_empty()) {
                existing.outputs = incoming.outputs;
            }
            if incoming.server_label.as_ref().is_some_and(|s| !s.is_empty()) {
                existing.server_label = incoming.server_label;
            }
            if incoming.tool_name.as_ref().is_some_and(|t| !t.is_empty()) {
                existing.tool_name = incoming.tool_name;
            }
            if incoming.arguments_json.as_ref().is_some_and(|a| !a.is_empty()) {
                existing.arguments_json = incoming.arguments_json;
            }
            if incoming.tools.as_ref().is_some_and(|t| !t.is_empty()) {
                existing.tools = incoming.tools;
            }
            if incoming.error.as_ref().is_some_and(|e| !e.is_empty()) {
                existing.error = incoming.error;
            }
            if incoming.prompt.as_ref().is_some_and(|p| !p.is_empty()) {
                existing.prompt = incoming.prompt;
            }
            if incoming.kind == NativeToolKind::Unknown && incoming.raw_item.is_some() {
                existing.raw_item = incoming.raw_item;
            } else if incoming.kind != NativeToolKind::Unknown {
                existing.raw_item = None;
            }
        } else {
            let idx = self.activities.len();
            self.activity_index_by_id.insert(incoming.id.clone(), idx);
            self.activities.push(incoming);
        }
    }

    pub fn add_citation(&mut self, mut citation: NativeToolCitation) -> bool {
        if citation.domain.is_none() {
            if let Some(url) = citation.url.as_deref() {
                citation.domain = extract_domain(url);
            }
        }
        let key: CitationDedupKey = (
            citation.kind,
            citation.url.clone(),
            citation.file_id.clone(),
            citation.start_index,
            citation.end_index,
            citation.quote.clone(),
        );
        if !self.citation_keys.insert(key) {
            return false;
        }
        if citation.id.trim().is_empty() {
            citation.id = format!("cit-{}", self.citations.len() + 1);
        }
        self.citations.push(citation);
        true
    }

    /// Settle any remaining `in_progress` activities before finalizing/persisting
    /// so spinners never remain stuck across terminal outcomes.
    pub fn settle_in_progress(&mut self, failed: bool, completed: bool) {
        let target = if failed {
            NativeToolStatus::Failed
        } else if completed {
            NativeToolStatus::Completed
        } else {
            NativeToolStatus::Incomplete
        };
        for activity in &mut self.activities {
            if activity.status == NativeToolStatus::InProgress {
                activity.status = target;
            }
        }
    }

    pub fn to_snapshot(&self) -> NativeToolEventsSnapshot {
        NativeToolEventsSnapshot {
            activities: self.activities.clone(),
            citations: self.citations.clone(),
        }
    }

    pub fn to_snapshot_json(&self) -> Option<String> {
        if self.is_empty() {
            return None;
        }
        serde_json::to_string(&self.to_snapshot()).ok()
    }

    pub fn to_snapshot_block(&self, provider: NativeToolProvider) -> Option<Value> {
        if self.is_empty() {
            return None;
        }
        Some(json!({
            "type": SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE,
            "provider": provider,
            "activities": self.activities,
            "citations": self.citations,
        }))
    }

    pub fn to_content_blocks_json(&self, provider: NativeToolProvider) -> String {
        match self.to_snapshot_block(provider) {
            Some(block) => Value::Array(vec![block]).to_string(),
            None => "[]".to_string(),
        }
    }
}

/// Persist completed native `image_generation` and `code_interpreter` image outputs
/// into `image_library` and replace inline base64 `data_url` payloads in both
/// `native_tool_events_json` and `content_blocks_json` with lightweight `path` references.
///
/// Never persists `in_progress`, `incomplete`, or `failed` partial previews.
pub fn persist_native_tool_images_in_snapshot(
    database_path: &std::path::Path,
    native_tool_events_json: &mut Option<String>,
    content_blocks_json: &mut String,
    model: &str,
    provider: &str,
    conversation_id: Option<&str>,
) {
    let Some(snapshot_str) = native_tool_events_json.as_deref() else {
        return;
    };
    let Ok(mut snapshot) = serde_json::from_str::<NativeToolEventsSnapshot>(snapshot_str) else {
        return;
    };

    let mut changed = false;
    for activity in &mut snapshot.activities {
        if activity.status != NativeToolStatus::Completed {
            continue;
        }
        let source_kind = match activity.kind {
            NativeToolKind::ImageGeneration => "native_imagegen",
            NativeToolKind::CodeInterpreter => "code_interpreter",
            _ => continue,
        };
        let Some(outputs) = activity.outputs.as_mut() else {
            continue;
        };
        let prompt = activity.prompt.as_deref().unwrap_or("");
        for output in outputs.iter_mut() {
            if output.item_type != NativeToolOutputType::Image || output.path.is_some() {
                continue;
            }
            let Some(data_url) = output.data_url.as_deref() else {
                continue;
            };
            if !data_url.trim_start().starts_with("data:image/") {
                continue;
            }
            match snow_storage::media_library::persist_data_url_to_library(
                database_path,
                data_url,
                snow_storage::media_library::PersistMediaMeta {
                    prompt,
                    model,
                    provider,
                    source_kind,
                    conversation_id,
                },
            ) {
                Ok(Some(asset)) => {
                    output.path = Some(asset.relative_path);
                    output.mime_type = Some(asset.mime_type);
                    if output.filename.is_none() {
                        output.filename = Some(asset.file_name);
                    }
                    output.data_url = None;
                    changed = true;
                }
                Ok(None) => {}
                Err(error) => {
                    eprintln!("[native-tools] failed to persist image output: {error}");
                }
            }
        }
    }

    if !changed {
        return;
    }

    if let Ok(updated_snapshot) = serde_json::to_string(&snapshot) {
        *native_tool_events_json = Some(updated_snapshot);
    }

    if let Ok(mut blocks) = serde_json::from_str::<Value>(content_blocks_json) {
        if let Some(arr) = blocks.as_array_mut() {
            if let Ok(activities_val) = serde_json::to_value(&snapshot.activities) {
                for block in arr.iter_mut() {
                    if block.get("type").and_then(Value::as_str)
                        == Some(SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE)
                    {
                        block["activities"] = activities_val.clone();
                    }
                }
                if let Ok(updated_blocks) = serde_json::to_string(&blocks) {
                    *content_blocks_json = updated_blocks;
                }
            }
        }
    }
}

pub fn extract_domain(raw_url: &str) -> Option<String> {
    let parsed = url::Url::parse(raw_url.trim()).ok()?;
    let host = parsed.host_str()?.trim();
    if host.is_empty() {
        return None;
    }
    Some(host.strip_prefix("www.").unwrap_or(host).to_string())
}

pub fn normalize_image_data_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with("data:")
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
    {
        trimmed.to_string()
    } else {
        format!("data:image/png;base64,{trimmed}")
    }
}

pub fn sanitize_raw_item(item: &Value) -> Option<Map<String, Value>> {
    let Value::Object(object) = item else {
        return None;
    };
    Some(sanitize_map(object, 0))
}

fn sanitize_map(map: &Map<String, Value>, depth: usize) -> Map<String, Value> {
    let mut out = Map::new();
    if depth >= RAW_ITEM_MAX_DEPTH {
        return out;
    }
    for (key, value) in map.iter().take(RAW_ITEM_MAX_KEYS) {
        out.insert(key.clone(), sanitize_value(value, depth + 1));
    }
    out
}

fn sanitize_value(value: &Value, depth: usize) -> Value {
    match value {
        Value::String(text) => {
            if text.len() <= RAW_ITEM_MAX_STRING_BYTES {
                Value::String(text.clone())
            } else {
                let prefix = truncate_utf8_safe(text, RAW_ITEM_MAX_STRING_BYTES);
                Value::String(format!("{prefix}... [truncated, {} bytes]", text.len()))
            }
        }
        Value::Array(items) => {
            if depth >= RAW_ITEM_MAX_DEPTH {
                Value::Array(Vec::new())
            } else {
                Value::Array(
                    items
                        .iter()
                        .take(RAW_ITEM_MAX_KEYS)
                        .map(|item| sanitize_value(item, depth + 1))
                        .collect(),
                )
            }
        }
        Value::Object(map) => Value::Object(sanitize_map(map, depth)),
        other => other.clone(),
    }
}

// ---------------------------------------------------------------------------
// Configuration parsing & request overrides
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WebSearchMode {
    #[default]
    Off,
    Cached,
    Live,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ResponsesNativeToolsConfig {
    pub web_search: WebSearchMode,
    pub image_generation: bool,
    pub video_read: bool,
    pub tool_search: bool,
    pub apply_patch: bool,
}

fn parse_web_search_mode(value: &Value) -> Option<WebSearchMode> {
    match value {
        Value::Bool(true) => Some(WebSearchMode::Live),
        Value::Bool(false) => Some(WebSearchMode::Off),
        Value::String(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "off" | "false" | "disabled" => Some(WebSearchMode::Off),
            "cached" => Some(WebSearchMode::Cached),
            "live" | "true" | "enabled" => Some(WebSearchMode::Live),
            _ => None,
        },
        _ => None,
    }
}

fn apply_responses_native_tools_object(
    config: &mut ResponsesNativeToolsConfig,
    obj: &Map<String, Value>,
) {
    if let Some(val) = obj.get("webSearch").or_else(|| obj.get("web_search")) {
        if let Some(mode) = parse_web_search_mode(val) {
            config.web_search = mode;
        }
    }
    if let Some(val) = obj
        .get("imageGeneration")
        .or_else(|| obj.get("image_generation"))
        .and_then(Value::as_bool)
    {
        config.image_generation = val;
    }
    if let Some(val) = obj
        .get("videoRead")
        .or_else(|| obj.get("video_read"))
        .and_then(Value::as_bool)
    {
        config.video_read = val;
    }
    if let Some(val) = obj
        .get("toolSearch")
        .or_else(|| obj.get("tool_search"))
        .and_then(Value::as_bool)
    {
        config.tool_search = val;
    }
    if let Some(val) = obj
        .get("applyPatch")
        .or_else(|| obj.get("apply_patch"))
        .and_then(Value::as_bool)
    {
        config.apply_patch = val;
    }
}

pub fn parse_responses_native_tools_config(config_json: &str) -> ResponsesNativeToolsConfig {
    let mut config = ResponsesNativeToolsConfig::default();
    let Ok(parsed) = serde_json::from_str::<Value>(config_json) else {
        return config;
    };
    let Some(obj) = parsed
        .get("snowcfg")
        .and_then(|snowcfg| snowcfg.get("responsesNativeTools"))
        .and_then(Value::as_object)
    else {
        return config;
    };
    apply_responses_native_tools_object(&mut config, obj);
    config
}

fn parse_request_override_object(request: &ResponsesApiRequest) -> Option<Map<String, Value>> {
    let raw = request
        .responses_native_tools_json
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let parsed: Value = serde_json::from_str(raw).ok()?;
    parsed.as_object().cloned().filter(|obj| !obj.is_empty())
}

fn is_guarded_lightweight_request(request: &ResponsesApiRequest) -> bool {
    request.skip_context.unwrap_or(false)
        || request.disable_tools.unwrap_or(false)
        || request.context_compaction.unwrap_or(false)
}

fn has_strict_tool_allowlist(request: &ResponsesApiRequest) -> bool {
    request.has_allowed_tools() || request.is_sub_agent_request()
}

pub fn resolve_effective_responses_native_tools(
    api_config: &ApiConfigRecord,
    request: &ResponsesApiRequest,
) -> Option<ResponsesNativeToolsConfig> {
    if is_guarded_lightweight_request(request) {
        return None;
    }
    let override_obj = parse_request_override_object(request);
    if has_strict_tool_allowlist(request) && override_obj.is_none() {
        return None;
    }

    let mut effective = if has_strict_tool_allowlist(request) {
        // Strict allowlist requests skip profile-level native tools and only
        // apply explicit request-level overrides.
        ResponsesNativeToolsConfig::default()
    } else {
        parse_responses_native_tools_config(&api_config.config_json)
    };
    if let Some(obj) = override_obj {
        apply_responses_native_tools_object(&mut effective, &obj);
    }
    Some(effective)
}

pub fn is_video_read_enabled_for_request(
    api_config: &ApiConfigRecord,
    request: &ResponsesApiRequest,
) -> bool {
    resolve_effective_responses_native_tools(api_config, request)
        .is_some_and(|cfg| cfg.video_read)
}

pub fn parse_anthropic_web_search_enabled(config_json: &str) -> bool {
    serde_json::from_str::<Value>(config_json)
        .ok()
        .and_then(|parsed| parsed.get("snowcfg")?.get("anthropicWebSearch")?.as_bool())
        .unwrap_or(false)
}

pub fn parse_google_search_enabled(config_json: &str) -> bool {
    serde_json::from_str::<Value>(config_json)
        .ok()
        .and_then(|parsed| parsed.get("snowcfg")?.get("googleSearch")?.as_bool())
        .unwrap_or(false)
}

pub fn resolve_effective_anthropic_web_search(
    api_config: &ApiConfigRecord,
    request: &ResponsesApiRequest,
) -> bool {
    if is_guarded_lightweight_request(request) {
        return false;
    }
    let override_obj = parse_request_override_object(request);
    if has_strict_tool_allowlist(request) && override_obj.is_none() {
        return false;
    }
    if let Some(obj) = override_obj {
        if let Some(mode) = obj
            .get("webSearch")
            .or_else(|| obj.get("web_search"))
            .and_then(parse_web_search_mode)
        {
            return mode != WebSearchMode::Off;
        }
        if let Some(enabled) = obj
            .get("anthropicWebSearch")
            .or_else(|| obj.get("anthropic_web_search"))
            .and_then(Value::as_bool)
        {
            return enabled;
        }
    }
    if has_strict_tool_allowlist(request) {
        return false;
    }
    parse_anthropic_web_search_enabled(&api_config.config_json)
}

pub fn resolve_effective_google_search(
    api_config: &ApiConfigRecord,
    request: &ResponsesApiRequest,
) -> bool {
    if is_guarded_lightweight_request(request) {
        return false;
    }
    let override_obj = parse_request_override_object(request);
    if has_strict_tool_allowlist(request) && override_obj.is_none() {
        return false;
    }
    if let Some(obj) = override_obj {
        if let Some(mode) = obj
            .get("webSearch")
            .or_else(|| obj.get("web_search"))
            .and_then(parse_web_search_mode)
        {
            return mode != WebSearchMode::Off;
        }
        if let Some(enabled) = obj
            .get("googleSearch")
            .or_else(|| obj.get("google_search"))
            .and_then(Value::as_bool)
        {
            return enabled;
        }
    }
    if has_strict_tool_allowlist(request) {
        return false;
    }
    parse_google_search_enabled(&api_config.config_json)
}

pub fn is_codex_oauth_endpoint(api_config: &ApiConfigRecord) -> bool {
    if detect_provider_from_base_url(&api_config.base_url) == Some(OAuthProviderId::Codex) {
        return true;
    }
    OAuthProfileMetadata::from_config_json(&api_config.config_json)
        .is_some_and(|metadata| metadata.provider == OAuthProviderId::Codex)
}

pub fn is_official_openai_api_endpoint(api_config: &ApiConfigRecord) -> bool {
    if is_codex_oauth_endpoint(api_config) {
        return false;
    }
    let trimmed = api_config.base_url.trim();
    if trimmed.is_empty() {
        return api_config.base_url_mode.trim() != "endpoint";
    }
    url::Url::parse(trimmed)
        .ok()
        .and_then(|url| url.host_str().map(|host| host.eq_ignore_ascii_case("api.openai.com")))
        .unwrap_or(false)
}

fn is_core_eager_function_tool(name: &str) -> bool {
    const CORE_PREFIXES: &[&str] = &[
        "filesystem-",
        "grep-",
        "bash-",
        "terminal-",
        "codebase-",
        "todo-",
        "user_interaction-",
        "decision-",
        "toolSearch-",
        "tool_search-",
    ];
    CORE_PREFIXES.iter().any(|prefix| name.starts_with(prefix))
}

fn tool_is_deferred(tool: &Value) -> bool {
    if tool.get("defer_loading").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if tool.get("type").and_then(Value::as_str) == Some("namespace") {
        return tool
            .get("tools")
            .and_then(Value::as_array)
            .is_some_and(|items| {
                items
                    .iter()
                    .any(|item| item.get("defer_loading").and_then(Value::as_bool) == Some(true))
            });
    }
    false
}

/// Mark secondary/external `function` tools with `"defer_loading": true` when
/// OpenAI Responses native `tool_search` is enabled, keeping core workspace
/// tools eagerly loaded. Returns the total count of deferred tools.
pub fn apply_responses_tool_search_deferral(tools: &mut [Value]) -> usize {
    for tool in tools.iter_mut() {
        let Some(obj) = tool.as_object_mut() else {
            continue;
        };
        if obj.get("type").and_then(Value::as_str) != Some("function") {
            continue;
        }
        if obj.contains_key("defer_loading") {
            continue;
        }
        let name = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !name.is_empty() && !is_core_eager_function_tool(name) {
            obj.insert("defer_loading".to_string(), Value::Bool(true));
        }
    }
    tools.iter().filter(|tool| tool_is_deferred(tool)).count()
}

/// Remove `{"type": "tool_search"}` if no tool in `tools` has `defer_loading: true`.
/// OpenAI Responses / Codex rejects `tools.tool_search` with 400 when 0 tools are deferred.
pub fn prune_tool_search_without_deferred_tools(tools: &mut Vec<Value>) {
    if !tools.iter().any(tool_is_deferred) {
        tools.retain(|tool| tool.get("type").and_then(Value::as_str) != Some("tool_search"));
    }
}

pub fn build_apply_patch_function_tool() -> Value {
    json!({
        "type": "function",
        "name": "filesystem-apply_patch",
        "description": "Apply a structured V4A diff patch to create, update, or delete a local file. For update_file, provide @@ hunks with ' ' context lines, '-' removed lines, and '+' added lines.",
        "parameters": {
            "type": "object",
            "properties": {
                "operation": {
                    "type": "object",
                    "description": "Patch operation to apply on disk.",
                    "properties": {
                        "type": {
                            "type": "string",
                            "enum": ["create_file", "update_file", "delete_file"],
                            "description": "Operation kind."
                        },
                        "path": {
                            "type": "string",
                            "description": "Absolute or workspace-relative file path."
                        },
                        "diff": {
                            "type": "string",
                            "description": "V4A diff hunks for update_file, or file content (optionally '+' prefixed per line) for create_file. Omit for delete_file."
                        }
                    },
                    "required": ["type", "path"]
                }
            },
            "required": ["operation"]
        }
    })
}

pub fn build_responses_native_tools(
    api_config: &ApiConfigRecord,
    request: &ResponsesApiRequest,
    has_video_input: bool,
) -> Vec<Value> {
    let Some(cfg) = resolve_effective_responses_native_tools(api_config, request) else {
        return Vec::new();
    };
    let mut tools = Vec::new();
    match cfg.web_search {
        WebSearchMode::Off => {}
        WebSearchMode::Live => {
            if is_codex_oauth_endpoint(api_config) {
                tools.push(json!({
                    "type": "web_search",
                    "external_web_access": true,
                }));
            } else {
                tools.push(json!({
                    "type": "web_search",
                }));
            }
        }
        WebSearchMode::Cached => {
            tools.push(json!({
                "type": "web_search",
                "external_web_access": false,
            }));
        }
    }
    if cfg.image_generation {
        if is_official_openai_api_endpoint(api_config) {
            tools.push(json!({
                "type": "image_generation",
                "partial_images": 2,
            }));
        } else {
            tools.push(json!({
                "type": "image_generation",
            }));
        }
    }
    if cfg.video_read && has_video_input {
        tools.push(json!({
            "type": "video_read",
        }));
    }
    if cfg.tool_search {
        tools.push(json!({
            "type": "tool_search",
        }));
    }
    if cfg.apply_patch {
        if is_official_openai_api_endpoint(api_config) {
            tools.push(json!({
                "type": "apply_patch",
            }));
        } else {
            tools.push(build_apply_patch_function_tool());
        }
    }
    tools
}

fn json_array_whitelists_local_websearch(raw: Option<&str>) -> bool {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    items.iter().any(|item| {
        item.as_str()
            .map(str::trim)
            .is_some_and(|name| name == "websearch" || name.starts_with("websearch-"))
    })
}

pub(crate) fn filter_local_websearch_tools_if_native_active(
    tools: Vec<McpTool>,
    request: &ResponsesApiRequest,
    api_config: &ApiConfigRecord,
    provider: NativeToolProvider,
) -> Vec<McpTool> {
    let native_web_search_active = match provider {
        NativeToolProvider::Responses => resolve_effective_responses_native_tools(api_config, request)
            .is_some_and(|cfg| cfg.web_search != WebSearchMode::Off),
        NativeToolProvider::Gemini => resolve_effective_google_search(api_config, request),
        NativeToolProvider::Anthropic => resolve_effective_anthropic_web_search(api_config, request),
    };
    if !native_web_search_active {
        return tools;
    }
    if json_array_whitelists_local_websearch(request.allowed_tools_json.as_deref())
        || json_array_whitelists_local_websearch(request.sub_agent_tools_json.as_deref())
    {
        return tools;
    }
    tools
        .into_iter()
        .filter(|tool| tool.server_id != "websearch")
        .collect()
}

fn singleton_native_tool_group(tool: &Value) -> Option<&'static str> {
    match tool.get("type").and_then(Value::as_str)? {
        "web_search" | "web_search_preview" | "web_search_preview_2025_03_11" => {
            Some("web_search")
        }
        "code_interpreter" => Some("code_interpreter"),
        "image_generation" => Some("image_generation"),
        "file_search" => Some("file_search"),
        "video_read" => Some("video_read"),
        "tool_search" => Some("tool_search"),
        "apply_patch" => Some("apply_patch"),
        _ => None,
    }
}

/// Remove earlier duplicate singleton native tool objects (`web_search*`,
/// `code_interpreter`, `image_generation`, `file_search`, `video_read`) after
/// `paramOverride` is applied, keeping the last entry while preserving all
/// `function`, `custom`, and `mcp` entries in place.
pub fn deduplicate_responses_native_tools_in_payload(payload: &mut Value) {
    let Some(tools) = payload.get_mut("tools").and_then(Value::as_array_mut) else {
        return;
    };
    if tools.len() > 1 {
        let mut last_index_by_group: HashMap<&'static str, usize> = HashMap::new();
        for (idx, tool) in tools.iter().enumerate() {
            if let Some(group) = singleton_native_tool_group(tool) {
                last_index_by_group.insert(group, idx);
            }
        }
        if !last_index_by_group.is_empty() {
            let mut idx = 0usize;
            tools.retain(|tool| {
                let keep = match singleton_native_tool_group(tool) {
                    Some(group) => last_index_by_group.get(group).copied() == Some(idx),
                    None => true,
                };
                idx += 1;
                keep
            });
        }
    }
    prune_tool_search_without_deferred_tools(tools);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_api_config(base_url: &str, config_json: &str) -> ApiConfigRecord {
        ApiConfigRecord {
            id: "cfg-1".to_string(),
            profile_name: "test".to_string(),
            display_name: "Test".to_string(),
            is_active: true,
            base_url: base_url.to_string(),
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
    fn tracker_upserts_deduplicates_citations_and_settles_in_progress() {
        let mut tracker = NativeToolTracker::default();
        let id = NativeToolTracker::responses_item_id(None, 2);
        assert_eq!(id, "resp-item-2");

        tracker.upsert_activity(NativeToolActivity {
            id: id.clone(),
            kind: NativeToolKind::WebSearch,
            raw_type: "web_search_call".to_string(),
            provider: NativeToolProvider::Responses,
            status: NativeToolStatus::InProgress,
            output_index: Some(2),
            action: Some("search".to_string()),
            query: Some("rust".to_string()),
            queries: Some(vec!["rust".to_string()]),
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
        });

        // Update in place
        tracker.upsert_activity(NativeToolActivity {
            id: id.clone(),
            kind: NativeToolKind::WebSearch,
            raw_type: "web_search_call".to_string(),
            provider: NativeToolProvider::Responses,
            status: NativeToolStatus::InProgress,
            output_index: Some(2),
            action: Some("search".to_string()),
            query: None,
            queries: None,
            target_url: None,
            pattern: None,
            sources: Some(vec![NativeToolSource {
                title: Some("Rust".to_string()),
                url: "https://www.rust-lang.org/".to_string(),
                domain: None,
                snippet: None,
            }]),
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
        });
        assert_eq!(tracker.activities().len(), 1);
        assert_eq!(
            tracker.activities()[0].queries.as_deref(),
            Some(&["rust".to_string()][..])
        );
        assert_eq!(
            tracker.activities()[0].sources.as_ref().unwrap()[0].domain.as_deref(),
            Some("rust-lang.org")
        );

        let c1 = NativeToolCitation {
            id: String::new(),
            kind: NativeToolCitationKind::UrlCitation,
            url: Some("https://www.rust-lang.org/".to_string()),
            title: Some("Rust".to_string()),
            domain: None,
            file_id: None,
            filename: None,
            container_id: None,
            start_index: Some(0),
            end_index: Some(10),
            quote: None,
            text: None,
        };
        assert!(tracker.add_citation(c1.clone()));
        assert!(!tracker.add_citation(c1));
        assert_eq!(tracker.citations().len(), 1);
        assert_eq!(tracker.citations()[0].id, "cit-1");

        tracker.settle_in_progress(false, false);
        assert_eq!(tracker.activities()[0].status, NativeToolStatus::Incomplete);

        let blocks = tracker.to_content_blocks_json(NativeToolProvider::Responses);
        let parsed: Value = serde_json::from_str(&blocks).unwrap();
        assert_eq!(parsed.as_array().unwrap().len(), 1);
        assert_eq!(
            parsed[0]["type"].as_str(),
            Some(SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE)
        );
    }

    #[test]
    fn config_parsing_tolerates_aliases_and_request_overrides() {
        let cfg = parse_responses_native_tools_config(
            r#"{"snowcfg":{"responsesNativeTools":{"webSearch":true,"toolSearch":true,"applyPatch":true,"videoRead":true}}}"#,
        );
        assert_eq!(cfg.web_search, WebSearchMode::Live);
        assert!(!cfg.image_generation);
        assert!(cfg.video_read);
        assert!(cfg.tool_search);
        assert!(cfg.apply_patch);

        let api_cfg = base_api_config(
            "https://api.openai.com/v1",
            r#"{"snowcfg":{"responsesNativeTools":{"webSearch":"cached","imageGeneration":true}}}"#,
        );
        let mut req = base_request();
        req.responses_native_tools_json = Some(r#"{"webSearch":"live"}"#.to_string());
        let tools = build_responses_native_tools(&api_cfg, &req, false);
        assert_eq!(
            tools,
            vec![
                json!({"type": "web_search"}),
                json!({"type": "image_generation"}),
            ]
        );
    }

    #[test]
    fn codex_oauth_detection_and_guards() {
        let codex_by_url = base_api_config(
            "https://chatgpt.com/backend-api/codex",
            r#"{"snowcfg":{"responsesNativeTools":{"webSearch":"live"}}}"#,
        );
        assert!(is_codex_oauth_endpoint(&codex_by_url));
        let req = base_request();
        assert_eq!(
            build_responses_native_tools(&codex_by_url, &req, false),
            vec![json!({"type": "web_search", "external_web_access": true})]
        );

        let codex_by_legacy = base_api_config(
            "https://relay.example.com/v1",
            r#"{"codexOAuth":{"refreshToken":"rt"},"snowcfg":{"responsesNativeTools":{"webSearch":"live"}}}"#,
        );
        assert!(is_codex_oauth_endpoint(&codex_by_legacy));

        let mut guarded = base_request();
        guarded.skip_context = Some(true);
        assert!(build_responses_native_tools(&codex_by_url, &guarded, false).is_empty());

        guarded.skip_context = None;
        guarded.disable_tools = Some(true);
        assert!(build_responses_native_tools(&codex_by_url, &guarded, false).is_empty());

        guarded.disable_tools = None;
        guarded.context_compaction = Some(true);
        assert!(build_responses_native_tools(&codex_by_url, &guarded, false).is_empty());

        guarded.context_compaction = None;
        guarded.allowed_tools_json = Some(r#"["filesystem-read"]"#.to_string());
        assert!(build_responses_native_tools(&codex_by_url, &guarded, false).is_empty());

        guarded.responses_native_tools_json = Some(r#"{"webSearch":"cached"}"#.to_string());
        assert_eq!(
            build_responses_native_tools(&codex_by_url, &guarded, false),
            vec![json!({"type": "web_search", "external_web_access": false})]
        );
    }

    #[test]
    fn filter_local_websearch_and_deduplicate_param_overrides() {
        let api_cfg = base_api_config(
            "https://api.openai.com/v1",
            r#"{"snowcfg":{"responsesNativeTools":{"webSearch":"live"}}}"#,
        );
        let mcp_tools = vec![
            McpTool {
                server_id: "websearch".to_string(),
                name: "search".to_string(),
                description: "web".to_string(),
                input_schema: json!({}),
            },
            McpTool {
                server_id: "filesystem".to_string(),
                name: "read".to_string(),
                description: "fs".to_string(),
                input_schema: json!({}),
            },
        ];
        let req = base_request();
        let filtered = filter_local_websearch_tools_if_native_active(
            mcp_tools.clone(),
            &req,
            &api_cfg,
            NativeToolProvider::Responses,
        );
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].server_id, "filesystem");

        // Explicit whitelist keeps local websearch
        let mut whitelisted = base_request();
        whitelisted.allowed_tools_json = Some(r#"["websearch-search"]"#.to_string());
        whitelisted.responses_native_tools_json = Some(r#"{"webSearch":"live"}"#.to_string());
        let kept = filter_local_websearch_tools_if_native_active(
            mcp_tools,
            &whitelisted,
            &api_cfg,
            NativeToolProvider::Responses,
        );
        assert_eq!(kept.len(), 2);

        let mut payload = json!({
            "tools": [
                {"type": "function", "name": "fs_read"},
                {"type": "web_search"},
                {"type": "mcp", "server_label": "deepwiki"},
                {"type": "web_search_preview", "search_context_size": "high"},
                {"type": "custom", "name": "apply_patch"}
            ]
        });
        deduplicate_responses_native_tools_in_payload(&mut payload);
        let tools = payload["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 4);
        assert_eq!(tools[0]["name"], "fs_read");
        assert_eq!(tools[1]["type"], "mcp");
        assert_eq!(tools[2]["type"], "web_search_preview");
        assert_eq!(tools[3]["name"], "apply_patch");
    }

    #[test]
    fn builds_and_deduplicates_tool_search_and_apply_patch() {
        let api_cfg = base_api_config(
            "https://api.openai.com/v1",
            r#"{"snowcfg":{"responsesNativeTools":{"toolSearch":true,"applyPatch":true}}}"#,
        );
        let tools = build_responses_native_tools(&api_cfg, &base_request(), false);
        assert_eq!(
            tools,
            vec![json!({"type": "tool_search"}), json!({"type": "apply_patch"})]
        );

        let sub2api_cfg = base_api_config(
            "https://sub2api.example/v1",
            r#"{"snowcfg":{"responsesNativeTools":{"toolSearch":true,"applyPatch":true}}}"#,
        );
        let sub2api_tools = build_responses_native_tools(&sub2api_cfg, &base_request(), false);
        assert_eq!(sub2api_tools.len(), 2);
        assert_eq!(sub2api_tools[0], json!({"type": "tool_search"}));
        assert_eq!(sub2api_tools[1]["type"], "function");
        assert_eq!(sub2api_tools[1]["name"], "filesystem-apply_patch");

        let codex_cfg = base_api_config(
            "https://chatgpt.com/backend-api/codex",
            r#"{"snowcfg":{"responsesNativeTools":{"applyPatch":true}}}"#,
        );
        let codex_tools = build_responses_native_tools(&codex_cfg, &base_request(), false);
        assert_eq!(codex_tools.len(), 1);
        assert_eq!(codex_tools[0]["type"], "function");
        assert_eq!(codex_tools[0]["name"], "filesystem-apply_patch");

        let mut payload_with_deferred = json!({
            "tools": [
                {"type": "function", "name": "browser-open", "defer_loading": true},
                {"type": "tool_search"},
                {"type": "apply_patch"},
                {"type": "tool_search"},
                {"type": "apply_patch"}
            ]
        });
        deduplicate_responses_native_tools_in_payload(&mut payload_with_deferred);
        assert_eq!(payload_with_deferred["tools"].as_array().unwrap().len(), 3);

        let mut payload_without_deferred = json!({
            "tools": [
                {"type": "tool_search"}
            ]
        });
        deduplicate_responses_native_tools_in_payload(&mut payload_without_deferred);
        assert!(payload_without_deferred["tools"].as_array().unwrap().is_empty());
    }

    #[test]
    fn sanitize_raw_item_bounds_large_strings() {
        let big = "x".repeat(RAW_ITEM_MAX_STRING_BYTES + 100);
        let item = json!({"type": "custom_call", "payload": big, "ok": "small"});
        let sanitized = sanitize_raw_item(&item).unwrap();
        assert_eq!(sanitized["ok"], "small");
        let bounded = sanitized["payload"].as_str().unwrap();
        assert!(bounded.len() < RAW_ITEM_MAX_STRING_BYTES + 64);
        assert!(bounded.contains("[truncated"));
    }
}
