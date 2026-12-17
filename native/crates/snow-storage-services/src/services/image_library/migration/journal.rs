//! 日志和数据库同目录。只原子替换完整版本，不截断上一次成功写出的回执。
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

use napi::{Error, Result};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::files::{sync_parent, valid_path, Receipt};

const FILE_NAME: &str = ".snow-image-migration.json";
const VERSION: u32 = 2;

#[derive(Debug, Serialize, Deserialize)]
pub(super) struct Journal {
    version: u32,
    pub(super) old_root: PathBuf,
    pub(super) new_root: PathBuf,
    pub(super) setting_value: String,
    pub(super) files: BTreeSet<String>,
    // v1 的 copied 只是路径列表（连缺失的源也算成功），不代表所有权。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    copied: Vec<String>,
    #[serde(default)]
    pub(super) verified: BTreeMap<String, Receipt>,
}

impl Journal {
    pub(super) fn new(
        old_root: PathBuf,
        new_root: PathBuf,
        setting_value: String,
        files: BTreeSet<String>,
    ) -> Self {
        Self {
            version: VERSION,
            old_root,
            new_root,
            setting_value,
            files,
            copied: Vec::new(),
            verified: BTreeMap::new(),
        }
    }

    pub(super) fn legacy(&self) -> bool {
        self.version == 1
    }

    fn valid(&self) -> bool {
        let valid_progress = match self.version {
            1 => self.verified.is_empty() && self.copied.iter().all(|p| self.files.contains(p)),
            VERSION => {
                self.copied.is_empty()
                    && self.verified.iter().all(|(path, receipt)| {
                        self.files.contains(path)
                            && receipt.hash.len() == 64
                            && receipt.hash.bytes().all(|c| c.is_ascii_hexdigit())
                    })
            }
            _ => false,
        };
        valid_progress
            && !self.files.is_empty()
            && self.files.iter().all(|path| valid_path(path))
            && self.old_root.is_absolute()
            && self.new_root.is_absolute()
            && self.old_root != self.new_root
            && self.setting_value == self.setting_value.trim()
    }
}

pub(super) fn path(db: &Path) -> Result<PathBuf> {
    Ok(super::storage_dir(db)?.join(FILE_NAME))
}

pub(super) fn load(db: &Path) -> Result<Option<Journal>> {
    let path = path(db)?;
    match path.symlink_metadata() {
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Ok(meta) if meta.is_file() => {}
        _ => {
            return Err(Error::from_reason(format!(
                "无法访问图库迁移日志: {}",
                path.display()
            )))
        }
    }
    let bytes = fs::read(&path).map_err(|error| {
        Error::from_reason(format!(
            "读取图库迁移日志失败 '{}': {error}",
            path.display()
        ))
    })?;
    let journal: Journal = serde_json::from_slice(&bytes).map_err(|error| {
        Error::from_reason(format!(
            "图库迁移日志损坏，已保留 '{}': {error}",
            path.display()
        ))
    })?;
    if !journal.valid() {
        return Err(Error::from_reason(format!(
            "图库迁移日志版本或内容无效，已保留: {}",
            path.display()
        )));
    }
    Ok(Some(journal))
}

pub(super) fn save(db: &Path, journal: &Journal) -> Result<()> {
    let path = path(db)?;
    let tmp = path.with_file_name(format!("{FILE_NAME}.{}.tmp", Uuid::new_v4()));
    let bytes = serde_json::to_vec(journal)
        .map_err(|error| Error::from_reason(format!("序列化图库迁移日志失败: {error}")))?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp)
        .map_err(|error| Error::from_reason(format!("创建图库迁移日志失败: {error}")))?;
    let write = file.write_all(&bytes).and_then(|()| file.sync_all());
    drop(file);
    if let Err(error) = write.and_then(|()| fs::rename(&tmp, &path)) {
        let _ = fs::remove_file(&tmp);
        return Err(Error::from_reason(format!(
            "持久化图库迁移日志失败: {error}"
        )));
    }
    sync_parent(&path).map_err(|error| Error::from_reason(format!("同步图库迁移日志失败: {error}")))
}

pub(super) fn finish(db: &Path, journal: &Journal) -> Result<()> {
    let path = path(db)?;
    let finish = || -> io::Result<()> {
        if journal.legacy() {
            // v1 无法证明目标是否早已存在。原样归档，绝不依据其列表删文件。
            let archive = path.with_file_name(format!("{FILE_NAME}.v1.{}.bak", Uuid::new_v4()));
            fs::rename(&path, &archive)?;
            eprintln!(
                "[image-library] preserved legacy journal: {}",
                archive.display()
            );
        } else {
            fs::remove_file(&path)?;
        }
        sync_parent(&path)
    };
    finish().map_err(|error| Error::from_reason(format!("结束图库迁移日志失败: {error}")))
}
