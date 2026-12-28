use napi::bindgen_prelude::*;
use napi_derive::napi;

use super::{is_git_repo, run_git, GitDiffResult, GitStageResult};

#[napi(object)]
pub struct GitStashEntry {
    pub index: u32,
    pub ref_name: String,
    pub message: String,
    pub branch: Option<String>,
    pub date: Option<String>,
}

fn ok(message: &str) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: true,
        message: message.to_string(),
    })
}

// 只带回 git 原文（Display 会多出 "GenericFailure, " 前缀）。
fn failed(e: Error) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: false,
        message: e.reason.clone(),
    })
}

fn non_empty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 解析 %gs：`WIP on <branch>: <desc>` 或 `On <branch>: <message>`。
fn parse_stash_subject(subject: &str) -> (Option<String>, String) {
    let rest = subject
        .strip_prefix("WIP on ")
        .or_else(|| subject.strip_prefix("On "));
    let rest = match rest {
        Some(r) => r,
        None => return (None, subject.trim().to_string()),
    };
    match rest.find(": ") {
        Some(idx) => {
            let branch = rest[..idx].trim();
            // detached HEAD 时 git 输出 (no branch)
            let branch = if branch.is_empty() || branch == "(no branch)" {
                None
            } else {
                Some(branch.to_string())
            };
            (branch, rest[idx + 2..].trim().to_string())
        }
        None => (None, rest.trim().to_string()),
    }
}

pub fn stash_list(repo_path: &str) -> Result<Vec<GitStashEntry>> {
    if !is_git_repo(repo_path) {
        return Ok(Vec::new());
    }

    // %gd=stash@{n}，%cI=ISO 时间，%gs=reflog 描述；0x1f 分隔避免与内容冲突。
    let output = match run_git(repo_path, &["stash", "list", "--format=%gd%x1f%cI%x1f%gs"]) {
        Ok(out) => out,
        Err(_) => return Ok(Vec::new()),
    };

    let mut entries = Vec::new();
    for line in output.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() < 3 {
            continue;
        }
        let ref_name = parts[0].trim().to_string();
        // stash@{n} 中提取 n
        let index = match ref_name
            .strip_prefix("stash@{")
            .and_then(|s| s.strip_suffix('}'))
            .and_then(|s| s.parse::<u32>().ok())
        {
            Some(n) => n,
            None => continue,
        };
        let (branch, message) = parse_stash_subject(parts[2]);
        entries.push(GitStashEntry {
            index,
            ref_name,
            message,
            branch,
            date: non_empty(parts[1]),
        });
    }

    Ok(entries)
}

pub fn stash_push(
    repo_path: &str,
    message: Option<&str>,
    include_untracked: bool,
) -> Result<GitStageResult> {
    let mut args: Vec<&str> = vec!["stash", "push"];
    if include_untracked {
        args.push("-u");
    }
    if let Some(msg) = message.map(str::trim).filter(|m| !m.is_empty()) {
        args.push("-m");
        args.push(msg);
    }

    match run_git(repo_path, &args) {
        Ok(out) => {
            let out = out.trim();
            // 无改动时 git 退出码为 0 但不产生 stash，按失败返回。
            if out.contains("No local changes to save") {
                return Ok(GitStageResult {
                    success: false,
                    message: out.to_string(),
                });
            }
            ok("Changes stashed successfully")
        }
        Err(e) => failed(e),
    }
}

pub fn stash_apply(repo_path: &str, index: u32) -> Result<GitStageResult> {
    let stash_ref = format!("stash@{{{index}}}");
    match run_git(repo_path, &["stash", "apply", &stash_ref]) {
        Ok(_) => ok("Stash applied successfully"),
        Err(e) => failed(e),
    }
}

pub fn stash_pop(repo_path: &str, index: u32) -> Result<GitStageResult> {
    let stash_ref = format!("stash@{{{index}}}");
    match run_git(repo_path, &["stash", "pop", &stash_ref]) {
        Ok(_) => ok("Stash popped successfully"),
        Err(e) => failed(e),
    }
}

pub fn stash_drop(repo_path: &str, index: u32) -> Result<GitStageResult> {
    let stash_ref = format!("stash@{{{index}}}");
    match run_git(repo_path, &["stash", "drop", &stash_ref]) {
        Ok(_) => ok("Stash dropped successfully"),
        Err(e) => failed(e),
    }
}

pub fn stash_diff(repo_path: &str, index: u32) -> Result<GitDiffResult> {
    let stash_ref = format!("stash@{{{index}}}");
    // --no-ext-diff 防止用户配置的外部 diff 程序产出不可解析内容。
    match run_git(
        repo_path,
        &["stash", "show", "-p", "--no-ext-diff", &stash_ref],
    ) {
        Ok(stdout) => {
            let is_binary = stdout.contains("Binary files");
            Ok(GitDiffResult {
                content: stdout,
                is_binary,
                error: String::new(),
            })
        }
        Err(e) => Ok(GitDiffResult {
            content: String::new(),
            is_binary: false,
            error: e.reason.clone(),
        }),
    }
}
