//! 删除工作区项目时同步清理磁盘目录。
//!
//! 只允许删除数据库中登记过的本地项目根目录：路径来自记录而非调用方，
//! 并在真正删除前做绝对路径、符号链接、根目录与系统目录校验。

use std::fs;
use std::path::Path;

use napi::bindgen_prelude::*;

/// 禁止作为项目目录被删除的系统路径（Unix）。
#[cfg(unix)]
const PROTECTED_PATHS: &[&str] = &[
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/home",
    "/lib",
    "/lib64",
    "/opt",
    "/private",
    "/proc",
    "/root",
    "/sbin",
    "/srv",
    "/sys",
    "/usr",
    "/var",
    "/Volumes",
    "/System",
    "/Library",
    "/Applications",
    "/Network",
    "/tmp",
];

fn reject(reason: &str) -> Error {
    Error::from_reason(reason.to_string())
}

/// 删除前校验目标目录，返回可安全删除的规范化路径。
fn resolve_deletable_directory(path: &str) -> Result<std::path::PathBuf> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(reject("Workspace directory path is empty"));
    }

    let raw = Path::new(trimmed);
    if !raw.is_absolute() {
        return Err(reject("Workspace directory path must be absolute"));
    }

    // 路径已被手动删除或磁盘未挂载：视作无需清理。
    if !raw.exists() {
        return Ok(raw.to_path_buf());
    }

    let metadata = fs::symlink_metadata(raw).map_err(|error| {
        reject(&format!(
            "Failed to inspect workspace directory '{}': {error}",
            raw.display()
        ))
    })?;
    if metadata.file_type().is_symlink() {
        return Err(reject(
            "Refusing to delete a workspace directory that is a symbolic link",
        ));
    }
    if !metadata.is_dir() {
        return Err(reject("Workspace directory path is not a directory"));
    }

    let resolved = fs::canonicalize(raw).map_err(|error| {
        reject(&format!(
            "Failed to resolve workspace directory '{}': {error}",
            raw.display()
        ))
    })?;

    if resolved.parent().is_none() {
        return Err(reject("Refusing to delete a filesystem root directory"));
    }

    // 卷/磁盘根目录（如 /Volumes/Disk）同样不允许整体删除。
    #[cfg(unix)]
    if let Some(parent) = resolved.parent() {
        if parent == Path::new("/")
            || parent == Path::new("/Volumes")
            || parent == Path::new("/private")
        {
            return Err(reject("Refusing to delete a volume root directory"));
        }
    }

    if let Some(home) = dirs_next::home_dir() {
        let home = fs::canonicalize(&home).unwrap_or(home);
        if resolved == home || home.starts_with(&resolved) {
            return Err(reject(
                "Refusing to delete the home directory or one of its parents",
            ));
        }
    }

    #[cfg(unix)]
    {
        if PROTECTED_PATHS
            .iter()
            .any(|item| resolved == Path::new(*item))
        {
            return Err(reject("Refusing to delete a protected system directory"));
        }
    }

    #[cfg(windows)]
    {
        let protected: Vec<String> = ["SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"]
            .iter()
            .filter_map(|key| std::env::var(key).ok())
            .filter_map(|value| fs::canonicalize(value).ok())
            .map(|value| value.to_string_lossy().to_string())
            .collect();
        let target = resolved.to_string_lossy().to_string();
        if protected.iter().any(|item| target.eq_ignore_ascii_case(item)) {
            return Err(reject("Refusing to delete a protected system directory"));
        }
    }

    Ok(resolved)
}

/// 递归删除项目目录；目标本身已不存在时直接返回成功。
pub fn remove_project_directory(path: &str) -> Result<()> {
    let target = resolve_deletable_directory(path)?;

    if !target.exists() {
        return Ok(());
    }

    fs::remove_dir_all(&target).map_err(|error| {
        reject(&format!(
            "Failed to delete workspace directory '{}': {error}",
            target.display()
        ))
    })
}
