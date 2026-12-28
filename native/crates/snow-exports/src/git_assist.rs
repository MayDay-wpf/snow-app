//! Git 面板 AI 辅助导出：解释提交 / 审查暂存区 / 冲突建议 / PR 描述 / 分支名。
//! 照 git.rs 的 generate_commit_message 模板：注册 cancel、流式生成、注销 cancel。

use napi_derive::napi;
use snow_api::git_assist::{build_assist_prompt, generate_text_stream};

use crate::api::responses::{ResponsesApiResult, ResponsesApiStreamCallback};

const MAX_CONTENT_CHARS: usize = 30_000;
const MAX_CONFLICT_FILE_CHARS: usize = 20_000;

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}\n...[truncated]")
    } else {
        head
    }
}

/// 按 task 收集本地仓库内容（同步 git 调用，调用方负责 spawn_blocking）。
fn collect_task_content(repo_path: &str, task: &str, payload: &str) -> napi::Result<String> {
    match task {
        "explain_commit" => {
            let hash = payload.trim();
            if hash.is_empty() {
                return Err(napi::Error::from_reason("Commit hash is required"));
            }
            let raw = crate::storage::services::git::run_git(
                repo_path,
                &[
                    "show",
                    "--no-ext-diff",
                    "--format=fuller",
                    "--stat",
                    "--patch",
                    hash,
                ],
            )?;
            Ok(truncate_chars(&raw, MAX_CONTENT_CHARS))
        }
        "review_staged" => {
            let diff = crate::storage::services::git::get_staged_diff(repo_path)?;
            if diff.trim().is_empty() {
                return Err(napi::Error::from_reason(
                    "No staged changes found. Please stage your changes first.",
                ));
            }
            Ok(truncate_chars(&diff, MAX_CONTENT_CHARS))
        }
        "conflict_suggestion" => {
            let rel_path = payload.trim();
            if rel_path.is_empty() {
                return Err(napi::Error::from_reason("Conflict file path is required"));
            }
            let full_path = std::path::Path::new(repo_path).join(rel_path);
            let text = std::fs::read_to_string(&full_path).map_err(|e| {
                napi::Error::from_reason(format!(
                    "Failed to read conflict file {}: {e}",
                    full_path.display()
                ))
            })?;
            Ok(truncate_chars(&text, MAX_CONFLICT_FILE_CHARS))
        }
        "pr_description" => {
            let base = payload.trim();
            if base.is_empty() {
                return Err(napi::Error::from_reason(
                    "Base ref is required for PR description",
                ));
            }
            let log_range = format!("{base}..HEAD");
            let log = crate::storage::services::git::run_git(
                repo_path,
                &["log", "--oneline", &log_range],
            )?;
            let diff_range = format!("{base}...HEAD");
            let stat = crate::storage::services::git::run_git(
                repo_path,
                &["diff", "--stat", &diff_range],
            )?;
            let combined = format!("提交列表：\n{log}\n变更统计：\n{stat}");
            Ok(truncate_chars(&combined, MAX_CONTENT_CHARS))
        }
        "branch_name" => Ok(String::new()),
        other => Err(napi::Error::from_reason(format!(
            "Unsupported git AI task: {other}"
        ))),
    }
}

async fn run_assist(
    task: &str,
    payload: &str,
    content: &str,
    on_chunk: ResponsesApiStreamCallback,
    stream_id: String,
) -> napi::Result<ResponsesApiResult> {
    let (system_prompt, user_prompt) = build_assist_prompt(task, payload, content)?;
    let cancel_token = crate::api::cancel::create_and_register(&stream_id);
    let result = generate_text_stream(system_prompt, user_prompt, on_chunk, cancel_token).await;
    crate::api::cancel::unregister_stream(&stream_id);
    result
}

/// Git AI 辅助：task = explain_commit(hash) | review_staged | conflict_suggestion(path)
/// | pr_description(base) | branch_name(描述文本)。
/// 内容由 Rust 从本地仓库获取；SSH 场景用 git_ai_assist_from_content。
#[napi(
    ts_args_type = "repoPath: string, task: string, payload: string, onChunk: (chunk: ResponsesApiStreamChunk) => void, streamId: string",
    ts_return_type = "Promise<ResponsesApiResult>"
)]
pub async fn git_ai_assist(
    repo_path: String,
    task: String,
    payload: String,
    on_chunk: ResponsesApiStreamCallback,
    stream_id: String,
) -> napi::Result<ResponsesApiResult> {
    let task_name = task.trim().to_string();
    let payload_for_content = payload.clone();
    let content = tokio::task::spawn_blocking(move || {
        collect_task_content(&repo_path, &task_name, &payload_for_content)
    })
    .await
    .map_err(|join_error| {
        napi::Error::from_reason(format!("Failed to collect git content: {join_error}"))
    })??;

    run_assist(&task, &payload, &content, on_chunk, stream_id).await
}

/// 内容由 Node 提前取好（SSH 场景）：content 作为 git 内容；
/// task=branch_name 时用 payload（描述文本）作为输入。
/// 参数顺序对齐冻结契约：content, task, payload。
#[napi(
    ts_args_type = "content: string, task: string, payload: string, onChunk: (chunk: ResponsesApiStreamChunk) => void, streamId: string",
    ts_return_type = "Promise<ResponsesApiResult>"
)]
pub async fn git_ai_assist_from_content(
    content: String,
    task: String,
    payload: String,
    on_chunk: ResponsesApiStreamCallback,
    stream_id: String,
) -> napi::Result<ResponsesApiResult> {
    run_assist(&task, &payload, &content, on_chunk, stream_id).await
}
