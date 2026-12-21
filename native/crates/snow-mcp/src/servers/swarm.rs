//! 蜂群看板（swarm）内置服务：主代理与子代理共享的发布 / 读取通道。
//! 作者身份与作用域由分发层注入的会话 id 解析，模型无法跨会话读写。

use napi::bindgen_prelude::*;
use serde_json::{json, Value};

use super::super::service::McpService;
use super::super::tools::McpTool;
use snow_storage::swarm::{self, AUTHOR_MAIN, AUTHOR_SUB_AGENT};

const SERVER_ID: &str = "swarm";
pub const TOOL_PUBLISH: &str = "publish";
pub const TOOL_READ: &str = "read";
pub const PUBLISH_FULL_NAME: &str = "swarm-publish";
pub const READ_FULL_NAME: &str = "swarm-read";

pub fn is_swarm_tool(full_name: &str) -> bool {
    full_name == PUBLISH_FULL_NAME || full_name == READ_FULL_NAME
}

pub struct SwarmService;

impl SwarmService {
    pub fn new() -> Self {
        SwarmService
    }

    pub async fn execute_async(
        &self,
        tool_name: &str,
        args: &Value,
        conversation_id: Option<&str>,
    ) -> napi::Result<Value> {
        let conversation_id = conversation_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| {
                Error::new(
                    Status::GenericFailure,
                    "Swarm board needs a persisted conversation".to_string(),
                )
            })?
            .to_string();
        let tool_name = tool_name.to_string();
        let args = args.clone();
        tokio::task::spawn_blocking(move || {
            let database_path = crate::storage::ensure_database_file()?;
            let scope = swarm::resolve_scope(&database_path, &conversation_id)?;
            if scope.is_sub_agent && !scope.root_swarm_mode {
                return Err(Error::new(
                    Status::GenericFailure,
                    "PERMISSION_DENIED: this sub-agent does not belong to a swarm-mode conversation".to_string(),
                ));
            }
            match tool_name.as_str() {
                TOOL_PUBLISH => {
                    let content = args.get("content").and_then(Value::as_str).unwrap_or("");
                    let topic = args.get("topic").and_then(Value::as_str).unwrap_or("");
                    let (kind, label) = if scope.is_sub_agent {
                        (AUTHOR_SUB_AGENT, scope.agent_label.as_str())
                    } else {
                        (AUTHOR_MAIN, "")
                    };
                    let post = swarm::publish_post(
                        &database_path,
                        &scope.root_conversation_id,
                        kind,
                        &conversation_id,
                        label,
                        topic,
                        content,
                    )?;
                    Ok(json!({
                        "success": true,
                        "postId": post.id,
                        "notice": "Published. Every other swarm member receives it automatically before its next model request."
                    }))
                }
                TOOL_READ => {
                    let after_id = args.get("afterId").and_then(Value::as_i64).unwrap_or(0);
                    let limit = args.get("limit").and_then(Value::as_i64).unwrap_or(30);
                    let posts = swarm::list_posts(
                        &database_path,
                        &scope.root_conversation_id,
                        after_id,
                        limit,
                    )?;
                    let items = posts
                        .iter()
                        .map(|post| {
                            json!({
                                "id": post.id,
                                "author": post.author_kind,
                                "agent": post.author_label,
                                "self": post.author_conversation_id == conversation_id,
                                "topic": post.topic,
                                "content": post.content,
                            })
                        })
                        .collect::<Vec<_>>();
                    Ok(json!({ "posts": items, "count": items.len() }))
                }
                other => Err(Error::new(
                    Status::InvalidArg,
                    format!("Unknown swarm tool \"{other}\". Available tools: [swarm-publish, swarm-read]"),
                )),
            }
        })
        .await
        .map_err(|error| {
            Error::new(
                Status::GenericFailure,
                format!("swarm board task failed: {error}"),
            )
        })?
    }
}

impl McpService for SwarmService {
    fn id(&self) -> &str {
        SERVER_ID
    }

    fn tools(&self) -> Vec<McpTool> {
        vec![
            McpTool {
                server_id: SERVER_ID.to_string(),
                name: TOOL_PUBLISH.to_string(),
                description: "Publish a post to the shared swarm board of this task. Every other member (orchestrator, all sub-agents and the user) receives it automatically before its next model request - no recipient ids needed. Publish findings others depend on: interface contracts, file ownership, decisions, blockers, finished milestones. Keep posts short, factual and self-contained.".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "content": {"type": "string", "minLength": 1, "description": "Post body (max 8000 chars)."},
                        "topic": {"type": "string", "description": "Optional short tag, e.g. api-contract, blocker, done."}
                    },
                    "required": ["content"],
                    "additionalProperties": false
                }),
            },
            McpTool {
                server_id: SERVER_ID.to_string(),
                name: TOOL_READ.to_string(),
                description: "Read the swarm board history (ascending). New posts are already pushed to you automatically; use this only to recover older context. afterId returns posts after that id; limit defaults to 30 (max 200).".to_string(),
                input_schema: json!({
                    "type": "object",
                    "properties": {
                        "afterId": {"type": "integer", "minimum": 0},
                        "limit": {"type": "integer", "minimum": 1, "maximum": 200}
                    },
                    "additionalProperties": false
                }),
            },
        ]
    }

    fn execute(&self, tool_name: &str, _args: &Value) -> napi::Result<Value> {
        Err(Error::new(
            Status::GenericFailure,
            format!("Tool \"{tool_name}\" of server \"swarm\" requires the async call_mcp_tool path (conversation context)."),
        ))
    }
}
