//! 全部使用独立临时库和同目录日志；不改 HOME，不调用解析真实应用路径的门面。
use super::*;
use crate::services::image_library::persist_generated_images;
use serde_json::json;
use uuid::Uuid;

struct Library {
    dir: PathBuf,
    db: PathBuf,
    old: PathBuf,
    new: PathBuf,
}

impl Library {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("snow-gallery-migration-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let db = dir.join("snowapp.db");
        let old = dir.join("image");
        let new = dir.join("new");
        fs::create_dir(&old).unwrap();
        fs::create_dir(&new).unwrap();
        let connection = database::open_connection(&db).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE system_settings (
             id TEXT PRIMARY KEY NOT NULL, setting_name TEXT NOT NULL,
             setting_code TEXT NOT NULL UNIQUE, setting_value TEXT NOT NULL,
             created_at TEXT, updated_at TEXT);",
            )
            .unwrap();
        snow_storage::media_library::ensure_media_library_schema(&connection).unwrap();
        Self { dir, db, old, new }
    }

    fn sql(&self, sql: &str) {
        database::open_connection(&self.db)
            .unwrap()
            .execute_batch(sql)
            .unwrap();
    }

    fn add(&self, name: &str, bytes: &[u8]) {
        fs::write(self.old.join(name), bytes).unwrap();
        database::open_connection(&self.db)
            .unwrap()
            .execute(
                "INSERT INTO image_library (id, relative_path) VALUES (?1, ?2)",
                rusqlite::params![name, format!("image/{name}")],
            )
            .unwrap();
    }

    fn prepare(&self) -> usize {
        prepare_migration(&self.db, self.new.to_str().unwrap()).unwrap()
    }

    fn copy_one(&self) {
        self.add("a.png", b"old");
        assert_eq!(self.prepare(), 1);
        assert_eq!(migrate_chunk_for(&self.db, 1).unwrap(), (1, 1, true));
    }

    fn journal(&self) -> PathBuf {
        journal::path(&self.db).unwrap()
    }

    fn assert_old(&self) {
        assert_eq!(configured_root(&self.db).unwrap(), self.old);
        assert_eq!(fs::read(self.old.join("a.png")).unwrap(), b"old");
    }
}

impl Drop for Library {
    fn drop(&mut self) {
        #[cfg(windows)]
        database::close_pooled_connections();
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[test]
fn generated_references_follow_commit_only_and_require_real_index_rows() {
    let lib = Library::new();
    lib.add("a.png", b"pixel");
    let resolve = || generated_image_path(&lib.db, "image/a.png");
    lib.sql("UPDATE image_library SET source_kind='import'");
    assert!(resolve().is_err());
    lib.sql("UPDATE image_library SET source_kind='mcp_imagegen'");
    assert_eq!(lib.prepare(), 1);
    migrate_chunk_for(&lib.db, 1).unwrap();
    assert_eq!(resolve().unwrap(), lib.old.join("a.png"));
    commit_migration(&lib.db).unwrap();
    assert_eq!(resolve().unwrap(), lib.new.join("a.png"));
    lib.sql("DELETE FROM image_library");
    assert!(resolve().is_err());
    assert!(lib.old.join("a.png").exists() && lib.new.join("a.png").exists());
}

#[test]
fn cleanup_ignores_foreign_files_and_never_runs_during_migration() {
    let lib = Library::new();
    lib.add("a.png", b"indexed");
    fs::write(lib.old.join("user.jpg"), b"unrelated").unwrap();
    let files = cleanup_files(&lib.db, true).unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].1, "image/a.png");
    assert_eq!(lib.prepare(), 1);
    assert!(cleanup_files(&lib.db, true).is_err());
    assert_eq!(fs::read(lib.old.join("user.jpg")).unwrap(), b"unrelated");
}

#[test]
fn chunk_then_catch_up_and_reset_to_original_with_matching_files() {
    let lib = Library::new();
    lib.add("a.png", b"old");
    lib.add("b.mp4", b"video");
    fs::write(lib.old.join("poster.png"), b"poster").unwrap();
    lib.sql(
        "UPDATE image_library SET poster_path='image/poster.png' WHERE id='b.mp4';
             INSERT INTO image_library (id, relative_path) VALUES ('other', 'upload/other.mp4');",
    );
    assert_eq!(lib.prepare(), 3);
    assert_eq!(migrate_chunk_for(&lib.db, 1).unwrap(), (1, 3, false));
    assert!(commit_migration(&lib.db).is_err());
    assert_eq!(migrate_chunk_for(&lib.db, 16).unwrap(), (3, 3, true));
    lib.add("late.png", b"late");
    lib.assert_old();
    commit_migration(&lib.db).unwrap();
    assert_eq!(configured_root(&lib.db).unwrap(), lib.new);
    assert!(!lib.journal().exists());
    for name in ["a.png", "b.mp4", "poster.png", "late.png"] {
        assert_eq!(
            fs::read(lib.old.join(name)).unwrap(),
            fs::read(lib.new.join(name)).unwrap()
        );
    }
    assert_eq!(prepare_migration(&lib.db, "").unwrap(), 4);
    assert_eq!(migrate_chunk_for(&lib.db, 16).unwrap(), (4, 4, true));
    commit_migration(&lib.db).unwrap();
    lib.assert_old();
}

#[test]
fn failed_catch_up_never_switches_and_successful_extra_has_a_receipt() {
    let lib = Library::new();
    lib.copy_one();
    lib.add("b.png", b"good");
    lib.add("c.png", b"must survive");
    fs::create_dir(lib.new.join("c.png")).unwrap();
    assert!(commit_migration(&lib.db).is_err());
    lib.assert_old();
    let log = journal::load(&lib.db).unwrap().unwrap();
    assert!(log.verified["image/b.png"].created);
    assert!(!log.verified.contains_key("image/c.png"));
    assert!(commit_migration(&lib.db).is_err());
    recover_for(&lib.db).unwrap();
    assert!(!lib.new.join("a.png").exists());
    assert!(!lib.new.join("b.png").exists());
    assert!(lib.new.join("c.png").is_dir());
    assert_eq!(fs::read(lib.old.join("c.png")).unwrap(), b"must survive");
    assert!(!lib.journal().exists());
}

#[test]
fn failed_enumeration_or_invalid_path_blocks_commit() {
    for sql in [
        "DROP TABLE image_library",
        "INSERT INTO image_library(id, relative_path) VALUES ('bad', x'ff')",
        "INSERT INTO image_library(id, relative_path) VALUES ('bad', 'image/../other')",
    ] {
        let lib = Library::new();
        lib.copy_one();
        lib.sql(sql);
        assert!(commit_migration(&lib.db).is_err());
        lib.assert_old();
        assert!(lib.journal().is_file());
        recover_for(&lib.db).unwrap();
        lib.assert_old();
    }
}

#[test]
fn missing_source_is_not_a_copy_even_if_target_exists() {
    let lib = Library::new();
    lib.add("a.png", b"old");
    assert_eq!(lib.prepare(), 1);
    fs::remove_file(lib.old.join("a.png")).unwrap();
    fs::write(lib.new.join("a.png"), b"unique").unwrap();
    assert!(migrate_chunk_for(&lib.db, 1).is_err());
    assert!(journal::load(&lib.db).unwrap().unwrap().verified.is_empty());
    assert!(commit_migration(&lib.db).is_err());
    recover_for(&lib.db).unwrap();
    assert_eq!(configured_root(&lib.db).unwrap(), lib.old);
    assert_eq!(fs::read(lib.new.join("a.png")).unwrap(), b"unique");
}

#[test]
fn conflict_preserves_equal_and_different_preexisting_targets_during_rollback() {
    let lib = Library::new();
    lib.add("a.png", b"old");
    lib.add("b.png", b"new");
    fs::write(lib.new.join("a.png"), b"old").unwrap();
    fs::write(lib.new.join("b.png"), b"own").unwrap();
    assert_eq!(lib.prepare(), 2);
    assert!(migrate_chunk_for(&lib.db, 16).is_err());
    assert!(!journal::load(&lib.db).unwrap().unwrap().verified["image/a.png"].created);
    recover_for(&lib.db).unwrap();
    recover_for(&lib.db).unwrap();
    lib.assert_old();
    assert_eq!(fs::read(lib.new.join("a.png")).unwrap(), b"old");
    assert_eq!(fs::read(lib.new.join("b.png")).unwrap(), b"own");
}

#[test]
fn changed_target_or_only_surviving_copy_is_not_rolled_back() {
    for missing_source in [true, false] {
        let lib = Library::new();
        lib.copy_one();
        if missing_source {
            fs::remove_file(lib.old.join("a.png")).unwrap();
        } else {
            fs::write(lib.new.join("a.png"), b"own").unwrap();
        }
        assert!(commit_migration(&lib.db).is_err());
        assert!(recover_for(&lib.db).is_err());
        assert!(lib.journal().is_file());
        assert_eq!(configured_root(&lib.db).unwrap(), lib.old);
        let expected = if missing_source { b"old" } else { b"own" };
        assert_eq!(fs::read(lib.new.join("a.png")).unwrap(), expected);
    }
}

#[test]
fn failed_setting_write_keeps_receipts_and_can_be_rolled_back() {
    let lib = Library::new();
    lib.copy_one();
    lib.sql(
        "CREATE TRIGGER fail_root BEFORE INSERT ON system_settings
             BEGIN SELECT RAISE(ABORT, 'refuse root change'); END;",
    );
    assert!(commit_migration(&lib.db).is_err());
    lib.assert_old();
    assert!(lib.journal().is_file());
    recover_for(&lib.db).unwrap();
    assert!(!lib.new.join("a.png").exists());
}

#[test]
fn recovery_after_setting_commit_never_removes_active_copy_or_last_original() {
    let lib = Library::new();
    lib.copy_one();
    // 模拟 SQLite 写入成功、尚未移除日志即退出。
    system_settings::set_image_library_dir(&lib.db, lib.new.to_str().unwrap()).unwrap();
    fs::remove_file(lib.new.join("a.png")).unwrap();
    assert!(recover_for(&lib.db).is_err());
    assert!(lib.journal().exists());
    assert_eq!(fs::read(lib.old.join("a.png")).unwrap(), b"old");
    fs::write(lib.new.join("a.png"), b"old").unwrap();
    recover_for(&lib.db).unwrap();
    assert!(!lib.journal().exists());
    assert_eq!(configured_root(&lib.db).unwrap(), lib.new);
    assert_eq!(fs::read(lib.new.join("a.png")).unwrap(), b"old");
    assert_eq!(fs::read(lib.old.join("a.png")).unwrap(), b"old");
}

#[test]
fn unknown_root_or_unreadable_setting_cannot_authorize_cleanup() {
    let lib = Library::new();
    lib.copy_one();
    let third = lib.dir.join("third");
    fs::create_dir(&third).unwrap();
    system_settings::set_image_library_dir(&lib.db, third.to_str().unwrap()).unwrap();
    assert!(commit_migration(&lib.db).is_err());
    assert!(recover_for(&lib.db).is_err());
    lib.sql("DROP TABLE system_settings");
    assert!(recover_for(&lib.db).is_err());
    assert!(lib.journal().exists());
    assert_eq!(fs::read(lib.new.join("a.png")).unwrap(), b"old");
    assert_eq!(fs::read(lib.old.join("a.png")).unwrap(), b"old");
}

#[test]
fn legacy_journal_is_archived_verbatim_without_trusting_copied() {
    for committed in [true, false] {
        let lib = Library::new();
        lib.add("a.png", b"old");
        fs::write(lib.new.join("a.png"), b"own").unwrap();
        let legacy = serde_json::to_vec_pretty(&json!({
            "version": 1, "old_root": lib.old, "new_root": lib.new, "setting_value": lib.new,
            "files": ["image/a.png"], "copied": ["image/a.png"]
        }))
        .unwrap();
        fs::write(lib.journal(), &legacy).unwrap();
        if committed {
            system_settings::set_image_library_dir(&lib.db, lib.new.to_str().unwrap()).unwrap();
        }
        assert!(migrate_chunk_for(&lib.db, 1).is_err());
        assert!(commit_migration(&lib.db).is_err());
        recover_for(&lib.db).unwrap();
        assert!(!lib.journal().exists());
        let backup = fs::read_dir(&lib.dir)
            .unwrap()
            .map(|item| item.unwrap().path())
            .find(|path| path.extension().is_some_and(|ext| ext == "bak"))
            .unwrap();
        assert_eq!(fs::read(backup).unwrap(), legacy);
        assert_eq!(fs::read(lib.old.join("a.png")).unwrap(), b"old");
        assert_eq!(fs::read(lib.new.join("a.png")).unwrap(), b"own");
    }
}

#[test]
fn active_corrupt_and_unsupported_journals_are_not_overwritten() {
    let lib = Library::new();
    lib.copy_one();
    let original = fs::read(lib.journal()).unwrap();
    assert!(prepare_migration(&lib.db, lib.new.to_str().unwrap()).is_err());
    assert_eq!(fs::read(lib.journal()).unwrap(), original);
    let mut unsupported: serde_json::Value = serde_json::from_slice(&original).unwrap();
    unsupported["version"] = json!(999);
    for bytes in [
        b"{broken".to_vec(),
        serde_json::to_vec(&unsupported).unwrap(),
    ] {
        fs::write(lib.journal(), &bytes).unwrap();
        assert!(recover_for(&lib.db).is_err());
        assert!(prepare_migration(&lib.db, lib.new.to_str().unwrap()).is_err());
        assert_eq!(fs::read(lib.journal()).unwrap(), bytes);
        assert_eq!(fs::read(lib.new.join("a.png")).unwrap(), b"old");
        lib.assert_old();
    }
}

#[test]
fn checked_setter_allows_empty_and_same_root_but_rechecks_after_prepare_zero() {
    let lib = Library::new();
    let target = lib.new.to_str().unwrap();
    lib.sql("INSERT INTO image_library(id, relative_path) VALUES ('upload', 'upload/video.mp4')");
    set_image_library_dir_checked(&lib.db, Some(target)).unwrap();
    assert_eq!(configured_root(&lib.db).unwrap(), lib.new);
    set_image_library_dir_checked(&lib.db, None).unwrap();
    assert_eq!(lib.prepare(), 0);
    lib.add("a.png", b"old");
    assert!(set_image_library_dir_checked(&lib.db, Some(target)).is_err());
    set_image_library_dir_checked(&lib.db, lib.old.to_str()).unwrap();
    set_image_library_dir_checked(&lib.db, Some("")).unwrap();
    lib.assert_old();
    assert_eq!(lib.prepare(), 1);
    migrate_chunk_for(&lib.db, 1).unwrap();
    commit_migration(&lib.db).unwrap();
    assert!(set_image_library_dir_checked(&lib.db, Some("")).is_err());
    assert!(set_image_library_dir_checked(&lib.db, None).is_err());
    assert_eq!(configured_root(&lib.db).unwrap(), lib.new);
}

#[test]
fn generated_image_concurrent_with_commit_is_readable_in_new_root() {
    let lib = Library::new();
    lib.copy_one();
    let barrier = std::sync::Barrier::new(2);
    let path = std::thread::scope(|scope| {
        let writer = scope.spawn(|| {
            let mut blocks = [json!({"type":"image", "data":"YWJj"})];
            barrier.wait();
            let stored =
                persist_generated_images(&lib.db, "prompt", "model", "test", &mut blocks).unwrap();
            assert_eq!(stored.len(), 1);
            stored[0].clone()
        });
        barrier.wait();
        commit_migration(&lib.db).unwrap();
        writer.join().unwrap()
    });
    assert!(list_relative_paths(&lib.db).unwrap().contains(&path));
    assert_eq!(
        fs::read(lib.new.join(path.strip_prefix("image/").unwrap())).unwrap(),
        b"abc"
    );
}

#[test]
fn failed_index_preserves_the_inline_data_instead_of_emitting_an_orphan_path() {
    let lib = Library::new();
    lib.sql("DROP TABLE image_library");
    let mut blocks = [json!({"type":"image", "data":"YWJj", "_snowInsertedImageId":"fake"})];
    assert!(
        persist_generated_images(&lib.db, "p", "m", "comfyui", &mut blocks)
            .unwrap()
            .is_empty()
    );
    assert_eq!(blocks[0], json!({"type":"image", "data":"YWJj"}));
}

#[test]
fn rejects_nested_roots_and_invalid_components() {
    let lib = Library::new();
    lib.add("a.png", b"old");
    assert!(prepare_migration(&lib.db, lib.dir.to_str().unwrap()).is_err());
    assert!(prepare_migration(&lib.db, lib.old.join("sub").to_str().unwrap()).is_err());
    for path in [
        "image/",
        "image//etc",
        "image/a/../b",
        "image/./b",
        "image/C:/f",
        "image/f:ads",
    ] {
        assert!(!files::valid_path(path));
    }
    lib.assert_old();
}

#[cfg(unix)]
#[test]
fn target_directory_link_cannot_escape_the_selected_root() {
    let lib = Library::new();
    fs::create_dir(lib.old.join("day")).unwrap();
    lib.add("day/a.png", b"old");
    std::os::unix::fs::symlink(&lib.dir, lib.new.join("day")).unwrap();
    assert_eq!(lib.prepare(), 1);
    assert!(migrate_chunk_for(&lib.db, 1).is_err());
    assert!(!lib.dir.join("a.png").exists());
}
