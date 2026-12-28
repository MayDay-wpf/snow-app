use napi::bindgen_prelude::*;
use napi_derive::napi;

use super::{is_git_repo, run_git, run_git_network, GitStageResult};

#[napi(object)]
pub struct GitBranchDivergence {
    pub name: String,
    pub ahead: u32,
    pub behind: u32,
}

fn ok(message: String) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: true,
        message,
    })
}

fn failed(e: Error) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: false,
        message: e.reason.clone(),
    })
}

fn invalid(message: &str) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: false,
        message: message.to_string(),
    })
}

/// 每个本地分支相对当前 HEAD 的 ahead/behind（left=ahead，right=behind）。
pub fn branch_divergence(repo_path: &str) -> Result<Vec<GitBranchDivergence>> {
    if !is_git_repo(repo_path) {
        return Err(Error::from_reason("Not a git repository"));
    }

    let output = run_git(
        repo_path,
        &["for-each-ref", "--format=%(refname:short)", "refs/heads"],
    )?;

    let mut result: Vec<GitBranchDivergence> = Vec::new();
    for line in output.lines() {
        let name = line.trim();
        if name.is_empty() {
            continue;
        }
        let range = format!("HEAD...{name}");
        let counts = run_git(repo_path, &["rev-list", "--left-right", "--count", &range])
            .unwrap_or_default();
        let mut parts = counts.split_whitespace();
        let ahead = parts.next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
        let behind = parts.next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
        result.push(GitBranchDivergence {
            name: name.to_string(),
            ahead,
            behind,
        });
    }

    Ok(result)
}

/// 设置本地分支的上游跟踪。
pub fn set_upstream(repo_path: &str, branch: &str, upstream: &str) -> Result<GitStageResult> {
    let branch = branch.trim();
    let upstream = upstream.trim();
    if branch.is_empty()
        || branch.starts_with('-')
        || upstream.is_empty()
        || upstream.starts_with('-')
    {
        return invalid("Invalid branch or upstream name");
    }

    let arg = format!("--set-upstream-to={upstream}");
    match run_git(repo_path, &["branch", &arg, branch]) {
        Ok(_) => ok(format!("Upstream of {branch} set to {upstream}")),
        Err(e) => failed(e),
    }
}

/// 取消本地分支的上游跟踪。
pub fn unset_upstream(repo_path: &str, branch: &str) -> Result<GitStageResult> {
    let branch = branch.trim();
    if branch.is_empty() || branch.starts_with('-') {
        return invalid("Invalid branch name");
    }

    match run_git(repo_path, &["branch", "--unset-upstream", branch]) {
        Ok(_) => ok(format!("Upstream of {branch} unset")),
        Err(e) => failed(e),
    }
}

/// 删除远端分支（走网络超时通道）。
pub fn delete_remote_branch(
    repo_path: &str,
    remote: &str,
    branch: &str,
) -> Result<GitStageResult> {
    let remote = remote.trim();
    let branch = branch.trim();
    if remote.is_empty()
        || remote.starts_with('-')
        || branch.is_empty()
        || branch.starts_with('-')
    {
        return invalid("Invalid remote or branch name");
    }

    match run_git_network(repo_path, &["push", remote, "--delete", branch]) {
        Ok((success, log)) => Ok(GitStageResult {
            success,
            message: if success && log.is_empty() {
                format!("Deleted remote branch {branch}")
            } else {
                log
            },
        }),
        Err(e) => Ok(GitStageResult {
            success: false,
            message: e.reason.clone(),
        }),
    }
}
