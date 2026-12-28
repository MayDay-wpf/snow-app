use std::path::{Path, PathBuf};

use napi::bindgen_prelude::*;
use napi_derive::napi;

use super::{build_git_command, run_git, GitCommitResult, GitStageResult, GIT_NOT_FOUND_MESSAGE};

#[napi(object)]
pub struct RebaseStep {
    pub hash: String,
    /// pick | reword | squash | fixup | drop
    pub action: String,
    /// 仅 reword 使用：替换后的提交消息
    pub message: Option<String>,
}

fn ok(message: &str) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: true,
        message: message.to_string(),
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

// 拒绝空值与前导 '-'，避免被 git 当作选项注入
fn valid_ref_input(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        None
    } else {
        Some(trimmed)
    }
}

pub fn cherry_pick(repo_path: &str, hash: &str) -> Result<GitStageResult> {
    let Some(hash) = valid_ref_input(hash) else {
        return fail("Commit hash cannot be empty or start with a dash");
    };
    match run_git(repo_path, &["cherry-pick", "--no-edit", hash]) {
        Ok(_) => ok(&format!("Cherry-picked {hash}")),
        Err(e) => failed(e),
    }
}

pub fn revert_commit(
    repo_path: &str,
    hash: &str,
    mainline: Option<u32>,
) -> Result<GitStageResult> {
    let Some(hash) = valid_ref_input(hash) else {
        return fail("Commit hash cannot be empty or start with a dash");
    };
    let mainline_value = mainline.map(|m| m.to_string());
    let mut args: Vec<&str> = vec!["revert", "--no-edit"];
    if let Some(ref value) = mainline_value {
        args.push("-m");
        args.push(value);
    }
    args.push(hash);
    match run_git(repo_path, &args) {
        Ok(_) => ok(&format!("Reverted {hash}")),
        Err(e) => failed(e),
    }
}

pub fn reset_to(repo_path: &str, hash: &str, mode: &str) -> Result<GitStageResult> {
    let Some(hash) = valid_ref_input(hash) else {
        return fail("Commit hash cannot be empty or start with a dash");
    };
    let mode = mode.trim().to_ascii_lowercase();
    let flag = match mode.as_str() {
        "soft" | "mixed" | "hard" => format!("--{mode}"),
        _ => return fail(format!("Unsupported reset mode: {mode}")),
    };
    match run_git(repo_path, &["reset", &flag, hash]) {
        Ok(_) => ok(&format!("Reset ({mode}) to {hash}")),
        Err(e) => failed(e),
    }
}

pub fn amend_commit(repo_path: &str, message: Option<String>) -> Result<GitCommitResult> {
    let result = match message.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(GitCommitResult {
                    success: false,
                    message: "Commit message is required".to_string(),
                    hash: None,
                });
            }
            run_git(repo_path, &["commit", "--amend", "-m", trimmed])
        }
        None => run_git(repo_path, &["commit", "--amend", "--no-edit"]),
    };

    match result {
        Ok(_) => {
            // 与 commit_changes 一致，返回 8 位短 hash
            let hash = run_git(repo_path, &["rev-parse", "HEAD"]).ok().map(|out| {
                let trimmed = out.trim();
                if trimmed.len() >= 8 {
                    trimmed[..8].to_string()
                } else {
                    trimmed.to_string()
                }
            });
            Ok(GitCommitResult {
                success: true,
                message: "Commit amended".to_string(),
                hash,
            })
        }
        Err(e) => Ok(GitCommitResult {
            success: false,
            message: e.reason.clone(),
            hash: None,
        }),
    }
}

pub fn merge_ref(repo_path: &str, ref_name: &str, no_ff: bool) -> Result<GitStageResult> {
    let Some(ref_name) = valid_ref_input(ref_name) else {
        return fail("Ref name cannot be empty or start with a dash");
    };
    let mut args: Vec<&str> = vec!["merge", "--no-edit"];
    if no_ff {
        args.push("--no-ff");
    }
    args.push(ref_name);
    match run_git(repo_path, &args) {
        Ok(_) => ok(&format!("Merged {ref_name}")),
        Err(e) => failed(e),
    }
}

pub fn rebase_onto(repo_path: &str, onto: &str) -> Result<GitStageResult> {
    let Some(onto) = valid_ref_input(onto) else {
        return fail("Onto ref cannot be empty or start with a dash");
    };
    match run_git(repo_path, &["rebase", onto]) {
        Ok(_) => ok(&format!("Rebased onto {onto}")),
        Err(e) => failed(e),
    }
}

struct TempFiles {
    paths: Vec<PathBuf>,
}

impl TempFiles {
    fn new() -> Self {
        Self { paths: Vec::new() }
    }

    fn track(&mut self, path: PathBuf) -> PathBuf {
        self.paths.push(path.clone());
        path
    }
}

impl Drop for TempFiles {
    fn drop(&mut self) {
        for path in &self.paths {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn to_shell_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn sh_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

// 临时编辑器脚本：把 message 写回 git 传入的消息文件 "$1"
fn build_reword_editor_script(message: &str) -> String {
    let escaped = message.replace('\'', "'\\''");
    format!("#!/bin/sh\nprintf '%s\\n' '{escaped}' > \"$1\"\n")
}

/// 非交互式整理：写 todo 文件 + GIT_SEQUENCE_EDITOR=cp <todo> 覆盖 git 的 todo。
/// 单次 rebase 仅支持一个 reword（由 GIT_EDITOR 脚本写入新消息）；多个 reword 返回明确失败。
/// reword 与 squash/fixup 不可混用（同一 GIT_EDITOR 脚本会被 squash 合并消息复用）。
pub fn rebase_sequence(
    repo_path: &str,
    base: &str,
    actions: Vec<RebaseStep>,
) -> Result<GitStageResult> {
    let Some(base) = valid_ref_input(base) else {
        return fail("Base ref cannot be empty or start with a dash");
    };
    if actions.is_empty() {
        return fail("No rebase steps provided");
    }

    let mut todo = String::new();
    let mut reword_message: Option<String> = None;
    let mut reword_count = 0usize;
    let mut has_squash_or_fixup = false;

    for step in &actions {
        let action = step.action.trim().to_ascii_lowercase();
        if !matches!(
            action.as_str(),
            "pick" | "reword" | "squash" | "fixup" | "drop"
        ) {
            return fail(format!("Unsupported rebase action: {}", step.action));
        }
        if action == "squash" || action == "fixup" {
            has_squash_or_fixup = true;
        }
        let Some(hash) = valid_ref_input(&step.hash) else {
            return fail("Invalid rebase step hash");
        };
        // todo 行按空白分词，hash 内出现空白会破坏 todo 结构
        if hash.chars().any(|c| c.is_whitespace()) {
            return fail("Invalid rebase step hash");
        }
        if action == "reword" {
            reword_count += 1;
            if reword_count > 1 {
                return fail("multiple reword steps are not supported");
            }
            reword_message = Some(step.message.clone().unwrap_or_default());
        }
        todo.push_str(&action);
        todo.push(' ');
        todo.push_str(hash);
        todo.push('\n');
    }

    // GIT_EDITOR 脚本会被 squash 合并消息复用，reword 与 squash/fixup 不可混用
    if reword_count > 0 && has_squash_or_fixup {
        return fail("reword cannot be combined with squash/fixup");
    }

    let reword_message = match reword_message {
        Some(message) => {
            let trimmed = message.trim();
            if trimmed.is_empty() {
                return fail("Reword step requires a message");
            }
            Some(trimmed.to_string())
        }
        None => None,
    };

    let mut temp = TempFiles::new();
    let tmp_dir = std::env::temp_dir();
    let stamp = format!("{}_{}", std::process::id(), uuid::Uuid::new_v4().simple());

    let todo_path = temp.track(tmp_dir.join(format!("snow_rebase_{stamp}_todo.txt")));
    if let Err(e) = std::fs::write(&todo_path, todo.as_bytes()) {
        return fail(format!("Failed to write rebase todo: {e}"));
    }

    // 无 reword 时用空操作脚本：squash 会拉起编辑器编辑合并后的提交消息
    let editor_script = match &reword_message {
        Some(message) => build_reword_editor_script(message),
        None => "#!/bin/sh\nexit 0\n".to_string(),
    };
    let editor_path = temp.track(tmp_dir.join(format!("snow_rebase_{stamp}_editor.sh")));
    if let Err(e) = std::fs::write(&editor_path, editor_script.as_bytes()) {
        return fail(format!("Failed to write editor script: {e}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&editor_path, std::fs::Permissions::from_mode(0o755));
    }

    let sequence_editor = format!("cp {}", sh_single_quote(&to_shell_path(&todo_path)));
    // 带引号让 git 以 shell 方式执行脚本，避免 Windows 直接 CreateProcess 失败
    let editor_cmd = format!("\"{}\"", to_shell_path(&editor_path).replace('"', "\\\""));

    let mut cmd = build_git_command(repo_path, &["rebase", "-i", base]);
    cmd.env("GIT_SEQUENCE_EDITOR", sequence_editor)
        .env("GIT_EDITOR", editor_cmd);

    let result = match cmd.output() {
        Ok(output) => {
            if output.status.success() {
                Ok(())
            } else {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
                Err(Error::from_reason(if stderr.is_empty() {
                    stdout
                } else {
                    stderr
                }))
            }
        }
        Err(e) => Err(Error::from_reason(if e.kind() == std::io::ErrorKind::NotFound {
            GIT_NOT_FOUND_MESSAGE.to_string()
        } else {
            format!("Failed to execute git: {e}")
        })),
    };

    match result {
        Ok(()) => ok("Rebase sequence applied"),
        Err(e) => failed(e),
    }
}
