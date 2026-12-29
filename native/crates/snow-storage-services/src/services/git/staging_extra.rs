use std::collections::HashSet;
use std::io::Read;
use std::path::Path;

use napi::bindgen_prelude::*;
use napi_derive::napi;

use super::{is_git_repo, run_git, run_git_with_stdin, GitStageResult};

#[napi(object)]
pub struct GitFileDiffStat {
    pub path: String,
    pub additions: i32,
    pub deletions: i32,
    pub staged: bool,
}

fn ok(message: &str) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: true,
        message: message.to_string(),
    })
}

fn failed(e: Error) -> Result<GitStageResult> {
    Ok(GitStageResult {
        success: false,
        message: e.reason.clone(),
    })
}

/// 应用局部 patch：stage 走 --cached，unstage 再加 --reverse，discard-unstaged 只反向应用到工作区。
pub fn apply_patch(repo_path: &str, patch: &str, mode: &str) -> Result<GitStageResult> {
    let (args, success_msg): (Vec<&str>, &str) = match mode {
        "stage" => (vec!["apply", "--cached", "--recount", "-"], "Patch staged"),
        "unstage" => (
            vec!["apply", "--cached", "--recount", "--reverse", "-"],
            "Patch unstaged",
        ),
        "discard-unstaged" => (
            vec!["apply", "--recount", "--reverse", "-"],
            "Patch discarded",
        ),
        _ => {
            return Ok(GitStageResult {
                success: false,
                message: format!("Unsupported patch mode: {mode}"),
            });
        }
    };

    if patch.trim().is_empty() {
        return Ok(GitStageResult {
            success: false,
            message: "Patch is empty".to_string(),
        });
    }

    match run_git_with_stdin(repo_path, &args, patch.as_bytes()) {
        Ok(_) => ok(success_msg),
        Err(e) => failed(e),
    }
}

/// 解析 `--numstat -z` 输出：普通记录 `add\tdel\tpath\0`，
/// 重命名记录 `add\tdel\t\0old\0new\0`（取新路径）。二进制计 0。
fn parse_numstat_z(output: &str, staged: bool, out: &mut Vec<GitFileDiffStat>) {
    let mut tokens = output.split('\0');
    while let Some(token) = tokens.next() {
        if token.is_empty() {
            continue;
        }
        let mut parts = token.splitn(3, '\t');
        let additions = parts.next().and_then(|v| v.parse::<i32>().ok()).unwrap_or(0);
        let deletions = parts.next().and_then(|v| v.parse::<i32>().ok()).unwrap_or(0);
        let path_part = parts.next().unwrap_or("");
        let path = if path_part.is_empty() {
            let _old_path = tokens.next();
            tokens.next().unwrap_or("")
        } else {
            path_part
        };
        if path.is_empty() {
            continue;
        }
        out.push(GitFileDiffStat {
            path: path.to_string(),
            additions,
            deletions,
            staged,
        });
    }
}

/// 统计文本文件行数；前 8000 字节含 NUL 视为二进制返回 None。
fn count_text_lines(path: &Path) -> Option<i32> {
    let file = std::fs::File::open(path).ok()?;
    let mut reader = std::io::BufReader::new(file);
    let mut buf = [0u8; 8192];
    let mut examined = 0usize;
    let mut newlines: i64 = 0;
    let mut last_byte = 0u8;
    let mut total: u64 = 0;
    loop {
        let n = reader.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        if examined < 8000 {
            let check = (8000 - examined).min(n);
            if buf[..check].contains(&0) {
                return None;
            }
            examined += n;
        }
        newlines += buf[..n].iter().filter(|&&b| b == b'\n').count() as i64;
        last_byte = buf[n - 1];
        total += n as u64;
    }
    if total == 0 {
        return Some(0);
    }
    let lines = if last_byte == b'\n' {
        newlines
    } else {
        newlines + 1
    };
    Some(lines.min(i32::MAX as i64) as i32)
}

/// 未跟踪文件不在 `git diff` 输出里，按工作区内容补一份新增行数。
fn collect_untracked_stats(repo_path: &str, out: &mut Vec<GitFileDiffStat>) {
    const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
    const MAX_TOTAL_BYTES: u64 = 16 * 1024 * 1024;
    let Ok(output) = run_git(
        repo_path,
        &["ls-files", "--others", "--exclude-standard", "-z"],
    ) else {
        return;
    };
    let mut budget = MAX_TOTAL_BYTES;
    for rel in output.split('\0') {
        if rel.is_empty() {
            continue;
        }
        let full = Path::new(repo_path).join(rel);
        let Ok(meta) = std::fs::symlink_metadata(&full) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() > MAX_FILE_BYTES || meta.len() > budget {
            continue;
        }
        budget -= meta.len();
        if let Some(additions) = count_text_lines(&full) {
            out.push(GitFileDiffStat {
                path: rel.to_string(),
                additions,
                deletions: 0,
                staged: false,
            });
        }
    }
}

/// 工作区与暂存区的逐文件增删统计；同一路径可同时出现 staged=false / staged=true。
pub fn diff_stats(repo_path: &str) -> Result<Vec<GitFileDiffStat>> {
    if !is_git_repo(repo_path) {
        return Err(Error::from_reason("Not a git repository"));
    }

    let mut stats: Vec<GitFileDiffStat> = Vec::new();
    let working = run_git(repo_path, &["diff", "--numstat", "-z"])?;
    parse_numstat_z(&working, false, &mut stats);
    let cached = run_git(repo_path, &["diff", "--cached", "--numstat", "-z"])?;
    parse_numstat_z(&cached, true, &mut stats);
    collect_untracked_stats(repo_path, &mut stats);
    Ok(stats)
}

/// 转义 gitignore 通配特殊字符，路径按字面匹配。
fn escape_gitignore(rel: &str) -> String {
    let chars: Vec<char> = rel.chars().collect();
    let mut out = String::with_capacity(rel.len() + 4);
    for (idx, ch) in chars.iter().copied().enumerate() {
        let is_first = idx == 0;
        let is_last = idx + 1 == chars.len();
        match ch {
            '\\' | '*' | '?' | '[' | ']' => {
                out.push('\\');
                out.push(ch);
            }
            '#' | '!' if is_first => {
                out.push('\\');
                out.push(ch);
            }
            ' ' if is_last => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

/// 把传入路径（可能是绝对路径或相对路径）规整为相对仓库根的 / 分隔路径。
fn to_repo_relative(raw: &str, toplevel: &str) -> String {
    let normalized = raw.replace('\\', "/");
    let root = toplevel.replace('\\', "/");
    let root = root.trim_end_matches('/');
    let stripped = strip_root_prefix(&normalized, root).unwrap_or(normalized.as_str());
    stripped
        .trim_start_matches("./")
        .trim_start_matches('/')
        .trim_end_matches('/')
        .to_string()
}

/// 去掉根目录前缀；Windows 下盘符（C:/ vs c:/）大小写不一致时忽略盘符大小写。
fn strip_root_prefix<'a>(path: &'a str, root: &str) -> Option<&'a str> {
    if let Some(rest) = path.strip_prefix(root) {
        return Some(rest.strip_prefix('/').unwrap_or(rest));
    }
    if !cfg!(windows) {
        return None;
    }
    let pb = path.as_bytes();
    let rb = root.as_bytes();
    if rb.len() < 2 || pb.len() < rb.len() || rb[1] != b':' || pb[1] != b':' {
        return None;
    }
    if !pb[0].eq_ignore_ascii_case(&rb[0]) || pb[2..rb.len()] != rb[2..] {
        return None;
    }
    let rest = path.get(rb.len()..)?;
    Some(rest.strip_prefix('/').unwrap_or(rest))
}

/// 追加未重复路径到 worktree 根的 .gitignore。
pub fn add_to_gitignore(repo_path: &str, paths: &[String]) -> Result<GitStageResult> {
    if paths.is_empty() {
        return ok("No paths to add");
    }

    let toplevel = match run_git(repo_path, &["rev-parse", "--show-toplevel"]) {
        Ok(out) => out.trim().to_string(),
        Err(e) => return failed(e),
    };
    if toplevel.is_empty() {
        return Ok(GitStageResult {
            success: false,
            message: "Cannot resolve repository root".to_string(),
        });
    }

    let gitignore_path = Path::new(&toplevel).join(".gitignore");
    let existing = match std::fs::read_to_string(&gitignore_path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => {
            return Ok(GitStageResult {
                success: false,
                message: format!("Failed to read .gitignore: {e}"),
            });
        }
    };

    let existing_set: HashSet<String> = existing
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();

    let mut additions: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for raw in paths {
        let rel = to_repo_relative(raw, &toplevel);
        if rel.is_empty() || rel == "." {
            continue;
        }
        let escaped = escape_gitignore(&rel);
        let pattern = format!("/{escaped}");
        if existing_set.contains(&pattern)
            || existing_set.contains(&escaped)
            || seen.contains(&pattern)
        {
            continue;
        }
        seen.insert(pattern.clone());
        additions.push(pattern);
    }

    if additions.is_empty() {
        return ok("All paths already in .gitignore");
    }

    let mut content = existing;
    if !content.is_empty() && !content.ends_with('\n') {
        content.push('\n');
    }
    for pattern in &additions {
        content.push_str(pattern);
        content.push('\n');
    }

    if let Err(e) = std::fs::write(&gitignore_path, content) {
        return Ok(GitStageResult {
            success: false,
            message: format!("Failed to write .gitignore: {e}"),
        });
    }

    ok(&format!(
        "Added {} path(s) to .gitignore",
        additions.len()
    ))
}
