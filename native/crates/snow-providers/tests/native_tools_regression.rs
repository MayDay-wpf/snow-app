use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use base64::Engine;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

use snow_providers::anthropic::create_anthropic_response_stream;
use snow_providers::context_port;
use snow_providers::gemini::create_gemini_response_stream;
use snow_providers::gemini::payload::should_include_gemini_google_search_for_request;
use snow_providers::native_tools::{
    build_responses_native_tools, deduplicate_responses_native_tools_in_payload,
    is_codex_oauth_endpoint, parse_responses_native_tools_config,
    resolve_effective_anthropic_web_search, resolve_effective_google_search,
    resolve_effective_responses_native_tools, sanitize_raw_item, WebSearchMode,
    SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE,
};
use snow_providers::responses::{
    create_response_stream_with_context, ResponsesApiMessage, ResponsesApiRequest,
};
use snow_storage::chat_conversations::{
    delete_conversation, list_chat_messages, load_context_messages, store_chat_exchange,
    store_failed_chat_exchange, ChatContextMessage, StoreChatExchangeInput, ORIGIN_USER,
};
use snow_storage::media::{
    persist_inline_media_to_disk, MAX_INLINE_MEDIA_BYTES, MAX_PRESERVED_IMAGE_DATA_URL_CHARS,
    OMITTED_MEDIA_MARKER,
};
use snow_storage::tags::parse_chat_message_content;
use snow_storage_core::database::open_connection;
use snow_storage_core::models::ApiConfigRecord;
use snow_tools::conversation::{ConversationContextRequest, PreparedConversationRequest};

// ---------------------------------------------------------------------------
// Test database & context_port harness (strictly isolated under temp_dir)
// ---------------------------------------------------------------------------

static GLOBAL_TEST_DB: OnceLock<PathBuf> = OnceLock::new();
static PORTS_REGISTERED: OnceLock<()> = OnceLock::new();

fn init_test_db_schema(db_path: &Path) {
    if let Some(parent) = db_path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    let conn = open_connection(db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS system_settings (
           id TEXT PRIMARY KEY NOT NULL,
           setting_name TEXT NOT NULL,
           setting_code TEXT NOT NULL UNIQUE,
           setting_value TEXT NOT NULL,
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS mcp_server_configs (
           id TEXT PRIMARY KEY NOT NULL,
           server_id TEXT NOT NULL UNIQUE,
           name TEXT NOT NULL DEFAULT '',
           transport_type TEXT NOT NULL DEFAULT 'stdio',
           url TEXT NOT NULL DEFAULT '',
           command TEXT NOT NULL DEFAULT '',
           args_json TEXT NOT NULL DEFAULT '[]',
           env_json TEXT NOT NULL DEFAULT '{}',
           headers_json TEXT NOT NULL DEFAULT '{}',
           oauth INTEGER NOT NULL DEFAULT 0,
           defer_loading INTEGER NOT NULL DEFAULT 0,
           enabled INTEGER NOT NULL DEFAULT 1,
           timeout_ms INTEGER,
           sort_order INTEGER NOT NULL DEFAULT 0,
           source TEXT NOT NULL DEFAULT 'manual',
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS app_plugins (
           plugin_id TEXT PRIMARY KEY NOT NULL,
           name_json TEXT NOT NULL DEFAULT '{}',
           description_json TEXT NOT NULL DEFAULT '{}',
           version TEXT NOT NULL DEFAULT '1.0.0',
           author TEXT NOT NULL DEFAULT '',
           homepage TEXT NOT NULL DEFAULT '',
           license TEXT NOT NULL DEFAULT '',
           icon TEXT NOT NULL DEFAULT '',
           render_mode TEXT NOT NULL DEFAULT 'esm',
           entry TEXT NOT NULL DEFAULT 'index.js',
           enabled INTEGER NOT NULL DEFAULT 1,
           install_path TEXT NOT NULL DEFAULT '',
           source_path TEXT NOT NULL DEFAULT '',
           manifest_json TEXT NOT NULL DEFAULT '{}',
           panels_json TEXT NOT NULL DEFAULT '[]',
           locales_json TEXT NOT NULL DEFAULT '{}',
           styles_json TEXT NOT NULL DEFAULT '[]',
           privacy_json TEXT NOT NULL DEFAULT '[]',
           privacy_note TEXT NOT NULL DEFAULT '',
           min_app_version TEXT NOT NULL DEFAULT '',
           sort_order INTEGER NOT NULL DEFAULT 0,
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS chat_conversations (
           id TEXT PRIMARY KEY NOT NULL,
           conversation_id TEXT NOT NULL UNIQUE,
           title TEXT NOT NULL DEFAULT '',
           summary TEXT NOT NULL DEFAULT '',
           last_message_preview TEXT NOT NULL DEFAULT '',
           message_count INTEGER NOT NULL DEFAULT 0,
           model TEXT NOT NULL DEFAULT '',
           api_profile_name TEXT NOT NULL DEFAULT '',
           thinking_strength TEXT,
           responses_fast_mode INTEGER,
           last_response_id TEXT NOT NULL DEFAULT '',
           status TEXT NOT NULL DEFAULT 'active',
           input_tokens INTEGER NOT NULL DEFAULT 0,
           output_tokens INTEGER NOT NULL DEFAULT 0,
           cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
           cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
           total_duration_ms INTEGER NOT NULL DEFAULT 0,
           run_input_tokens INTEGER NOT NULL DEFAULT 0,
           run_output_tokens INTEGER NOT NULL DEFAULT 0,
           run_cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
           run_cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
           last_run_duration_ms INTEGER NOT NULL DEFAULT 0,
           run_ttft_sum_ms INTEGER NOT NULL DEFAULT 0,
           run_request_count INTEGER NOT NULL DEFAULT 0,
           directory_id TEXT NOT NULL DEFAULT '',
           forked_from_conversation_id TEXT NOT NULL DEFAULT '',
           fork_message_count INTEGER NOT NULL DEFAULT 0,
           goal_mode INTEGER,
           worktree_mode INTEGER,
           workflow_mode INTEGER,
           goal_mode_token_budget INTEGER,
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS chat_messages (
           id TEXT PRIMARY KEY NOT NULL,
           message_id TEXT NOT NULL UNIQUE,
           conversation_id TEXT NOT NULL,
           role TEXT NOT NULL,
           origin TEXT NOT NULL DEFAULT 'unknown',
           content TEXT NOT NULL,
           model TEXT NOT NULL DEFAULT '',
           response_id TEXT NOT NULL DEFAULT '',
           checkpoint_id TEXT NOT NULL DEFAULT '',
           status TEXT NOT NULL DEFAULT 'sent',
           interruption_reason TEXT,
           recovery_outcome TEXT,
           raw_json TEXT NOT NULL DEFAULT '{}',
           thinking TEXT NOT NULL DEFAULT '',
           thinking_duration_ms INTEGER NOT NULL DEFAULT 0,
           thinking_token_count INTEGER NOT NULL DEFAULT 0,
           thinking_blocks_json TEXT NOT NULL DEFAULT '[]',
           content_blocks_json TEXT NOT NULL DEFAULT '[]',
           tool_calls_json TEXT NOT NULL DEFAULT '[]',
           tool_corrections_json TEXT NOT NULL DEFAULT '{}',
           input_tokens INTEGER NOT NULL DEFAULT 0,
           output_tokens INTEGER NOT NULL DEFAULT 0,
           cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
           cache_read_input_tokens INTEGER NOT NULL DEFAULT 0,
           retry_attempts INTEGER NOT NULL DEFAULT 0,
           retry_error TEXT NOT NULL DEFAULT '',
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           FOREIGN KEY(conversation_id) REFERENCES chat_conversations(conversation_id) ON DELETE CASCADE
         );
         CREATE TABLE IF NOT EXISTS sub_agent_sessions (
           id TEXT PRIMARY KEY NOT NULL,
           conversation_id TEXT NOT NULL UNIQUE,
           parent_conversation_id TEXT NOT NULL,
           agent_id TEXT NOT NULL,
           agent_name TEXT NOT NULL DEFAULT '',
           run_status TEXT NOT NULL DEFAULT 'running',
           error_message TEXT NOT NULL DEFAULT '',
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS workflow_node_sessions (
           id TEXT PRIMARY KEY NOT NULL,
           conversation_id TEXT NOT NULL UNIQUE,
           parent_conversation_id TEXT NOT NULL,
           flow_id TEXT NOT NULL DEFAULT '',
           flow_checkpoint_id TEXT NOT NULL DEFAULT '',
           node_id TEXT NOT NULL,
           node_name TEXT NOT NULL DEFAULT '',
           run_status TEXT NOT NULL DEFAULT 'pending',
           error_message TEXT NOT NULL DEFAULT '',
           handoff_content TEXT NOT NULL DEFAULT '',
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS workflow_runs (
           id TEXT PRIMARY KEY NOT NULL,
           parent_conversation_id TEXT NOT NULL,
           flow_id TEXT NOT NULL DEFAULT '',
           run_status TEXT NOT NULL DEFAULT 'running',
           current_node_index INTEGER NOT NULL DEFAULT 0,
           last_handoff TEXT NOT NULL DEFAULT '',
           total_tokens INTEGER NOT NULL DEFAULT 0,
           flow_checkpoint_id TEXT NOT NULL DEFAULT '',
           directory_id TEXT NOT NULL DEFAULT '',
           error_message TEXT NOT NULL DEFAULT '',
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           UNIQUE(parent_conversation_id, flow_id)
         );
         CREATE TABLE IF NOT EXISTS workflow_canvases (
           parent_conversation_id TEXT NOT NULL,
           interaction_id TEXT NOT NULL,
           canvas_json TEXT NOT NULL DEFAULT '{}',
           updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           PRIMARY KEY (parent_conversation_id, interaction_id)
         );
         CREATE TABLE IF NOT EXISTS deleted_conversations (
           conversation_id TEXT PRIMARY KEY NOT NULL,
           deleted_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS conversation_worktree_bindings (
           conversation_id TEXT PRIMARY KEY NOT NULL,
           worktree_id TEXT NOT NULL,
           updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS todo_items (
           id TEXT PRIMARY KEY NOT NULL,
           session_id TEXT NOT NULL,
           content TEXT NOT NULL,
           status TEXT NOT NULL DEFAULT 'pending',
           response_id TEXT NOT NULL DEFAULT '',
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           parent_id TEXT
         );
         CREATE TABLE IF NOT EXISTS project_memories (
           id TEXT PRIMARY KEY NOT NULL,
           memory_id TEXT NOT NULL UNIQUE,
           directory_id TEXT NOT NULL DEFAULT '',
           kind TEXT NOT NULL DEFAULT 'fact',
           title TEXT NOT NULL DEFAULT '',
           content TEXT NOT NULL DEFAULT '',
           source TEXT NOT NULL DEFAULT 'agent',
           status TEXT NOT NULL DEFAULT 'active',
           importance INTEGER NOT NULL DEFAULT 2,
           conversation_id TEXT NOT NULL DEFAULT '',
           response_id TEXT NOT NULL DEFAULT '',
           tags_json TEXT NOT NULL DEFAULT '[]',
           last_recalled_at TEXT,
           recall_count INTEGER NOT NULL DEFAULT 0,
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
           updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS memory_prompt_snapshots (
           conversation_id TEXT PRIMARY KEY NOT NULL,
           directory_id TEXT NOT NULL DEFAULT '',
           section TEXT NOT NULL DEFAULT '',
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS system_prompt_snapshots (
           conversation_id TEXT PRIMARY KEY NOT NULL,
           directory_id TEXT NOT NULL DEFAULT '',
           api_prompt_ids_json TEXT NOT NULL DEFAULT '',
           role_content TEXT,
           role_overrides_builtin INTEGER NOT NULL DEFAULT 0,
           user_prompts_json TEXT NOT NULL DEFAULT '[]',
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE TABLE IF NOT EXISTS app_logs (
           id TEXT PRIMARY KEY NOT NULL,
           level TEXT NOT NULL DEFAULT 'INFO',
           module TEXT NOT NULL DEFAULT '',
           func TEXT NOT NULL DEFAULT '',
           line INTEGER,
           message TEXT NOT NULL DEFAULT '',
           input TEXT NOT NULL DEFAULT '',
           output TEXT NOT NULL DEFAULT '',
           duration TEXT NOT NULL DEFAULT '',
           context TEXT NOT NULL DEFAULT '',
           error TEXT NOT NULL DEFAULT '',
           conversation_id TEXT NOT NULL DEFAULT '',
           source TEXT NOT NULL DEFAULT 'main',
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );",
    )
    .unwrap();
    snow_storage::chat_conversations::ensure_sub_agent_run_tables(&conn).unwrap();
}

fn ensure_global_harness() {
    GLOBAL_TEST_DB.get_or_init(|| {
        let dir = std::env::temp_dir().join(format!("snow-reg-global-{}", uuid::Uuid::new_v4()));
        let db = dir.join("global.db");
        init_test_db_schema(&db);
        db
    });
    snow_storage_core::bootstrap::register_database_initializer(|| {
        Ok(GLOBAL_TEST_DB.get().expect("global test db").clone())
    });
    PORTS_REGISTERED.get_or_init(|| {
        context_port::register(test_prepare_context, test_resolve_tools);
    });
}

fn test_prepare_context<'a>(request: ConversationContextRequest<'a>) -> context_port::PrepareFuture<'a> {
    let database_path = request.database_path.to_path_buf();
    let conversation_id = request.conversation_id.map(str::to_string);
    let skip_context = request.skip_context;
    let current_messages = request.messages.to_vec();
    Box::pin(async move {
        let mut persisted_current = current_messages;
        for message in &mut persisted_current {
            message.content = persist_inline_media_to_disk(&message.content, &database_path)?;
        }
        if skip_context {
            return Ok(PreparedConversationRequest {
                conversation_id: String::new(),
                messages: persisted_current.clone(),
                current_messages: persisted_current,
                user_system_prompts: Vec::new(),
                host_system_prompts: Vec::new(),
                context_fold: None,
                compaction_boundary: None,
            });
        }
        let conv_id = conversation_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("conv-{}", uuid::Uuid::new_v4()));
        let mut all_messages = load_context_messages(&database_path, &conv_id).unwrap_or_default();
        all_messages.extend(persisted_current.clone());
        Ok(PreparedConversationRequest {
            conversation_id: conv_id,
            messages: all_messages,
            current_messages: persisted_current,
            user_system_prompts: Vec::new(),
            host_system_prompts: Vec::new(),
            context_fold: None,
            compaction_boundary: None,
        })
    })
}

fn test_resolve_tools<'a>(_request: &'a ResponsesApiRequest) -> context_port::ToolsFuture<'a> {
    Box::pin(async { Ok(None) })
}

struct TempDirGuard(PathBuf);
impl TempDirGuard {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn db_path(&self) -> PathBuf {
        let db = self.0.join("snow.db");
        init_test_db_schema(&db);
        db
    }
}
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn base_api_config(request_method: &str, base_url: &str, config_json: &str) -> ApiConfigRecord {
    ApiConfigRecord {
        id: "cfg-reg".to_string(),
        profile_name: "regression".to_string(),
        display_name: "Regression".to_string(),
        is_active: true,
        base_url: base_url.to_string(),
        base_url_mode: "endpoint".to_string(),
        api_key: "sk-test-regression".to_string(),
        request_method: request_method.to_string(),
        advanced_model: "test-model".to_string(),
        basic_model: "test-model-mini".to_string(),
        supports_vision: true,
        vision_base_url: String::new(),
        vision_base_url_mode: "auto".to_string(),
        vision_api_key: String::new(),
        vision_request_method: request_method.to_string(),
        vision_model: String::new(),
        max_context_tokens: None,
        max_tokens: Some(1024),
        stream_idle_timeout_sec: Some(10),
        enable_auto_compress: true,
        auto_compress_threshold: None,
        max_retries: Some(2),
        retry_base_delay_ms: Some(10),
        partial_retry_max_chars: Some(1000),
        system_prompt_ids_json: String::new(),
        custom_header_scheme_id: String::new(),
        proxy_id: String::new(),
        config_json: config_json.to_string(),
        source: "manual".to_string(),
        sort_order: 0,
        updated_at: String::new(),
    }
}

fn base_request(user_text: &str) -> ResponsesApiRequest {
    ResponsesApiRequest {
        messages: vec![ResponsesApiMessage {
            role: "user".to_string(),
            origin: Some("user".to_string()),
            content: user_text.to_string(),
            tool_results_json: None,
            thinking: None,
            tool_calls_json: None,
        }],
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

async fn spawn_mock_sse_server(
    responses: Vec<String>,
) -> (String, Arc<Mutex<Vec<Value>>>, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let captured_bodies = Arc::new(Mutex::new(Vec::new()));
    let request_count = Arc::new(AtomicUsize::new(0));
    let bodies_clone = Arc::clone(&captured_bodies);
    let count_clone = Arc::clone(&request_count);
    let responses = Arc::new(responses);

    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let bodies = Arc::clone(&bodies_clone);
            let count = Arc::clone(&count_clone);
            let responses = Arc::clone(&responses);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                loop {
                    let n = match socket.read(&mut tmp).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => n,
                    };
                    buf.extend_from_slice(&tmp[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = Some(pos + 4);
                            let headers_str = String::from_utf8_lossy(&buf[..pos]);
                            for line in headers_str.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        content_length = v.trim().parse().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(end) = header_end {
                        if buf.len() >= end + content_length {
                            let body_slice = &buf[end..end + content_length];
                            if let Ok(parsed) = serde_json::from_slice::<Value>(body_slice) {
                                bodies.lock().unwrap().push(parsed);
                            }
                            break;
                        }
                    }
                }
                let idx = count.fetch_add(1, Ordering::SeqCst);
                let sse_body = responses
                    .get(idx)
                    .or_else(|| responses.last())
                    .cloned()
                    .unwrap_or_default();
                let http_resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    sse_body.len(),
                    sse_body
                );
                let _ = socket.write_all(http_resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            });
        }
    });

    (format!("http://{addr}/v1/test"), captured_bodies, request_count)
}

// ---------------------------------------------------------------------------
// Probe 1: Responses SSE parsing, unknown *_call bounds, interleaved deltas,
// hosted mcp_call isolation, and response.incomplete settlement
// ---------------------------------------------------------------------------

#[tokio::test]
async fn probe_1_responses_edge_cases_end_to_end() {
    ensure_global_harness();
    let guard = TempDirGuard::new("probe1");
    let db = guard.db_path();

    let huge_str = "Z".repeat(20 * 1024);
    let mut big_unknown = serde_json::Map::new();
    big_unknown.insert("type".into(), json!("foo_bar_call"));
    // Deliberately omit `id` and `output_index` on the event to test fallback id
    big_unknown.insert("status".into(), json!("completed"));
    big_unknown.insert("name".into(), json!("foo_op"));
    big_unknown.insert("arguments".into(), json!({ "blob": huge_str }));
    big_unknown.insert("extra".into(), json!(huge_str));
    for i in 0..80 {
        big_unknown.insert(format!("k_{i}"), json!(i));
    }

    let sse = [
        // Hosted mcp_call with call_id + name + arguments -> MUST NOT enter tool_calls
        json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {
                "type": "mcp_call",
                "id": "mcp_hosted_1",
                "call_id": "call_hosted_1",
                "server_label": "deepwiki",
                "name": "ask_wiki",
                "arguments": "{\"q\":\"snow\"}",
                "output": "wiki answer"
            }
        }),
        // web_search_call with action: "other"
        json!({
            "type": "response.output_item.done",
            "output_index": 1,
            "item": {
                "type": "web_search_call",
                "id": "ws_other_1",
                "status": "completed",
                "action": { "type": "other", "url": "https://example.org/other" }
            }
        }),
        // Interleaved code_interpreter code deltas + image_generation partial images
        json!({
            "type": "response.output_item.added",
            "output_index": 2,
            "item": { "type": "code_interpreter_call", "id": "ci_interleaved", "status": "in_progress", "container_id": "c_1" }
        }),
        json!({
            "type": "response.image_generation_call.partial_image",
            "output_index": 3,
            "item_id": "ig_interleaved",
            "partial_image_b64": "AQID"
        }),
        json!({
            "type": "response.code_interpreter_call.code.delta",
            "output_index": 2,
            "item_id": "ci_interleaved",
            "delta": "x = 1\n"
        }),
        json!({
            "type": "response.image_generation_call.partial_image",
            "output_index": 3,
            "item_id": "ig_interleaved",
            "partial_image_b64": "BAUG"
        }),
        json!({
            "type": "response.code_interpreter_call.code.delta",
            "output_index": 2,
            "item_id": "ci_interleaved",
            "delta": "print(x)"
        }),
        // Unknown foo_bar_call missing both id & output_index with >16KiB fields and >64 keys
        json!({
            "type": "response.output_item.done",
            "item": Value::Object(big_unknown)
        }),
        // An in_progress item left unsettled before response.incomplete
        json!({
            "type": "response.output_item.added",
            "output_index": 5,
            "item": {
                "type": "file_search_call",
                "id": "fs_in_prog",
                "status": "in_progress",
                "queries": ["unfinished"]
            }
        }),
        json!({
            "type": "response.incomplete",
            "response": {
                "id": "resp_incomplete_1",
                "model": "gpt-5.4",
                "status": "incomplete",
                "output": []
            }
        }),
    ]
    .into_iter()
    .map(|v| format!("data: {v}\n\n"))
    .collect::<String>();

    let (endpoint, _bodies, _count) = spawn_mock_sse_server(vec![sse]).await;
    let api_cfg = base_api_config("responses", &endpoint, "{}");
    let mut req = base_request("run probe 1");
    req.conversation_id = Some("conv-probe-1".to_string());

    let res = create_response_stream_with_context(
        req,
        db.clone(),
        api_cfg,
        HashMap::new(),
        None,
        CancellationToken::new(),
    )
    .await
    .unwrap();

    assert_eq!(res.status, "incomplete");
    assert_eq!(res.interruption_reason.as_deref(), Some("explicit_incomplete"));
    // Hosted mcp_call + unknown foo_bar_call NEVER enter client tool_calls
    assert_eq!(res.tool_calls_json, "[]");

    let snap: Value = serde_json::from_str(res.native_tool_events_json.as_deref().unwrap()).unwrap();
    let activities = snap["activities"].as_array().unwrap();
    assert_eq!(activities.len(), 6);
    assert_eq!(activities[0]["kind"], "mcp_call");
    assert_eq!(activities[0]["toolName"], "ask_wiki");
    assert_eq!(activities[1]["kind"], "web_search");
    assert_eq!(activities[1]["action"], "other");
    // Interleaved code_interpreter kept all deltas & settled in_progress -> incomplete
    assert_eq!(activities[2]["id"], "ci_interleaved");
    assert_eq!(activities[2]["code"], "x = 1\nprint(x)");
    assert_eq!(activities[2]["status"], "incomplete");
    // Interleaved image_generation kept latest partial image & settled -> incomplete
    assert_eq!(activities[3]["id"], "ig_interleaved");
    assert_eq!(activities[3]["outputs"][0]["dataUrl"], "data:image/png;base64,BAUG");
    assert_eq!(activities[3]["status"], "incomplete");
    // Unknown foo_bar_call fallback ID + bounded rawItem (<= 64 keys, <= ~8KiB string)
    assert_eq!(activities[4]["id"], "resp-item-0");
    assert_eq!(activities[4]["kind"], "unknown");
    assert_eq!(activities[4]["rawType"], "foo_bar_call");
    let raw_obj = activities[4]["rawItem"].as_object().unwrap();
    assert!(raw_obj.len() <= 64);
    assert!(raw_obj["extra"].as_str().unwrap().len() < 9 * 1024);
    assert!(raw_obj["extra"].as_str().unwrap().contains("[truncated"));
    // file_search in_progress settled to incomplete on response.incomplete
    assert_eq!(activities[5]["id"], "fs_in_prog");
    assert_eq!(activities[5]["status"], "incomplete");

    // Persisted in content_blocks_json as snow_native_tool_snapshot
    let rows = list_chat_messages(&db, "conv-probe-1").unwrap();
    let assistant_row = rows.iter().find(|r| r.role == "assistant").unwrap();
    let persisted: Value = serde_json::from_str(&assistant_row.content_blocks_json).unwrap();
    assert_eq!(persisted[0]["type"], SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE);
    assert_eq!(persisted[0]["activities"][5]["status"], "incomplete");
}

#[test]
fn sanitize_raw_item_enforces_depth_and_key_bounds() {
    let deep = json!({"a":{"b":{"c":{"d":{"e":{"f":{"g":"too_deep"}}}}}}});
    let sanitized = sanitize_raw_item(&deep).unwrap();
    // Depth 6 hits RAW_ITEM_MAX_DEPTH and returns empty object
    assert_eq!(
        sanitized["a"]["b"]["c"]["d"]["e"]["f"],
        json!({})
    );
}

// ---------------------------------------------------------------------------
// Probe 2: Native tool config guards, empty vectorStoreIds, Codex OAuth,
// paramOverride deduplication, and websearch-* allowlist preservation
// ---------------------------------------------------------------------------

#[test]
fn probe_2_native_tools_config_guards_and_dedup() {
    let mut cfg = base_api_config(
        "responses",
        "https://api.openai.com/v1",
        r#"{"snowcfg":{"responsesNativeTools":{"webSearch":"live","fileSearch":{"enabled":true,"vectorStoreIds":["  ","\t",""]}}}}"#,
    );
    let mut req = base_request("hi");
    // Whitespace-only vectorStoreIds -> file_search omitted
    let tools = build_responses_native_tools(&cfg, &req, false);
    assert_eq!(tools, vec![json!({"type": "web_search"})]);

    // Comma/newline whitespace string -> file_search omitted
    cfg.config_json = r#"{"snowcfg":{"responsesNativeTools":{"fileSearch":{"enabled":true,"vectorStoreIds":" , \n \t "}}}}"#.to_string();
    assert!(build_responses_native_tools(&cfg, &req, false).is_empty());

    // Profile has valid vs_1, request override clears vectorStoreIds -> file_search omitted
    cfg.config_json = r#"{"snowcfg":{"responsesNativeTools":{"fileSearch":{"enabled":true,"vectorStoreIds":["vs_1"]}}}}"#.to_string();
    req.responses_native_tools_json = Some(r#"{"fileSearch":{"enabled":true,"vectorStoreIds":["  "]}}"#.to_string());
    assert!(build_responses_native_tools(&cfg, &req, false).is_empty());

    // Empty allowed_tools_json "[]" blocks profile tools unless explicitly overridden
    cfg.config_json = r#"{"snowcfg":{"responsesNativeTools":{"webSearch":"live","codeInterpreter":true}}}"#.to_string();
    req.responses_native_tools_json = None;
    req.allowed_tools_json = Some("[]".to_string());
    assert!(build_responses_native_tools(&cfg, &req, false).is_empty());

    // Explicit override with strict allowlist enables ONLY the override, not profile codeInterpreter
    req.responses_native_tools_json = Some(r#"{"webSearch":"cached"}"#.to_string());
    assert_eq!(
        build_responses_native_tools(&cfg, &req, false),
        vec![json!({"type": "web_search", "external_web_access": false})]
    );

    // Codex OAuth via legacy codexOAuth key and via base_url
    let codex_legacy = base_api_config(
        "responses",
        "https://proxy.example.com/v1",
        r#"{"codexOAuth":{"refreshToken":"rt"},"snowcfg":{"responsesNativeTools":{"webSearch":"live"}}}"#,
    );
    assert!(is_codex_oauth_endpoint(&codex_legacy));
    assert_eq!(
        build_responses_native_tools(&codex_legacy, &base_request("hi"), false),
        vec![json!({"type": "web_search", "external_web_access": true})]
    );

    // Deduplication keeps LAST singleton native tool while preserving function, custom, mcp
    let mut payload = json!({
        "tools": [
            {"type": "function", "name": "fn_1"},
            {"type": "code_interpreter", "container": {"type": "auto"}},
            {"type": "file_search", "vector_store_ids": ["vs_1"]},
            {"type": "mcp", "server_label": "s1"},
            {"type": "code_interpreter", "container": {"type": "explicit"}},
            {"type": "file_search", "vector_store_ids": ["vs_2"], "max_num_results": 3},
            {"type": "custom", "name": "c_1"}
        ]
    });
    deduplicate_responses_native_tools_in_payload(&mut payload);
    let arr = payload["tools"].as_array().unwrap();
    assert_eq!(arr.len(), 5);
    assert_eq!(arr[0]["name"], "fn_1");
    assert_eq!(arr[1]["server_label"], "s1");
    assert_eq!(arr[2]["container"]["type"], "explicit");
    assert_eq!(arr[3]["vector_store_ids"], json!(["vs_2"]));
    assert_eq!(arr[4]["name"], "c_1");

    // Request guard parity across Gemini and Anthropic
    let mut g_req = base_request("hi");
    g_req.allowed_tools_json = Some(r#"["websearch-search"]"#.to_string());
    let g_cfg = base_api_config("gemini", "https://generativelanguage.googleapis.com", r#"{"snowcfg":{"googleSearch":true}}"#);
    assert!(!should_include_gemini_google_search_for_request(&g_cfg.config_json, &g_req));
    assert!(!resolve_effective_google_search(&g_cfg, &g_req));
    g_req.responses_native_tools_json = Some(r#"{"webSearch":"live"}"#.to_string());
    assert!(should_include_gemini_google_search_for_request(&g_cfg.config_json, &g_req));
    assert!(resolve_effective_anthropic_web_search(
        &base_api_config("anthropic", "https://api.anthropic.com", r#"{"snowcfg":{"anthropicWebSearch":true}}"#),
        &g_req
    ));
    let parsed_cfg = parse_responses_native_tools_config(r#"{"snowcfg":{"responsesNativeTools":{"webSearch":"cached"}}}"#);
    assert_eq!(parsed_cfg.web_search, WebSearchMode::Cached);
    assert!(resolve_effective_responses_native_tools(&cfg, &{
        let mut r = base_request("hi");
        r.context_compaction = Some(true);
        r
    }).is_none());
}

// ---------------------------------------------------------------------------
// Probe 3: End-to-end failure retry policy & replay_unsafe latching
// ---------------------------------------------------------------------------

#[tokio::test]
async fn probe_3_readonly_retries_before_native_event_and_latches_replay_unsafe() {
    ensure_global_harness();
    let guard = TempDirGuard::new("probe3");
    let db = guard.db_path();

    // Case A: Read-only web_search + pre-first-event response.failed (rate_limit_exceeded / upstream_http2_stream_error) -> retries and succeeds!
    let attempt1_fail = format!(
        "data: {}\n\n",
        json!({
            "type": "response.failed",
            "response": { "id": "resp_err_1", "status": "failed", "error": { "code": "rate_limit_exceeded", "type": "rate_limit_error", "message": "Rate limit reached" } }
        })
    );
    let attempt2_ok = format!(
        "data: {}\n\ndata: {}\n\n",
        json!({
            "type": "response.output_text.delta",
            "delta": "recovered"
        }),
        json!({
            "type": "response.completed",
            "response": { "id": "resp_ok_2", "model": "gpt-5.4", "status": "completed", "output": [] }
        })
    );
    let (ep_a, bodies_a, count_a) = spawn_mock_sse_server(vec![attempt1_fail.clone(), attempt2_ok]).await;
    let cfg_readonly = || {
        base_api_config(
            "responses",
            &ep_a,
            r#"{"snowcfg":{"responsesNativeTools":{"webSearch":"live","fileSearch":{"enabled":true,"vectorStoreIds":["vs_1"]},"videoRead":true}}}"#,
        )
    };
    let res_a = create_response_stream_with_context(
        base_request("retryable readonly @@media:data:video/mp4;base64,AAAAIGZ0eXBpc29t@@"),
        db.clone(),
        cfg_readonly(),
        HashMap::new(),
        None,
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(count_a.load(Ordering::SeqCst), 2);
    assert_eq!(res_a.status, "completed");
    assert_eq!(res_a.content, "recovered");
    assert_eq!(bodies_a.lock().unwrap()[0]["tools"].as_array().unwrap().len(), 3);

    // Case B: Read-only web_search + response.web_search_call.searching BEFORE response.failed -> MUST NOT retry!
    let searching_then_fail = format!(
        "data: {}\n\ndata: {}\n\n",
        json!({ "type": "response.web_search_call.searching", "output_index": 0, "item_id": "ws_latch" }),
        json!({
            "type": "response.failed",
            "response": { "id": "resp_err_latch", "status": "failed", "error": { "code": "rate_limit_exceeded", "type": "rate_limit_error", "message": "failed mid search" } }
        })
    );
    let (ep_b, _bodies_b, count_b) = spawn_mock_sse_server(vec![searching_then_fail]).await;
    let mut cfg_b = cfg_readonly();
    cfg_b.base_url = ep_b;
    let res_b = create_response_stream_with_context(
        base_request("do not retry after native delta"),
        db.clone(),
        cfg_b,
        HashMap::new(),
        None,
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(count_b.load(Ordering::SeqCst), 1);
    assert_eq!(res_b.status, "failed");
    let snap_b: Value = serde_json::from_str(res_b.native_tool_events_json.as_deref().unwrap()).unwrap();
    assert_eq!(snap_b["activities"][0]["status"], "failed");

    // Case C: Stateful code_interpreter + pre-first-event response.failed -> MUST NOT retry!
    let (ep_c, _bodies_c, count_c) = spawn_mock_sse_server(vec![attempt1_fail.clone()]).await;
    let cfg_stateful = base_api_config(
        "responses",
        &ep_c,
        r#"{"snowcfg":{"responsesNativeTools":{"codeInterpreter":true}}}"#,
    );
    let res_c = create_response_stream_with_context(
        base_request("stateful no retry"),
        db.clone(),
        cfg_stateful,
        HashMap::new(),
        None,
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(count_c.load(Ordering::SeqCst), 1);
    assert_eq!(res_c.status, "failed");

    // Case D: Read-only web_search + background: true via paramOverride -> MUST NOT retry!
    let (ep_d, _bodies_d, count_d) = spawn_mock_sse_server(vec![attempt1_fail]).await;
    let cfg_bg = base_api_config(
        "responses",
        &ep_d,
        r#"{"snowcfg":{"responsesNativeTools":{"webSearch":"live"},"paramOverride":{"background":true}}}"#,
    );
    let res_d = create_response_stream_with_context(
        base_request("background no retry"),
        db.clone(),
        cfg_bg,
        HashMap::new(),
        None,
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(count_d.load(Ordering::SeqCst), 1);
    assert_eq!(res_d.status, "failed");

    // Case E: response.mcp_call_arguments.delta catch-all latches replay_unsafe -> MUST NOT retry!
    let mcp_delta_then_fail = format!(
        "data: {}\n\ndata: {}\n\n",
        json!({ "type": "response.mcp_call_arguments.delta", "output_index": 0, "item_id": "mcp_1", "delta": "{\"x\":1}" }),
        json!({
            "type": "response.failed",
            "response": { "id": "resp_err_mcp", "status": "failed", "error": { "code": "rate_limit_exceeded", "type": "rate_limit_error", "message": "failed mid mcp" } }
        })
    );
    let (ep_e, _bodies_e, count_e) = spawn_mock_sse_server(vec![mcp_delta_then_fail]).await;
    let mut cfg_e = cfg_readonly();
    cfg_e.base_url = ep_e;
    let res_e = create_response_stream_with_context(
        base_request("mcp delta no retry"),
        db,
        cfg_e,
        HashMap::new(),
        None,
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(count_e.load(Ordering::SeqCst), 1);
    assert_eq!(res_e.status, "failed");
}

// ---------------------------------------------------------------------------
// Probe 4: Anthropic malformed server_tool_use JSON + cross-provider replay
// ---------------------------------------------------------------------------

#[tokio::test]
async fn probe_4_anthropic_malformed_server_tool_delta_and_cross_provider_replay() {
    ensure_global_harness();
    let guard = TempDirGuard::new("probe4");
    let db = guard.db_path();
    let conv_id = "conv-cross-provider-1";

    // Turn 1: Seed a prior Responses turn whose persisted content_blocks_json has ONLY snow_native_tool_snapshot,
    // plus a second snapshot-only assistant row with empty content (e.g. an incomplete native-tool-only turn).
    let snapshot_blocks = serde_json::to_string(&json!([
        {
            "type": SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE,
            "provider": "responses",
            "activities": [{"id": "ws_1", "kind": "web_search", "rawType": "web_search_call", "provider": "responses", "status": "completed"}],
            "citations": []
        }
    ]))
    .unwrap();
    store_chat_exchange(
        &db,
        &StoreChatExchangeInput {
            conversation_id: conv_id,
            request_messages: &[ChatContextMessage {
                role: "user".to_string(),
                origin: ORIGIN_USER.to_string(),
                content: "first question".to_string(),
                tool_calls_json: None,
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: None,
            }],
            response_content: "Prior responses answer",
            response_id: "resp_1",
            checkpoint_id: "",
            model: "gpt-5.4",
            api_profile_name: "responses",
            status: "completed",
            interruption_reason: None,
            recovery_outcome: None,
            retry_attempts: 0,
            retry_error: "",
            raw_response_json: "{}",
            token_usage: Default::default(),
            response_thinking: "",
            response_thinking_blocks_json: "[]",
            response_content_blocks_json: &snapshot_blocks,
            response_thinking_duration_ms: 0,
            response_thinking_token_count: 0,
            tool_calls_json: "[]",
            directory_id: "",
            context_compaction: false,
            context_fold: None,
            compaction_boundary: None,
            total_duration_ms: 10,
            retry_failed_response: false,
        },
    )
    .unwrap();
    store_chat_exchange(
        &db,
        &StoreChatExchangeInput {
            conversation_id: conv_id,
            request_messages: &[ChatContextMessage {
                role: "user".to_string(),
                origin: ORIGIN_USER.to_string(),
                content: "second question".to_string(),
                tool_calls_json: None,
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: None,
            }],
            response_content: "",
            response_id: "resp_2",
            checkpoint_id: "",
            model: "gemini-2.5-pro",
            api_profile_name: "gemini",
            status: "incomplete",
            interruption_reason: Some("explicit_incomplete"),
            recovery_outcome: None,
            retry_attempts: 0,
            retry_error: "",
            raw_response_json: "{}",
            token_usage: Default::default(),
            response_thinking: "",
            response_thinking_blocks_json: "[]",
            response_content_blocks_json: &snapshot_blocks,
            response_thinking_duration_ms: 0,
            response_thinking_token_count: 0,
            tool_calls_json: "[]",
            directory_id: "",
            context_compaction: false,
            context_fold: None,
            compaction_boundary: None,
            total_duration_ms: 10,
            retry_failed_response: false,
        },
    )
    .unwrap();

    // Turn 3 (Anthropic): server_tool_use receives MALFORMED partial_json, must not poison tool_parse_errors or tool_calls!
    let anth_sse = [
        r#"data: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-6","usage":{"input_tokens":10}}}"#,
        r#"data: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srv_bad_json","name":"web_search","input":{}}}"#,
        r#"data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"query\":\"unterminated"}}"#,
        r#"data: {"type":"content_block_stop","index":0}"#,
        r#"data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}"#,
        r#"data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Anthropic reply"}}"#,
        r#"data: {"type":"content_block_stop","index":1}"#,
        r#"data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}"#,
    ]
    .join("\n\n")
        + "\n\n";

    let (ep, bodies, _count) = spawn_mock_sse_server(vec![anth_sse]).await;
    let anth_cfg = base_api_config(
        "anthropic",
        &ep,
        r#"{"snowcfg":{"anthropicWebSearch":true}}"#,
    );
    let mut req = base_request("third question");
    req.conversation_id = Some(conv_id.to_string());

    let res = create_anthropic_response_stream(
        req,
        db.clone(),
        anth_cfg,
        HashMap::new(),
        None,
        CancellationToken::new(),
    )
    .await
    .unwrap();

    assert_eq!(res.content, "Anthropic reply");
    assert_eq!(res.tool_calls_json, "[]");
    let snap: Value = serde_json::from_str(res.native_tool_events_json.as_deref().unwrap()).unwrap();
    assert_eq!(snap["activities"][0]["id"], "srv_bad_json");
    assert_eq!(snap["activities"][0]["status"], "completed");

    // Verify no "Tool call JSON parse failed after streaming" warning was logged
    let conn = open_connection(&db).unwrap();
    let parse_err_logs: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM app_logs WHERE message LIKE '%Tool call JSON parse failed%'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(parse_err_logs, 0);

    // Inspect outbound Anthropic payload: snow_native_tool_snapshot stripped & no "content": []
    let sent_payload = &bodies.lock().unwrap()[0];
    let serialized = sent_payload.to_string();
    assert!(!serialized.contains(SNOW_NATIVE_TOOL_SNAPSHOT_BLOCK_TYPE));
    for msg in sent_payload["messages"].as_array().unwrap() {
        if let Some(arr) = msg["content"].as_array() {
            assert!(!arr.is_empty(), "must never emit empty content: []");
        }
    }
}

// ---------------------------------------------------------------------------
// Probe 5: Gemini multi-chunk groundingMetadata merge + empty {} metadata
// ---------------------------------------------------------------------------

#[tokio::test]
async fn probe_5_gemini_multichunk_grounding_and_empty_metadata_end_to_end() {
    ensure_global_harness();
    let guard = TempDirGuard::new("probe5");
    let db = guard.db_path();

    let gemini_sse = [
        json!({
            "candidates": [{
                "content": { "parts": [{ "text": "Part 1 " }] },
                "groundingMetadata": {}
            }]
        }),
        json!({
            "candidates": [{
                "content": { "parts": [{ "text": "Part 2" }] },
                "groundingMetadata": {
                    "webSearchQueries": ["snow app"],
                    "groundingChunks": [{ "web": { "uri": "https://example.com/1", "title": "Ex1" } }]
                }
            }]
        }),
        json!({
            "candidates": [{
                "finishReason": "STOP",
                "groundingMetadata": {
                    "groundingSupports": [{
                        "segment": { "text": "Part 2", "startIndex": 7, "endIndex": 13 },
                        "groundingChunkIndices": [0]
                    }]
                }
            }]
        }),
    ]
    .into_iter()
    .map(|v| format!("data: {v}\n\n"))
    .collect::<String>();

    let (ep, bodies, _count) = spawn_mock_sse_server(vec![gemini_sse]).await;
    let gem_cfg = base_api_config("gemini", &ep, r#"{"snowcfg":{"googleSearch":true}}"#);
    let mut req = base_request("search gemini");
    req.conversation_id = Some("conv-gemini-probe".to_string());

    let res = create_gemini_response_stream(
        req,
        db.clone(),
        gem_cfg,
        HashMap::new(),
        None,
        CancellationToken::new(),
    )
    .await
    .unwrap();

    assert_eq!(res.status, "completed");
    assert_eq!(res.content, "Part 1 Part 2");
    assert_eq!(bodies.lock().unwrap()[0]["tools"], json!([{"google_search": {}}]));

    let snap: Value = serde_json::from_str(res.native_tool_events_json.as_deref().unwrap()).unwrap();
    assert_eq!(snap["activities"].as_array().unwrap().len(), 1);
    assert_eq!(snap["activities"][0]["status"], "completed");
    assert_eq!(snap["activities"][0]["queries"], json!(["snow app"]));
    assert_eq!(snap["activities"][0]["sources"][0]["url"], "https://example.com/1");
    assert_eq!(snap["citations"].as_array().unwrap().len(), 2);
}

// ---------------------------------------------------------------------------
// Probe 6: @@media: path traversal, >20 MiB inline data, orphan GC, and
// sanitize_failed_exchange_content
// ---------------------------------------------------------------------------

#[test]
fn probe_6_media_path_traversal_size_limit_orphan_gc_and_failed_sanitize() {
    let guard = TempDirGuard::new("probe6");
    let db = guard.db_path();

    // Create a secret .mp4 file outside the db directory to test traversal
    let parent_dir = guard.0.parent().unwrap();
    let secret_name = format!("secret-probe-{}.mp4", uuid::Uuid::new_v4());
    let secret_file = parent_dir.join(&secret_name);
    fs::write(&secret_file, b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41").unwrap();

    // 1. Path traversal probes must NEVER read outside files
    for traversal in [
        "@@media:../../etc/passwd@@".to_string(),
        format!("@@media:../{secret_name}@@"),
        format!("@@media:..\\{secret_name}@@"),
        format!("@@media:upload/../../{secret_name}@@"),
        format!("@@media:upload\\..\\..\\{secret_name}@@"),
    ] {
        let parsed = parse_chat_message_content(&traversal, &db).unwrap();
        assert!(parsed.media.is_empty(), "traversal must not parse media: {traversal}");
        assert_eq!(parsed.text, traversal);
    }
    let _ = fs::remove_file(&secret_file);

    // 2. >20 MiB inline media payload must be omitted cleanly in both persist & parse
    let oversized_bytes_len = MAX_INLINE_MEDIA_BYTES + 128;
    let oversized_b64 = base64::engine::general_purpose::STANDARD.encode(vec![b'A'; oversized_bytes_len]);
    let oversized_tag = format!("prefix @@media:data:video/mp4;base64,{oversized_b64}@@ suffix");
    let persisted_oversized = persist_inline_media_to_disk(&oversized_tag, &db).unwrap();
    assert!(persisted_oversized.contains(OMITTED_MEDIA_MARKER));
    assert!(!persisted_oversized.contains("base64,"));

    let parsed_oversized = parse_chat_message_content(&oversized_tag, &db).unwrap();
    assert!(parsed_oversized.media.is_empty());
    assert!(parsed_oversized.text.contains("exceeds 20 MB inline limit"));
    assert!(!parsed_oversized.text.contains("base64,"));

    // 3. sanitize_failed_exchange_content via store_failed_chat_exchange
    let huge_inline = "B".repeat(MAX_PRESERVED_IMAGE_DATA_URL_CHARS + 512);
    let failed_msg = format!(
        "keep @@media:upload/2026-12-12/kept.mp4@@ drop @@media:data:video/mp4;base64,{huge_inline}@@"
    );
    store_failed_chat_exchange(
        &db,
        Some("conv-failed-media"),
        None,
        &[ChatContextMessage {
            role: "user".to_string(),
            origin: ORIGIN_USER.to_string(),
            content: failed_msg,
            tool_calls_json: None,
            tool_results_json: None,
            thinking: None,
            thinking_blocks_json: None,
            content_blocks_json: None,
        }],
        "",
        "gpt-5.4",
        "responses",
        "",
        false,
        false,
        "upstream 400",
    )
    .unwrap();
    let failed_rows = list_chat_messages(&db, "conv-failed-media").unwrap();
    let stored_user = failed_rows.iter().find(|r| r.role == "user").unwrap();
    assert!(stored_user.content.contains("@@media:upload/2026-12-12/kept.mp4@@"));
    assert!(stored_user.content.contains("[media attachment omitted"));
    assert!(!stored_user.content.contains(&huge_inline));

    // 4. Orphan GC via delete_conversation: deletes unreferenced @@media:upload/...@@, keeps shared ones
    let mp4_bytes = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41";
    let mp4_b64 = base64::engine::general_purpose::STANDARD.encode(mp4_bytes);
    let wav_bytes = b"RIFF\x24\x00\x00\x00WAVEfmt ";
    let wav_b64 = base64::engine::general_purpose::STANDARD.encode(wav_bytes);

    let msg_only_c1 = persist_inline_media_to_disk(&format!("@@media:data:video/mp4;base64,{mp4_b64}@@"), &db).unwrap();
    let msg_shared = persist_inline_media_to_disk(&format!("@@media:data:audio/wav;base64,{wav_b64}@@"), &db).unwrap();
    let rel_only_c1 = msg_only_c1.trim_start_matches("@@media:").trim_end_matches("@@").to_string();
    let rel_shared = msg_shared.trim_start_matches("@@media:").trim_end_matches("@@").to_string();

    assert!(guard.0.join(&rel_only_c1).exists());
    assert!(guard.0.join(&rel_shared).exists());

    store_chat_exchange(
        &db,
        &StoreChatExchangeInput {
            conversation_id: "conv-gc-1",
            request_messages: &[ChatContextMessage {
                role: "user".to_string(),
                origin: ORIGIN_USER.to_string(),
                content: format!("{msg_only_c1} {msg_shared}"),
                tool_calls_json: None,
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: None,
            }],
            response_content: "ok",
            response_id: "r1",
            checkpoint_id: "",
            model: "gpt-5.4",
            api_profile_name: "responses",
            status: "completed",
            interruption_reason: None,
            recovery_outcome: None,
            retry_attempts: 0,
            retry_error: "",
            raw_response_json: "{}",
            token_usage: Default::default(),
            response_thinking: "",
            response_thinking_blocks_json: "[]",
            response_content_blocks_json: "[]",
            response_thinking_duration_ms: 0,
            response_thinking_token_count: 0,
            tool_calls_json: "[]",
            directory_id: "",
            context_compaction: false,
            context_fold: None,
            compaction_boundary: None,
            total_duration_ms: 1,
            retry_failed_response: false,
        },
    )
    .unwrap();
    store_chat_exchange(
        &db,
        &StoreChatExchangeInput {
            conversation_id: "conv-gc-2",
            request_messages: &[ChatContextMessage {
                role: "user".to_string(),
                origin: ORIGIN_USER.to_string(),
                content: msg_shared.clone(),
                tool_calls_json: None,
                tool_results_json: None,
                thinking: None,
                thinking_blocks_json: None,
                content_blocks_json: None,
            }],
            response_content: "ok",
            response_id: "r2",
            checkpoint_id: "",
            model: "gpt-5.4",
            api_profile_name: "responses",
            status: "completed",
            interruption_reason: None,
            recovery_outcome: None,
            retry_attempts: 0,
            retry_error: "",
            raw_response_json: "{}",
            token_usage: Default::default(),
            response_thinking: "",
            response_thinking_blocks_json: "[]",
            response_content_blocks_json: "[]",
            response_thinking_duration_ms: 0,
            response_thinking_token_count: 0,
            tool_calls_json: "[]",
            directory_id: "",
            context_compaction: false,
            context_fold: None,
            compaction_boundary: None,
            total_duration_ms: 1,
            retry_failed_response: false,
        },
    )
    .unwrap();

    delete_conversation(&db, "conv-gc-1", false).unwrap();
    assert!(!guard.0.join(&rel_only_c1).exists(), "unreferenced media file should be GC'd");
    assert!(guard.0.join(&rel_shared).exists(), "shared media file must survive GC");
}

#[tokio::test]
async fn completed_native_image_generation_persists_to_library_and_replaces_data_url() {
    ensure_global_harness();
    let guard = TempDirGuard::new("native_img_persist");
    let db = guard.db_path();
    let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    let sse = vec![
        json!({
            "type": "response.created",
            "response": { "id": "resp_img_1", "model": "gpt-5.4", "status": "in_progress" }
        }),
        json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {
                "id": "ig_done_1",
                "type": "image_generation_call",
                "status": "completed",
                "revised_prompt": "A serene snowy mountain at sunrise",
                "result": png_b64
            }
        }),
        json!({
            "type": "response.completed",
            "response": {
                "id": "resp_img_1",
                "model": "gpt-5.4",
                "status": "completed",
                "output": [
                    {
                        "id": "ig_done_1",
                        "type": "image_generation_call",
                        "status": "completed",
                        "revised_prompt": "A serene snowy mountain at sunrise",
                        "result": png_b64
                    }
                ],
                "usage": { "input_tokens": 10, "output_tokens": 5 }
            }
        }),
    ]
    .into_iter()
    .map(|v| format!("data: {v}\n\n"))
    .collect::<String>();

    let (endpoint, _bodies, _count) = spawn_mock_sse_server(vec![sse]).await;
    let api_cfg = base_api_config("responses", &endpoint, "{}");
    let mut req = base_request("Draw a mountain");
    req.conversation_id = Some("conv-img-persist".to_string());

    let res = create_response_stream_with_context(
        req,
        db.clone(),
        api_cfg,
        HashMap::new(),
        None,
        CancellationToken::new(),
    )
    .await
    .unwrap();

    let snap: Value = serde_json::from_str(res.native_tool_events_json.as_deref().unwrap()).unwrap();
    let output = &snap["activities"][0]["outputs"][0];
    let rel_path = output["path"].as_str().expect("path should be populated");
    assert!(rel_path.starts_with("image/"));
    assert!(output.get("dataUrl").is_none(), "base64 dataUrl must be stripped");
    assert_eq!(
        snap["activities"][0]["prompt"].as_str(),
        Some("A serene snowy mountain at sunrise")
    );
    assert!(
        guard.0.join(rel_path).is_file(),
        "persisted image file should exist at {}",
        guard.0.join(rel_path).display()
    );

    let rows = list_chat_messages(&db, "conv-img-persist").unwrap();
    let assistant_row = rows.iter().find(|r| r.role == "assistant").unwrap();
    let persisted: Value = serde_json::from_str(&assistant_row.content_blocks_json).unwrap();
    assert_eq!(persisted[0]["activities"][0]["outputs"][0]["path"], rel_path);
    assert!(persisted[0]["activities"][0]["outputs"][0].get("dataUrl").is_none());

    let conn = snow_storage_core::database::open_connection(&db).unwrap();
    let (stored_path, kind, source, prompt, conv): (String, String, String, String, Option<String>) = conn
        .query_row(
            "SELECT relative_path, media_kind, source_kind, prompt, conversation_id
               FROM image_library
              LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .unwrap();
    assert_eq!(stored_path, rel_path);
    assert_eq!(kind, "image");
    assert_eq!(source, "native_imagegen");
    assert_eq!(prompt, "A serene snowy mountain at sunrise");
    assert_eq!(conv.as_deref(), Some("conv-img-persist"));
}
