-- 独立于图库展示列；只存单次请求，输出图共享快照，参考图按内容共享。
CREATE TABLE IF NOT EXISTS image_workflow_snapshots (
    id TEXT PRIMARY KEY NOT NULL,
    body TEXT NOT NULL,
    size_bytes INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS image_workflow_links (
    image_id TEXT PRIMARY KEY NOT NULL,
    relative_path TEXT NOT NULL UNIQUE,
    snapshot_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_image_workflow_links_snapshot ON image_workflow_links(snapshot_id);
CREATE TABLE IF NOT EXISTS image_workflow_assets (
    hash TEXT PRIMARY KEY NOT NULL,
    data BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS image_workflow_refs (
    snapshot_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    PRIMARY KEY(snapshot_id, hash)
);
CREATE INDEX IF NOT EXISTS idx_image_workflow_refs_hash ON image_workflow_refs(hash);
-- 仅按需导出二进制。事务回滚时不能提前删除缓存，也不能依赖连接启用外键。
CREATE TABLE IF NOT EXISTS image_workflow_cache_gc (hash TEXT PRIMARY KEY NOT NULL);
CREATE TRIGGER IF NOT EXISTS image_workflow_unlink AFTER DELETE ON image_library BEGIN
    DELETE FROM image_workflow_links WHERE image_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS image_workflow_disassociate AFTER UPDATE OF id, relative_path, provider ON image_library
WHEN NEW.id IS NOT OLD.id OR NEW.relative_path IS NOT OLD.relative_path OR NEW.provider IS NOT OLD.provider BEGIN
    DELETE FROM image_workflow_links WHERE image_id = OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS image_workflow_last_link AFTER DELETE ON image_workflow_links
WHEN NOT EXISTS (SELECT 1 FROM image_workflow_links WHERE snapshot_id = OLD.snapshot_id) BEGIN
    DELETE FROM image_workflow_snapshots WHERE id = OLD.snapshot_id;
    DELETE FROM image_workflow_refs WHERE snapshot_id = OLD.snapshot_id;
END;
CREATE TRIGGER IF NOT EXISTS image_workflow_last_ref AFTER DELETE ON image_workflow_refs
WHEN NOT EXISTS (SELECT 1 FROM image_workflow_refs WHERE hash = OLD.hash) BEGIN
    DELETE FROM image_workflow_assets WHERE hash = OLD.hash;
    INSERT OR IGNORE INTO image_workflow_cache_gc(hash) VALUES (OLD.hash);
END;
