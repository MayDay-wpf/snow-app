use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use std::{fs, path::PathBuf};

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("snow-workflow-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixture() -> (Connection, Value, Value) {
    let db = Connection::open_in_memory().unwrap();
    super::super::ensure_image_library_table(&db).unwrap();
    db.execute_batch(
        "INSERT INTO image_library(id,relative_path,provider,model,prompt) VALUES
          ('old','image/old.png','comfyui','m','first'),
          ('a','image/a.png','comfyui','m','first'),
          ('b','image/b.png','comfyui','m','first'),
          ('c','image/c.png','comfyui','m','third');",
    )
    .unwrap();
    super::super::ensure_image_library_table(&db).unwrap();
    let result = json!({
        "provider":"comfyui", "model":"m", "channelId":"local",
        "content":[
            {"type":"image", "path":"image/a.png", (INSERTED_ID):"a"},
            {"type":"image", "path":"image/old.png"},
            {"type":"image", "path":"image/b.png", (INSERTED_ID):"b"},
            {"type":"image", "path":"image/c.png", (INSERTED_ID):"c"}
        ],
        "artifacts":[{"contentIndex":3,"requestIndex":2}, {"contentIndex":2,"requestIndex":0},
                     {"contentIndex":1,"requestIndex":0}, {"contentIndex":0,"requestIndex":0}]
    });
    let graph = json!({"7":{"class_type":"Example", "inputs":{"x":1}}});
    let image =
        json!({"mimeType":"image/png", "data": STANDARD.encode(b"\x89PNG\r\n\x1a\nexample")});
    let snapshot = json!({
        "graph":graph,"workflowHash":digest(graph.to_string().as_bytes()),
        "channelId":"local", "model":"m", "profileRevision":0, "profileId":"p", "executionHash":"ab".repeat(32),
        "requests":[{"prompt":"first", "size":"512x512", "seed":0,"images":[image,image]},
                  null, {"prompt":"third", "negativePrompt":"bad", "seed":2,
                         "params":{"layout":{"items":[1,2]}}, "images":[image]}]
    });
    (db, result, snapshot)
}

fn save(db: &mut Connection, result: &Value, snapshot: &Value) -> Result<()> {
    store(db, result, snapshot, outputs(result)?)
}

fn counts(db: &Connection) -> [i64; 4] {
    ["links", "snapshots", "refs", "assets"].map(|table| {
        db.query_row(
            &format!("SELECT count(*) FROM image_workflow_{table}"),
            [],
            |r| r.get(0),
        )
        .unwrap()
    })
}

#[test]
fn per_request_roundtrip_shared_references_and_last_link_gc() {
    let temp = Temp::new();
    let path = temp.0.join("test.db");
    let (mut db, result, snapshot) = fixture();
    save(&mut db, &result, &snapshot).unwrap();
    assert_eq!(counts(&db), [3, 2, 2, 1]);
    assert!(result["content"][0].get(INSERTED_ID).is_some());
    assert!(read(&mut db, &path, "old").is_err());
    let a = read(&mut db, &path, "a").unwrap();
    let b = read(&mut db, &path, "b").unwrap();
    let c = read(&mut db, &path, "c").unwrap();
    assert_eq!(a, b);
    assert_eq!(a["images"][0], a["images"][1]);
    assert_ne!(a["snapshotId"], c["snapshotId"]);
    assert_eq!(a["prompt"], "first");
    assert_eq!(c["prompt"], "third");
    assert_eq!(c["seed"], 2);
    assert_eq!(c["params"], snapshot["requests"][2]["params"]);
    assert_eq!(c["graph"], snapshot["graph"]);
    assert_eq!(c["images"][0], a["images"][0]);
    assert!(c["images"][0].get("data").is_none());
    assert!(c.get("requests").is_none());
    let asset = Path::new(c["images"][0]["path"].as_str().unwrap());
    assert!(asset.is_absolute() && asset.starts_with(&temp.0));
    assert_eq!(
        STANDARD.encode(fs::read(asset).unwrap()),
        snapshot["requests"][2]["images"][0]["data"]
            .as_str()
            .unwrap()
    );
    db.execute_batch("BEGIN; DELETE FROM image_library; ROLLBACK;")
        .unwrap();
    assert_eq!(counts(&db), [3, 2, 2, 1]);
    db.execute("DELETE FROM image_library WHERE id='a'", [])
        .unwrap();
    assert_eq!(counts(&db), [2, 2, 2, 1]);
    db.execute(
        "DELETE FROM image_library WHERE relative_path='image/b.png'",
        [],
    )
    .unwrap();
    cleanup_cache(&mut db, &path);
    assert!(asset.exists());
    assert_eq!(counts(&db), [1, 1, 1, 1]);
    db.execute("DELETE FROM image_library WHERE id='c'", [])
        .unwrap();
    cleanup_cache(&mut db, &path);
    assert!(!asset.exists());
    assert_eq!(counts(&db), [0; 4]);
}

#[test]
fn ambiguous_or_stale_links_roll_back_the_whole_batch() {
    let (mut db, result, snapshot) = fixture();
    for (pointer, value) in [
        ("/artifacts/0/contentIndex", json!(2)),
        ("/artifacts/0/requestIndex", json!(3)),
        ("/artifacts/0/requestIndex", json!(0)),
        ("/artifacts", json!([])),
        ("/content/3/path", json!("image/a.png")),
        ("/content/3/path", json!("image/../c.png")),
        ("/content/3/_snowInsertedImageId", json!("other")),
        ("/provider", json!("other")),
    ] {
        let mut invalid = result.clone();
        *invalid.pointer_mut(pointer).unwrap() = value;
        assert!(save(&mut db, &invalid, &snapshot).is_err());
        assert_eq!(counts(&db), [0; 4]);
    }
    save(&mut db, &result, &snapshot).unwrap();
    let mut changed = snapshot.clone();
    changed["requests"][0]["seed"] = json!(123);
    assert!(save(&mut db, &result, &changed).is_err());
    assert_eq!(counts(&db), [3, 2, 2, 1]);
}

#[test]
fn credentials_graph_mismatch_and_invalid_assets_are_not_persisted() {
    let (mut db, result, snapshot) = fixture();
    for (pointer, value) in [
        (
            "/requests/2/params",
            json!({"items":[{"api_Key":"private"}]}),
        ),
        ("/requests/2/negativePrompt", json!("Bearer private")),
        (
            "/requests/2/params",
            json!({"url":"https://user:private@localhost"}),
        ),
        ("/requests/2/images/0/mimeType", json!("image/jpeg")),
        ("/requests/2/images/0/data", json!("YWJj")),
        (
            "/requests/2/images/0/data",
            json!(STANDARD.encode(b"\x89PNG\r\n\x1a\napi_key=private")),
        ),
        ("/workflowHash", json!("00".repeat(32))),
    ] {
        let mut invalid = snapshot.clone();
        *invalid.pointer_mut(pointer).unwrap() = value;
        assert!(save(&mut db, &result, &invalid).is_err());
        assert_eq!(counts(&db), [0; 4]);
    }
    let mut graph = snapshot["graph"].clone();
    graph["7"]["inputs"]["access_token"] = json!("private");
    graph.sort_all_objects();
    let mut bad = snapshot;
    bad["workflowHash"] = json!(digest(graph.to_string().as_bytes()));
    bad["graph"] = graph;
    let error = save(&mut db, &result, &bad).unwrap_err();
    assert!(error.reason.contains("credentials") && !error.reason.contains("private"));
    assert_eq!(counts(&db), [0; 4]);
}

#[test]
fn missing_cache_can_be_restored_but_tampering_is_not_silently_accepted() {
    let (mut db, result, snapshot) = fixture();
    let temp = Temp::new();
    let path = temp.0.join("test.db");
    save(&mut db, &result, &snapshot).unwrap();
    let first = read(&mut db, &path, "c").unwrap();
    let file = first["images"][0]["path"].as_str().unwrap();
    fs::remove_file(file).unwrap();
    assert_eq!(read(&mut db, &path, "c").unwrap(), first);
    fs::write(file, b"\x89PNG\r\n\x1a\nchanged").unwrap();
    assert!(read(&mut db, &path, "c").is_err());
    fs::remove_file(file).unwrap();
    db.execute("UPDATE image_workflow_assets SET data=x'00'", [])
        .unwrap();
    assert!(read(&mut db, &path, "c").is_err());
    assert!(!Path::new(file).exists());
}

#[test]
fn no_profile_or_references_needed_and_quota_failure_is_atomic() {
    let (mut db, result, mut snapshot) = fixture();
    let temp = Temp::new();
    let path = temp.0.join("test.db");
    for field in ["profileId", "profileRevision", "executionHash"] {
        snapshot[field] = Value::Null;
    }
    snapshot["requests"][0] = json!({"prompt":"first"});
    snapshot["requests"][2] = json!({"prompt":"third", "seed":"9007199254740993"});
    db.execute(
        "INSERT INTO image_workflow_snapshots VALUES ('prior','{}',?1)",
        [MAX_STORE],
    )
    .unwrap();
    assert!(save(&mut db, &result, &snapshot).is_err());
    assert_eq!(counts(&db), [0, 1, 0, 0]);
    db.execute("DELETE FROM image_workflow_snapshots WHERE id='prior'", [])
        .unwrap();
    save(&mut db, &result, &snapshot).unwrap();
    let c = read(&mut db, &path, "c").unwrap();
    assert!(c.get("images").is_none() && c.get("profileId").is_none());
    assert_eq!(c["seed"], "9007199254740993");
    db.execute(
        "UPDATE image_library SET relative_path='image/changed.png' WHERE id='c'",
        [],
    )
    .unwrap();
    assert!(read(&mut db, &path, "c").is_err());
    assert_eq!(counts(&db), [2, 1, 0, 0]);
}

#[cfg(unix)]
#[test]
fn rejects_redirected_cache_root() {
    let (mut db, result, snapshot) = fixture();
    let temp = Temp::new();
    let outside = Temp::new();
    std::os::unix::fs::symlink(&outside.0, temp.0.join("workflow-references")).unwrap();
    save(&mut db, &result, &snapshot).unwrap();
    assert!(read(&mut db, &temp.0.join("test.db"), "c").is_err());
    assert_eq!(fs::read_dir(&outside.0).unwrap().count(), 0);
}
