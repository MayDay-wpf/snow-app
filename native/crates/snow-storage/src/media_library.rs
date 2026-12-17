//! Shared media library persistence & schema helpers.
//!
//! Used by both `snow-providers` (for persisting native `image_generation` and
//! `code_interpreter` image outputs at completion time) and `snow-storage-services`
//! (for CRUD, albums, import, and cascade deletion).

use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine;
use napi::bindgen_prelude::*;
use rusqlite::params;

use snow_storage_core::database;

/// Metadata attached when persisting a media asset to `image_library`.
pub struct PersistMediaMeta<'a> {
    pub prompt: &'a str,
    pub model: &'a str,
    pub provider: &'a str,
    pub source_kind: &'a str,
    pub conversation_id: Option<&'a str>,
}

/// Result of persisting a media asset to disk and indexing it.
#[derive(Debug, Clone)]
pub struct PersistedMediaAsset {
    pub id: String,
    pub relative_path: String,
    pub absolute_path: String,
    pub file_name: String,
    pub mime_type: String,
}

/// Ensure `image_library` and `image_albums` tables and media-library columns exist.
/// Safe to run idempotently on both fresh and legacy databases.
pub fn ensure_media_library_schema(connection: &rusqlite::Connection) -> rusqlite::Result<()> {
    connection.execute_batch(
        "CREATE TABLE IF NOT EXISTS image_library (
           id TEXT PRIMARY KEY NOT NULL,
           relative_path TEXT NOT NULL UNIQUE,
           file_name TEXT NOT NULL DEFAULT '',
           mime_type TEXT NOT NULL DEFAULT 'image/png',
           size_bytes INTEGER NOT NULL DEFAULT 0,
           width INTEGER,
           height INTEGER,
           prompt TEXT NOT NULL DEFAULT '',
           model TEXT NOT NULL DEFAULT '',
           provider TEXT NOT NULL DEFAULT '',
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );
         CREATE INDEX IF NOT EXISTS idx_image_library_created
           ON image_library(created_at DESC, id DESC);
         CREATE TABLE IF NOT EXISTS image_albums (
           id TEXT PRIMARY KEY NOT NULL,
           name TEXT NOT NULL,
           created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
         );",
    )?;

    let columns_to_add = [
        ("album_id", "ALTER TABLE image_library ADD COLUMN album_id TEXT;"),
        (
            "media_kind",
            "ALTER TABLE image_library ADD COLUMN media_kind TEXT NOT NULL DEFAULT 'image';",
        ),
        (
            "source_kind",
            "ALTER TABLE image_library ADD COLUMN source_kind TEXT NOT NULL DEFAULT '';",
        ),
        (
            "duration_ms",
            "ALTER TABLE image_library ADD COLUMN duration_ms INTEGER;",
        ),
        (
            "poster_path",
            "ALTER TABLE image_library ADD COLUMN poster_path TEXT;",
        ),
        (
            "conversation_id",
            "ALTER TABLE image_library ADD COLUMN conversation_id TEXT;",
        ),
    ];

    for (column_name, alter_sql) in columns_to_add {
        let has_col: bool = connection
            .prepare("SELECT COUNT(*) FROM pragma_table_info('image_library') WHERE name = ?1")?
            .query_row(params![column_name], |row| row.get(0))?;
        if !has_col {
            connection.execute_batch(alter_sql)?;
        }
    }

    connection.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_image_library_album ON image_library(album_id);
         CREATE INDEX IF NOT EXISTS idx_image_library_kind_created
           ON image_library(media_kind, created_at DESC, id DESC);
         CREATE INDEX IF NOT EXISTS idx_image_library_conversation
           ON image_library(conversation_id);",
    )?;

    Ok(())
}

/// All image writers acquire this before resolving a directory or starting a transaction.
pub fn mutation_guard() -> Result<std::sync::MutexGuard<'static, ()>> {
    static MUTATION: std::sync::Mutex<()> = std::sync::Mutex::new(());
    MUTATION
        .lock()
        .map_err(|_| Error::from_reason("Image library lock unavailable; restart and retry"))
}

/// Never redirect writes or migration recovery to a different root if settings
/// are unreadable. Only an absent row in an initialized database means default.
pub fn configured_image_root(db: &Path) -> Result<PathBuf> {
    use rusqlite::OptionalExtension;
    let custom: Option<String> = database::open_connection(db).and_then(|connection| {
        connection.query_row("SELECT setting_value FROM system_settings WHERE setting_code = 'image_library_dir'", [], |row| row.get(0)).optional()
    }).map_err(|error| database::database_error(db, "read image library root", error))?;
    if let Some(path) = custom.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    db.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(|p| p.join("image"))
        .ok_or_else(|| Error::from_reason("Missing image library database directory"))
}

pub fn image_library_root_for(database_path: &Path) -> Result<PathBuf> {
    let image_dir = configured_image_root(database_path)?;
    fs::create_dir_all(&image_dir).map_err(|error| {
        Error::from_reason(format!(
            "Failed to create image library directory at '{}': {error}",
            image_dir.display()
        ))
    })?;
    Ok(image_dir)
}

pub fn ext_for_mime(mime_type: &str) -> &'static str {
    let lower = mime_type.to_ascii_lowercase();
    if lower.contains("jpeg") || lower.contains("jpg") {
        "jpg"
    } else if lower.contains("webp") {
        "webp"
    } else if lower.contains("gif") {
        "gif"
    } else if lower.contains("svg") {
        "svg"
    } else {
        "png"
    }
}

/// Probe PNG / JPEG image dimensions from raw bytes.
pub fn probe_dimensions(bytes: &[u8], mime_type: &str) -> (Option<i64>, Option<i64>) {
    let lower = mime_type.to_ascii_lowercase();
    if lower.contains("png") && bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" {
        let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return (Some(width as i64), Some(height as i64));
    }
    if lower.contains("jpeg") && bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut offset = 2usize;
        while offset + 9 < bytes.len() {
            if bytes[offset] != 0xFF {
                offset += 1;
                continue;
            }
            let marker = bytes[offset + 1];
            if (0xC0..=0xCF).contains(&marker) && marker != 0xC4 && marker != 0xC8 && marker != 0xCC
            {
                let height = u16::from_be_bytes([bytes[offset + 5], bytes[offset + 6]]);
                let width = u16::from_be_bytes([bytes[offset + 7], bytes[offset + 8]]);
                return (Some(width as i64), Some(height as i64));
            }
            if marker == 0xD8 || (0xD0..=0xD9).contains(&marker) {
                offset += 2;
                continue;
            }
            if offset + 4 <= bytes.len() {
                let seg_len = u16::from_be_bytes([bytes[offset + 2], bytes[offset + 3]]) as usize;
                if seg_len < 2 {
                    break;
                }
                offset += 2 + seg_len;
            } else {
                break;
            }
        }
    }
    (None, None)
}

/// Parse a `data:image/<subtype>;base64,<payload>` URL into `(mime_type, bytes)`.
/// Rejects SVGs and empty payloads.
pub fn parse_base64_image_data_url(data_url: &str) -> Option<(String, Vec<u8>)> {
    let trimmed = data_url.trim();
    let rest = trimmed.strip_prefix("data:")?;
    let (header, payload) = rest.split_once(',')?;
    let mut parts = header.split(';');
    let mime = parts.next()?.trim().to_ascii_lowercase();
    if !mime.starts_with("image/") || mime.contains("svg") {
        return None;
    }
    if !parts.any(|p| p.trim().eq_ignore_ascii_case("base64")) {
        return None;
    }
    let clean_payload: String = payload.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if clean_payload.is_empty() {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&clean_payload)
        .ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some((mime, bytes))
}

/// Persist a base64 image `data_url` to disk under the media library root and index it in `image_library`.
/// Returns `Ok(None)` if `data_url` is not a supported base64 image data URL.
pub fn persist_data_url_to_library(
    database_path: &Path,
    data_url: &str,
    meta: PersistMediaMeta<'_>,
) -> Result<Option<PersistedMediaAsset>> {
    let Some((mime_type, bytes)) = parse_base64_image_data_url(data_url) else {
        return Ok(None);
    };

    let _guard = mutation_guard()?;
    let root = image_library_root_for(database_path)?;
    let date_dir = chrono::Local::now().format("%Y-%m-%d").to_string();
    let target_dir = root.join(&date_dir);
    fs::create_dir_all(&target_dir).map_err(|error| {
        Error::from_reason(format!(
            "Failed to create image library date directory '{}': {error}",
            target_dir.display()
        ))
    })?;

    let id = database::create_snowflake_id();
    let file_name = format!(
        "img-{}-{}.{}",
        chrono::Local::now().format("%Y%m%d%H%M%S"),
        id,
        ext_for_mime(&mime_type)
    );
    let abs_path = target_dir.join(&file_name);
    fs::write(&abs_path, &bytes).map_err(|error| {
        Error::from_reason(format!(
            "Failed to write image file '{}': {error}",
            abs_path.display()
        ))
    })?;

    let relative_path = format!("image/{date_dir}/{file_name}");
    let (width, height) = probe_dimensions(&bytes, &mime_type);

    let insert_result = database::open_connection(database_path).and_then(|connection| {
        ensure_media_library_schema(&connection)?;
        connection.execute(
            "INSERT INTO image_library (
               id, relative_path, file_name, mime_type, size_bytes, width, height,
               prompt, model, provider, media_kind, source_kind, conversation_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'image', ?11, ?12)",
            params![
                id,
                relative_path,
                file_name,
                mime_type,
                bytes.len() as i64,
                width,
                height,
                meta.prompt,
                meta.model,
                meta.provider,
                meta.source_kind,
                meta.conversation_id,
            ],
        )
    });

    if let Err(error) = insert_result {
        eprintln!("[media-library] failed to index image '{relative_path}': {error}");
    }

    Ok(Some(PersistedMediaAsset {
        id,
        relative_path,
        absolute_path: abs_path.to_string_lossy().replace('\\', "/"),
        file_name,
        mime_type,
    }))
}

/// Index a persisted chat-uploaded video/audio file (`upload/YYYY-MM-DD/<hash>.<ext>`)
/// into `image_library` with `media_kind = 'video' | 'audio'` and `source_kind = 'chat_upload'`.
/// Idempotent on duplicate `relative_path`, backfilling `conversation_id` when initially null.
pub fn index_uploaded_media_asset(
    database_path: &Path,
    relative_path: &str,
    media_kind: &str,
    mime_type: &str,
    size_bytes: usize,
    conversation_id: Option<&str>,
) -> Result<()> {
    let normalized = relative_path.trim().replace('\\', "/");
    if normalized.is_empty() {
        return Ok(());
    }
    let file_name = normalized.rsplit('/').next().unwrap_or(&normalized);
    let id = database::create_snowflake_id();
    let conv_opt = conversation_id
        .map(str::trim)
        .filter(|value| !value.is_empty());
    database::open_connection(database_path)
        .and_then(|connection| {
            ensure_media_library_schema(&connection)?;
            connection.execute(
                "INSERT INTO image_library (
                   id, relative_path, file_name, mime_type, size_bytes,
                   media_kind, source_kind, conversation_id
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'chat_upload', ?7)
                 ON CONFLICT(relative_path) DO UPDATE SET
                   conversation_id = COALESCE(image_library.conversation_id, excluded.conversation_id)",
                params![
                    id,
                    normalized,
                    file_name,
                    mime_type,
                    size_bytes as i64,
                    media_kind,
                    conv_opt,
                ],
            )?;
            Ok(())
        })
        .map_err(|error| database::database_error(database_path, "index uploaded media", error))
}

/// Backfill `conversation_id` on `image_library` rows referenced by `"path":"image/..."`
/// inside persisted tool messages (e.g. external MCP imagegen outputs).
pub fn backfill_conversation_id_for_image_paths(
    connection: &rusqlite::Connection,
    conversation_id: &str,
    text: &str,
) {
    let conv_id = conversation_id.trim();
    if conv_id.is_empty() || !text.contains("image/") {
        return;
    }
    let Ok(re) = regex::Regex::new(r#""path"\s*:\s*"(image/[^"]+)""#) else {
        return;
    };
    for capture in re.captures_iter(text) {
        if let Some(m) = capture.get(1) {
            let _ = connection.execute(
                "UPDATE image_library
                    SET conversation_id = ?1
                  WHERE relative_path = ?2
                    AND (conversation_id IS NULL OR conversation_id = '')",
                params![conv_id, m.as_str()],
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_db_path(name: &str) -> (PathBuf, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("snow-media-lib-{name}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("snowapp.db");
        database::open_connection(&db).unwrap().execute_batch(
            "CREATE TABLE system_settings(setting_code TEXT PRIMARY KEY, setting_value TEXT NOT NULL);"
        ).unwrap();
        (dir, db)
    }

    #[test]
    fn schema_migration_is_idempotent_and_adds_media_columns() {
        let (dir, db) = temp_db_path("schema");
        let conn = database::open_connection(&db).unwrap();
        // Simulate legacy table without media columns
        conn.execute_batch(
            "CREATE TABLE image_library (
               id TEXT PRIMARY KEY NOT NULL,
               relative_path TEXT NOT NULL UNIQUE,
               file_name TEXT NOT NULL DEFAULT '',
               mime_type TEXT NOT NULL DEFAULT 'image/png',
               size_bytes INTEGER NOT NULL DEFAULT 0,
               width INTEGER,
               height INTEGER,
               prompt TEXT NOT NULL DEFAULT '',
               model TEXT NOT NULL DEFAULT '',
               provider TEXT NOT NULL DEFAULT '',
               created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
             );",
        )
        .unwrap();

        ensure_media_library_schema(&conn).unwrap();
        ensure_media_library_schema(&conn).unwrap();

        for col in [
            "album_id",
            "media_kind",
            "source_kind",
            "duration_ms",
            "poster_path",
            "conversation_id",
        ] {
            let exists: bool = conn
                .prepare("SELECT COUNT(*) FROM pragma_table_info('image_library') WHERE name = ?1")
                .unwrap()
                .query_row(params![col], |r| r.get(0))
                .unwrap();
            assert!(exists, "missing column {col}");
        }
        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn persist_data_url_writes_png_and_rejects_svg() {
        let (dir, db) = temp_db_path("persist");
        // 1x1 transparent PNG
        let png_b64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let png_url = format!("data:image/png;base64,{png_b64}");

        let svg_res = persist_data_url_to_library(
            &db,
            "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
            PersistMediaMeta {
                prompt: "bad",
                model: "gpt-4.1",
                provider: "responses",
                source_kind: "native_imagegen",
                conversation_id: Some("conv-1"),
            },
        )
        .unwrap();
        assert!(svg_res.is_none());

        let asset = persist_data_url_to_library(
            &db,
            &png_url,
            PersistMediaMeta {
                prompt: "A tiny pixel",
                model: "gpt-5",
                provider: "responses",
                source_kind: "native_imagegen",
                conversation_id: Some("conv-1"),
            },
        )
        .unwrap()
        .expect("asset should be persisted");

        assert!(asset.relative_path.starts_with("image/"));
        assert!(Path::new(&asset.absolute_path).is_file());

        let conn = database::open_connection(&db).unwrap();
        let (kind, source, conv, w, h, prompt): (String, String, Option<String>, Option<i64>, Option<i64>, String) = conn
            .query_row(
                "SELECT media_kind, source_kind, conversation_id, width, height, prompt
                   FROM image_library WHERE id = ?1",
                params![asset.id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap();
        assert_eq!(kind, "image");
        assert_eq!(source, "native_imagegen");
        assert_eq!(conv.as_deref(), Some("conv-1"));
        assert_eq!(w, Some(1));
        assert_eq!(h, Some(1));
        assert_eq!(prompt, "A tiny pixel");

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn index_uploaded_media_asset_is_idempotent_for_video_and_audio() {
        let (dir, db) = temp_db_path("upload_media");
        index_uploaded_media_asset(
            &db,
            "upload/2026-12-12/clip.mp4",
            "video",
            "video/mp4",
            1024,
            None,
        )
        .unwrap();
        index_uploaded_media_asset(
            &db,
            "upload/2026-12-12/clip.mp4",
            "video",
            "video/mp4",
            1024,
            Some("conv-123"),
        )
        .unwrap();

        let conn = database::open_connection(&db).unwrap();
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM image_library", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 1);

        let (kind, source, mime, size, conv_id): (String, String, String, i64, Option<String>) = conn
            .query_row(
                "SELECT media_kind, source_kind, mime_type, size_bytes, conversation_id
                   FROM image_library WHERE relative_path = 'upload/2026-12-12/clip.mp4'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .unwrap();
        assert_eq!(kind, "video");
        assert_eq!(source, "chat_upload");
        assert_eq!(mime, "video/mp4");
        assert_eq!(size, 1024);
        assert_eq!(conv_id.as_deref(), Some("conv-123"));

        drop(conn);
        let _ = fs::remove_dir_all(dir);
    }
}
