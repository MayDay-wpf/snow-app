//! 快照不能靠脱敏后重放：遇到凭据、未知请求字段或不能无损往返的数据就整批拒绝。
use std::sync::OnceLock;

use napi::{Error, Result};
use regex::bytes::Regex;
use serde_json::{Map, Value};

use super::{digest, invalid};

const COMMON: &[&str] = &[
    "graph",
    "channelId",
    "model",
    "profileId",
    "workflowHash",
    "profileRevision",
    "executionHash",
    "workbenchExecutionHash",
];
const REQUEST: &[&str] = &["prompt", "negativePrompt", "seed", "size", "params"];

pub(super) fn valid_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn sensitive_key(key: &str) -> bool {
    let key = key
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_ascii_lowercase();
    [
        "secret",
        "password",
        "passwd",
        "apikey",
        "authorization",
        "cookie",
        "credential",
        "privatekey",
        "accesskey",
        "authkey",
        "sessionid",
        "signature",
        "headers",
        "bearer",
        "accesstoken",
        "refreshtoken",
        "authtoken",
        "apitoken",
        "clienttoken",
        "authdata",
    ]
    .iter()
    .any(|part| key.contains(*part))
        || key.ends_with("token")
        || key.ends_with("auth")
        || key.ends_with("key")
        || matches!(key.as_str(), "pwd" | "session" | "tokens" | "header")
}

fn sensitive_text(text: &str) -> bool {
    sensitive_bytes(text.as_bytes())
}

// 参考图中的明文元数据也可能内嵌生成图的工作流；不能通过改写字节来消除风险。
pub(super) fn sensitive_bytes(bytes: &[u8]) -> bool {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(concat!(
        r#"(?i-u)\bbearer\s+\S+|\bbasic\s+[a-z0-9+/]{12,}=*|\b(?:sk-|gh[pousr]_|github_pat_|hf_|AIza|AKIA|xox[baprs]-)[a-z0-9_-]{5,}|"#,
        r#"-----BEGIN [A-Z ]*PRIVATE KEY|\beyJ[\w-]+\.[\w-]+\.[\w-]+|[a-z]+://[^\s/]*@|"#,
        r#"(?:api[-_ ]?key|token|password|passwd|pwd|secret|authorization|cookie|credential|signature|access[-_ ]?key|session[-_ ]?id|[?&](?:key|sig|auth))["'\s]*[:=]"#,
    )).expect("workflow credential pattern")).is_match(bytes)
}

fn check_tree(value: &Value, depth: usize) -> Result<()> {
    if depth > 64 {
        return Err(invalid());
    }
    let denied = || Error::from_reason("Workflow snapshot refused: possible credentials");
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                if sensitive_key(key) || sensitive_text(key) {
                    return Err(denied());
                }
                check_tree(child, depth + 1)?;
            }
        }
        Value::Array(items) => {
            for child in items {
                check_tree(child, depth + 1)?;
            }
        }
        Value::String(text) if sensitive_text(text) => return Err(denied()),
        _ => {}
    }
    Ok(())
}

fn project(input: &Value, keys: &[&str], extra: &str) -> Result<Map<String, Value>> {
    let mut out = Map::new();
    for (key, value) in input.as_object().ok_or_else(invalid)? {
        if key == extra || value.is_null() {
            continue;
        }
        if !keys.contains(&key.as_str()) {
            return Err(invalid());
        }
        check_tree(value, 0)?;
        out.insert(key.clone(), value.clone());
    }
    Ok(out)
}

pub(super) fn common(result: &Value, snapshot: &Value) -> Result<Value> {
    let value = Value::Object(project(snapshot, COMMON, "requests")?);
    for key in &COMMON[1..] {
        if result.get(*key).is_some_and(|v| v != &value[*key]) {
            return Err(invalid());
        }
    }
    for key in ["channelId", "model", "profileId"] {
        if key == "profileId" && value[key].is_null() {
            continue;
        }
        if !value[key]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty() && s.len() <= 512)
        {
            return Err(invalid());
        }
    }
    if value["graph"].as_object().is_none_or(|map| map.is_empty())
        || value
            .get("profileRevision")
            .is_some_and(|v| v.as_u64().is_none_or(|n| n >= 1 << 53))
        || ["executionHash", "workbenchExecutionHash"]
            .iter()
            .any(|key| {
                value
                    .get(*key)
                    .is_some_and(|v| !v.as_str().is_some_and(valid_hash))
            })
    {
        return Err(invalid());
    }
    // 与 comfyui::profile::workflow_hash 保持一致，但落库保留原始图的键顺序。
    let mut canonical = value["graph"].clone();
    canonical.sort_all_objects();
    if value["workflowHash"] != digest(canonical.to_string().as_bytes()) {
        return Err(Error::from_reason("Workflow snapshot graph hash mismatch"));
    }
    Ok(value)
}

pub(super) fn request(input: &Value) -> Result<Map<String, Value>> {
    let fields = project(input, REQUEST, "images")?;
    if !fields.get("prompt").is_some_and(Value::is_string)
        || fields.get("negativePrompt").is_some_and(|v| !v.is_string())
        || fields.get("size").is_some_and(|v| !v.is_string())
        || fields.get("params").is_some_and(|v| !v.is_object())
        || fields
            .get("seed")
            .is_some_and(|v| !v.is_u64() && v.as_str().is_none_or(|s| s.parse::<u64>().is_err()))
    {
        return Err(invalid());
    }
    Ok(fields)
}
