//! 迁移协议：分批复制并逐文件记回执 → 锁内补拷、复核 → SQLite 设置切根。
//! 只有最后一步是提交点。不要用目录是否存在、UI 进度或缓存猜测提交状态。
//! 提交后保留原件：设置库使用 WAL/NORMAL，且外部盘可能在任意时刻离线。

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use napi::{Error, Result};

use super::super::system_settings;
use crate::{database, paths};
use files::canonical_dir;
use journal::Journal;

mod files;
mod journal;
#[cfg(test)]
mod tests;

pub(crate) const IMAGE_LIBRARY_DIR_CODE: &str = "image_library_dir";

// 仅在对外写入口取锁，顺序为图库锁 → 查根 → 文件/索引操作。内部函数
// 不重复取锁，也不跨 chunk 持锁，允许两批之间继续入库。
pub(crate) use snow_storage::media_library::mutation_guard;

fn storage_dir(db: &Path) -> Result<&Path> {
    db.parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .ok_or_else(|| Error::from_reason("无法定位图库数据库目录"))
}

fn app_database() -> Result<PathBuf> {
    Ok(paths::database_file_path(&paths::app_storage_dir()?))
}

fn root_for_setting(db: &Path, setting: &str) -> Result<PathBuf> {
    if setting.is_empty() {
        Ok(storage_dir(db)?.join("image"))
    } else {
        Ok(PathBuf::from(setting))
    }
}

/// 写操作和恢复直接读对应数据库。通用设置缓存只以 setting_code 为键，且
/// 读失败或自定义盘不可用时，绝不能悄悄改向默认目录写入或回滚。
pub(crate) fn configured_root(db: &Path) -> Result<PathBuf> {
    snow_storage::media_library::configured_image_root(db)
}

/// upload/ 记录属于独立的聊天上传目录；图库视频的封面也可能独立存放。
/// 兼容还没有 poster_path 列的旧表。其他未知路径和逐行解码错误均阻止切根。
fn list_relative_paths(db: &Path) -> Result<BTreeSet<String>> {
    let paths = database::open_connection(db)
        .and_then(|connection| {
            let has_poster: bool = connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('image_library') WHERE name='poster_path')",
                [], |row| row.get(0),
            )?;
            let sql = if has_poster {
                "SELECT relative_path FROM image_library UNION ALL
                 SELECT poster_path FROM image_library WHERE poster_path IS NOT NULL AND poster_path <> ''"
            } else {
                "SELECT relative_path FROM image_library"
            };
            let mut statement = connection.prepare(sql)?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })
        .map_err(|error| database::database_error(db, "list image library paths", error))?;
    let mut files = BTreeSet::new();
    for raw in paths {
        let path = raw.trim().replace('\\', "/");
        if path.starts_with("upload/") {
            continue;
        }
        if !files::valid_path(&path) {
            return Err(Error::from_reason(format!("无法迁移非法图库路径: {path}")));
        }
        files.insert(path);
    }
    Ok(files)
}

fn ensure_idle(db: &Path) -> Result<()> {
    if journal::load(db)?.is_some() {
        return Err(Error::from_reason("存在未完成的图库迁移，请先完成或回滚"));
    }
    Ok(())
}

/// 只解析图库里已登记的生成图。回执始终保留逻辑路径，迁移后仍指向当前图库。
pub fn generated_image_path(db: &Path, relative: &str) -> Result<PathBuf> {
    let unavailable = || {
        Error::new(
            napi::Status::InvalidArg,
            "Generated library image unavailable",
        )
    };
    if !files::valid_path(relative) {
        return Err(unavailable());
    }
    let _guard = mutation_guard()?;
    let known: bool = database::open_connection(db)
        .and_then(|connection| {
            connection.query_row(
                "SELECT EXISTS(SELECT 1 FROM image_library WHERE relative_path = ?1
                    AND media_kind = 'image' AND source_kind IN ('mcp_imagegen','native_imagegen'))",
                [relative], |row| row.get(0),
            )
        })
        .map_err(|_| unavailable())?;
    if !known {
        return Err(unavailable());
    }
    let root = configured_root(db).map_err(|_| unavailable())?;
    let (path, meta) = files::indexed_file(&root, relative).map_err(|_| unavailable())?;
    if meta.len() == 0 || meta.len() > 20 * 1024 * 1024 {
        return Err(unavailable());
    }
    Ok(path)
}

/// 扫描与清理使用同一份索引清单。清理不得递归删除用户目录内的无关文件。
pub(crate) fn cleanup_files(
    db: &Path,
    deleting: bool,
) -> Result<Vec<(PathBuf, String, fs::Metadata)>> {
    if deleting {
        ensure_idle(db)?;
    }
    let root = configured_root(db)?;
    let mut entries = Vec::new();
    for rel in list_relative_paths(db)? {
        match files::indexed_file(&root, &rel) {
            Ok((path, meta)) => entries.push((path, rel, meta)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(Error::from_reason(format!("无法检查图库文件 {rel}: {e}"))),
        }
    }
    Ok(entries)
}

fn disjoint(old: &Path, new: &Path) -> Result<()> {
    if new.starts_with(old) || old.starts_with(new) {
        return Err(Error::from_reason("新旧图库目录不能相同或互相包含"));
    }
    Ok(())
}

/// 兼容旧 UI、插件、通用设置接口和 MCP。None 保留旧 API 的删除语义。
/// 即使 prepare 返回 0，仍须在实际写入时重新检查两次调用之间是否有新图。
pub fn set_image_library_dir_checked(db: &Path, dir: Option<&str>) -> Result<()> {
    let _guard = mutation_guard()?;
    let value = dir.unwrap_or("").trim();
    let current = configured_root(db)?;
    let wanted = root_for_setting(db, value)?;
    let same = current == wanted
        || matches!(
            (current.canonicalize(), wanted.canonicalize()), (Ok(a), Ok(b)) if a == b
        );
    if !same {
        ensure_idle(db)?;
        if !list_relative_paths(db)?.is_empty() {
            return Err(Error::from_reason(
                "图库已有文件，请通过设置界面的图库目录迁移更改或重置保存目录。Use the image library migration UI.",
            ));
        }
        fs::create_dir_all(&wanted).map_err(|error| {
            Error::from_reason(format!(
                "目标图片目录不可用 '{}': {error}",
                wanted.display()
            ))
        })?;
    }
    match dir {
        Some(_) => system_settings::set_image_library_dir(db, value),
        None => system_settings::delete_system_setting(db, IMAGE_LIBRARY_DIR_CODE),
    }
}

/// 0 仍由 UI 调用受保护的旧 setter 处理，不创建空日志。
pub fn prepare_migration(database_path: &Path, target_dir: &str) -> Result<usize> {
    let _guard = mutation_guard()?;
    let db = database_path;
    ensure_idle(db)?;
    let old = configured_root(db)?;
    let setting = target_dir.trim();
    let target = root_for_setting(db, setting)?;
    if old == target {
        return Ok(0);
    }
    fs::create_dir_all(&target).map_err(|error| {
        Error::from_reason(format!(
            "目标图片目录不可用 '{}': {error}",
            target.display()
        ))
    })?;
    let new = canonical_dir(&target)?;
    if old.canonicalize().is_ok_and(|path| path == new) {
        return Ok(0);
    }
    let files = list_relative_paths(db)?;
    if files.is_empty() {
        return Ok(0);
    }
    let old = canonical_dir(&old)?;
    disjoint(&old, &new)?;
    let count = files.len();
    journal::save(db, &Journal::new(old, new, setting.to_owned(), files))?;
    Ok(count)
}

fn check_roots(db: &Path, journal: &Journal) -> Result<()> {
    let old = canonical_dir(&configured_root(db)?)?;
    let new = canonical_dir(&root_for_setting(db, &journal.setting_value)?)?;
    if old != journal.old_root || new != journal.new_root {
        return Err(Error::from_reason(
            "迁移期间图库目录已改变，已保留文件和日志",
        ));
    }
    disjoint(&old, &new)
}

fn pending(db: &Path) -> Result<Journal> {
    let journal = journal::load(db)?.ok_or_else(|| Error::from_reason("没有进行中的图片迁移"))?;
    if journal.legacy() {
        return Err(Error::from_reason(
            "旧版图库迁移须先恢复，不能继续复制或提交",
        ));
    }
    check_roots(db, &journal)?;
    Ok(journal)
}

fn copy_batch(db: &Path, journal: &mut Journal, limit: usize) -> Result<()> {
    for path in &journal.files {
        if journal.verified.len() >= limit {
            break;
        }
        if journal.verified.contains_key(path) {
            continue;
        }
        let receipt = files::copy_verified(&journal.old_root, &journal.new_root, path)
            .map_err(|error| Error::from_reason(format!("迁移图库文件失败 '{path}': {error}")))?;
        journal.verified.insert(path.clone(), receipt);
        journal::save(db, journal)?;
    }
    Ok(())
}

pub fn migrate_chunk(chunk_size: usize) -> Result<(usize, usize, bool)> {
    migrate_chunk_for(&app_database()?, chunk_size)
}

fn migrate_chunk_for(db: &Path, chunk_size: usize) -> Result<(usize, usize, bool)> {
    let _guard = mutation_guard()?;
    let mut journal = pending(db)?;
    let limit = journal.verified.len().saturating_add(chunk_size);
    copy_batch(db, &mut journal, limit)?;
    let copied = journal.verified.len();
    let total = journal.files.len();
    Ok((copied, total, copied == total))
}

/// 同一把锁覆盖最后一次枚举、补拷、双端校验，以及真正的设置写入。
pub fn commit_migration(database_path: &Path) -> Result<()> {
    let _guard = mutation_guard()?;
    let db = database_path;
    let mut journal = pending(db)?;
    if journal.verified.len() != journal.files.len() {
        return Err(Error::from_reason("图库尚未复制完毕，不能提交"));
    }
    let current = list_relative_paths(db)?;
    if !journal.files.is_subset(&current) {
        return Err(Error::from_reason("迁移期间图库索引有删除，请回滚后重试"));
    }
    if current != journal.files {
        journal.files = current;
        journal::save(db, &journal)?;
        copy_batch(db, &mut journal, usize::MAX)?;
    }
    for path in &journal.files {
        let receipt = journal
            .verified
            .get(path)
            .ok_or_else(|| Error::from_reason(format!("缺少图库复制回执: {path}")))?;
        files::verify(&journal.old_root, path, receipt)?;
        files::verify(&journal.new_root, path, receipt)?;
    }
    check_roots(db, &journal)?;
    if list_relative_paths(db)? != journal.files {
        return Err(Error::from_reason("校验期间图库索引发生变化，请重试"));
    }

    // 唯一提交点。直接走底层 setter 以失效设置缓存，不重入受保护的外部入口。
    system_settings::set_image_library_dir(db, &journal.setting_value)?;
    // 提交后清理失败不能触发 UI 的自动回滚。保留日志供下次启动按真实设置收尾。
    if let Err(error) = journal::finish(db, &journal) {
        eprintln!("[image-library] migration committed; journal cleanup failed: {error}");
    }
    Ok(())
}

/// UI 出错时可能在提交后再次请求回滚。它与启动恢复必须采用相同的方向判断。
pub fn rollback_migration() -> Result<()> {
    recover_for(&app_database()?)
}

pub fn recover_interrupted_migration() -> Result<()> {
    recover_for(&app_database()?)
}

fn recover_for(db: &Path) -> Result<()> {
    let _guard = mutation_guard()?;
    let Some(journal) = journal::load(db)? else {
        return Ok(());
    };
    let current = canonical_dir(&configured_root(db)?)?;
    let new = canonical_dir(&root_for_setting(db, &journal.setting_value)?)?;
    if canonical_dir(&journal.new_root)? != new {
        return Err(Error::from_reason("迁移目标已变化，保留文件和日志待确认"));
    }
    if journal.legacy() {
        // 旧版日志没有内容校验或所有权信息。即使已提交也不能按 files 删原件。
        if current != new && current != canonical_dir(&journal.old_root)? {
            return Err(Error::from_reason("旧版图库迁移状态不明，保留原日志"));
        }
    } else if current == journal.new_root && current == new {
        // 提交后可能有正常的增删，仅复核仍在索引中的迁移项，不要求旧盘在线。
        let live = list_relative_paths(db)?;
        for path in journal.files.intersection(&live) {
            let receipt = journal
                .verified
                .get(path)
                .ok_or_else(|| Error::from_reason(format!("缺少图库复制回执: {path}")))?;
            files::verify(&current, path, receipt)?;
        }
    } else {
        check_roots(db, &journal)?;
        for (path, receipt) in &journal.verified {
            files::undo_copy(&current, &new, path, receipt)?;
        }
    }
    journal::finish(db, &journal)
}
