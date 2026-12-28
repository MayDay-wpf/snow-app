use std::collections::{HashMap, HashSet};

use napi::bindgen_prelude::*;
use napi_derive::napi;

use super::{is_git_repo, run_git, run_git_network, GitStageResult};

#[napi(object)]
pub struct GitFetchSummary {
    pub success: bool,
    pub message: String,
    pub updated_refs: Vec<String>,
}

/// 校验并构造 [remote] [branch] 位置参数；branch 仅在 remote 存在时生效。
fn target_args(remote: Option<&str>, branch: Option<&str>) -> std::result::Result<Vec<String>, String> {
    let mut args: Vec<String> = Vec::new();
    if let Some(r) = remote {
        let r = r.trim();
        if r.starts_with('-') {
            return Err("Invalid remote name".to_string());
        }
        if !r.is_empty() {
            args.push(r.to_string());
            if let Some(b) = branch {
                let b = b.trim();
                if b.starts_with('-') {
                    return Err("Invalid branch name".to_string());
                }
                if !b.is_empty() {
                    args.push(b.to_string());
                }
            }
        }
    } else if let Some(b) = branch {
        if b.trim().starts_with('-') {
            return Err("Invalid branch name".to_string());
        }
    }
    Ok(args)
}

/// 强制推送，使用 --force-with-lease 避免覆盖远端他人提交。
pub fn force_push(
    repo_path: &str,
    remote: Option<&str>,
    branch: Option<&str>,
) -> Result<GitStageResult> {
    let targets = match target_args(remote, branch) {
        Ok(v) => v,
        Err(msg) => {
            return Ok(GitStageResult {
                success: false,
                message: msg,
            });
        }
    };

    let mut args: Vec<&str> = vec!["push", "--force-with-lease"];
    for t in &targets {
        args.push(t.as_str());
    }

    match run_git_network(repo_path, &args) {
        Ok((success, log)) => Ok(GitStageResult {
            success,
            message: if success && log.is_empty() {
                "Force push successful".to_string()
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

/// 按策略 pull：merge → --no-rebase，rebase → --rebase，ff-only → --ff-only。
pub fn pull_with_strategy(
    repo_path: &str,
    remote: Option<&str>,
    branch: Option<&str>,
    strategy: &str,
) -> Result<GitStageResult> {
    let strategy_flag = match strategy.trim() {
        "merge" => "--no-rebase",
        "rebase" => "--rebase",
        "ff-only" => "--ff-only",
        other => {
            return Ok(GitStageResult {
                success: false,
                message: format!("Unsupported pull strategy: {other}"),
            });
        }
    };

    let targets = match target_args(remote, branch) {
        Ok(v) => v,
        Err(msg) => {
            return Ok(GitStageResult {
                success: false,
                message: msg,
            });
        }
    };

    let mut args: Vec<&str> = vec!["pull", strategy_flag];
    for t in &targets {
        args.push(t.as_str());
    }

    match run_git_network(repo_path, &args) {
        Ok((success, log)) => Ok(GitStageResult {
            success,
            message: if success && log.is_empty() {
                "Pull successful".to_string()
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

/// 读取 refs/remotes 下每个 ref 的 objectname。
fn read_remote_refs(repo_path: &str) -> Result<HashMap<String, String>> {
    let output = run_git(
        repo_path,
        &[
            "for-each-ref",
            "--format=%(refname)%1f%(objectname)",
            "refs/remotes",
        ],
    )?;
    let mut map: HashMap<String, String> = HashMap::new();
    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some((name, sha)) = line.split_once('\u{1f}') {
            map.insert(name.to_string(), sha.to_string());
        }
    }
    Ok(map)
}

/// fetch 并汇总本次有变化的远端跟踪 ref。
pub fn fetch_summary(repo_path: &str) -> Result<GitFetchSummary> {
    if !is_git_repo(repo_path) {
        return Ok(GitFetchSummary {
            success: false,
            message: "Not a git repository".to_string(),
            updated_refs: Vec::new(),
        });
    }

    let has_remote = run_git(repo_path, &["remote"])
        .map(|out| !out.trim().is_empty())
        .unwrap_or(false);
    if !has_remote {
        return Ok(GitFetchSummary {
            success: false,
            message: "no remote".to_string(),
            updated_refs: Vec::new(),
        });
    }

    let before = read_remote_refs(repo_path).unwrap_or_default();
    let (success, log) = match run_git_network(repo_path, &["fetch", "--quiet", "--prune"]) {
        Ok(v) => v,
        Err(e) => {
            return Ok(GitFetchSummary {
                success: false,
                message: e.reason.clone(),
                updated_refs: Vec::new(),
            });
        }
    };
    if !success {
        return Ok(GitFetchSummary {
            success: false,
            message: if log.is_empty() {
                "Fetch failed".to_string()
            } else {
                log
            },
            updated_refs: Vec::new(),
        });
    }

    let after = read_remote_refs(repo_path).unwrap_or_default();
    let mut names: HashSet<&String> = HashSet::new();
    names.extend(before.keys());
    names.extend(after.keys());
    let mut updated_refs: Vec<String> = names
        .into_iter()
        .filter(|name| before.get(*name) != after.get(*name))
        .cloned()
        .collect();
    updated_refs.sort();

    Ok(GitFetchSummary {
        success: true,
        message: String::new(),
        updated_refs,
    })
}
