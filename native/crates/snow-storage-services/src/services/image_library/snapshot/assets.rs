//! 参考图按内容寻址；永不接受请求、图节点或数据库指定的文件路径。
use std::collections::HashMap;
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD, Engine};
use napi::{Error, Result};
use rusqlite::{params, Connection, TransactionBehavior};
use serde_json::{json, Value};

use super::{db_error, digest, invalid, validate::valid_hash};

const MAX_IMAGE: usize = 20 * 1024 * 1024;
const MAX_BATCH: usize = 64 * 1024 * 1024;
const MAX_IMAGES: usize = 14;
const FORMATS: &[(&str, &str)] = &[
    ("image/png", "png"),
    ("image/jpeg", "jpg"),
    ("image/gif", "gif"),
    ("image/webp", "webp"),
    ("image/bmp", "bmp"),
];

fn asset_error() -> Error {
    Error::from_reason("Workflow reference image is missing, invalid or unsafe")
}

// 与 imagegen/reference_image.rs 的绝对路径入口使用相同的文件头要求。
fn extension(bytes: &[u8], mime: &str) -> Result<&'static str> {
    let format = match bytes {
        [137, 80, 78, 71, 13, 10, 26, 10, ..] => FORMATS[0],
        [255, 216, 255, ..] => FORMATS[1],
        _ if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => FORMATS[2],
        _ if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(&b"WEBP"[..]) => FORMATS[3],
        _ if bytes.starts_with(b"BM") => FORMATS[4],
        _ => return Err(asset_error()),
    };
    if format.0 != mime {
        return Err(asset_error());
    }
    Ok(format.1)
}

#[derive(Default)]
pub(super) struct Batch {
    data: HashMap<String, Vec<u8>>,
    total: usize,
}

impl Batch {
    pub(super) fn collect(&mut self, input: &Value, body: &mut Value) -> Result<Vec<String>> {
        let mut refs = Vec::new();
        if input.is_null() {
            return Ok(refs);
        }
        let mut images = Vec::new();
        let items = input
            .as_array()
            .filter(|v| v.len() <= MAX_IMAGES)
            .ok_or_else(invalid)?;
        for item in items {
            if item.as_object().map(|obj| obj.len()) != Some(2) {
                return Err(invalid());
            }
            let mime = item["mimeType"].as_str().ok_or_else(asset_error)?;
            let data = item["data"]
                .as_str()
                .filter(|s| s.len() <= MAX_IMAGE.div_ceil(3) * 4)
                .ok_or_else(asset_error)?;
            let bytes = STANDARD.decode(data).map_err(|_| asset_error())?;
            self.total += bytes.len();
            if bytes.len() > MAX_IMAGE || self.total > MAX_BATCH {
                return Err(Error::from_reason(
                    "Workflow references exceed 20 MiB per image or 64 MiB per batch",
                ));
            }
            extension(&bytes, mime)?;
            let hash = digest(&bytes);
            if let std::collections::hash_map::Entry::Vacant(slot) = self.data.entry(hash.clone()) {
                if super::validate::sensitive_bytes(&bytes) {
                    return Err(Error::from_reason(
                        "Workflow reference refused: possible credentials",
                    ));
                }
                slot.insert(bytes);
            }
            images.push(json!({"hash": hash, "mimeType": mime}));
            refs.push(hash);
        }
        body["images"] = Value::Array(images);
        Ok(refs)
    }

    pub(super) fn store(self, tx: &Connection) -> Result<()> {
        for (hash, bytes) in self.data {
            tx.execute(
                "INSERT OR IGNORE INTO image_workflow_assets(hash,data) VALUES (?1,?2)",
                params![hash, bytes],
            )
            .map_err(db_error)?;
            tx.execute("DELETE FROM image_workflow_cache_gc WHERE hash=?1", [&hash])
                .map_err(db_error)?;
        }
        Ok(())
    }
}

fn checked_root(db_path: &Path) -> Result<PathBuf> {
    let parent = db_path
        .parent()
        .filter(|p| p.is_absolute())
        .ok_or_else(asset_error)?;
    let dir = parent.join("workflow-references");
    let mut builder = fs::DirBuilder::new();
    builder.recursive(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(&dir) {
        Ok(()) => (),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
        Err(_) => return Err(asset_error()),
    }
    let meta = dir.symlink_metadata().map_err(|_| asset_error())?;
    if !meta.is_dir()
        || meta.is_symlink()
        || dir.canonicalize().map_err(|_| asset_error())?
            != parent
                .canonicalize()
                .map_err(|_| asset_error())?
                .join("workflow-references")
    {
        return Err(asset_error());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(asset_error());
        }
    }
    Ok(dir)
}

fn materialize(root: &Path, hash: &str, ext: &str, bytes: &[u8]) -> Result<String> {
    let path = root.join(format!("{hash}.{ext}"));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(&path) {
        Ok(mut file) => {
            if file.write_all(bytes).is_err() {
                drop(file);
                let _ = fs::remove_file(&path);
                return Err(asset_error());
            }
        }
        Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
        Err(_) => return Err(asset_error()),
    }
    let meta = path.symlink_metadata().map_err(|_| asset_error())?;
    if !meta.is_file()
        || meta.is_symlink()
        || meta.len() != bytes.len() as u64
        || path.canonicalize().map_err(|_| asset_error())?
            != root
                .canonicalize()
                .map_err(|_| asset_error())?
                .join(format!("{hash}.{ext}"))
    {
        return Err(asset_error());
    }
    let mut actual = Vec::new();
    fs::File::open(&path)
        .and_then(|f| f.take(MAX_IMAGE as u64 + 1).read_to_end(&mut actual))
        .map_err(|_| asset_error())?;
    if actual != bytes {
        return Err(asset_error());
    }
    // Windows canonicalize 的 \\?\ 前缀不能交给将反斜杠替换为 '/' 的参考图入口。
    Ok(path.to_str().ok_or_else(asset_error)?.to_owned())
}

pub(super) fn export(tx: &Connection, db_path: &Path, id: &str, images: &mut Value) -> Result<()> {
    let items = images
        .as_array_mut()
        .filter(|v| v.len() <= MAX_IMAGES)
        .ok_or_else(invalid)?;
    if items.is_empty() {
        return Ok(());
    }
    let root = checked_root(db_path)?;
    for item in items {
        let hash = item["hash"]
            .as_str()
            .filter(|s| valid_hash(s))
            .ok_or_else(asset_error)?;
        let mime = item["mimeType"].as_str().ok_or_else(asset_error)?;
        let bytes: Vec<u8> = tx.query_row(
            "SELECT a.data FROM image_workflow_assets a JOIN image_workflow_refs r ON a.hash=r.hash
             WHERE r.snapshot_id=?1 AND r.hash=?2 AND length(a.data)<=?3",
            params![id, hash, MAX_IMAGE as i64], |row| row.get(0)).map_err(|_| asset_error())?;
        if digest(&bytes) != hash {
            return Err(asset_error());
        }
        let path = materialize(&root, hash, extension(&bytes, mime)?, &bytes)?;
        *item = json!({"path":path,"mimeType":mime});
    }
    Ok(())
}

pub(in super::super) fn cleanup_cache(db: &mut Connection, db_path: &Path) {
    if gc(db, db_path).is_err() {
        eprintln!("[image-library] workflow reference cleanup deferred");
    }
}

fn gc(db: &mut Connection, db_path: &Path) -> Result<()> {
    let pending: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM image_workflow_cache_gc)",
            [],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if !pending {
        return Ok(());
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let hashes = tx.prepare("SELECT hash FROM image_workflow_cache_gc WHERE hash NOT IN (SELECT hash FROM image_workflow_assets)")
        .map_err(db_error)?.query_map([], |row| row.get::<_, String>(0)).map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)?;
    let root = checked_root(db_path)?;
    for hash in hashes {
        if !valid_hash(&hash) {
            return Err(asset_error());
        }
        let mut removed = true;
        for (_, ext) in FORMATS {
            if let Err(e) = fs::remove_file(root.join(format!("{hash}.{ext}"))) {
                if e.kind() != ErrorKind::NotFound {
                    removed = false;
                }
            }
        }
        if removed {
            tx.execute("DELETE FROM image_workflow_cache_gc WHERE hash=?1", [hash])
                .map_err(db_error)?;
        }
    }
    tx.commit().map_err(db_error)
}
