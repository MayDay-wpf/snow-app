//! 内部重放数据，不进入图库 DTO、工具结果或插件接口。
//! 原始图和参考图均由 SQLite 事务持有，文件只是按需导出的只读用途副本。
use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use napi::{Error, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;

use super::{database, execution::INSERTED_ID};

mod assets;
#[cfg(test)]
mod tests;
mod validate;

pub(super) use assets::cleanup_cache;

const MAX_BODY: usize = 8 * 1024 * 1024;
const MAX_STORE: i64 = 512 * 1024 * 1024;

pub(super) fn ensure_schema(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(include_str!("schema.sql"))
}

fn invalid() -> Error {
    Error::from_reason("Workflow snapshot is incomplete or inconsistent; cannot replay faithfully")
}

fn db_error(_: rusqlite::Error) -> Error {
    Error::from_reason("Workflow snapshot database operation failed")
}

fn digest(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

fn index(value: &Value) -> Result<usize> {
    value
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .ok_or_else(invalid)
}

// 失败请求可能没有输出；一条成功请求也可能有多个输出。不能按成功数重新编号。
type Outputs<'a> = BTreeMap<usize, Vec<(&'a str, &'a str)>>;
fn outputs(result: &Value) -> Result<Outputs<'_>> {
    let content = result["content"].as_array().ok_or_else(invalid)?;
    if !content.iter().any(|block| block.get(INSERTED_ID).is_some()) {
        return Ok(BTreeMap::new());
    }
    if result["provider"] != "comfyui" {
        return Err(invalid());
    }
    let mut indices = HashMap::new();
    for item in result["artifacts"].as_array().ok_or_else(invalid)? {
        let pos = index(&item["contentIndex"])?;
        if pos >= content.len() || indices.insert(pos, index(&item["requestIndex"])?).is_some() {
            return Err(invalid());
        }
    }
    let mut grouped = Outputs::new();
    for (pos, block) in content.iter().enumerate() {
        let Some(id) = block.get(INSERTED_ID) else {
            continue;
        };
        let id = id.as_str().ok_or_else(invalid)?;
        let path = block["path"].as_str().ok_or_else(invalid)?;
        if id.is_empty()
            || block["type"] != "image"
            || !path.starts_with("image/")
            || path.contains("..")
            || path.contains(['\\', ':', '\0'])
            || path.split('/').any(|part| part.is_empty() || part == ".")
        {
            return Err(invalid());
        }
        let request = *indices.get(&pos).ok_or_else(invalid)?;
        grouped.entry(request).or_default().push((id, path));
    }
    Ok(grouped)
}

/// 在 artifacts 就绪后、save_execution_summary 消费临时标记前调用。失败也必须消费标记。
pub fn save_workflow_snapshot(result: &Value, snapshot: &Value) -> napi::Result<()> {
    let grouped = outputs(result)?;
    if grouped.is_empty() {
        return Ok(());
    }
    let path = crate::ensure_database_file()?;
    let mut db = database::open_connection(&path).map_err(db_error)?;
    cleanup_cache(&mut db, &path);
    store(&mut db, result, snapshot, grouped)
}

fn store(
    db: &mut Connection,
    result: &Value,
    snapshot: &Value,
    grouped: Outputs<'_>,
) -> Result<()> {
    let common = validate::common(result, snapshot)?;
    let requests = snapshot["requests"].as_array().ok_or_else(invalid)?;
    if requests.len() > 10 || grouped.is_empty() {
        return Err(invalid());
    }
    let mut batch = Vec::new();
    let mut assets = assets::Batch::default();
    for (idx, links) in grouped {
        let request = requests.get(idx).ok_or_else(invalid)?;
        let mut body = common.clone();
        body.as_object_mut()
            .ok_or_else(invalid)?
            .extend(validate::request(request)?);
        let refs = assets.collect(&request["images"], &mut body)?;
        let text = body.to_string();
        if text.len() > MAX_BODY {
            return Err(Error::from_reason("Workflow snapshot exceeds 8 MiB"));
        }
        // 例如浮点数往返失真时，不把无法还原的数据标为可重放。
        if serde_json::from_str::<Value>(&text).map_err(|_| invalid())? != body {
            return Err(invalid());
        }
        batch.push((
            digest(text.as_bytes()),
            text,
            refs,
            links,
            request["prompt"].as_str(),
        ));
    }

    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    assets.store(&tx)?;
    for (id, text, refs, links, prompt) in batch {
        tx.execute(
            "INSERT OR IGNORE INTO image_workflow_snapshots(id,body,size_bytes) VALUES (?1,?2,?3)",
            params![id, text, text.len() as i64],
        )
        .map_err(db_error)?;
        for hash in refs {
            tx.execute(
                "INSERT OR IGNORE INTO image_workflow_refs(snapshot_id,hash) VALUES (?1,?2)",
                params![id, hash],
            )
            .map_err(db_error)?;
        }
        for (image, path) in links {
            let inserted = tx.execute(
                "INSERT INTO image_workflow_links(image_id,relative_path,snapshot_id)
                 SELECT id,relative_path,?3 FROM image_library
                 WHERE id=?1 AND relative_path=?2 AND provider='comfyui' AND model=?4 AND prompt=?5",
                params![image, path, id, common["model"].as_str(), prompt],
            ).map_err(db_error)?;
            if inserted != 1 {
                return Err(invalid());
            }
        }
    }
    let used: i64 = tx
        .query_row(
            "SELECT coalesce((SELECT sum(size_bytes) FROM image_workflow_snapshots),0)
              + coalesce((SELECT sum(length(data)) FROM image_workflow_assets),0)",
            [],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if used > MAX_STORE {
        return Err(Error::from_reason(
            "Workflow snapshot storage limit reached (512 MiB)",
        ));
    }
    tx.commit().map_err(db_error)
}

/// 仅供可信调用者。跨越信任边界前必须去掉 graph，不能注册为插件能力。
pub fn read_workflow_snapshot(image_id: &str) -> napi::Result<Value> {
    let path = crate::ensure_database_file()?;
    let mut db = database::open_connection(&path).map_err(db_error)?;
    cleanup_cache(&mut db, &path);
    read(&mut db, &path, image_id)
}

fn read(db: &mut Connection, path: &Path, image_id: &str) -> Result<Value> {
    // 与删除后的缓存 GC 互斥，避免最后一次读取在 GC 完成后又导出孤儿文件。
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let (id, text): (String, String) = tx
        .query_row(
            "SELECT s.id,s.body FROM image_library i
         JOIN image_workflow_links l ON i.id=l.image_id AND i.relative_path=l.relative_path
         JOIN image_workflow_snapshots s ON l.snapshot_id=s.id
         WHERE i.id=?1 AND i.provider='comfyui' AND length(CAST(s.body AS BLOB)) <= ?2",
            params![image_id, MAX_BODY as i64],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(db_error)?
        .ok_or_else(|| Error::from_reason("No recoverable workflow snapshot for this image"))?;
    if digest(text.as_bytes()) != id {
        return Err(invalid());
    }
    let mut body: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    if !body.is_object() {
        return Err(invalid());
    }
    if let Some(images) = body.get_mut("images") {
        assets::export(&tx, path, &id, images)?;
    }
    body["snapshotId"] = Value::String(id);
    tx.commit().map_err(db_error)?;
    Ok(body)
}
