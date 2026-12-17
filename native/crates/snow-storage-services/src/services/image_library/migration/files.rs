//! 只处理图库根下的普通文件。禁止跟随子目录链接，也不通过覆盖来解决冲突。
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use napi::{Error, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Receipt {
    pub(super) hash: String,
    // 同内容的既有文件可复用（包括迁回原目录），但从不归本次迁移所有。
    pub(super) created: bool,
}

pub(super) fn valid_path(relative: &str) -> bool {
    relative.strip_prefix("image/").is_some_and(|inner| {
        inner.split('/').all(|part| {
            !part.is_empty() && !part.ends_with(['.', ' ']) && !part.contains([':', '\\', '\0'])
        })
    })
}

pub(super) fn canonical_dir(path: &Path) -> Result<PathBuf> {
    let root = path.canonicalize().map_err(|error| {
        Error::from_reason(format!("无法确认图库目录 '{}': {error}", path.display()))
    })?;
    if !root.is_dir() {
        return Err(Error::from_reason(format!("不是目录: {}", path.display())));
    }
    Ok(root)
}

fn reject_link(meta: &fs::Metadata) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(io::Error::other("图库路径包含重解析点"));
        }
    }
    if meta.is_symlink() {
        return Err(io::Error::other("图库路径包含符号链接"));
    }
    Ok(())
}

// 根已在进入每个阶段时解析为绝对路径。逐级建目录，不能先 create_dir_all
// 再检查越界，否则可经由既有链接在根外创建目录。
fn file_path(root: &Path, relative: &str, create_dirs: bool) -> io::Result<PathBuf> {
    if !valid_path(relative) {
        return Err(io::Error::other("非法图库相对路径"));
    }
    let mut path = root.to_path_buf();
    let mut parts = relative.split('/').skip(1).peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        if parts.peek().is_none() {
            break;
        }
        let meta = match path.symlink_metadata() {
            Err(error) if create_dirs && error.kind() == ErrorKind::NotFound => {
                fs::create_dir(&path)?;
                path.symlink_metadata()?
            }
            other => other?,
        };
        reject_link(&meta)?;
        if !meta.is_dir() {
            return Err(io::Error::other("图库子路径不是目录"));
        }
    }
    Ok(path)
}

/// 分类清理也只允许索引中的普通文件，不清空用户选择的整个目录。
pub(super) fn indexed_file(root: &Path, relative: &str) -> io::Result<(PathBuf, fs::Metadata)> {
    let path = file_path(root, relative, false)?;
    let meta = path.symlink_metadata()?;
    reject_link(&meta)?;
    if !meta.is_file() {
        return Err(io::Error::other("图库路径不是文件"));
    }
    Ok((path, meta))
}

fn open_regular(path: &Path) -> io::Result<File> {
    let meta = path.symlink_metadata()?;
    reject_link(&meta)?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(io::Error::other("图库文件为空或不是普通文件"));
    }
    File::open(path)
}

// 图库也有大视频，流式比较内容而非仅比较长度或一次读入整个文件。
fn digest(path: &Path) -> io::Result<String> {
    let mut hasher = blake3::Hasher::new();
    io::copy(&mut open_regular(path)?, &mut hasher)?;
    Ok(hasher.finalize().to_hex().to_string())
}

pub(super) fn copy_verified(old: &Path, new: &Path, relative: &str) -> io::Result<Receipt> {
    let source = file_path(old, relative, false)?;
    let mut input = open_regular(&source)?;
    let target = file_path(new, relative, true)?;
    let created = match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
    {
        Ok(mut output) => {
            io::copy(&mut input, &mut output)?;
            output.sync_all()?;
            sync_parent(&target)?;
            true
        }
        Err(error) if error.kind() == ErrorKind::AlreadyExists => false,
        Err(error) => return Err(error),
    };
    let hash = digest(&source)?;
    if digest(&target)? != hash {
        return Err(io::Error::other("目标文件冲突或复制校验失败，未覆盖原文件"));
    }
    Ok(Receipt { hash, created })
}

pub(super) fn verify(root: &Path, relative: &str, receipt: &Receipt) -> Result<()> {
    let hash = file_path(root, relative, false)
        .and_then(|path| digest(&path))
        .map_err(|error| Error::from_reason(format!("无法校验图库文件 '{relative}': {error}")))?;
    if receipt.hash != hash {
        return Err(Error::from_reason(format!(
            "迁移期间文件发生变化: {relative}"
        )));
    }
    Ok(())
}

// 仅撤销确由本次新建、两端仍与回执一致的副本。任一侧丢失、被换掉或
// 无法读取时绝不删除尚存的文件。中途退出后再次回滚允许目标已被移除。
pub(super) fn undo_copy(old: &Path, new: &Path, relative: &str, receipt: &Receipt) -> Result<()> {
    if !receipt.created {
        return Ok(());
    }
    let target = file_path(new, relative, false)
        .map_err(|error| Error::from_reason(format!("无法确认待回滚路径 '{relative}': {error}")))?;
    if matches!(target.symlink_metadata(), Err(error) if error.kind() == ErrorKind::NotFound) {
        return Ok(());
    }
    verify(old, relative, receipt)?;
    verify(new, relative, receipt)?;
    fs::remove_file(&target)
        .map_err(|error| Error::from_reason(format!("无法回滚图库副本 '{relative}': {error}")))
}

pub(super) fn sync_parent(_path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    if let Some(parent) = _path.parent() {
        File::open(parent)?.sync_all()?;
    }
    Ok(())
}
