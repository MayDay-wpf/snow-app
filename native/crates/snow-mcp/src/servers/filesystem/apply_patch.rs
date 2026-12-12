use std::fs;
use std::path::Path;

use napi::{Error, Status};
use serde_json::{json, Value};

use super::fuzzy_edit;
use super::io;

#[derive(Debug)]
struct V4aHunk {
    old_lines: Vec<String>,
    new_lines: Vec<String>,
}

/// Strip leading `+` from every line when a create_file diff uses V4A `+line` prefixing.
fn decode_create_content(raw_diff: &str) -> String {
    let normalized = raw_diff.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let non_empty: Vec<&&str> = lines.iter().filter(|l| !l.is_empty()).collect();
    if !non_empty.is_empty() && non_empty.iter().all(|l| l.starts_with('+')) {
        return lines
            .into_iter()
            .map(|l| l.strip_prefix('+').unwrap_or(l))
            .collect::<Vec<_>>()
            .join("\n");
    }
    normalized
}

fn parse_v4a_hunks(raw_diff: &str) -> std::result::Result<Vec<V4aHunk>, String> {
    let normalized = raw_diff.replace("\r\n", "\n");
    let mut hunks = Vec::new();
    let mut old_lines = Vec::new();
    let mut new_lines = Vec::new();
    let mut in_hunk = false;

    for line in normalized.split('\n') {
        if line == "*** End of File" || line.starts_with("*** ") {
            continue;
        }
        if line.starts_with("@@") {
            if in_hunk && (!old_lines.is_empty() || !new_lines.is_empty()) {
                hunks.push(V4aHunk {
                    old_lines: std::mem::take(&mut old_lines),
                    new_lines: std::mem::take(&mut new_lines),
                });
            }
            in_hunk = true;
            continue;
        }
        if !in_hunk && line.is_empty() {
            continue;
        }
        in_hunk = true;
        if let Some(rest) = line.strip_prefix(' ') {
            old_lines.push(rest.to_string());
            new_lines.push(rest.to_string());
        } else if let Some(rest) = line.strip_prefix('-') {
            old_lines.push(rest.to_string());
        } else if let Some(rest) = line.strip_prefix('+') {
            new_lines.push(rest.to_string());
        } else if line.is_empty() {
            old_lines.push(String::new());
            new_lines.push(String::new());
        } else {
            return Err(format!(
                "Invalid V4A diff line (expected ' ', '-', '+', or '@@'): {line}"
            ));
        }
    }

    if in_hunk && (!old_lines.is_empty() || !new_lines.is_empty()) {
        hunks.push(V4aHunk {
            old_lines,
            new_lines,
        });
    }
    if hunks.is_empty() {
        return Err("No diff hunks found in update_file operation".to_string());
    }
    Ok(hunks)
}

fn find_hunk_position(lines: &[String], old_lines: &[String], start_at: usize) -> Option<usize> {
    if old_lines.is_empty() {
        return Some(start_at.min(lines.len()));
    }
    if old_lines.len() > lines.len() {
        return None;
    }
    let max_start = lines.len() - old_lines.len();
    for idx in start_at..=max_start {
        if lines[idx..idx + old_lines.len()] == *old_lines {
            return Some(idx);
        }
    }
    for idx in 0..start_at.min(max_start + 1) {
        if lines[idx..idx + old_lines.len()] == *old_lines {
            return Some(idx);
        }
    }
    // Fallback: whitespace-trimmed comparison per line
    let trimmed_match = |idx: usize| {
        (0..old_lines.len()).all(|offset| {
            lines[idx + offset].trim() == old_lines[offset].trim()
        })
    };
    for idx in start_at..=max_start {
        if trimmed_match(idx) {
            return Some(idx);
        }
    }
    for idx in 0..start_at.min(max_start + 1) {
        if trimmed_match(idx) {
            return Some(idx);
        }
    }
    None
}

pub fn execute(args: &Value) -> napi::Result<Value> {
    let operation = args.get("operation").unwrap_or(args);
    let op_type = operation
        .get("type")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            Error::new(
                Status::InvalidArg,
                "operation.type is required for filesystem-apply_patch (create_file | update_file | delete_file)",
            )
        })?;
    let raw_path = operation
        .get("path")
        .or_else(|| args.get("filePath"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            Error::new(
                Status::InvalidArg,
                "operation.path is required for filesystem-apply_patch",
            )
        })?;
    let file_path = io::normalize_path(raw_path);
    let path_ref = Path::new(&file_path);

    match op_type {
        "create_file" => {
            let diff = operation
                .get("diff")
                .and_then(Value::as_str)
                .unwrap_or("");
            let content = decode_create_content(diff);
            if let Some(parent) = path_ref.parent().filter(|p| !p.as_os_str().is_empty()) {
                fs::create_dir_all(parent).map_err(|error| {
                    Error::new(
                        Status::GenericFailure,
                        format!("Failed to create parent directories for '{file_path}': {error}"),
                    )
                })?;
            }
            fs::write(path_ref, &content).map_err(|error| {
                Error::new(
                    Status::GenericFailure,
                    format!("Failed to write created file '{file_path}': {error}"),
                )
            })?;
            let line_count = content.split('\n').count();
            Ok(json!({
                "success": true,
                "operation": "create_file",
                "filePath": file_path,
                "path": file_path,
                "summary": format!("[Create] {file_path} ({line_count} lines)")
            }))
        }
        "delete_file" => {
            let meta = fs::metadata(path_ref).map_err(|error| {
                Error::new(
                    Status::GenericFailure,
                    format!("Cannot delete '{file_path}': {error}"),
                )
            })?;
            if meta.is_dir() {
                return Err(Error::new(
                    Status::InvalidArg,
                    format!("Refusing to delete directory '{file_path}' via delete_file"),
                ));
            }
            fs::remove_file(path_ref).map_err(|error| {
                Error::new(
                    Status::GenericFailure,
                    format!("Failed to delete file '{file_path}': {error}"),
                )
            })?;
            Ok(json!({
                "success": true,
                "operation": "delete_file",
                "filePath": file_path,
                "path": file_path,
                "summary": format!("[Delete] {file_path}")
            }))
        }
        "update_file" => {
            let diff = operation
                .get("diff")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    Error::new(
                        Status::InvalidArg,
                        "operation.diff is required for update_file",
                    )
                })?;
            let original = fs::read_to_string(path_ref).map_err(|error| {
                Error::new(
                    Status::GenericFailure,
                    format!("Failed to read '{file_path}' for update_file: {error}"),
                )
            })?;
            let uses_crlf = fuzzy_edit::uses_crlf_line_endings(&original);
            let hunks = parse_v4a_hunks(diff)
                .map_err(|msg| Error::new(Status::InvalidArg, msg))?;

            let mut lines: Vec<String> = original
                .replace("\r\n", "\n")
                .split('\n')
                .map(ToOwned::to_owned)
                .collect();
            let mut cursor = 0usize;
            let mut added_lines = 0usize;
            let mut removed_lines = 0usize;
            let hunk_count = hunks.len();

            for (idx, hunk) in hunks.into_iter().enumerate() {
                let Some(pos) = find_hunk_position(&lines, &hunk.old_lines, cursor) else {
                    return Err(Error::new(
                        Status::GenericFailure,
                        format!(
                            "Patch hunk #{} failed to match context in '{}'. Re-read the file and emit an updated diff.",
                            idx + 1,
                            file_path
                        ),
                    ));
                };
                removed_lines += hunk.old_lines.len();
                added_lines += hunk.new_lines.len();
                let new_len = hunk.new_lines.len();
                lines.splice(pos..pos + hunk.old_lines.len(), hunk.new_lines);
                cursor = pos + new_len;
            }

            let mut updated = lines.join("\n");
            if uses_crlf {
                updated = updated.replace('\n', "\r\n");
            }
            fs::write(path_ref, &updated).map_err(|error| {
                Error::new(
                    Status::GenericFailure,
                    format!("Failed to write patched file '{file_path}': {error}"),
                )
            })?;
            let total_lines = lines.len();
            Ok(json!({
                "success": true,
                "operation": "update_file",
                "filePath": file_path,
                "path": file_path,
                "addedLines": added_lines,
                "removedLines": removed_lines,
                "hunks": hunk_count,
                "summary": format!(
                    "[Update] {file_path} ({total_lines} lines, +{added_lines}/-{removed_lines}, {hunk_count} hunk(s))"
                )
            }))
        }
        other => Err(Error::new(
            Status::InvalidArg,
            format!("Unsupported apply_patch operation type: '{other}'"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apply_patch_supports_create_update_crlf_and_delete() {
        let dir = std::env::temp_dir().join(format!(
            "snow-apply-patch-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("demo.txt");
        let file_str = file.to_string_lossy().to_string();

        // 1. create_file with V4A + prefix
        let created = execute(&json!({
            "operation": {
                "type": "create_file",
                "path": file_str,
                "diff": "+alpha\n+beta\n+gamma"
            }
        }))
        .unwrap();
        assert_eq!(created["success"], true);
        assert_eq!(fs::read_to_string(&file).unwrap(), "alpha\nbeta\ngamma");

        // Convert to CRLF to verify CRLF preservation on update_file
        fs::write(&file, "alpha\r\nbeta\r\ngamma\r\ndelta").unwrap();

        // 2. update_file multi-hunk
        let updated = execute(&json!({
            "operation": {
                "type": "update_file",
                "path": file_str,
                "diff": "@@\n alpha\n-beta\n+BETA\n@@\n gamma\n-delta\n+DELTA"
            }
        }))
        .unwrap();
        assert_eq!(updated["success"], true);
        assert_eq!(updated["hunks"], 2);
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "alpha\r\nBETA\r\ngamma\r\nDELTA"
        );

        // 3. mismatch returns clear error
        let err = execute(&json!({
            "operation": {
                "type": "update_file",
                "path": file_str,
                "diff": "@@\n-nonexistent\n+x"
            }
        }))
        .unwrap_err();
        assert!(err.reason.contains("hunk #1"));

        // 4. delete_file
        let deleted = execute(&json!({
            "operation": {
                "type": "delete_file",
                "path": file_str
            }
        }))
        .unwrap();
        assert_eq!(deleted["success"], true);
        assert!(!file.exists());

        let _ = fs::remove_dir_all(dir);
    }
}
