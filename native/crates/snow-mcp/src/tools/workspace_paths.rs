use std::path::{Component, Path};

use napi::{Error, Result};
use serde_json::Value;

use super::{is_ssh_path, is_windows_absolute_path, remote_path, remote_workspace_path_fields,
    resolve_remote_workspace_path, with_database_path};
use crate::storage::services::{project_collections, workspace_directories};

// 主根固定在首位；每次调用重新解析，断连后不沿用上一次的授权。
async fn project_roots(project_id: Option<&str>) -> Result<Vec<String>> {
    let Some(id) = project_id.map(str::trim).filter(|id| !id.is_empty()) else {
        return Ok(Vec::new());
    };
    let id = id.to_string();
    with_database_path(move |db| {
        if let Some(mut group) = project_collections::resolve_linked_project_roots(&db, &id)? {
            if let Some(index) = group.roots.iter().position(|root| root.directory_id == id) {
                let mut roots = vec![group.roots.remove(index).path];
                roots.extend(group.roots.into_iter().map(|root| root.path));
                return Ok(roots);
            }
        }
        Ok(workspace_directories::get_workspace_directory_path(&db, &id)?
            .into_iter().collect())
    }).await
}

pub(super) async fn resolve_local_workspace_roots(project_id: Option<&str>) -> Result<Vec<String>> {
    let mut roots = project_roots(project_id).await?;
    if roots.first().is_some_and(|root| is_ssh_path(root)) {
        return Ok(Vec::new());
    }
    roots.retain(|root| !is_ssh_path(root));
    Ok(roots)
}

fn local_path(path: &str) -> String {
    if cfg!(windows) {
        path.replace('\\', "/").to_ascii_lowercase()
    } else {
        path.to_string()
    }
}

fn same_root(path: &str, root: &str) -> bool {
    if is_ssh_path(root) || is_ssh_path(path) {
        return remote_path::normalize_ssh_path(root).is_some_and(|normalized| {
            Some(normalized) == remote_path::normalize_ssh_path(path)
        });
    }
    Path::new(&local_path(path)) == Path::new(&local_path(root))
}

fn linked_local_path(path: &str, roots: &[String]) -> bool {
    let normalized = local_path(path);
    let path = Path::new(&normalized);
    path.is_absolute()
        && !path.components().any(|part| part == Component::ParentDir)
        && roots.iter().any(|root| !is_ssh_path(root) && path.starts_with(local_path(root)))
}

fn resolve_path(path: &str, roots: &[String]) -> Result<String> {
    if is_ssh_path(path) {
        return Ok(path.to_string());
    }
    let Some(primary) = roots.first() else {
        return Ok(crate::utils::paths::expand_home_dir(path));
    };
    if is_ssh_path(primary) {
        if linked_local_path(path, roots) {
            return Ok(path.to_string());
        }
        if is_windows_absolute_path(path) {
            return Err(Error::from_reason("[BLOCKED] 本机路径不属于当前项目或已关联的本地目录"));
        }
        return Ok(resolve_remote_workspace_path(primary, path));
    }
    let expanded = crate::utils::paths::expand_home_dir(path);
    if Path::new(&expanded).is_absolute() || is_windows_absolute_path(&expanded) {
        return Ok(expanded);
    }
    if expanded == "." || expanded == "./" {
        return Ok(primary.clone());
    }
    Ok(Path::new(primary).join(expanded).to_string_lossy().into_owned())
}

fn authorize_ssh<'a>(path: &str, roots: &'a [String]) -> Result<(&'a str, String)> {
    let blocked = || Error::from_reason(format!(
        "[BLOCKED] {path} 不属于当前项目或已关联的 SSH 工作区"
    ));
    let (authority, segments) = remote_path::normalize_ssh_path(path).ok_or_else(blocked)?;
    let root = roots.iter().filter_map(|root| {
        let (host, prefix) = remote_path::normalize_ssh_path(root)?;
        (host == authority && remote_path::remote_segments_start_with(&segments, &prefix))
            .then_some((prefix.len(), root.as_str()))
    }).max_by_key(|(depth, _)| *depth).ok_or_else(blocked)?;
    Ok((root.1, format!("ssh://{authority}/{}", segments.join("/"))))
}

pub(super) async fn prepare(
    tool: &str,
    args: &mut Value,
    project_id: Option<&str>,
    worktree: Option<&str>,
) -> Result<bool> {
    let fields = remote_workspace_path_fields(tool);
    if fields.is_empty() {
        return Ok(false);
    }
    let search = matches!(tool, "grep-search" | "grep-find");
    if let Some(object) = args.as_object_mut() {
        object.remove("workspaceRoot");
        object.remove("linkedRoots");
    }
    let roots = match worktree {
        Some(path) => vec![path.to_string()],
        None => project_roots(project_id).await?,
    };
    let mut channel = None;
    for &field in fields {
        let requested = args.get(field).and_then(Value::as_str).map(str::trim)
            .filter(|path| !path.is_empty());
        let Some(requested) = requested.or_else(|| search.then_some(".")) else {
            continue;
        };
        let mut path = resolve_path(requested, &roots)?;
        let remote = if is_ssh_path(&path) {
            // SSH 路径校验与发往 Electron 的路径使用相同的分隔符和规范化结果。
            let (root, normalized) = authorize_ssh(&path, &roots)?;
            path = normalized;
            Some(root)
        } else {
            None
        };
        if channel.is_some_and(|previous| previous != remote) {
            return Err(Error::from_reason("[BLOCKED] 同一次复制操作的源和目标不能跨 SSH 工作区或混用本机路径"));
        }
        channel = Some(remote);
        if search && roots.len() > 1 && same_root(&path, &roots[0]) {
            args["linkedRoots"] = serde_json::json!(&roots[1..]);
        }
        args[field] = Value::String(path);
    }
    if tool == "filesystem-apply_patch" {
        if let Some(path) = args.get("filePath").cloned() {
            if let Some(op) = args.get_mut("operation").and_then(Value::as_object_mut) {
                op.insert("path".to_string(), path);
            }
        }
    }
    if let Some(root) = channel.flatten() {
        args["workspaceRoot"] = Value::String(root.to_string());
        return Ok(true);
    }
    Ok(false)
}

pub(super) fn searches_remote(args: &Value) -> bool {
    args.get("path").and_then(Value::as_str).is_some_and(is_ssh_path)
        || args.get("linkedRoots").and_then(Value::as_array).is_some_and(|roots| {
            roots.iter().filter_map(Value::as_str).any(is_ssh_path)
        })
}
