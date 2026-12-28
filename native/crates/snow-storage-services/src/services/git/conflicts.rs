use std::path::Path;

use napi::bindgen_prelude::*;
use napi_derive::napi;

use super::status::parse_porcelain_z;
use super::{git_dir, run_git, GitStageResult};

#[napi(object)]
pub struct GitOperationState {
    /// none | merge | rebase | cherry-pick | revert | bisect
    pub operation: String,
    pub detail: Option<String>,
    pub conflicted_count: u32,
}

fn ok(message: impl Into<String>) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: true,
        message: message.into(),
    })
}

fn fail(message: impl Into<String>) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: false,
        message: message.into(),
    })
}

// 只带回 git 原文（Display 会多出 "GenericFailure, " 前缀）。
fn failed(e: Error) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: false,
        message: e.reason.clone(),
    })
}

// UU/AU/UA/DU/UD 等含 U，或 AA/DD 均为冲突条目
fn is_conflict_entry(index: char, workdir: char) -> bool {
    index == 'U'
        || workdir == 'U'
        || (index == 'A' && workdir == 'A')
        || (index == 'D' && workdir == 'D')
}

// rebase-merge/head-name 存 refs/heads/<branch>，去掉前缀给分支名
fn read_rebase_head_name(state_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(state_dir.join("head-name")).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let name = trimmed.strip_prefix("refs/heads/").unwrap_or(trimmed);
    Some(name.to_string())
}

fn detect_operation(git_dir_path: &Path) -> (&'static str, Option<String>) {
    for state_name in ["rebase-merge", "rebase-apply"] {
        let state_dir = git_dir_path.join(state_name);
        if state_dir.is_dir() {
            let detail =
                read_rebase_head_name(&state_dir).unwrap_or_else(|| state_name.to_string());
            return ("rebase", Some(detail));
        }
    }
    if git_dir_path.join("MERGE_HEAD").exists() {
        return ("merge", None);
    }
    if git_dir_path.join("CHERRY_PICK_HEAD").exists() {
        return ("cherry-pick", None);
    }
    if git_dir_path.join("REVERT_HEAD").exists() {
        return ("revert", None);
    }
    if git_dir_path.join("BISECT_LOG").exists() {
        return ("bisect", None);
    }
    ("none", None)
}

pub fn get_operation_state(repo_path: &str) -> Result<GitOperationState> {
    let git_dir_path = match git_dir(repo_path) {
        Ok(path) => path,
        // 非仓库按无进行中操作处理，避免 UI 轮询报错
        Err(e) if e.reason.contains("not a git repository") => {
            return Ok(GitOperationState {
                operation: "none".to_string(),
                detail: None,
                conflicted_count: 0,
            });
        }
        Err(e) => return Err(e),
    };

    let (operation, detail) = detect_operation(&git_dir_path);

    let status_out = run_git(
        repo_path,
        &["status", "--porcelain=v1", "--untracked-files=no", "-z"],
    )?;
    let (_, entries) = parse_porcelain_z(&status_out);
    let conflicted_count = entries
        .iter()
        .filter(|entry| is_conflict_entry(entry.index, entry.workdir))
        .count() as u32;

    Ok(GitOperationState {
        operation: operation.to_string(),
        detail,
        conflicted_count,
    })
}

// continue 时复用 git 准备好的提交消息，避免拉起编辑器
const NO_EDITOR_ARGS: [&str; 2] = ["-c", "core.editor=:"];

pub fn operation_continue(repo_path: &str) -> Result<GitStageResult> {
    let state = get_operation_state(repo_path)?;
    let operation = state.operation.as_str();
    let args: Vec<&str> = match operation {
        "none" => return fail("No operation in progress"),
        "rebase" | "merge" | "cherry-pick" | "revert" => {
            let mut args = NO_EDITOR_ARGS.to_vec();
            args.push(operation);
            args.push("--continue");
            args
        }
        "bisect" => return fail("Bisect does not support continue"),
        other => return fail(format!("Unsupported operation: {other}")),
    };
    match run_git(repo_path, &args) {
        Ok(_) => ok(format!("{operation} continued")),
        Err(e) => failed(e),
    }
}

pub fn operation_abort(repo_path: &str) -> Result<GitStageResult> {
    let state = get_operation_state(repo_path)?;
    let operation = state.operation.as_str();
    let args: Vec<&str> = match operation {
        "none" => return fail("No operation in progress"),
        "rebase" | "merge" | "cherry-pick" | "revert" => vec![operation, "--abort"],
        "bisect" => vec!["bisect", "reset"],
        other => return fail(format!("Unsupported operation: {other}")),
    };
    match run_git(repo_path, &args) {
        Ok(_) => ok(format!("{operation} aborted")),
        Err(e) => failed(e),
    }
}

pub fn operation_skip(repo_path: &str) -> Result<GitStageResult> {
    let state = get_operation_state(repo_path)?;
    let operation = state.operation.as_str();
    let args: Vec<&str> = match operation {
        "none" => return fail("No operation in progress"),
        "rebase" | "cherry-pick" | "revert" => vec![operation, "--skip"],
        "merge" => return fail("Merge does not support skip"),
        "bisect" => vec!["bisect", "skip"],
        other => return fail(format!("Unsupported operation: {other}")),
    };
    match run_git(repo_path, &args) {
        Ok(_) => ok(format!("{operation} skipped")),
        Err(e) => failed(e),
    }
}

pub fn resolve_conflict(
    repo_path: &str,
    file_path: &str,
    strategy: &str,
) -> Result<GitStageResult> {
    let file_path = file_path.trim();
    if file_path.is_empty() {
        return fail("File path is required");
    }
    let strategy = strategy.trim().to_ascii_lowercase();

    match strategy.as_str() {
        "ours" | "theirs" => {
            let flag = format!("--{strategy}");
            if let Err(e) = run_git(repo_path, &["checkout", &flag, "--", file_path]) {
                return failed(e);
            }
        }
        "both" => {
            if let Err(message) = merge_both_sides(repo_path, file_path) {
                return fail(message);
            }
        }
        other => return fail(format!("Unsupported conflict strategy: {other}")),
    }

    match run_git(repo_path, &["add", "--", file_path]) {
        Ok(_) => ok(format!("Conflict resolved ({strategy})")),
        Err(e) => failed(e),
    }
}

// 按工作区冲突标记拼接 ours/theirs 两侧；无标记时返回失败，不改动任何文件
fn merge_both_sides(repo_path: &str, file_path: &str) -> std::result::Result<(), String> {
    let full_path = Path::new(repo_path).join(file_path);
    let bytes = std::fs::read(&full_path)
        .map_err(|e| format!("Failed to read {}: {e}", full_path.display()))?;
    let content = std::str::from_utf8(&bytes)
        .map_err(|_| "Cannot merge non-UTF-8 file; choose ours or theirs".to_string())?;

    let merged = match merge_conflict_markers(content) {
        Some(text) => text,
        None => {
            return Err(
                "Cannot auto-merge: no conflict markers found; choose ours or theirs".to_string(),
            );
        }
    };

    std::fs::write(&full_path, merged.as_bytes())
        .map_err(|e| format!("Failed to write {}: {e}", full_path.display()))?;
    Ok(())
}

#[derive(PartialEq, Eq)]
enum MarkerKind {
    Ours,
    Base,
    Sep,
    Theirs,
}

fn marker_kind(line: &str) -> Option<MarkerKind> {
    let trimmed = line.trim_end_matches(['\r', '\n']);
    if trimmed.starts_with("<<<<<<<") {
        Some(MarkerKind::Ours)
    } else if trimmed.starts_with("|||||||") {
        Some(MarkerKind::Base)
    } else if trimmed == "=======" {
        Some(MarkerKind::Sep)
    } else if trimmed.starts_with(">>>>>>>") {
        Some(MarkerKind::Theirs)
    } else {
        None
    }
}

// 每个冲突块取 ours 段 + theirs 段（去掉标记行）；标记不成对时返回 None 走回退
fn merge_conflict_markers(content: &str) -> Option<String> {
    let lines: Vec<&str> = content.split_inclusive('\n').collect();
    let mut out = String::with_capacity(content.len());
    let mut found = false;
    let mut i = 0;

    while i < lines.len() {
        if marker_kind(lines[i]) != Some(MarkerKind::Ours) {
            out.push_str(lines[i]);
            i += 1;
            continue;
        }

        // <<<<<<< 之后为 ours 段，直到 |||||||（diff3）或 =======
        let mut ours_end = i + 1;
        while ours_end < lines.len()
            && !matches!(
                marker_kind(lines[ours_end]),
                Some(MarkerKind::Base) | Some(MarkerKind::Sep)
            )
        {
            if marker_kind(lines[ours_end]) == Some(MarkerKind::Ours) {
                return None;
            }
            ours_end += 1;
        }
        if ours_end >= lines.len() {
            return None;
        }

        let mut sep = ours_end;
        if marker_kind(lines[sep]) == Some(MarkerKind::Base) {
            sep += 1;
            while sep < lines.len() && marker_kind(lines[sep]) != Some(MarkerKind::Sep) {
                sep += 1;
            }
            if sep >= lines.len() {
                return None;
            }
        }

        let mut theirs_end = sep + 1;
        while theirs_end < lines.len() && marker_kind(lines[theirs_end]) != Some(MarkerKind::Theirs)
        {
            theirs_end += 1;
        }
        if theirs_end >= lines.len() {
            return None;
        }

        for line in &lines[i + 1..ours_end] {
            out.push_str(line);
        }
        for line in &lines[sep + 1..theirs_end] {
            out.push_str(line);
        }
        found = true;
        i = theirs_end + 1;
    }

    if found {
        Some(out)
    } else {
        None
    }
}
