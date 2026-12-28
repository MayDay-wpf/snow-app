//! Git 面板 AI 辅助：通用流式文本生成与各任务 prompt 构造。
//!
//! 与 commit_message.rs 相同的轻量模式：
//! - 使用 basic model
//! - skip_context（不落库/不加载历史/不注入内置提示词）
//! - 强制关闭 thinking
//! - 按 request_method 分派 5 条 provider 流

use napi::bindgen_prelude::*;
use tokio_util::sync::CancellationToken;

use crate::api::anthropic::create_anthropic_response_stream;
use crate::api::chat::create_chat_completion_response_stream;
use crate::api::config::{get_active_api_request_context, resolve_basic_model};
use crate::api::conversation::context::apply_configured_system_prompts;
use crate::api::gemini::create_gemini_response_stream;
use crate::api::responses::{
    create_response_stream_with_context, ResponsesApiMessage, ResponsesApiRequest,
    ResponsesApiResult, ResponsesApiStreamCallback,
};

const EXPLAIN_COMMIT_SYSTEM_PROMPT: &str = r#"你是资深工程师。请用简洁的中文解释这次提交做了什么、为什么、影响范围。
要求：1. 不超过 200 字；2. 只输出解释正文，不要代码块，不要标题，不要复述原始 diff。"#;

const REVIEW_STAGED_SYSTEM_PROMPT: &str = r#"你是资深代码审查者。请审查给出的暂存区 diff，只对有问题或风险的地方发表评论（最多 10 条）。
只输出严格的 JSON 数组，不要任何额外文字或代码块，格式：
[{"path":"相对路径","side":"new","lineNumber":123,"content":"审查意见"}]
规则：1. side 固定为 "new"；2. lineNumber 是问题所在的新文件行号（从 1 开始，按 diff 中 @@ +a,b @@ 的行数计数）；3. path 使用 diff 中的文件相对路径；4. content 用简洁中文说明问题与建议；5. 没有问题时输出 []。"#;

const CONFLICT_SUGGESTION_SYSTEM_PROMPT: &str = r#"你是资深工程师。下面是一个包含冲突标记（<<<<<<< / ======= / >>>>>>>）的文件。
请用简洁中文给出合并建议：保留哪一侧，或如何整合两侧改动。
要求：1. 不超过 200 字；2. 只输出建议正文，不要代码块。"#;

const PR_DESCRIPTION_SYSTEM_PROMPT: &str = r#"你是资深工程师。请根据给出的提交列表与 diffstat 生成 Pull Request 的标题与 Markdown 描述。
格式：第一行是 PR 标题（简洁，不超过 72 字符）；空一行后是 Markdown 描述，使用二级标题（如 ## 变更内容、## 影响范围）。
只输出标题与描述，不要代码块，不要额外解释。"#;

const BRANCH_NAME_SYSTEM_PROMPT: &str = r#"你是资深工程师。请根据用户的变更描述生成一个简洁的 git 分支名。
要求：1. 使用 kebab-case（小写字母、数字与连字符）；2. 不超过 40 个字符；
3. 只输出分支名本身，不要任何额外文字、引号、反引号或代码块。"#;

fn strip_code_fence(raw: &str) -> String {
    let mut text = raw.trim();
    if let Some(rest) = text.strip_prefix("```") {
        let rest = rest.split_once('\n').map_or(rest, |(_, body)| body);
        text = rest.trim_end().strip_suffix("```").unwrap_or(rest);
    }
    text.trim().to_string()
}

/// 按 task 构造 (system_prompt, user_prompt)。
/// `content` 为 git 内容，`payload` 为任务参数（hash / 路径 / base ref / 分支描述）。
pub fn build_assist_prompt(task: &str, payload: &str, content: &str) -> Result<(String, String)> {
    let task = task.trim();
    let payload = payload.trim();
    let content = content.trim();

    if task != "branch_name" && content.is_empty() {
        return Err(Error::from_reason("Content is required"));
    }

    let (system, user) = match task {
        "explain_commit" => (
            EXPLAIN_COMMIT_SYSTEM_PROMPT,
            format!("以下是这次提交的完整信息（提交信息、变更统计与 diff）：\n\n{content}"),
        ),
        "review_staged" => (
            REVIEW_STAGED_SYSTEM_PROMPT,
            format!("以下是暂存区 diff：\n\n{content}"),
        ),
        "conflict_suggestion" => (
            CONFLICT_SUGGESTION_SYSTEM_PROMPT,
            format!("冲突文件：{payload}\n\n{content}"),
        ),
        "pr_description" => (
            PR_DESCRIPTION_SYSTEM_PROMPT,
            format!("Base ref：{payload}\n\n{content}"),
        ),
        "branch_name" => {
            let description = if payload.is_empty() { content } else { payload };
            if description.is_empty() {
                return Err(Error::from_reason(
                    "Branch name description is required",
                ));
            }
            (
                BRANCH_NAME_SYSTEM_PROMPT,
                format!("变更描述：{description}"),
            )
        }
        other => {
            return Err(Error::from_reason(format!(
                "Unsupported git AI task: {other}"
            )));
        }
    };

    Ok((system.to_string(), user))
}

fn build_request(system_prompt: &str, user_prompt: &str) -> ResponsesApiRequest {
    ResponsesApiRequest {
        messages: vec![
            ResponsesApiMessage {
                role: "system".to_string(),
                origin: Some(
                    crate::storage::services::chat_conversations::ORIGIN_INTERNAL.to_string(),
                ),
                content: system_prompt.to_string(),
                tool_results_json: None,
                thinking: None,
                tool_calls_json: None,
            },
            ResponsesApiMessage {
                role: "user".to_string(),
                origin: Some(
                    crate::storage::services::chat_conversations::ORIGIN_INTERNAL.to_string(),
                ),
                content: user_prompt.to_string(),
                tool_results_json: None,
                thinking: None,
                tool_calls_json: None,
            },
        ],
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
        skip_context: Some(true),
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

/// 用激活 API 配置的 basic model 流式生成文本。
/// 返回 ResponsesApiResult，`content` 已去除外层代码围栏。
pub async fn generate_text_stream(
    system_prompt: String,
    user_prompt: String,
    on_chunk: ResponsesApiStreamCallback,
    cancel_token: CancellationToken,
) -> Result<ResponsesApiResult> {
    // 1. 读取激活 API 配置
    let context = tokio::task::spawn_blocking(get_active_api_request_context)
        .await
        .map_err(|join_error| {
            Error::from_reason(format!("Failed to resolve API configuration: {join_error}"))
        })??;

    let api_config = &context.api_config;

    // 2. 校验配置
    let api_key = api_config.api_key.trim();
    if api_key.is_empty() {
        return Err(Error::from_reason(
            "API key not configured. Please configure API settings first.",
        ));
    }

    let basic_model = resolve_basic_model(None, &api_config.basic_model)?;

    // 3. 构造请求并追加配置的系统提示词
    let mut request = build_request(&system_prompt, &user_prompt);
    request.model = Some(basic_model);
    apply_configured_system_prompts(
        &mut request.messages,
        &api_config.system_prompt_ids_json,
        None,
    )
    .await;

    // 4. 按 request_method 分派 provider
    let request_method = context.api_config.request_method.clone();
    let database_path = context.database_path;
    let mut api_config = context.api_config;
    crate::api::retry::apply_auxiliary_retries(&mut api_config);
    let custom_headers = context.custom_headers;

    // 关闭 thinking/reasoning：轻量任务无需推理
    {
        let mut config_value: serde_json::Value =
            serde_json::from_str(&api_config.config_json).unwrap_or_else(|_| serde_json::json!({}));
        if let Some(snowcfg) = config_value.as_object_mut().and_then(|obj| {
            obj.entry("snowcfg")
                .or_insert_with(|| serde_json::json!({}))
                .as_object_mut()
        }) {
            snowcfg.insert("chatThinking".into(), serde_json::json!({"enabled": false}));
            snowcfg.insert(
                "responsesReasoning".into(),
                serde_json::json!({"enabled": false}),
            );
            snowcfg.insert("thinking".into(), serde_json::json!({"enabled": false}));
            snowcfg.insert(
                "geminiThinking".into(),
                serde_json::json!({"enabled": false}),
            );
        }
        api_config.config_json =
            serde_json::to_string(&config_value).unwrap_or(api_config.config_json);
    }

    let result = match request_method.as_str() {
        "chat" => {
            create_chat_completion_response_stream(
                request,
                database_path,
                api_config,
                custom_headers,
                Some(on_chunk),
                cancel_token,
            )
            .await
        }
        "responses" => {
            create_response_stream_with_context(
                request,
                database_path,
                api_config,
                custom_headers,
                Some(on_chunk),
                cancel_token,
            )
            .await
        }
        "anthropic" => {
            create_anthropic_response_stream(
                request,
                database_path,
                api_config,
                custom_headers,
                Some(on_chunk),
                cancel_token,
            )
            .await
        }
        "gemini" => {
            create_gemini_response_stream(
                request,
                database_path,
                api_config,
                custom_headers,
                Some(on_chunk),
                cancel_token,
            )
            .await
        }
        "interactions" => {
            crate::api::interactions::create_interactions_response_stream(
                request,
                database_path,
                api_config,
                custom_headers,
                Some(on_chunk),
                cancel_token,
            )
            .await
        }
        request_method => Err(Error::from_reason(format!(
            "Unsupported request method '{}'. Please switch the active API request method to Chat, Responses, Anthropic, Gemini, or Interactions.",
            request_method
        ))),
    };

    result.map(|mut response| {
        response.content = strip_code_fence(&response.content);
        response
    })
}
