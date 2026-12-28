use std::collections::{HashMap, HashSet};
use std::path::Path;

use napi::bindgen_prelude::*;
use napi_derive::napi;

use super::{is_git_repo, run_git, run_git_raw, GitCommitFile, GitDiffResult, GitLogEntry};

/// 已知图片扩展名：不做 --text 重试，避免巨大乱码 patch。
const IMAGE_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "bmp", "webp", "ico", "svg", "tif", "tiff", "avif",
];

/// --text 重试 diff 的最大字节数。
const MAX_TEXT_DIFF_BYTES: usize = 256 * 1024;

/// 与 get_git_log 相同的提交字段格式。
const LOG_FORMAT: &str =
    "--pretty=format:%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%ad%x1f%s%x1f%D%x1f%P%x1f%b%x1f";

const DEFAULT_LOG_LIMIT: u32 = 50;

// ===== NAPI Types =====

#[napi(object)]
pub struct GitBlameLine {
    pub line_number: u32,
    pub commit_hash: String,
    pub short_hash: String,
    pub author: String,
    pub date: Option<String>,
    pub summary: Option<String>,
    pub content: String,
}

#[napi(object)]
pub struct GitReflogEntry {
    pub index: u32,
    pub hash: String,
    pub short_hash: String,
    pub selector: String,
    pub action: String,
    pub date: String,
    pub message: String,
}

#[napi(object)]
pub struct GitCommitSignature {
    pub signed: bool,
    pub status: String,
    pub signer: Option<String>,
    pub key_id: Option<String>,
}

// ===== 日志过滤 / 文件历史 =====

pub fn get_git_log_filtered(
    repo_path: &str,
    skip: u32,
    limit: u32,
    path: Option<String>,
    author: Option<String>,
    grep: Option<String>,
    since: Option<String>,
    until: Option<String>,
) -> Result<Vec<GitLogEntry>> {
    if !is_git_repo(repo_path) {
        return Ok(Vec::new());
    }

    let max_count = if limit == 0 {
        DEFAULT_LOG_LIMIT
    } else {
        limit
    };
    let skip_str = skip.to_string();
    let limit_str = max_count.to_string();

    let path = path.and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    });
    let author = clean_filter(author);
    let grep = clean_filter(grep);
    let since = clean_filter(since);
    let until = clean_filter(until);
    let upstream = get_upstream(repo_path);

    // 与 get_git_log 一致：遍历 HEAD 与 upstream，过滤项用单参数 --key=value 形式防止注入
    let mut args: Vec<String> = vec!["log".to_string(), "HEAD".to_string()];
    if let Some(hash) = upstream.as_deref() {
        args.push(hash.to_string());
    }
    args.push("--topo-order".to_string());
    args.push("--decorate=full".to_string());
    args.push("--decorate-refs-exclude=refs/remotes/*/HEAD".to_string());
    args.push(LOG_FORMAT.to_string());
    args.push("--date=iso".to_string());
    args.push("--skip".to_string());
    args.push(skip_str);
    args.push("-n".to_string());
    args.push(limit_str);
    if let Some(value) = &author {
        args.push(format!("--author={value}"));
    }
    if let Some(value) = &grep {
        args.push(format!("--grep={value}"));
    }
    if let Some(value) = &since {
        args.push(format!("--since={value}"));
    }
    if let Some(value) = &until {
        args.push(format!("--until={value}"));
    }
    if let Some(value) = &path {
        args.push("--".to_string());
        args.push(value.clone());
    }

    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = run_git_raw(repo_path, &arg_refs)?;
    let mut entries = parse_log_output(&output);
    mark_pushed(repo_path, &mut entries);
    if let Some(hash) = upstream.as_deref() {
        mark_behind(repo_path, hash, &mut entries);
    }
    Ok(entries)
}

pub fn get_file_history(
    repo_path: &str,
    path: String,
    skip: u32,
    limit: u32,
) -> Result<Vec<GitLogEntry>> {
    if !is_git_repo(repo_path) {
        return Ok(Vec::new());
    }
    let file_path = path.trim();
    if file_path.is_empty() {
        return Err(Error::from_reason("File path is required"));
    }

    let max_count = if limit == 0 {
        DEFAULT_LOG_LIMIT
    } else {
        limit
    };
    let skip_str = skip.to_string();
    let limit_str = max_count.to_string();

    // --follow 仅支持单一起点（HEAD）与单一路径，不追加 upstream
    let args: Vec<&str> = vec![
        "log",
        "HEAD",
        "--follow",
        "--topo-order",
        "--decorate=full",
        "--decorate-refs-exclude=refs/remotes/*/HEAD",
        LOG_FORMAT,
        "--date=iso",
        "--skip",
        &skip_str,
        "-n",
        &limit_str,
        "--",
        file_path,
    ];
    let output = run_git_raw(repo_path, &args)?;
    let mut entries = parse_log_output(&output);
    mark_pushed(repo_path, &mut entries);
    if let Some(hash) = get_upstream(repo_path) {
        mark_behind(repo_path, &hash, &mut entries);
    }
    Ok(entries)
}

fn parse_log_output(output: &str) -> Vec<GitLogEntry> {
    let mut entries: Vec<GitLogEntry> = Vec::new();
    for chunk in output.split('\x1e') {
        let chunk = chunk.trim_matches(|c| c == '\r' || c == '\n');
        if chunk.is_empty() {
            continue;
        }
        let parts: Vec<&str> = chunk.split('\x1f').collect();
        if parts.len() < 9 {
            continue;
        }
        let body = parts[8].trim();
        entries.push(GitLogEntry {
            hash: parts[0].to_string(),
            short_hash: parts[1].to_string(),
            author: parts[2].to_string(),
            email: parts[3].to_string(),
            date: parts[4].to_string(),
            message: parts[5].to_string(),
            body: if body.is_empty() {
                None
            } else {
                Some(body.to_string())
            },
            refs: parts[6].to_string(),
            parents: parts[7].split_whitespace().map(str::to_string).collect(),
            additions: 0,
            deletions: 0,
            files_changed: 0,
            pushed: true,
            behind: false,
        });
    }
    entries
}

fn get_upstream(repo_path: &str) -> Option<String> {
    run_git(repo_path, &["rev-parse", "--verify", "--quiet", "@{upstream}"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 标记落后提交（HEAD..upstream），与 diff.rs 等价。
fn mark_behind(repo_path: &str, upstream: &str, entries: &mut [GitLogEntry]) {
    if entries.is_empty() {
        return;
    }
    let range = format!("HEAD..{upstream}");
    let behind: HashSet<String> = run_git(repo_path, &["rev-list", &range])
        .map(|output| output.split_whitespace().map(str::to_string).collect())
        .unwrap_or_default();
    if behind.is_empty() {
        return;
    }
    for entry in entries {
        entry.behind = behind.contains(&entry.hash);
    }
}

/// 标记未推送提交（不在任何远端跟踪分支内），与 diff.rs 等价。
fn mark_pushed(repo_path: &str, entries: &mut [GitLogEntry]) {
    if entries.is_empty() {
        return;
    }
    let has_remote = run_git(
        repo_path,
        &[
            "for-each-ref",
            "--count=1",
            "--format=%(refname)",
            "refs/remotes",
        ],
    )
    .map(|output| !output.trim().is_empty())
    .unwrap_or(false);
    if !has_remote {
        return;
    }

    let unpushed: HashSet<String> =
        run_git(repo_path, &["rev-list", "--all", "--not", "--remotes"])
            .map(|output| output.split_whitespace().map(str::to_string).collect())
            .unwrap_or_default();
    for entry in entries {
        entry.pushed = !unpushed.contains(&entry.hash);
    }
}

// ===== Blame =====

pub fn get_blame(repo_path: &str, path: String) -> Result<Vec<GitBlameLine>> {
    if !is_git_repo(repo_path) {
        return Err(Error::from_reason("Not a git repository"));
    }
    let file_path = path.trim();
    if file_path.is_empty() {
        return Err(Error::from_reason("File path is required"));
    }
    let output = run_git(repo_path, &["blame", "--porcelain", "--", file_path])?;
    Ok(parse_blame_output(&output))
}

#[derive(Default, Clone)]
struct BlameMeta {
    author: String,
    time: Option<i64>,
    tz: Option<String>,
    summary: Option<String>,
}

fn parse_blame_output(output: &str) -> Vec<GitBlameLine> {
    let mut lines: Vec<GitBlameLine> = Vec::new();
    let mut cache: HashMap<String, BlameMeta> = HashMap::new();
    let mut current_hash: Option<String> = None;
    let mut current_line: u32 = 0;

    for raw_line in output.lines() {
        // 内容行以 TAB 开头，归属当前块
        if let Some(content) = raw_line.strip_prefix('\t') {
            if let Some(hash) = current_hash.as_deref() {
                let meta = cache.get(hash).cloned().unwrap_or_default();
                lines.push(GitBlameLine {
                    line_number: current_line,
                    commit_hash: hash.to_string(),
                    short_hash: short_oid(hash),
                    author: meta.author,
                    date: format_blame_date(meta.time, meta.tz.as_deref()),
                    summary: meta.summary,
                    content: content.to_string(),
                });
            }
            continue;
        }

        if let Some(rest) = raw_line.strip_prefix("author ") {
            let author = rest.to_string();
            update_meta(&mut cache, &current_hash, move |m| m.author = author);
            continue;
        }
        if let Some(rest) = raw_line.strip_prefix("author-time ") {
            let time = rest.trim().parse::<i64>().ok();
            update_meta(&mut cache, &current_hash, move |m| m.time = time);
            continue;
        }
        if let Some(rest) = raw_line.strip_prefix("author-tz ") {
            let tz = rest.trim().to_string();
            update_meta(&mut cache, &current_hash, move |m| m.tz = Some(tz));
            continue;
        }
        if let Some(rest) = raw_line.strip_prefix("summary ") {
            let summary = rest.trim();
            if !summary.is_empty() {
                let value = summary.to_string();
                update_meta(&mut cache, &current_hash, move |m| m.summary = Some(value));
            }
            continue;
        }

        // 块头行：<sha> <orig> <final> [<count>]
        let mut parts = raw_line.split(' ');
        let oid = parts.next().unwrap_or("");
        let orig = parts.next();
        let final_no = parts.next();
        if orig.is_some() && final_no.is_some() && is_hex_oid(oid) {
            if let Ok(line_no) = final_no.unwrap_or("").parse::<u32>() {
                current_hash = Some(oid.to_string());
                current_line = line_no;
                cache.entry(oid.to_string()).or_default();
            }
        }
    }
    lines
}

fn update_meta(
    cache: &mut HashMap<String, BlameMeta>,
    hash: &Option<String>,
    update: impl FnOnce(&mut BlameMeta),
) {
    if let Some(hash) = hash.as_deref() {
        if let Some(meta) = cache.get_mut(hash) {
            update(meta);
        }
    }
}

fn is_hex_oid(token: &str) -> bool {
    (40..=64).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_hexdigit())
}

fn short_oid(hash: &str) -> String {
    hash.chars().take(7).collect()
}

fn format_blame_date(time: Option<i64>, tz: Option<&str>) -> Option<String> {
    let secs = time?;
    let offset_secs = tz.and_then(parse_tz_offset).unwrap_or(0);
    let offset = chrono::FixedOffset::east_opt(offset_secs)?;
    let dt = chrono::DateTime::<chrono::Utc>::from_timestamp(secs, 0)?;
    Some(
        dt.with_timezone(&offset)
            .format("%Y-%m-%d %H:%M:%S %z")
            .to_string(),
    )
}

fn parse_tz_offset(tz: &str) -> Option<i32> {
    let tz = tz.trim();
    if tz.len() != 5 || !tz.is_ascii() {
        return None;
    }
    let sign = match tz.as_bytes()[0] {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let hours: i32 = tz[1..3].parse().ok()?;
    let minutes: i32 = tz[3..5].parse().ok()?;
    Some(sign * (hours * 3600 + minutes * 60))
}

// ===== 比较 =====

pub fn compare_refs(repo_path: &str, base: String, head: String) -> Result<Vec<GitCommitFile>> {
    if !is_git_repo(repo_path) {
        return Ok(Vec::new());
    }
    let base_ref = validate_ref(&base)?;
    let head_ref = validate_ref(&head)?;
    let range = format!("{base_ref}..{head_ref}");
    let output = run_git(
        repo_path,
        &["diff", "--name-status", "-z", "--find-renames", &range],
    )?;
    Ok(parse_name_status_z(&output))
}

/// 解析 `git diff --name-status -z`：status\0path\0 或 R/C: status\0old\0new\0。
fn parse_name_status_z(output: &str) -> Vec<GitCommitFile> {
    let tokens: Vec<&str> = output.split('\0').collect();
    let mut files: Vec<GitCommitFile> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let status = tokens[i];
        if status.is_empty() {
            i += 1;
            continue;
        }
        if status.starts_with('R') || status.starts_with('C') {
            if i + 2 >= tokens.len() {
                break;
            }
            files.push(GitCommitFile {
                status: status.to_string(),
                path: tokens[i + 2].to_string(),
            });
            i += 3;
        } else {
            if i + 1 >= tokens.len() {
                break;
            }
            files.push(GitCommitFile {
                status: status.to_string(),
                path: tokens[i + 1].to_string(),
            });
            i += 2;
        }
    }
    files
}

pub fn compare_file_diff(
    repo_path: &str,
    base: String,
    head: String,
    path: String,
) -> Result<GitDiffResult> {
    if !is_git_repo(repo_path) {
        return Ok(empty_diff_result());
    }
    let base_ref = validate_ref(&base)?;
    let head_ref = validate_ref(&head)?;
    let file_path = path.trim();
    if file_path.is_empty() {
        return Err(Error::from_reason("File path is required"));
    }
    let range = format!("{base_ref}..{head_ref}");

    let args: Vec<&str> = vec![
        "diff",
        "--no-ext-diff",
        "--find-renames",
        &range,
        "--",
        file_path,
    ];

    match run_git(repo_path, &args) {
        Ok(stdout) => {
            if stdout.contains("Binary files") {
                if is_image_path(file_path) {
                    return Ok(binary_diff_result());
                }
                let text_args: Vec<&str> = vec![
                    "diff",
                    "--no-ext-diff",
                    "--text",
                    "--find-renames",
                    &range,
                    "--",
                    file_path,
                ];
                match run_git(repo_path, &text_args) {
                    Ok(text_diff)
                        if !text_diff.is_empty() && text_diff.len() <= MAX_TEXT_DIFF_BYTES =>
                    {
                        return Ok(GitDiffResult {
                            content: text_diff,
                            is_binary: false,
                            error: String::new(),
                        });
                    }
                    _ => return Ok(binary_diff_result()),
                }
            }
            Ok(GitDiffResult {
                content: stdout,
                is_binary: false,
                error: String::new(),
            })
        }
        Err(e) => Ok(GitDiffResult {
            content: String::new(),
            is_binary: false,
            error: format!("{e}"),
        }),
    }
}

fn empty_diff_result() -> GitDiffResult {
    GitDiffResult {
        content: String::new(),
        is_binary: false,
        error: String::new(),
    }
}

fn binary_diff_result() -> GitDiffResult {
    GitDiffResult {
        content: "Binary file - diff not available".to_string(),
        is_binary: true,
        error: String::new(),
    }
}

fn is_image_path(file_path: &str) -> bool {
    Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| IMAGE_EXTENSIONS.contains(&s.to_lowercase().as_str()))
        .unwrap_or(false)
}

// ===== Reflog =====

pub fn get_reflog(repo_path: &str, limit: u32) -> Result<Vec<GitReflogEntry>> {
    if !is_git_repo(repo_path) {
        return Ok(Vec::new());
    }
    let max_count = if limit == 0 {
        DEFAULT_LOG_LIMIT
    } else {
        limit
    };
    let limit_str = max_count.to_string();

    // --date=iso 会把 %gd 变成 HEAD@{<日期>}，需从中拆出日期并还原 selector
    let output = run_git_raw(
        repo_path,
        &[
            "reflog",
            "--date=iso",
            "-n",
            &limit_str,
            "--format=%gd%x1f%H%x1f%h%x1f%gs",
        ],
    )?;

    let mut entries: Vec<GitReflogEntry> = Vec::new();
    let mut index: u32 = 0;
    for raw_line in output.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.splitn(4, '\x1f').collect();
        if parts.len() < 4 {
            continue;
        }
        let (prefix, date) = split_reflog_selector(parts[0].trim());
        let selector = if date.is_empty() {
            prefix
        } else {
            format!("{prefix}@{{{index}}}")
        };
        let (action, message) = split_reflog_subject(parts[3].trim());
        entries.push(GitReflogEntry {
            index,
            hash: parts[1].trim().to_string(),
            short_hash: parts[2].trim().to_string(),
            selector,
            action,
            date,
            message,
        });
        index += 1;
    }
    Ok(entries)
}

/// 从 `HEAD@{2024-01-01 00:00:00 +0800}` 拆出 (HEAD, 日期)；无日期时原样返回 selector。
fn split_reflog_selector(gd: &str) -> (String, String) {
    if let Some(start) = gd.find("@{") {
        if gd.ends_with('}') {
            let prefix = &gd[..start];
            let inner = &gd[start + 2..gd.len() - 1];
            let is_index = !inner.is_empty() && inner.bytes().all(|b| b.is_ascii_digit());
            if !is_index {
                return (prefix.to_string(), inner.to_string());
            }
        }
    }
    (gd.to_string(), String::new())
}

/// %gs 形如 "commit: msg" / "checkout: moving from a to b"，首词作 action，其余作 message。
fn split_reflog_subject(subject: &str) -> (String, String) {
    let trimmed = subject.trim();
    if trimmed.is_empty() {
        return (String::new(), String::new());
    }
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let head = parts.next().unwrap_or("");
    let rest = parts.next().unwrap_or("").trim();
    let action = head.trim_end_matches(':').to_string();
    let message = rest.trim_start_matches(':').trim().to_string();
    if message.is_empty() {
        (action, trimmed.to_string())
    } else {
        (action, message)
    }
}

// ===== 提交签名 =====

pub fn get_commit_signature(repo_path: &str, hash: String) -> Result<GitCommitSignature> {
    if !is_git_repo(repo_path) {
        return Err(Error::from_reason("Not a git repository"));
    }
    let rev = validate_ref(&hash)?;
    let output = run_git(
        repo_path,
        &["log", "-1", "--format=%G?%x1f%GS%x1f%GK", rev],
    )?;
    let line = output.lines().next().unwrap_or("");
    let mut parts = line.splitn(3, '\x1f');
    let status = parts.next().unwrap_or("").trim().to_string();
    let signer = parts
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let key_id = parts
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let signed = !status.is_empty() && status != "N";
    Ok(GitCommitSignature {
        signed,
        status,
        signer,
        key_id,
    })
}

// ===== 公共小工具 =====

/// 空字符串 / 纯空白视为 None。
fn clean_filter(value: Option<String>) -> Option<String> {
    value.filter(|s| !s.trim().is_empty())
}

/// 校验用户传入的 ref/hash：不能为空，不能以 '-' 开头（防参数注入）。
fn validate_ref(name: &str) -> Result<&str> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(Error::from_reason("Git reference is required"));
    }
    if trimmed.starts_with('-') {
        return Err(Error::from_reason(format!(
            "Invalid git reference: {trimmed}"
        )));
    }
    Ok(trimmed)
}
