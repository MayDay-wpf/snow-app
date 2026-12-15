//! 仅在本次 ComfyUI 索引成功的行上追加预设快照，不保存结果块或请求。
use rusqlite::{params, Connection};
use serde_json::Value;

use super::database;

// 仅在同步的落盘 → build_result → annotate 之间传递，不能随结果返回。
pub(super) const INSERTED_ID: &str = "_snowInsertedImageId";

/// 在 execution.annotate 后立即调用。先消费临时行号，缺少预设或写库失败也不外传。
pub fn save_execution_summary(result: &mut Value) -> napi::Result<()> {
    let Some(summary) = take_summary(result) else {
        return Ok(());
    };
    let path = crate::ensure_database_file()?;
    database::open_connection(&path)
        .and_then(|mut connection| summary.store(&mut connection))
        .map_err(|_| napi::Error::from_reason("Failed to save image preset summary"))
}

struct Summary<'a> {
    images: Vec<(String, String)>,
    label: &'a str,
    revision: i64,
    hash: &'a str,
}

fn take_summary(result: &mut Value) -> Option<Summary<'_>> {
    let blocks = result.get_mut("content")?.as_array_mut()?;
    let images: Vec<_> = blocks
        .iter_mut()
        .filter_map(|block| {
            let Value::String(id) = block.as_object_mut()?.remove(INSERTED_ID)? else {
                return None;
            };
            let path = block.get("path")?.as_str()?;
            (block.get("type")?.as_str()? == "image"
                && path.starts_with("image/")
                && !path.contains("..")
                && !path.contains(['\\', ':']))
                .then(|| (id, path.to_owned()))
        })
        .collect();
    if images.is_empty() || result.get("provider")?.as_str()? != "comfyui" {
        return None;
    }
    let label = result.get("profileLabel")?.as_str()?.trim();
    let revision = result.get("profileRevision")?.as_u64()?;
    let hash = result.get("workflowHash")?.as_str()?;
    // 限制展示字段；不接受路径、结构化内容或超出 JS 精确整数范围的版本。
    if label.is_empty()
        || label.chars().count() > 80
        || !label
            .chars()
            .all(|c| c.is_alphanumeric() || " -_.+()（）·，、".contains(c))
        || label.split_whitespace().any(|word| {
            let word = word.to_ascii_lowercase();
            word == "bearer"
                || word.starts_with("sk-")
                || word.starts_with("ghp_")
                || (word.len() >= 32 && word.is_ascii())
        })
        || revision > (1_u64 << 53) - 1
        || hash.len() != 64
        || !hash.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    Some(Summary {
        images,
        label,
        revision: revision as i64,
        hash,
    })
}

impl Summary<'_> {
    fn store(&self, connection: &mut Connection) -> rusqlite::Result<()> {
        let tx = connection.transaction()?;
        {
            // 同路径被复用、删除或重复通知时，不覆盖其他记录和已写快照。
            let mut update = tx.prepare(
                "UPDATE image_library SET profile_label = ?1, profile_revision = ?2, workflow_hash = ?3
                  WHERE relative_path = ?4 AND id = ?5 AND provider = 'comfyui'
                    AND workflow_hash IS NULL",
            )?;
            for (id, path) in &self.images {
                update.execute(params![self.label, self.revision, self.hash, path, id])?;
            }
        }
        tx.commit()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::image_library::{crud::find_image, ensure_image_library_table};
    use serde_json::json;

    fn result() -> Value {
        json!({
            "provider": "comfyui", "profileLabel": " 晨光 · HD ", "profileRevision": 0,
            "workflowHash": "ab".repeat(32), "promptIds": ["private"],
            "content": [
                {"type": "image", "path": "image/a.png", (INSERTED_ID): "a"},
                {"type": "image", "path": "image/b.png", (INSERTED_ID): "b"},
                {"type": "image", "path": "image/existing.png"},
                {"type": "image", "data": "private"}
            ]
        })
    }

    #[test]
    fn upgrade_keeps_old_rows_and_snapshots_only_new_images() -> rusqlite::Result<()> {
        let mut db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE image_library (
                id TEXT PRIMARY KEY, relative_path TEXT UNIQUE, file_name TEXT DEFAULT '',
                mime_type TEXT DEFAULT 'image/png', size_bytes INTEGER DEFAULT 0, width INTEGER,
                height INTEGER, prompt TEXT DEFAULT '', model TEXT DEFAULT '', provider TEXT,
                created_at TEXT DEFAULT ''
             );
             INSERT INTO image_library (id, relative_path, provider)
                VALUES ('old', 'image/existing.png', 'comfyui');",
        )?;
        ensure_image_library_table(&db)?;
        ensure_image_library_table(&db)?;
        db.execute_batch(
            "INSERT INTO image_library (id, relative_path, provider) VALUES
                ('a', 'image/a.png', 'comfyui'), ('b', 'image/b.png', 'comfyui');",
        )?;
        let mut output = result();
        take_summary(&mut output).unwrap().store(&mut db)?;
        assert!(take_summary(&mut output).is_none());
        assert_eq!(output["content"][3]["data"], "private");
        assert!(find_image(&db, "old")?.unwrap().profile_label.is_none());
        for id in ["a", "b"] {
            let image = find_image(&db, id)?.unwrap();
            assert_eq!(image.profile_label.as_deref(), Some("晨光 · HD"));
            assert_eq!(image.profile_revision, Some(0));
            assert!(image.prompt.is_empty());
            let hash: String = db.query_row(
                "SELECT workflow_hash FROM image_library WHERE id = ?1",
                [id],
                |row| row.get(0),
            )?;
            assert_eq!(hash, "ab".repeat(32));
        }
        Ok(())
    }

    #[test]
    fn media_and_profile_columns_survive_either_upgrade_order() -> rusqlite::Result<()> {
        for profiles_first in [true, false] {
            let db = Connection::open_in_memory()?;
            if profiles_first {
                // 模拟已带预设字段的旧图库，物理列顺序不同于全新媒体库。
                db.execute_batch(
                    "CREATE TABLE image_library (
                        id TEXT PRIMARY KEY, relative_path TEXT UNIQUE, file_name TEXT DEFAULT '',
                        mime_type TEXT DEFAULT 'image/png', size_bytes INTEGER DEFAULT 0, width INTEGER,
                        height INTEGER, prompt TEXT DEFAULT '', model TEXT DEFAULT '', provider TEXT,
                        created_at TEXT DEFAULT '', album_id TEXT, profile_label TEXT,
                        profile_revision INTEGER, workflow_hash TEXT
                     );
                     INSERT INTO image_library (id, relative_path, provider, profile_label, profile_revision)
                        VALUES ('a', 'image/a.png', 'comfyui', '晨光', 7);",
                )?;
            } else {
                snow_storage::media_library::ensure_media_library_schema(&db)?;
                db.execute_batch(
                    "INSERT INTO image_library (id, relative_path, media_kind, source_kind,
                        duration_ms, poster_path, conversation_id)
                     VALUES ('v', 'upload/v.mp4', 'video', 'chat_upload', 1250, 'image/p.png', 'chat');",
                )?;
            }
            ensure_image_library_table(&db)?;
            ensure_image_library_table(&db)?;
            if profiles_first {
                let image = find_image(&db, "a")?.unwrap();
                assert_eq!(image.media_kind, "image");
                assert_eq!(image.profile_label.as_deref(), Some("晨光"));
                assert_eq!(image.profile_revision, Some(7));
            } else {
                let video = find_image(&db, "v")?.unwrap();
                assert_eq!(video.media_kind, "video");
                assert_eq!(video.source_kind, "chat_upload");
                assert_eq!(video.duration_ms, Some(1250));
                assert_eq!(video.poster_path.as_deref(), Some("image/p.png"));
                assert_eq!(video.conversation_id.as_deref(), Some("chat"));
                assert!(video.profile_label.is_none() && video.profile_revision.is_none());
            }
        }
        Ok(())
    }

    #[test]
    fn late_or_replayed_summary_cannot_follow_reused_path() -> rusqlite::Result<()> {
        let mut db = Connection::open_in_memory()?;
        ensure_image_library_table(&db)?;
        db.execute_batch(
            "INSERT INTO image_library (id, relative_path, provider) VALUES
                ('a', 'image/a.png', 'comfyui'), ('b', 'image/b.png', 'comfyui');",
        )?;
        take_summary(&mut result()).unwrap().store(&mut db)?;
        db.execute_batch(
            "DELETE FROM image_library WHERE id = 'a';
             INSERT INTO image_library (id, relative_path, provider) VALUES
                ('replacement', 'image/a.png', 'comfyui'), ('a', 'image/other.png', 'comfyui');",
        )?;
        let mut replay = result();
        replay["profileRevision"] = json!(1);
        take_summary(&mut replay).unwrap().store(&mut db)?;
        for id in ["replacement", "a"] {
            assert!(find_image(&db, id)?.unwrap().profile_revision.is_none());
        }
        assert_eq!(find_image(&db, "b")?.unwrap().profile_revision, Some(0));
        Ok(())
    }

    #[test]
    fn invalid_or_missing_preset_still_strips_all_markers() {
        for (field, value) in [
            ("profileLabel", Value::Null),
            ("profileLabel", json!("C:/private")),
            ("profileLabel", json!("Bearer example")),
            ("profileRevision", json!(1_u64 << 53)),
            ("workflowHash", json!("not a hash")),
            ("provider", json!("other")),
        ] {
            let mut output = result();
            output[field] = value;
            assert!(take_summary(&mut output).is_none());
            assert!(!output.to_string().contains(INSERTED_ID));
        }
    }
}
