use napi::bindgen_prelude::*;

use super::{run_git, GitStageResult};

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

fn validate_name(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        None
    } else {
        Some(trimmed)
    }
}

pub fn remote_add(repo_path: &str, name: &str, url: &str) -> Result<GitStageResult> {
    let Some(name) = validate_name(name) else {
        return invalid("Invalid remote name");
    };
    let url = url.trim();
    if url.is_empty() {
        return invalid("Remote URL is required");
    }

    match run_git(repo_path, &["remote", "add", name, url]) {
        Ok(_) => ok(format!("Remote '{name}' added")),
        Err(e) => failed(e),
    }
}

pub fn remote_remove(repo_path: &str, name: &str) -> Result<GitStageResult> {
    let Some(name) = validate_name(name) else {
        return invalid("Invalid remote name");
    };

    match run_git(repo_path, &["remote", "remove", name]) {
        Ok(_) => ok(format!("Remote '{name}' removed")),
        Err(e) => failed(e),
    }
}

pub fn remote_set_url(repo_path: &str, name: &str, url: &str) -> Result<GitStageResult> {
    let Some(name) = validate_name(name) else {
        return invalid("Invalid remote name");
    };
    let url = url.trim();
    if url.is_empty() {
        return invalid("Remote URL is required");
    }

    match run_git(repo_path, &["remote", "set-url", name, url]) {
        Ok(_) => ok(format!("Remote '{name}' URL updated")),
        Err(e) => failed(e),
    }
}

pub fn remote_rename(
    repo_path: &str,
    old_name: &str,
    new_name: &str,
) -> Result<GitStageResult> {
    let Some(old_name) = validate_name(old_name) else {
        return invalid("Invalid remote name");
    };
    let Some(new_name) = validate_name(new_name) else {
        return invalid("Invalid remote name");
    };

    match run_git(repo_path, &["remote", "rename", old_name, new_name]) {
        Ok(_) => ok(format!("Remote '{old_name}' renamed to '{new_name}'")),
        Err(e) => failed(e),
    }
}
