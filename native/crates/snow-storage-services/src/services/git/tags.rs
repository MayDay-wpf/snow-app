use napi::bindgen_prelude::*;
use napi_derive::napi;

use super::commit::run_git_network;
use super::{is_git_repo, run_git, GitStageResult};

#[napi(object)]
pub struct GitTagInfo {
    pub name: String,
    pub hash: String,
    pub is_annotated: bool,
    pub message: Option<String>,
    pub date: Option<String>,
    pub author: Option<String>,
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

fn invalid(message: &str) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: false,
        message: message.to_string(),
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

/// 参数校验：非空且不以 '-' 开头，防止被当作 git 选项。
fn is_invalid_ref_arg(value: &str) -> bool {
    value.is_empty() || value.starts_with('-')
}

pub fn list_tags(repo_path: &str) -> Result<Vec<GitTagInfo>> {
    if !is_git_repo(repo_path) {
        return Ok(Vec::new());
    }

    // 附注标签 objecttype=tag，objectname 是 tag 对象，*objectname 才是指向的 commit；
    // 轻量标签 objecttype=commit，*objectname 为空。字段用 0x1f 分隔（for-each-ref 转义是 %xx，即 %1f）。
    let format = "--format=%(refname:short)%1f%(objecttype)%1f%(objectname)%1f%(*objectname)%1f%(contents:subject)%1f%(creatordate:iso-strict)%1f%(taggername)%1f%(authorname)";
    let output = match run_git(repo_path, &["for-each-ref", format, "refs/tags"]) {
        Ok(out) => out,
        Err(_) => return Ok(Vec::new()),
    };

    let mut tags = Vec::new();
    for line in output.lines() {
        let line = line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.split('\x1f').collect();
        if parts.len() < 8 {
            continue;
        }
        let name = parts[0].trim();
        if name.is_empty() {
            continue;
        }
        let is_annotated = parts[1].trim() == "tag";
        let object_name = parts[2].trim();
        let deref_name = parts[3].trim();
        let hash = if is_annotated && !deref_name.is_empty() {
            deref_name
        } else {
            object_name
        };
        // author 优先 tagger，轻量标签回退到 commit author。
        let author = non_empty(parts[6]).or_else(|| non_empty(parts[7]));
        tags.push(GitTagInfo {
            name: name.to_string(),
            hash: hash.to_string(),
            is_annotated,
            message: non_empty(parts[4]),
            date: non_empty(parts[5]),
            author,
        });
    }

    Ok(tags)
}

pub fn create_tag(
    repo_path: &str,
    name: &str,
    target: Option<&str>,
    message: Option<&str>,
) -> Result<GitStageResult> {
    let name = name.trim();
    if is_invalid_ref_arg(name) {
        return invalid("Tag name cannot be empty or start with a dash");
    }
    let target = target.map(str::trim).filter(|t| !t.is_empty());
    if let Some(t) = target {
        if t.starts_with('-') {
            return invalid("Tag target cannot start with a dash");
        }
    }
    // 空消息按轻量标签处理
    let message = message.map(str::trim).filter(|m| !m.is_empty());

    let mut args: Vec<&str> = vec!["tag"];
    if let Some(msg) = message {
        args.push("-a");
        args.push(name);
        args.push("-m");
        args.push(msg);
    } else {
        args.push(name);
    }
    if let Some(t) = target {
        args.push(t);
    }

    match run_git(repo_path, &args) {
        Ok(_) => ok("Tag created successfully"),
        Err(e) => failed(e),
    }
}

pub fn delete_tag(repo_path: &str, name: &str) -> Result<GitStageResult> {
    let name = name.trim();
    if is_invalid_ref_arg(name) {
        return invalid("Tag name cannot be empty or start with a dash");
    }
    match run_git(repo_path, &["tag", "-d", name]) {
        Ok(_) => ok("Tag deleted successfully"),
        Err(e) => failed(e),
    }
}

pub fn push_tag(repo_path: &str, remote: &str, name: &str) -> Result<GitStageResult> {
    let remote = remote.trim();
    if is_invalid_ref_arg(remote) {
        return invalid("Remote name cannot be empty or start with a dash");
    }
    let name = name.trim();
    if is_invalid_ref_arg(name) {
        return invalid("Tag name cannot be empty or start with a dash");
    }

    let refspec = format!("refs/tags/{name}");
    // 必须走网络通道：45s 超时 + 低速熔断，远端不可达时不会挂死。
    match run_git_network(repo_path, &["push", remote, &refspec]) {
        Ok((success, log)) => Ok(GitStageResult {
            success,
            message: if success && log.is_empty() {
                "Tag pushed successfully".to_string()
            } else {
                log
            },
        }),
        Err(e) => failed(e),
    }
}

pub fn delete_remote_tag(repo_path: &str, remote: &str, name: &str) -> Result<GitStageResult> {
    let remote = remote.trim();
    if is_invalid_ref_arg(remote) {
        return invalid("Remote name cannot be empty or start with a dash");
    }
    let name = name.trim();
    if is_invalid_ref_arg(name) {
        return invalid("Tag name cannot be empty or start with a dash");
    }

    let refspec = format!("refs/tags/{name}");
    match run_git_network(repo_path, &["push", remote, "--delete", &refspec]) {
        Ok((success, log)) => Ok(GitStageResult {
            success,
            message: if success && log.is_empty() {
                "Remote tag deleted successfully".to_string()
            } else {
                log
            },
        }),
        Err(e) => failed(e),
    }
}
