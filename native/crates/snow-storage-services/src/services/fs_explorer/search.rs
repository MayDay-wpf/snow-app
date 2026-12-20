use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::*;
use napi_derive::napi;

use super::browse::should_skip_dir;
use snow_storage::remote_host::{execute_remote_workspace_command, global_remote_callback, is_ssh_path};

#[napi(object)]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchResult {
    pub path: String,
    pub relative_path: String,
    pub name: String,
    pub is_directory: bool,
    pub matched_name: bool,
    pub line_matches: Vec<FileSearchLineMatch>,
}

#[napi(object)]
#[derive(serde::Deserialize)]
pub struct FileSearchLineMatch {
    pub line: i64,
    pub text: String,
}

// Upper bound for the number of files returned to the renderer. This only
// limits the number of result entries; content matches inside a single file
// do not consume extra slots.
const MAX_RESULTS: usize = 500;
// Allow deep traversal so nested source files are still discoverable. The
// per-directory skip list below keeps the walk from exploding in size.
const MAX_DEPTH: usize = 32;
// Maximum number of matching lines to collect per file.
const MAX_LINE_MATCHES_PER_FILE: usize = 20;
// Skip reading file content larger than this size (8 MB) to avoid heavy I/O.
const MAX_FILE_SIZE_FOR_CONTENT_SEARCH: u64 = 8 * 1024 * 1024;
// Truncate each matched line to avoid shipping huge blobs to the renderer.
const MAX_LINE_LENGTH: usize = 300;

// File extensions that are textual and worth scanning for content matches.
// Binary / image / archive / media extensions are excluded automatically.
const TEXTUAL_EXTENSIONS: &[&str] = &[
    "txt",
    "md",
    "mdx",
    "markdown",
    "rst",
    "log",
    "csv",
    "tsv",
    "ini",
    "cfg",
    "conf",
    "config",
    "properties",
    "yaml",
    "yml",
    "toml",
    "json",
    "jsonc",
    "json5",
    "xml",
    "html",
    "htm",
    "css",
    "scss",
    "sass",
    "less",
    "styl",
    "js",
    "jsx",
    "ts",
    "tsx",
    "mjs",
    "cjs",
    "mts",
    "cts",
    "vue",
    "svelte",
    "astro",
    "py",
    "rb",
    "php",
    "go",
    "rs",
    "c",
    "h",
    "cpp",
    "cc",
    "cxx",
    "hpp",
    "hxx",
    "java",
    "kt",
    "kts",
    "swift",
    "scala",
    "clj",
    "cljs",
    "edn",
    "ex",
    "exs",
    "erl",
    "hrl",
    "fs",
    "fsx",
    "ml",
    "mli",
    "nim",
    "dart",
    "lua",
    "pl",
    "pm",
    "r",
    "R",
    "jl",
    "sh",
    "bash",
    "zsh",
    "fish",
    "ps1",
    "bat",
    "cmd",
    "sql",
    "graphql",
    "gql",
    "proto",
    "thrift",
    "sol",
    "vy",
    "asm",
    "s",
    "wasm",
    "wat",
    "make",
    "mk",
    "tf",
    "tfvars",
    "hcl",
    "env",
    "gitignore",
    "dockerignore",
    "npmignore",
    "editorconfig",
    "prettierrc",
    "eslintrc",
    "babelrc",
    "stylelintrc",
    "wxml",
    "wxss",
    "axml",
    "acss",
];

// Extensions that are known to be binary and must never be scanned for text.
const BINARY_EXTENSIONS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "bmp", "webp", "ico", "tiff", "tif", "heic", "heif", "avif",
    "psd", "ai", "sketch", "fig", "xcf", "mp3", "wav", "flac", "ogg", "opus", "aac", "m4a", "wma",
    "mp4", "mov", "mkv", "avi", "wmv", "flv", "webm", "m4v", "mpg", "mpeg", "3gp", "zip", "tar",
    "gz", "tgz", "bz2", "xz", "zst", "lz", "lzma", "7z", "rar", "iso", "dmg", "pkg", "deb", "rpm",
    "msi", "exe", "dll", "so", "dylib", "a", "lib", "o", "obj", "pdb", "ipa", "apk", "aab", "jar",
    "war", "class", "wasm", "ncb", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt",
    "ods", "odp", "sqlite", "sqlite3", "db", "mdb", "lock", "bin", "dat",
];

fn is_textual_extension(ext: &str) -> bool {
    TEXTUAL_EXTENSIONS.contains(&ext)
}

fn is_binary_extension(ext: &str) -> bool {
    BINARY_EXTENSIONS.contains(&ext)
}

// Decide whether a file is worth opening for a content scan. We accept known
// textual extensions, common extensionless build files, and dotfiles; we
// reject known binary extensions. Unknown extensions fall through to the
// binary-null-byte check inside `read_file_lines`.
fn should_read_content(name: &str) -> bool {
    let ext = match Path::new(name).extension() {
        Some(e) => e.to_string_lossy().to_lowercase(),
        None => {
            // Files without an extension: treat common dotfiles and plain
            // names as textual (e.g. "Dockerfile", "Makefile", ".gitignore").
            return matches!(
                name,
                "Dockerfile"
                    | "Makefile"
                    | "makefile"
                    | "Rakefile"
                    | "CMakeLists.txt"
                    | "Gemfile"
                    | "Procfile"
                    | "Brewfile"
                    | "Jenkinsfile"
                    | "Vagrantfile"
            ) || name.starts_with('.');
        }
    };

    if is_binary_extension(&ext) {
        return false;
    }

    if is_textual_extension(&ext) {
        return true;
    }

    // Unknown extension: default to trying to read it; the binary-null check
    // inside read_file_lines will guard us from accidentally shipping garbage.
    true
}

fn read_file_lines(path: &Path) -> Option<Vec<String>> {
    let metadata = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return None,
    };

    if !metadata.is_file() {
        return None;
    }

    if metadata.len() > MAX_FILE_SIZE_FOR_CONTENT_SEARCH {
        return None;
    }

    let buffer = match fs::read(path) {
        Ok(b) => b,
        Err(_) => return None,
    };

    // Quick binary check: if the first 8 KB contain a null byte, treat as binary.
    let check_len = buffer.len().min(8192);
    if buffer[..check_len].iter().any(|&b| b == 0) {
        return None;
    }

    let content = String::from_utf8_lossy(&buffer);
    Some(content.lines().map(|l| l.to_string()).collect())
}

// Build the line matches for a single file. Returns an empty vector when the
// file should not be scanned (binary, too large, unreadable, no matches).
fn collect_line_matches(path: &Path, query_lower: &str) -> Vec<FileSearchLineMatch> {
    if !should_read_content(&path.to_string_lossy()) {
        return Vec::new();
    }

    let lines = match read_file_lines(path) {
        Some(l) => l,
        None => return Vec::new(),
    };

    let mut matches: Vec<FileSearchLineMatch> = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        if matches.len() >= MAX_LINE_MATCHES_PER_FILE {
            break;
        }
        // Case-insensitive substring match. We do a byte-level scan on the
        // lowercased line so unicode case folding is good enough for the
        // common ASCII-heavy source files.
        let lower = line.to_lowercase();
        if lower.contains(query_lower) {
            let truncated: String = if line.len() > MAX_LINE_LENGTH {
                let mut end = MAX_LINE_LENGTH;
                // Avoid splitting in the middle of a UTF-8 continuation byte.
                while end > 0 && !line.is_char_boundary(end) {
                    end -= 1;
                }
                format!("{}...", &line[..end])
            } else {
                line.clone()
            };
            matches.push(FileSearchLineMatch {
                line: (idx as i64) + 1,
                text: truncated,
            });
        }
    }

    matches
}

fn push_result(
    results: &Arc<Mutex<Vec<FileSearchResult>>>,
    counter: &Arc<AtomicUsize>,
    result: FileSearchResult,
) {
    let mut guard = results.lock().unwrap();
    if guard.len() >= MAX_RESULTS {
        return;
    }
    guard.push(result);
    counter.store(guard.len(), Ordering::Relaxed);
}

fn search_dir_recursive(
    root_dir: &Path,
    current_dir: &Path,
    query_lower: &str,
    results: Arc<Mutex<Vec<FileSearchResult>>>,
    counter: Arc<AtomicUsize>,
    content_only: bool,
    depth: usize,
) {
    if counter.load(Ordering::Relaxed) >= MAX_RESULTS || depth > MAX_DEPTH {
        return;
    }

    let entries = match fs::read_dir(current_dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    let mut sub_dirs: Vec<PathBuf> = Vec::new();

    for entry in entries {
        if counter.load(Ordering::Relaxed) >= MAX_RESULTS {
            return;
        }

        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };

        let name = entry.file_name().to_string_lossy().to_string();

        let full_path = entry.path();

        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            if should_skip_dir(&name) {
                continue;
            }

            if !content_only && name.to_lowercase().contains(query_lower) {
                let rel = full_path
                    .strip_prefix(root_dir)
                    .unwrap_or(&full_path)
                    .to_string_lossy()
                    .to_string();
                push_result(
                    &results,
                    &counter,
                    FileSearchResult {
                        path: full_path.to_string_lossy().to_string(),
                        relative_path: rel,
                        name: name.clone(),
                        is_directory: true,
                        matched_name: true,
                        line_matches: Vec::new(),
                    },
                );
            }
            sub_dirs.push(full_path);
        } else if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
            let name_matched = name.to_lowercase().contains(query_lower);

            // Always scan the file content so we can surface matches even for
            // files whose name does not contain the query (e.g. searching for
            // `context-compaction-message` inside a source file).
            let line_matches = collect_line_matches(&full_path, query_lower);

            let matched = if content_only {
                !line_matches.is_empty()
            } else {
                name_matched || !line_matches.is_empty()
            };

            if matched {
                let rel = full_path
                    .strip_prefix(root_dir)
                    .unwrap_or(&full_path)
                    .to_string_lossy()
                    .to_string();
                push_result(
                    &results,
                    &counter,
                    FileSearchResult {
                        path: full_path.to_string_lossy().to_string(),
                        relative_path: rel,
                        name: name.clone(),
                        is_directory: false,
                        matched_name: name_matched,
                        line_matches,
                    },
                );
            }
        }
    }

    if counter.load(Ordering::Relaxed) >= MAX_RESULTS {
        return;
    }

    // Recurse into sub-directories, collecting handles for parallel execution.
    if !sub_dirs.is_empty() {
        let mut handles = Vec::new();

        for sub_dir in sub_dirs {
            if counter.load(Ordering::Relaxed) >= MAX_RESULTS {
                break;
            }

            let results_clone = Arc::clone(&results);
            let counter_clone = Arc::clone(&counter);
            let root_clone = root_dir.to_path_buf();
            let query_clone = query_lower.to_string();

            handles.push(std::thread::spawn(move || {
                search_dir_recursive(
                    &root_clone,
                    &sub_dir,
                    &query_clone,
                    results_clone,
                    counter_clone,
                    content_only,
                    depth + 1,
                );
            }));
        }

        for handle in handles {
            let _ = handle.join();
        }
    }
}

pub fn search_files(root_dir: &str, query: &str) -> Result<Vec<FileSearchResult>> {
    search_files_with_mode(root_dir, query, false)
}

fn search_files_with_mode(
    root_dir: &str,
    query: &str,
    content_only: bool,
) -> Result<Vec<FileSearchResult>> {
    if is_ssh_path(root_dir) {
        return Err(Error::from_reason("SSH search requires the remote workspace channel"));
    }
    let root_path = Path::new(root_dir);

    if !root_path.exists() {
        return Err(Error::from_reason(format!(
            "Directory does not exist: {}",
            root_dir
        )));
    }

    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let query_lower = trimmed.to_lowercase();

    // Path-aware search: a query containing "/" (e.g. "prompt/" or
    // "prompt/utils") is treated as a directory path — the part before the
    // last "/" locates the directory, and its children are listed (filtered
    // by the trailing name query when present). This lets "@prompt/" surface
    // the directory itself plus the files inside it.
    if !content_only && query_lower.contains('/') {
        return Ok(search_files_by_path(root_path, &query_lower));
    }

    // Very short queries (single char) would match nearly every file and
    // produce a huge amount of I/O; we require at least two characters so
    // the content scan stays responsive. An empty query returns nothing.
    if trimmed.len() < 2 {
        return Ok(Vec::new());
    }

    let results = Arc::new(Mutex::new(Vec::<FileSearchResult>::new()));
    let counter = Arc::new(AtomicUsize::new(0));

    search_dir_recursive(
        root_path,
        root_path,
        &query_lower,
        Arc::clone(&results),
        Arc::clone(&counter),
        content_only,
        0,
    );

    let mut final_results = results.lock().unwrap().drain(..).collect::<Vec<_>>();

    if content_only {
        sort_content_results(&mut final_results);
    } else {
        sort_search_results(&mut final_results);
    }
    final_results.truncate(MAX_RESULTS);

    Ok(final_results)
}

/// 关联项目组的多根搜索：主根结果保持原有相对路径，兄弟根的相对路径带上
/// 「目录名/」前缀，让界面能区分同名文件来自哪个根。
pub fn search_files_linked(
    root_dir: &str,
    query: &str,
    roots: &[crate::storage::LinkedProjectRoot],
) -> Result<Vec<FileSearchResult>> {
    let mut merged = search_files(root_dir, query)?;
    for root in roots {
        if is_ssh_path(&root.path)
            || root.path.trim().is_empty()
            || Path::new(&root.path) == Path::new(root_dir)
        {
            continue;
        }
        if let Ok(mut items) = search_files(&root.path, query) {
            prefix_results(&mut items, &root.name);
            merged.extend(items);
        }
    }
    Ok(merge_results(merged, false))
}

async fn search_root(
    path: String,
    query: String,
    content_only: bool,
) -> Result<Vec<FileSearchResult>> {
    if !is_ssh_path(&path) {
        return tokio::task::spawn_blocking(move || {
            search_files_with_mode(&path, &query, content_only)
        })
        .await
        .map_err(|error| Error::from_reason(error.to_string()))?;
    }
    let callback = global_remote_callback()
        .ok_or_else(|| Error::from_reason("Remote workspace callback unavailable"))?;
    let args = serde_json::json!({ "path": path, "query": query, "contentOnly": content_only });
    let value = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        execute_remote_workspace_command(&callback, "workspace-search-files", &args, None),
    )
    .await
    .map_err(|_| Error::from_reason("Remote workspace search timed out"))??;
    serde_json::from_value(value).map_err(|error| Error::from_reason(error.to_string()))
}

pub(crate) async fn search_workspace_roots(
    root_dir: String,
    query: String,
    roots: Vec<crate::storage::LinkedProjectRoot>,
    content_only: bool,
) -> Result<Vec<FileSearchResult>> {
    use futures::{stream, StreamExt};

    if query.trim().len() < 2 && (content_only || !query.contains('/')) {
        return Ok(Vec::new());
    }
    let mut targets = vec![(root_dir.clone(), None)];
    for root in roots {
        if !root.path.trim().is_empty() && root.path != root_dir {
            targets.push((root.path, Some(root.name)));
        }
    }
    let mut searches = stream::iter(targets)
        .map(|(path, prefix)| {
            let query = query.clone();
            async move { (prefix, search_root(path, query, content_only).await) }
        })
        .buffered(6);
    let mut merged = Vec::new();
    let mut first_error = None;
    let mut succeeded = false;
    while let Some((prefix, result)) = searches.next().await {
        match result {
            Ok(mut items) => {
                succeeded = true;
                if let Some(name) = prefix {
                    prefix_results(&mut items, &name);
                }
                merged.extend(items);
            }
            Err(error) => {
                first_error.get_or_insert(error);
            }
        }
    }
    if !succeeded {
        if let Some(error) = first_error {
            return Err(error);
        }
    }
    Ok(merge_results(merged, content_only))
}

fn prefix_results(items: &mut [FileSearchResult], name: &str) {
    for item in items {
        let relative = item.relative_path.replace('\\', "/");
        item.relative_path = if relative.is_empty() {
            name.to_owned()
        } else {
            format!("{name}/{relative}")
        };
    }
}

fn merge_results(mut merged: Vec<FileSearchResult>, content_only: bool) -> Vec<FileSearchResult> {
    let mut seen = std::collections::HashSet::new();
    merged.retain(|item| seen.insert(item.path.clone()));
    if content_only {
        sort_content_results(&mut merged);
    } else {
        sort_search_results(&mut merged);
    }
    merged.truncate(MAX_RESULTS);
    merged
}

fn sort_content_results(results: &mut [FileSearchResult]) {
    results.sort_by(|a, b| {
        let by_lines = b.line_matches.len().cmp(&a.line_matches.len());
        if by_lines != std::cmp::Ordering::Equal {
            return by_lines;
        }
        a.name.cmp(&b.name)
    });
}

/// Sort search results: directories first, then entries whose name matched,
/// then alphabetical by name. This keeps the most relevant results on top.
fn sort_search_results(results: &mut [FileSearchResult]) {
    results.sort_by(|a, b| {
        if a.is_directory != b.is_directory {
            return if a.is_directory {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
        }
        if a.matched_name != b.matched_name {
            return if a.matched_name {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
        }
        a.name.cmp(&b.name)
    });
}

/// Path-aware search for queries containing "/" (e.g. "prompt/" or
/// "prompt/utils"). The part before the last "/" is resolved as a directory
/// path relative to the root; when it does not exist, the whole workspace is
/// walked for directories whose relative path segments match the query
/// segments — this covers partial paths like "prompt/" pointing at a
/// directory nested deeper in the tree (e.g. "src/prompt/"). For each
/// candidate directory the directory itself is included as a result,
/// followed by its direct children filtered by the trailing name query
/// (empty = list all).
fn search_files_by_path(root_path: &Path, query_lower: &str) -> Vec<FileSearchResult> {
    let segments: Vec<&str> = query_lower.split('/').collect();
    // "prompt/" -> ["prompt", ""], "prompt/utils" -> ["prompt", "utils"]
    let name_query = segments.last().copied().unwrap_or("");
    let dir_segments: Vec<&str> = segments[..segments.len().saturating_sub(1)]
        .iter()
        .copied()
        .filter(|s| !s.is_empty())
        .collect();

    let mut results: Vec<FileSearchResult> = Vec::new();
    // Tracks directories already emitted, so a directory that matches the
    // query segments both as a candidate and as a child of another candidate
    // (e.g. "prompt/sub" for the query "prompt/") is only listed once.
    let mut seen: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();

    // Resolve candidate directories: exact root-relative path first, then a
    // workspace-wide walk for segment matches at any depth.
    let mut candidates: Vec<PathBuf> = Vec::new();
    if dir_segments.is_empty() {
        // Query like "/" — list the root's children directly.
        candidates.push(root_path.to_path_buf());
    } else {
        let mut exact = root_path.to_path_buf();
        for seg in &dir_segments {
            exact.push(seg);
        }
        if exact.is_dir() {
            candidates.push(exact);
        } else {
            let mut rel_segments: Vec<String> = Vec::new();
            collect_matching_dirs(
                root_path,
                &mut rel_segments,
                &dir_segments,
                &mut candidates,
                0,
            );
        }
    }

    for dir in candidates {
        if results.len() >= MAX_RESULTS {
            break;
        }
        if dir.as_path() != root_path {
            push_directory_result(root_path, &dir, &mut results, &mut seen);
        }
        collect_directory_entries(root_path, &dir, name_query, &mut results, &mut seen);
    }

    sort_search_results(&mut results);
    results.truncate(MAX_RESULTS);
    results
}

/// Depth-first walk over the workspace collecting directories whose relative
/// path segments contain `dir_segments` as a consecutive segment prefix match
/// (`starts_with` per segment, case-insensitive). For example "prompt" matches
/// "prompt/", "src/prompt/" and "prompts/" at any depth; "prompt/utils"
/// matches "prompt/utils/" as well as "a/prompt/utils/". Skipped directories
/// follow the same rules as the recursive name search.
fn collect_matching_dirs(
    current_dir: &Path,
    rel_segments: &mut Vec<String>,
    dir_segments: &[&str],
    candidates: &mut Vec<PathBuf>,
    depth: usize,
) {
    if depth > 0
        && rel_segments.len() >= dir_segments.len()
        && rel_segments.windows(dir_segments.len()).any(|win| {
            win.iter()
                .zip(dir_segments.iter())
                .all(|(a, b)| a.starts_with(b))
        })
    {
        candidates.push(current_dir.to_path_buf());
    }

    if depth >= MAX_DEPTH || candidates.len() >= MAX_RESULTS {
        return;
    }

    let entries = match fs::read_dir(current_dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let entry_path = entry.path();
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if should_skip_dir(&name) {
            continue;
        }
        rel_segments.push(name);
        collect_matching_dirs(
            &entry_path,
            rel_segments,
            dir_segments,
            candidates,
            depth + 1,
        );
        rel_segments.pop();
    }
}

/// Include the directory itself as a result entry (relative path visible).
fn push_directory_result(
    root_path: &Path,
    dir: &Path,
    results: &mut Vec<FileSearchResult>,
    seen: &mut std::collections::HashSet<PathBuf>,
) {
    if results.len() >= MAX_RESULTS || !seen.insert(dir.to_path_buf()) {
        return;
    }
    let name = dir
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let rel = dir
        .strip_prefix(root_path)
        .unwrap_or(dir)
        .to_string_lossy()
        .to_string();
    results.push(FileSearchResult {
        path: dir.to_string_lossy().to_string(),
        relative_path: rel,
        name,
        is_directory: true,
        matched_name: true,
        line_matches: Vec::new(),
    });
}

/// List the direct children of `dir`, filtered by `name_query` (empty means
/// list everything). Skipped directories follow the same rules as the
/// recursive name search; files are not content-scanned here.
fn collect_directory_entries(
    root_path: &Path,
    dir: &Path,
    name_query: &str,
    results: &mut Vec<FileSearchResult>,
    seen: &mut std::collections::HashSet<PathBuf>,
) {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        if results.len() >= MAX_RESULTS {
            return;
        }
        let entry_path = entry.path();
        if !seen.insert(entry_path.clone()) {
            continue;
        }
        let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
        let name = entry.file_name().to_string_lossy().to_string();

        if is_dir && should_skip_dir(&name) {
            continue;
        }
        if !name_query.is_empty() && !name.to_lowercase().contains(name_query) {
            continue;
        }

        let rel = entry_path
            .strip_prefix(root_path)
            .unwrap_or(&entry_path)
            .to_string_lossy()
            .to_string();
        results.push(FileSearchResult {
            path: entry_path.to_string_lossy().to_string(),
            relative_path: rel,
            name: name.clone(),
            is_directory: is_dir,
            matched_name: !name_query.is_empty(),
            line_matches: Vec::new(),
        });
    }
}
