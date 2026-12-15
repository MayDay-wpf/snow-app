use std::fs;
use std::path::{Path, PathBuf};

use napi::bindgen_prelude::*;
use rusqlite::{params, OptionalExtension};
use serde_json::Value;

use super::super::super::database;
use super::{
    image_library_root, library_file_path, probe_dimensions, ImageAlbumRecord,
    ImageLibraryRecord,
};
use base64::Engine;

fn map_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ImageLibraryRecord> {
    Ok(ImageLibraryRecord {
        id: row.get(0)?,
        relative_path: row.get(1)?,
        file_name: row.get(2)?,
        mime_type: row.get(3)?,
        size_bytes: row.get(4)?,
        width: row.get(5)?,
        height: row.get(6)?,
        prompt: row.get(7)?,
        model: row.get(8)?,
        provider: row.get(9)?,
        created_at: row.get(10)?,
        album_id: row.get(11)?,
        media_kind: row.get(12)?,
        source_kind: row.get(13)?,
        duration_ms: row.get(14)?,
        poster_path: row.get(15)?,
        conversation_id: row.get(16)?,
        profile_label: row.get(17)?,
        profile_revision: row.get(18)?,
        has_workflow_snapshot: row.get(19)?,
    })
}

// 列表和单图使用同一投影，工作流指纹只保留在库内。
const IMAGE_SELECT: &str = "SELECT id, relative_path, file_name, mime_type, size_bytes, width, height,
                                  prompt, model, provider, created_at, album_id,
                                  media_kind, source_kind, duration_ms, poster_path, conversation_id,
                                  profile_label, profile_revision,
                                  EXISTS(SELECT 1 FROM image_workflow_links l
                                    JOIN image_workflow_snapshots s ON s.id = l.snapshot_id
                                    WHERE l.image_id = image_library.id
                                      AND l.relative_path = image_library.relative_path)
                             FROM image_library";

/// 列出全部媒体（按创建时间倒序）。
pub fn list_images(database_path: &Path) -> Result<Vec<ImageLibraryRecord>> {
    database::open_connection(database_path)
        .and_then(|connection| {
            let mut statement = connection.prepare(&format!(
                "{IMAGE_SELECT} ORDER BY created_at DESC, id DESC"
            ))?;
            let rows = statement.query_map([], map_row)?;
            rows.collect()
        })
        .map_err(|error| database::database_error(database_path, "list image library", error))
}

/// 列出全部相册（按拖拽排序 sort_order，其次创建时间倒序），
/// 封面 = 手动设置的封面（cover_image_id），未设置时回退最新一张图片（仅限 media_kind = 'image'）。
pub fn list_albums(database_path: &Path) -> Result<Vec<ImageAlbumRecord>> {
    database::open_connection(database_path)
        .and_then(|connection| {
            let mut statement = connection.prepare(
                "SELECT a.id, a.name, a.created_at,
                        COALESCE(
                          (SELECT i.relative_path FROM image_library i
                            WHERE i.id = a.cover_image_id AND i.media_kind = 'image' LIMIT 1),
                          (SELECT i.relative_path FROM image_library i
                            WHERE i.album_id = a.id AND i.media_kind = 'image'
                            ORDER BY i.created_at DESC, i.id DESC LIMIT 1)
                        ) AS cover_path,
                        (SELECT COUNT(*) FROM image_library i WHERE i.album_id = a.id) AS image_count
                   FROM image_albums a
                  ORDER BY a.sort_order ASC, a.created_at DESC, a.id DESC",
            )?;
            let rows = statement.query_map([], map_album_row)?;
            rows.collect()
        })
        .map_err(|error| database::database_error(database_path, "list image albums", error))
}

fn map_album_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ImageAlbumRecord> {
    Ok(ImageAlbumRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        created_at: row.get(2)?,
        cover_path: row.get(3)?,
        image_count: row.get(4)?,
    })
}

/// 按 id 查询相册（含封面与数量，封面仅限图片）。
fn find_album(
    connection: &rusqlite::Connection,
    id: &str,
) -> rusqlite::Result<Option<ImageAlbumRecord>> {
    connection
        .query_row(
            "SELECT a.id, a.name, a.created_at,
                    COALESCE(
                      (SELECT i.relative_path FROM image_library i
                        WHERE i.id = a.cover_image_id AND i.media_kind = 'image' LIMIT 1),
                      (SELECT i.relative_path FROM image_library i
                        WHERE i.album_id = a.id AND i.media_kind = 'image'
                        ORDER BY i.created_at DESC, i.id DESC LIMIT 1)
                    ) AS cover_path,
                    (SELECT COUNT(*) FROM image_library i WHERE i.album_id = a.id) AS image_count
               FROM image_albums a
              WHERE a.id = ?1",
            params![id],
            map_album_row,
        )
        .optional()
}

/// 设置相册手动封面：image_id 传 None 时清除手动封面（回退最新一张图）。
/// 校验图片必须属于该相册（或不存在），防止跨相册引用。
pub fn set_album_cover(
    database_path: &Path,
    album_id: &str,
    image_id: Option<&str>,
) -> Result<ImageAlbumRecord> {
    let mut connection = database::open_connection(database_path)
        .map_err(|error| database::database_error(database_path, "open for album cover", error))?;
    let tx = connection
        .transaction()
        .map_err(|error| database::database_error(database_path, "begin album cover tx", error))?;

    let album_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM image_albums WHERE id = ?1)",
            params![album_id],
            |row| row.get(0),
        )
        .map_err(|error| database::database_error(database_path, "check album exists", error))?;
    if !album_exists {
        return Err(database::database_error(
            database_path,
            "album not found for cover",
            rusqlite::Error::QueryReturnedNoRows,
        ));
    }
    if let Some(image_id) = image_id {
        // 封面必须存在、属于该相册且为图片（video/audio 不允许作为封面）
        let belongs: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM image_library WHERE id = ?1 AND album_id = ?2 AND media_kind = 'image')",
                params![image_id, album_id],
                |row| row.get(0),
            )
            .map_err(|error| database::database_error(database_path, "check image belongs", error))?;
        if !belongs {
            return Err(database::database_error(
                database_path,
                "image does not belong to album",
                rusqlite::Error::QueryReturnedNoRows,
            ));
        }
        tx.execute(
            "UPDATE image_albums SET cover_image_id = ?1 WHERE id = ?2",
            params![image_id, album_id],
        )
        .map_err(|error| database::database_error(database_path, "set album cover", error))?;
    } else {
        tx.execute(
            "UPDATE image_albums SET cover_image_id = NULL WHERE id = ?1",
            params![album_id],
        )
        .map_err(|error| database::database_error(database_path, "clear album cover", error))?;
    }

    let record = find_album(&tx, album_id)
        .map_err(|error| database::database_error(database_path, "query album after cover", error))?
        .ok_or_else(|| {
            database::database_error(
                database_path,
                "album missing after cover update",
                rusqlite::Error::QueryReturnedNoRows,
            )
        })?;
    tx.commit()
        .map_err(|error| database::database_error(database_path, "commit album cover", error))?;
    Ok(record)
}

/// 拖拽排序：按给定相册 id 顺序写入 sort_order（0,1,2,...）；
/// 未出现在列表中的相册保持原 sort_order（排在末尾）。
pub fn reorder_albums(database_path: &Path, ordered_ids: &[String]) -> Result<()> {
    let mut connection = database::open_connection(database_path)
        .map_err(|error| database::database_error(database_path, "open for album reorder", error))?;
    let tx = connection
        .transaction()
        .map_err(|error| database::database_error(database_path, "begin album reorder tx", error))?;
    for (index, album_id) in ordered_ids.iter().enumerate() {
        tx.execute(
            "UPDATE image_albums SET sort_order = ?1 WHERE id = ?2",
            params![index as i64, album_id],
        )
        .map_err(|error| database::database_error(database_path, "update album order", error))?;
    }
    tx.commit()
        .map_err(|error| database::database_error(database_path, "commit album reorder", error))
}

/// 创建相册。名称去除首尾空白，不允许为空；名称不强制唯一。
pub fn create_album(database_path: &Path, name: &str) -> Result<ImageAlbumRecord> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(napi::Error::from_reason(
            "Image album name must not be empty".to_string(),
        ));
    }
    let id = database::create_snowflake_id();
    database::open_connection(database_path)
        .and_then(|connection| {
            connection.execute(
                "INSERT INTO image_albums (id, name) VALUES (?1, ?2)",
                params![id, name],
            )?;
            find_album(&connection, &id)
                .and_then(|album| album.ok_or_else(|| rusqlite::Error::InvalidQuery))
        })
        .map_err(|error| database::database_error(database_path, "create image album", error))
}

/// 重命名相册。相册不存在时返回错误。
pub fn rename_album(database_path: &Path, id: &str, name: &str) -> Result<ImageAlbumRecord> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err(napi::Error::from_reason(
            "Image album name must not be empty".to_string(),
        ));
    }
    database::open_connection(database_path)
        .and_then(|connection| {
            let affected = connection.execute(
                "UPDATE image_albums SET name = ?1 WHERE id = ?2",
                params![name, id],
            )?;
            if affected == 0 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            find_album(&connection, id)
                .and_then(|album| album.ok_or(rusqlite::Error::QueryReturnedNoRows))
        })
        .map_err(|error| database::database_error(database_path, "rename image album", error))
}

/// 删除相册：相册内图片的 album_id 置 NULL（图片本身保留），相册封面随之失效。
pub fn delete_album(database_path: &Path, id: &str) -> Result<()> {
    database::open_connection(database_path)
        .and_then(|connection| {
            connection.execute(
                "UPDATE image_library SET album_id = NULL WHERE album_id = ?1",
                params![id],
            )?;
            connection.execute("DELETE FROM image_albums WHERE id = ?1", params![id])?;
            Ok(())
        })
        .map_err(|error| database::database_error(database_path, "delete image album", error))
}

/// 将图片移入 / 移出相册（album_id 为 None 时移出）。
/// 相册或图片不存在时返回错误。
pub fn set_image_album(database_path: &Path, image_id: &str, album_id: Option<&str>) -> Result<()> {
    database::open_connection(database_path)
        .and_then(|connection| {
            if let Some(album_id) = album_id {
                let album_exists: bool = connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM image_albums WHERE id = ?1)",
                    params![album_id],
                    |row| row.get(0),
                )?;
                if !album_exists {
                    return Err(rusqlite::Error::QueryReturnedNoRows);
                }
            }
            let affected = connection.execute(
                "UPDATE image_library SET album_id = ?1 WHERE id = ?2",
                params![album_id, image_id],
            )?;
            if affected == 0 {
                return Err(rusqlite::Error::QueryReturnedNoRows);
            }
            Ok(())
        })
        .map_err(|error| database::database_error(database_path, "set image album", error))
}

/// 读取媒体库文件并返回 data URL（支持 `image/...` 图库文件与 `upload/...` 聊天音视频，防穿越）。
pub fn read_image_file(relative_path: &str) -> Result<Option<String>> {
    let normalized = relative_path.trim().replace('\\', "/");
    if normalized.contains("..") {
        return Ok(None);
    }
    let (root, file_path) = if let Some(inner) = normalized.strip_prefix("upload/") {
        let upload_root = super::super::super::paths::app_storage_dir()?.join("upload");
        (upload_root.clone(), upload_root.join(inner))
    } else if normalized.starts_with("image/") {
        let root = image_library_root()?;
        let file_path = library_file_path(&root, &normalized);
        (root, file_path)
    } else {
        return Ok(None);
    };
    // 二次校验：绝对路径必须落在对应根目录内
    let Ok(canonical_root) = root.canonicalize() else {
        return Ok(None);
    };
    let Ok(canonical_file) = file_path.canonicalize() else {
        return Ok(None);
    };
    if !canonical_file.starts_with(&canonical_root) {
        return Ok(None);
    }
    if let Ok(meta) = fs::metadata(&canonical_file) {
        if meta.len() > 20 * 1024 * 1024 {
            return Ok(None);
        }
    }
    let Ok(bytes) = fs::read(&canonical_file) else {
        return Ok(None);
    };
    let mime_type = match file_path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "avi" => "video/x-msvideo",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "ogg" => "audio/ogg",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        _ => "image/png",
    };
    Ok(Some(format!(
        "data:{mime_type};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    )))
}

/// 删除图片：事务内先重写引用该图片的会话消息，再删除索引行；
/// 最后物理删除文件。任一步失败则回滚（不留下半删状态）。
pub fn delete_image(database_path: &Path, id: &str) -> Result<()> {
    let _guard = super::migration::mutation_guard()?;
    let mut connection = database::open_connection(database_path)
        .map_err(|error| database::database_error(database_path, "open for image delete", error))?;

    let tx = connection
        .transaction()
        .map_err(|error| database::database_error(database_path, "begin image delete tx", error))?;

    let record: Option<(String, String)> = tx
        .query_row(
            "SELECT relative_path, file_name FROM image_library WHERE id = ?1",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| database::database_error(database_path, "query image record", error))?;

    let Some((relative_path, _file_name)) = record else {
        return Ok(()); // 不存在视为已删除
    };

    // 1) 重写引用该图的会话消息（content + raw_json）
    let rewritten = rewrite_messages_referencing(&tx, &relative_path).map_err(|error| {
        database::database_error(database_path, "rewrite messages for image", error)
    })?;

    // 2) 删除索引行
    tx.execute("DELETE FROM image_library WHERE id = ?1", params![id])
        .map_err(|error| database::database_error(database_path, "delete image index", error))?;

    tx.commit()
        .map_err(|error| database::database_error(database_path, "commit image delete", error))?;

    // 3) 提交后再回收快照缓存；失败留待下次重试。
    super::snapshot::cleanup_cache(&mut connection, database_path);
    // 4) 物理删除文件（索引已删，失败仅产生孤儿文件，不阻断）
    let (root, file_path) = if let Some(inner) = relative_path.strip_prefix("upload/") {
        let upload_root = match database_path.parent().filter(|p| !p.as_os_str().is_empty()) {
            Some(parent) => parent.join("upload"),
            None => super::super::super::paths::app_storage_dir()?.join("upload"),
        };
        (upload_root.clone(), upload_root.join(inner))
    } else {
        let root = super::migration::configured_root(database_path)?;
        let file_path = library_file_path(&root, &relative_path);
        (root, file_path)
    };
    if let Ok(canonical_root) = root.canonicalize() {
        if let Ok(canonical_file) = file_path.canonicalize() {
            if canonical_file.starts_with(&canonical_root) {
                let _ = fs::remove_file(&canonical_file);
            }
        }
    }

    if rewritten > 0 {
        eprintln!("[image-library] deleted '{relative_path}', rewrote {rewritten} message(s)");
    }
    Ok(())
}

/// 按文件头魔数与白名单扩展名探测受支持的位图 (mime, canonical_ext)。
/// 显式拒绝 SVG/XML 与 TIFF 等不支持格式，避免误存为 `.png` 坏图。
fn detect_supported_image_mime(
    bytes: &[u8],
    fallback_ext: &str,
) -> Option<(&'static str, &'static str)> {
    if matches!(fallback_ext, "svg" | "svgz" | "tif" | "tiff") {
        return None;
    }
    let trimmed = bytes
        .iter()
        .copied()
        .skip_while(|b| b.is_ascii_whitespace())
        .take(6)
        .collect::<Vec<u8>>();
    if trimmed.starts_with(b"<svg") || trimmed.starts_with(b"<?xml") {
        return None;
    }
    if bytes.len() >= 8 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        return Some(("image/png", "png"));
    }
    if bytes.len() >= 3 && &bytes[0..3] == b"GIF8" {
        return Some(("image/gif", "gif"));
    }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(("image/webp", "webp"));
    }
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        return Some(("image/jpeg", "jpg"));
    }
    if bytes.len() >= 2 && &bytes[0..2] == b"BM" {
        return Some(("image/bmp", "bmp"));
    }
    if bytes.len() >= 4 && &bytes[0..4] == b"\x00\x00\x01\x00" {
        return Some(("image/x-icon", "ico"));
    }
    if bytes.len() >= 12
        && &bytes[4..8] == b"ftyp"
        && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis")
    {
        return Some(("image/avif", "avif"));
    }
    match fallback_ext {
        "png" => Some(("image/png", "png")),
        "jpg" | "jpeg" | "jfif" => Some(("image/jpeg", "jpg")),
        "webp" => Some(("image/webp", "webp")),
        "gif" => Some(("image/gif", "gif")),
        "bmp" => Some(("image/bmp", "bmp")),
        "ico" => Some(("image/x-icon", "ico")),
        "avif" => Some(("image/avif", "avif")),
        _ => None,
    }
}

/// 按 id 查询图片记录。
pub(super) fn find_image(
    connection: &rusqlite::Connection,
    id: &str,
) -> rusqlite::Result<Option<ImageLibraryRecord>> {
    connection
        .query_row(&format!("{IMAGE_SELECT} WHERE id = ?1"), params![id], map_row)
        .optional()
}

/// 根据扩展名推断视频/音频的 (media_kind, mime_type, canonical_ext)。
fn classify_av_extension(ext: &str) -> Option<(&'static str, &'static str, &'static str)> {
    match ext {
        "mp4" | "m4v" => Some(("video", "video/mp4", "mp4")),
        "mov" => Some(("video", "video/quicktime", "mov")),
        "webm" => Some(("video", "video/webm", "webm")),
        "ogv" => Some(("video", "video/ogg", "ogv")),
        "mkv" => Some(("video", "video/x-matroska", "mkv")),
        "avi" => Some(("video", "video/x-msvideo", "avi")),
        "mp3" => Some(("audio", "audio/mpeg", "mp3")),
        "m4a" => Some(("audio", "audio/mp4", "m4a")),
        "aac" => Some(("audio", "audio/aac", "aac")),
        "ogg" | "oga" => Some(("audio", "audio/ogg", "ogg")),
        "opus" => Some(("audio", "audio/opus", "opus")),
        "wav" => Some(("audio", "audio/wav", "wav")),
        "flac" => Some(("audio", "audio/flac", "flac")),
        _ => None,
    }
}

/// 手动导入媒体文件（图片/视频/音频）：流式复制进媒体库目录（按当天日期子目录）并写入索引。
/// 音视频文件仅读取 metadata 与 `fs::copy`，绝不将大视频读入内存。
pub fn import_image_files(
    database_path: &Path,
    file_paths: &[String],
) -> Result<Vec<ImageLibraryRecord>> {
    let _guard = super::migration::mutation_guard()?;
    let root = snow_storage::media_library::image_library_root_for(database_path)?;
    let date_dir = chrono::Local::now().format("%Y-%m-%d").to_string();
    let target_dir = root.join(&date_dir);
    fs::create_dir_all(&target_dir).map_err(|error| {
        Error::from_reason(format!(
            "Failed to create image library date directory '{}': {error}",
            target_dir.display()
        ))
    })?;

    let connection = database::open_connection(database_path)
        .map_err(|error| database::database_error(database_path, "open for image import", error))?;

    let mut imported: Vec<ImageLibraryRecord> = Vec::new();
    for path_str in file_paths {
        let source = PathBuf::from(path_str);
        let Ok(meta) = fs::metadata(&source) else {
            continue;
        };
        if !meta.is_file() || meta.len() == 0 {
            continue;
        }
        let size_bytes = meta.len() as i64;
        let fallback_ext = source
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();

        let (media_kind, mime_type, ext, width, height) =
            if let Some((kind, mime, canonical_ext)) = classify_av_extension(&fallback_ext) {
                (kind, mime.to_string(), canonical_ext, None, None)
            } else {
                let Ok(bytes) = fs::read(&source) else {
                    continue;
                };
                if bytes.is_empty() {
                    continue;
                }
                let Some((mime, canonical_ext)) =
                    detect_supported_image_mime(&bytes, &fallback_ext)
                else {
                    continue;
                };
                let (w, h) = probe_dimensions(&bytes, mime);
                ("image", mime.to_string(), canonical_ext, w, h)
            };

        let prefix = match media_kind {
            "video" => "vid",
            "audio" => "aud",
            _ => "img",
        };
        let file_name = format!(
            "{prefix}-{}-{}.{}",
            chrono::Local::now().format("%Y%m%d%H%M%S"),
            database::create_snowflake_id(),
            ext
        );
        let abs_path = target_dir.join(&file_name);
        if let Err(error) = fs::copy(&source, &abs_path) {
            eprintln!(
                "[image-library] failed to import '{}': {error}",
                source.display()
            );
            continue;
        }

        let relative_path = format!("image/{date_dir}/{file_name}");
        let id = database::create_snowflake_id();
        let insert_result = connection.execute(
            "INSERT INTO image_library (
               id, relative_path, file_name, mime_type, size_bytes, width, height,
               media_kind, source_kind
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'imported')",
            params![id, relative_path, file_name, mime_type, size_bytes, width, height, media_kind],
        );
        match insert_result {
            Ok(_) => {
                if let Some(record) = find_image(&connection, &id).unwrap_or(None) {
                    imported.push(record);
                }
            }
            Err(error) => {
                // 索引失败：清理已复制文件，避免孤儿文件
                eprintln!(
                    "[image-library] failed to index imported media '{relative_path}': {error}"
                );
                let _ = fs::remove_file(&abs_path);
            }
        }
    }
    Ok(imported)
}

/// 历史原生生图/Code Interpreter 内嵌 base64 图片迁移结果。
#[derive(Debug, Clone)]
pub struct LegacyNativeImageMigrationResult {
    pub migrated_images: i64,
    pub updated_messages: i64,
}

/// 扫描旧消息中 `snow_native_tool_snapshot` 仍以内嵌 base64 `data` 存储的已完成图片，
/// 统一落盘写入 `image_library` 并将消息块重写为 `path` 引用，瘦身 SQLite。
pub fn migrate_legacy_native_images(
    database_path: &Path,
) -> Result<LegacyNativeImageMigrationResult> {
    let connection = database::open_connection(database_path)
        .map_err(|error| database::database_error(database_path, "open for legacy migration", error))?;

    let rows: Vec<(String, String, String)> = {
        let mut stmt = connection
            .prepare(
                "SELECT message_id, conversation_id, content_blocks_json
                   FROM chat_messages
                  WHERE content_blocks_json LIKE '%snow_native_tool_snapshot%'
                    AND content_blocks_json LIKE '%\"data\"%'",
            )
            .map_err(|error| {
                database::database_error(database_path, "prepare legacy migration query", error)
            })?;
        let mapped = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|error| {
                database::database_error(database_path, "query legacy native images", error)
            })?;
        mapped.collect::<rusqlite::Result<Vec<_>>>().map_err(|error| {
            database::database_error(database_path, "collect legacy native images", error)
        })?
    };

    let mut migrated_images: i64 = 0;
    let mut updated_messages: i64 = 0;

    for (message_id, conversation_id, blocks_json) in rows {
        let Ok(mut blocks) = serde_json::from_str::<Value>(&blocks_json) else {
            continue;
        };
        let Some(block_arr) = blocks.as_array_mut() else {
            continue;
        };

        let mut msg_changed = false;
        for block in block_arr.iter_mut() {
            let is_snapshot = block
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|t| t == "snow_native_tool_snapshot");
            if !is_snapshot {
                continue;
            }
            let provider_default = block
                .get("provider")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let Some(activities) = block.get_mut("activities").and_then(Value::as_array_mut) else {
                continue;
            };
            for activity in activities.iter_mut() {
                let kind = activity.get("kind").and_then(Value::as_str).unwrap_or("");
                if kind != "image_generation" && kind != "code_interpreter" {
                    continue;
                }
                let status = activity.get("status").and_then(Value::as_str).unwrap_or("completed");
                if status != "completed" {
                    continue;
                }
                let source_kind = if kind == "code_interpreter" {
                    "code_interpreter"
                } else {
                    "native_imagegen"
                };
                let prompt = activity
                    .get("input")
                    .and_then(|v| v.get("prompt").or_else(|| v.get("revisedPrompt")))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let model = activity
                    .get("model")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let provider = activity
                    .get("provider")
                    .and_then(Value::as_str)
                    .unwrap_or(&provider_default)
                    .to_string();

                let Some(outputs) = activity.get_mut("outputs").and_then(Value::as_array_mut) else {
                    continue;
                };
                for output in outputs.iter_mut() {
                    let Some(obj) = output.as_object_mut() else {
                        continue;
                    };
                    let out_type = obj.get("type").and_then(Value::as_str).unwrap_or("");
                    let mime_hint = obj
                        .get("mimeType")
                        .and_then(Value::as_str)
                        .unwrap_or("image/png")
                        .to_string();
                    if out_type != "image" && !mime_hint.starts_with("image/") {
                        continue;
                    }
                    let has_path = obj
                        .get("path")
                        .and_then(Value::as_str)
                        .is_some_and(|p| !p.trim().is_empty());
                    if has_path {
                        continue;
                    }
                    let Some(raw_data) = obj
                        .get("data")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                    else {
                        continue;
                    };
                    let data_url = if raw_data.starts_with("data:") {
                        raw_data
                    } else {
                        format!("data:{mime_hint};base64,{raw_data}")
                    };
                    let conv_opt = if conversation_id.trim().is_empty() {
                        None
                    } else {
                        Some(conversation_id.as_str())
                    };
                    let meta = snow_storage::media_library::PersistMediaMeta {
                        prompt: &prompt,
                        model: &model,
                        provider: &provider,
                        source_kind,
                        conversation_id: conv_opt,
                    };
                    if let Ok(Some(asset)) = snow_storage::media_library::persist_data_url_to_library(
                        database_path,
                        &data_url,
                        meta,
                    ) {
                        obj.insert("path".to_string(), Value::String(asset.relative_path));
                        obj.insert("mimeType".to_string(), Value::String(asset.mime_type));
                        obj.remove("data");
                        migrated_images += 1;
                        msg_changed = true;
                    }
                }
            }
        }

        if msg_changed {
            if let Ok(serialized) = serde_json::to_string(&blocks) {
                if connection
                    .execute(
                        "UPDATE chat_messages SET content_blocks_json = ?1 WHERE message_id = ?2",
                        params![serialized, message_id],
                    )
                    .is_ok()
                {
                    updated_messages += 1;
                }
            }
        }
    }

    Ok(LegacyNativeImageMigrationResult {
        migrated_images,
        updated_messages,
    })
}

/// 扫描并重写所有引用 `relative_path` 的消息。
/// 返回受影响的消息条数。
fn rewrite_messages_referencing(
    tx: &rusqlite::Transaction<'_>,
    relative_path: &str,
) -> rusqlite::Result<usize> {
    let pattern = format!("%{relative_path}%");
    let mut statement = tx.prepare(
        "SELECT message_id, content, raw_json, content_blocks_json FROM chat_messages
          WHERE content LIKE ?1 OR raw_json LIKE ?1 OR content_blocks_json LIKE ?1",
    )?;
    let rows: Vec<(String, String, Option<String>, String)> = statement
        .query_map(params![pattern], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;

    let mut updated = 0usize;
    for (message_id, content, raw_json, content_blocks_json) in rows {
        let new_content = strip_image_ref_from_content(&content, relative_path);
        let new_raw_json = raw_json
            .as_deref()
            .map(|raw| strip_image_ref_from_raw_json(raw, relative_path));
        let new_content_blocks_json =
            strip_image_ref_from_content_blocks_json(&content_blocks_json, relative_path);

        let content_changed = new_content != content;
        let raw_changed = match (&raw_json, &new_raw_json) {
            (Some(old), Some(new)) => new != old,
            (Some(_), None) => true,
            (None, None) => false,
            (None, Some(_)) => true,
        };
        let blocks_changed = new_content_blocks_json != content_blocks_json;
        if !content_changed && !raw_changed && !blocks_changed {
            continue;
        }

        match new_raw_json {
            Some(new_raw) => {
                tx.execute(
                    "UPDATE chat_messages
                        SET content = ?1, raw_json = ?2, content_blocks_json = ?3
                      WHERE message_id = ?4",
                    params![new_content, new_raw, new_content_blocks_json, message_id],
                )?;
            }
            None => {
                tx.execute(
                    "UPDATE chat_messages
                        SET content = ?1, raw_json = NULL, content_blocks_json = ?2
                      WHERE message_id = ?3",
                    params![new_content, new_content_blocks_json, message_id],
                )?;
            }
        }
        updated += 1;
    }
    Ok(updated)
}

/// 从文本中提取所有图库相对路径引用：
/// - JSON 字段 `"path":"image/..."`（生成结果 content 块）
/// - 历史标签 `@@image:image/...@@`
fn extract_image_paths(text: &str, paths: &mut Vec<String>) {
    let json_path = regex::Regex::new(r#""path"\s*:\s*"(image/[^"]+)""#).unwrap();
    let tag = regex::Regex::new(r"@@image:(image/[^@]+)@@").unwrap();
    for capture in json_path.captures_iter(text) {
        if let Some(value) = capture.get(1) {
            let path = value.as_str().to_string();
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
    for capture in tag.captures_iter(text) {
        if let Some(value) = capture.get(1) {
            let path = value.as_str().to_string();
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
}

/// 收集指定会话中引用的图库图片路径（去重）。
fn collect_paths_for_conversations(
    connection: &rusqlite::Connection,
    conversation_ids: &[String],
) -> rusqlite::Result<Vec<String>> {
    let mut paths: Vec<String> = Vec::new();
    for conversation_id in conversation_ids {
        let mut statement = connection.prepare(
            "SELECT content, raw_json, content_blocks_json
               FROM chat_messages
              WHERE conversation_id = ?1",
        )?;
        let rows = statement.query_map(params![conversation_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?;
        for row in rows {
            let (content, raw_json, content_blocks_json) = row?;
            extract_image_paths(&content, &mut paths);
            if let Some(raw) = raw_json {
                extract_image_paths(&raw, &mut paths);
            }
            extract_image_paths(&content_blocks_json, &mut paths);
        }
    }
    Ok(paths)
}

/// 统计指定会话中引用的图库图片数量（去重后按索引存在性计数）。
pub fn count_conversation_images(database_path: &Path, conversation_ids: &[String]) -> Result<i64> {
    let connection = database::open_connection(database_path)
        .map_err(|error| database::database_error(database_path, "open for image count", error))?;
    let paths =
        collect_paths_for_conversations(&connection, conversation_ids).map_err(|error| {
            database::database_error(database_path, "scan conversation images", error)
        })?;
    let mut count = 0i64;
    for path in &paths {
        let exists: bool = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM image_library WHERE relative_path = ?1)",
                params![path],
                |row| row.get(0),
            )
            .map_err(|error| database::database_error(database_path, "check image index", error))?;
        if exists {
            count += 1;
        }
    }
    Ok(count)
}

/// 级联删除指定会话中引用的图库图片（物理文件 + 索引行）。
/// 会话本身即将被删除，无需重写消息。返回删除的图片数量。
pub fn delete_conversation_images(
    database_path: &Path,
    conversation_ids: &[String],
) -> Result<i64> {
    delete_conversation_images_with_progress(database_path, conversation_ids, None)
}

/// 同 [delete_conversation_images]，按真实处理的图片数量逐张上报进度。
pub fn delete_conversation_images_with_progress(
    database_path: &Path,
    conversation_ids: &[String],
    on_progress: Option<&dyn Fn(&str, usize, usize)>,
) -> Result<i64> {
    let _guard = super::migration::mutation_guard()?;
    let mut connection = database::open_connection(database_path).map_err(|error| {
        database::database_error(database_path, "open for image cascade", error)
    })?;
    let paths =
        collect_paths_for_conversations(&connection, conversation_ids).map_err(|error| {
            database::database_error(database_path, "scan conversation images", error)
        })?;

    // 索引行处理与物理文件删除各算一份真实工作量。
    let mut total = paths.len();
    let mut done = 0usize;
    let report = |on_progress: Option<&dyn Fn(&str, usize, usize)>,
                  done: usize,
                  total: usize| {
        if let Some(sink) = on_progress {
            sink("images", done, total);
        }
    };
    report(on_progress, done, total);

    let tx = connection.transaction().map_err(|error| {
        database::database_error(database_path, "begin image cascade tx", error)
    })?;

    let mut removed_files: Vec<String> = Vec::new();
    for path in &paths {
        let file_name: Option<String> = tx
            .query_row(
                "SELECT file_name FROM image_library WHERE relative_path = ?1",
                params![path],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| {
                database::database_error(database_path, "query image record", error)
            })?;
        if file_name.is_some() {
            tx.execute(
                "DELETE FROM image_library WHERE relative_path = ?1",
                params![path],
            )
            .map_err(|error| database::database_error(database_path, "delete image index", error))?;
            removed_files.push(path.clone());
        }
        done += 1;
        report(on_progress, done, total);
    }

    tx.commit()
        .map_err(|error| database::database_error(database_path, "commit image cascade", error))?;
    super::snapshot::cleanup_cache(&mut connection, database_path);

    // 物理删除文件（失败仅产生孤儿文件，不阻断会话删除）
    total += removed_files.len();
    report(on_progress, done, total);
    let root = super::migration::configured_root(database_path)?;
    for path in &removed_files {
        let file_path = library_file_path(&root, path);
        if let Ok(canonical_root) = root.canonicalize() {
            if let Ok(canonical_file) = file_path.canonicalize() {
                if canonical_file.starts_with(&canonical_root) {
                    let _ = fs::remove_file(&canonical_file);
                }
            }
        }
        done += 1;
        report(on_progress, done, total);
    }

    if !removed_files.is_empty() {
        eprintln!(
            "[image-library] cascade deleted {} image(s) for {} conversation(s)",
            removed_files.len(),
            conversation_ids.len()
        );
    }
    Ok(removed_files.len() as i64)
}

/// 从消息 content（`[Tool: name#callId]\n<result JSON>` 分段格式）中移除
/// 指定 path 的图片块，并清理残留的 `@@image:<path>@@` 标签。
fn strip_image_ref_from_content(content: &str, relative_path: &str) -> String {
    let mut result = String::new();
    let mut rest = content;

    while let Some(idx) = rest.find("[Tool: ") {
        result.push_str(&rest[..idx]);
        let after = &rest[idx..];
        let Some(nl) = after.find('\n') else {
            result.push_str(after);
            rest = "";
            break;
        };
        result.push_str(&after[..=nl]);
        let body = &after[nl + 1..];
        let next = body.find("\n[Tool: ");
        let (json_part, tail) = match next {
            Some(i) => (&body[..i], &body[i..]),
            None => (body, ""),
        };

        let trimmed = json_part.trim_end();
        let rewritten = serde_json::from_str::<Value>(trimmed)
            .ok()
            .map(|mut value| {
                if let Some(blocks) = value.get_mut("content").and_then(Value::as_array_mut) {
                    blocks.retain(|block| {
                        !(block.get("type").and_then(Value::as_str) == Some("image")
                            && block.get("path").and_then(Value::as_str) == Some(relative_path))
                    });
                }
                serde_json::to_string(&value).unwrap_or_else(|_| trimmed.to_string())
            })
            .unwrap_or_else(|| trimmed.to_string());

        result.push_str(&rewritten);
        rest = tail;
    }
    result.push_str(rest);

    // 清理历史残留的标签形式引用
    result
        .replace(&format!("@@image:{relative_path}@@"), "")
        .replace(&format!("@@media:{relative_path}@@"), "")
}

/// 从消息 raw_json（`[{name, callId, result}]` 格式）中移除指定 path 的图片块。
fn strip_image_ref_from_raw_json(raw_json: &str, relative_path: &str) -> String {
    let Ok(mut array) = serde_json::from_str::<Value>(raw_json) else {
        return raw_json.replace(&format!("@@image:{relative_path}@@"), "");
    };
    if let Some(items) = array.as_array_mut() {
        for item in items.iter_mut() {
            let Some(result_str) = item.get("result").and_then(Value::as_str) else {
                continue;
            };
            let Some(mut result_value) = serde_json::from_str::<Value>(result_str).ok() else {
                continue;
            };
            let mut changed = false;
            if let Some(blocks) = result_value
                .get_mut("content")
                .and_then(Value::as_array_mut)
            {
                let before = blocks.len();
                blocks.retain(|block| {
                    !(block.get("type").and_then(Value::as_str) == Some("image")
                        && block.get("path").and_then(Value::as_str) == Some(relative_path))
                });
                changed = blocks.len() != before;
            }
            if changed {
                if let Ok(new_result) = serde_json::to_string(&result_value) {
                    item["result"] = Value::String(new_result);
                }
            }
        }
    }
    serde_json::to_string(&array).unwrap_or_else(|_| raw_json.to_string())
}

/// 从消息 `content_blocks_json`（`snow_native_tool_snapshot` 块中的 `activities[].outputs[]`）
/// 移除指定 `relative_path` 的图片输出项。
fn strip_image_ref_from_content_blocks_json(blocks_json: &str, relative_path: &str) -> String {
    if !blocks_json.contains(relative_path) {
        return blocks_json.to_string();
    }
    let Ok(mut blocks) = serde_json::from_str::<Value>(blocks_json) else {
        return blocks_json.to_string();
    };
    let Some(block_arr) = blocks.as_array_mut() else {
        return blocks_json.to_string();
    };
    let mut changed = false;
    for block in block_arr.iter_mut() {
        if block.get("type").and_then(Value::as_str) != Some("snow_native_tool_snapshot") {
            continue;
        }
        let Some(activities) = block.get_mut("activities").and_then(Value::as_array_mut) else {
            continue;
        };
        for activity in activities.iter_mut() {
            let Some(outputs) = activity.get_mut("outputs").and_then(Value::as_array_mut) else {
                continue;
            };
            let before = outputs.len();
            outputs.retain(|item| {
                !(item.get("type").and_then(Value::as_str) == Some("image")
                    && item.get("path").and_then(Value::as_str) == Some(relative_path))
            });
            if outputs.len() != before {
                changed = true;
            }
        }
    }
    if changed {
        serde_json::to_string(&blocks).unwrap_or_else(|_| blocks_json.to_string())
    } else {
        blocks_json.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn strip_image_ref_removes_native_snapshot_output_and_collect_finds_it() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("snow-img-crud-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("snowapp.db");

        let conn = database::open_connection(&db).unwrap();
        database::create_schema(&conn).unwrap();

        let rel_path = "image/2026-12-12/img-native-1.png";
        let blocks_json = serde_json::json!([
            {
                "type": "snow_native_tool_snapshot",
                "provider": "responses",
                "activities": [
                    {
                        "id": "ig-1",
                        "kind": "image_generation",
                        "rawType": "image_generation_call",
                        "provider": "responses",
                        "status": "completed",
                        "outputs": [
                            { "type": "image", "path": rel_path, "mimeType": "image/png" },
                            { "type": "image", "path": "image/2026-12-12/other.png", "mimeType": "image/png" }
                        ]
                    }
                ],
                "citations": []
            }
        ])
        .to_string();

        conn.execute(
            "INSERT INTO chat_conversations (id, conversation_id, title) VALUES ('conv-row-1', 'c1', 'Test')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages (id, message_id, conversation_id, role, content, content_blocks_json)
             VALUES ('msg-row-1', 'm1', 'c1', 'assistant', '', ?1)",
            params![blocks_json],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO image_library (id, relative_path, file_name, mime_type, size_bytes)
             VALUES ('img-1', ?1, 'img-native-1.png', 'image/png', 42)",
            params![rel_path],
        )
        .unwrap();

        let count = count_conversation_images(&db, &["c1".to_string()]).unwrap();
        assert_eq!(count, 1);

        drop(conn);

        let mut conn = database::open_connection(&db).unwrap();
        let tx = conn.transaction().unwrap();
        let rewritten = rewrite_messages_referencing(&tx, rel_path).unwrap();
        assert_eq!(rewritten, 1);
        tx.commit().unwrap();

        let updated_blocks: String = conn
            .query_row(
                "SELECT content_blocks_json FROM chat_messages WHERE message_id = 'm1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!updated_blocks.contains(rel_path));
        assert!(updated_blocks.contains("image/2026-12-12/other.png"));

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn album_covers_ignore_non_image_media_and_import_supports_video() {
        let dir = std::env::temp_dir().join(format!(
            "snow-media-album-cover-{}",
            database::create_snowflake_id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("snowapp.db");
        let conn = database::open_connection(&db).unwrap();
        database::create_schema(&conn).unwrap();

        conn.execute(
            "INSERT INTO image_albums (id, name) VALUES ('alb-1', 'Mixed')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO image_library (id, relative_path, file_name, mime_type, size_bytes, album_id, media_kind, created_at)
             VALUES ('img-1', 'image/2026-12-12/a.png', 'a.png', 'image/png', 10, 'alb-1', 'image', '2026-12-12 10:00:00')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO image_library (id, relative_path, file_name, mime_type, size_bytes, album_id, media_kind, created_at)
             VALUES ('vid-1', 'upload/2026-12-12/b.mp4', 'b.mp4', 'video/mp4', 999, 'alb-1', 'video', '2026-12-12 11:00:00')",
            [],
        )
        .unwrap();
        drop(conn);

        let albums = list_albums(&db).unwrap();
        assert_eq!(albums.len(), 1);
        assert_eq!(albums[0].cover_path.as_deref(), Some("image/2026-12-12/a.png"));
        assert_eq!(albums[0].image_count, 2);

        // Manually setting a video as cover must be rejected.
        assert!(set_album_cover(&db, "alb-1", Some("vid-1")).is_err());

        // Importing a video streams via fs::copy and indexes media_kind = 'video'.
        let src_video = dir.join("sample.mp4");
        fs::write(&src_video, b"fake-mp4-bytes").unwrap();
        let imported = import_image_files(&db, &[src_video.to_string_lossy().to_string()]).unwrap();
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0].media_kind, "video");
        assert_eq!(imported[0].mime_type, "video/mp4");
        assert_eq!(imported[0].source_kind, "imported");

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn migrate_legacy_native_images_moves_base64_to_disk() {
        let dir = std::env::temp_dir().join(format!(
            "snow-legacy-native-mig-{}",
            database::create_snowflake_id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("snowapp.db");
        let conn = database::open_connection(&db).unwrap();
        database::create_schema(&conn).unwrap();

        let png_bytes = [
            0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I',
            b'H', b'D', b'R', 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
            0x00, 0x00, 0x00,
        ];
        let b64 = base64::engine::general_purpose::STANDARD.encode(png_bytes);
        let blocks_json = serde_json::json!([
            {
                "type": "snow_native_tool_snapshot",
                "provider": "responses",
                "activities": [
                    {
                        "id": "ig-legacy",
                        "kind": "image_generation",
                        "rawType": "image_generation_call",
                        "provider": "responses",
                        "model": "gpt-image-1",
                        "status": "completed",
                        "input": { "prompt": "a snow fox" },
                        "outputs": [
                            { "type": "image", "data": b64, "mimeType": "image/png" }
                        ]
                    }
                ],
                "citations": []
            }
        ])
        .to_string();

        conn.execute(
            "INSERT INTO chat_conversations (id, conversation_id, title) VALUES ('c-row', 'c1', 'Legacy')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages (id, message_id, conversation_id, role, content, content_blocks_json)
             VALUES ('m-row', 'm1', 'c1', 'assistant', '', ?1)",
            params![blocks_json],
        )
        .unwrap();
        drop(conn);

        let res = migrate_legacy_native_images(&db).unwrap();
        assert_eq!(res.migrated_images, 1);
        assert_eq!(res.updated_messages, 1);

        let imgs = list_images(&db).unwrap();
        assert_eq!(imgs.len(), 1);
        assert_eq!(imgs[0].source_kind, "native_imagegen");
        assert_eq!(imgs[0].conversation_id.as_deref(), Some("c1"));

        let conn = database::open_connection(&db).unwrap();
        let updated: String = conn
            .query_row(
                "SELECT content_blocks_json FROM chat_messages WHERE message_id = 'm1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(updated.contains(&imgs[0].relative_path));
        assert!(!updated.contains("\"data\""));

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn import_image_files_rejects_svg_and_unsupported_formats() {
        let dir = std::env::temp_dir().join(format!(
            "snow-import-reject-{}",
            database::create_snowflake_id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("snowapp.db");
        let conn = database::open_connection(&db).unwrap();
        database::create_schema(&conn).unwrap();
        drop(conn);

        let svg_path = dir.join("vector.svg");
        fs::write(&svg_path, b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>").unwrap();
        let tiff_path = dir.join("scan.tiff");
        fs::write(&tiff_path, b"II*\x00").unwrap();

        let imported = import_image_files(
            &db,
            &[
                svg_path.to_string_lossy().to_string(),
                tiff_path.to_string_lossy().to_string(),
            ],
        )
        .unwrap();
        assert!(imported.is_empty());

        let _ = fs::remove_dir_all(dir);
    }
}
