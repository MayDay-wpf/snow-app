use std::path::{Path, PathBuf};

use crate::mcp::servers::remote_workspace::{
    is_ssh_path, is_windows_absolute_path, resolve_remote_workspace_path,
};
use crate::storage::LinkedProjectRoot;
use snow_tools::remote_path::normalize_ssh_path;

pub(super) struct FileSearchRoot {
    pub(super) path: String,
    pub(super) name: Option<String>,
}

fn normalize_absolute(path: &str) -> Option<String> {
    if path.contains('\0') || path.split('/').any(|part| part == "..") {
        return None;
    }
    if is_ssh_path(path) {
        let (authority, segments) = normalize_ssh_path(path)?;
        return Some(format!("ssh://{authority}/{}", segments.join("/")));
    }
    let path = Path::new(path);
    if !path.is_absolute() {
        return None;
    }
    let clean: PathBuf = path.components().collect();
    Some(clean.to_str()?.replace('\\', "/"))
}

fn same_path(left: &str, right: &str) -> bool {
    if cfg!(windows) && !is_ssh_path(left) {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

pub(super) fn build_search_roots(
    primary: &str,
    linked: &[LinkedProjectRoot],
) -> napi::Result<Vec<FileSearchRoot>> {
    let path = normalize_absolute(&primary.trim().replace('\\', "/"))
        .ok_or_else(|| napi::Error::from_reason("Invalid workspace path"))?;
    let mut roots = vec![FileSearchRoot { path, name: None }];
    for member in linked {
        let Some(path) = normalize_absolute(&member.path.trim().replace('\\', "/")) else {
            continue;
        };
        if !roots.iter().any(|root| same_path(&root.path, &path)) {
            roots.push(FileSearchRoot {
                path,
                name: Some(member.name.trim().to_string()),
            });
        }
    }
    Ok(roots)
}

fn owner<'a>(roots: &'a [FileSearchRoot], path: &str) -> Option<&'a FileSearchRoot> {
    roots
        .iter()
        .filter(|root| {
            let len = root.path.len();
            path.get(..len).is_some_and(|head| same_path(&root.path, head))
                && (root.path.ends_with('/')
                    || path.len() == len
                    || path.as_bytes().get(len) == Some(&b'/'))
        })
        .max_by_key(|root| root.path.len())
}

pub(super) fn resolve_workspace_path(
    roots: &[FileSearchRoot],
    requested: &str,
) -> Result<String, String> {
    let primary = &roots.first().ok_or("Missing workspace root")?.path;
    let requested = requested.trim().replace('\\', "/");
    if requested.is_empty() || requested.split('/').any(|part| part == "..") {
        return Err("Invalid workspace path".to_string());
    }
    let absolute = if is_ssh_path(&requested) || is_windows_absolute_path(&requested) {
        requested
    } else if requested.contains("://") {
        return Err("Unsupported workspace URI".to_string());
    } else if requested.starts_with('/') && owner(roots, &requested).is_some() {
        requested
    } else if is_ssh_path(primary) {
        resolve_remote_workspace_path(primary, &requested)
    } else if requested.starts_with('/') {
        requested
    } else {
        format!("{}/{requested}", primary.trim_end_matches('/'))
    };
    let path = normalize_absolute(&absolute).ok_or("Invalid workspace path")?;
    let root = owner(roots, &path).ok_or_else(|| format!("Path outside workspace: {path}"))?;
    Ok(format!("{}{}", root.path, &path[root.path.len()..]))
}

pub(super) fn relative_to_roots(roots: &[FileSearchRoot], path: &str) -> Option<String> {
    let root = owner(roots, path)?;
    let rest = path.get(root.path.len()..)?.trim_start_matches('/');
    let name = root.name.as_deref().unwrap_or_default();
    Some(match (name, rest) {
        ("", _) => rest.to_string(),
        (_, "") => name.to_string(),
        _ => format!("{name}/{rest}"),
    })
}

pub(super) async fn authorized_root<'a>(
    roots: &'a [FileSearchRoot],
    path: &str,
) -> napi::Result<&'a str> {
    let root = owner(roots, path).ok_or_else(|| napi::Error::from_reason("Missing workspace root"))?;
    if !is_ssh_path(path) && path != root.path {
        let (base, target) = tokio::try_join!(
            tokio::fs::canonicalize(&root.path),
            tokio::fs::canonicalize(path),
        )
        .map_err(|error| napi::Error::from_reason(format!("Cannot resolve path: {error}")))?;
        if !target.starts_with(base) {
            return Err(napi::Error::from_reason("Path outside workspace"));
        }
    }
    Ok(&root.path)
}
