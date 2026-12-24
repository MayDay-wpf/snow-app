//! 列表型配置（系统提示词 / 自定义请求头）导出导入的公共辅助。

use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

use napi::bindgen_prelude::*;
use serde_json::{Map, Value};

pub(crate) const STRATEGY_OVERWRITE: &str = "overwrite";
pub(crate) const STRATEGY_DUPLICATE: &str = "duplicate";

/// 校验同名冲突策略（overwrite / duplicate）。
pub(crate) fn validate_conflict_strategy(strategy: &str, label: &str) -> Result<()> {
    let trimmed = strategy.trim();
    if trimmed != STRATEGY_OVERWRITE && trimmed != STRATEGY_DUPLICATE {
        return Err(Error::new(
            Status::InvalidArg,
            format!("Unsupported {label} import strategy: {strategy}"),
        ));
    }
    Ok(())
}

/// 是否为同名另存副本策略。
pub(crate) fn is_duplicate_strategy(strategy: &str) -> bool {
    strategy.trim() == STRATEGY_DUPLICATE
}

/// 解析迁移文档：支持 `{ <field>: [...] }`、裸数组或单条对象。
pub(crate) fn parse_entries(payload_json: &str, field: &str, label: &str) -> Result<Vec<Value>> {
    let root: Value = serde_json::from_str(payload_json).map_err(|error| {
        Error::new(
            Status::InvalidArg,
            format!("Import file is not valid JSON: {error}"),
        )
    })?;

    match root {
        Value::Array(items) => Ok(items),
        Value::Object(mut object) => match object.remove(field) {
            Some(Value::Array(items)) => Ok(items),
            Some(_) => Err(Error::new(
                Status::InvalidArg,
                format!("Import file field \"{field}\" must be an array"),
            )),
            None => Ok(vec![Value::Object(object)]),
        },
        _ => Err(Error::new(
            Status::InvalidArg,
            format!("Import file must contain an object or an array of {label}"),
        )),
    }
}

/// 生成不冲突的副本名（`基名-Copy-n`）。
pub(crate) fn build_copy_name(name: &str, taken: &HashSet<String>) -> String {
    let base = strip_copy_suffix(name);
    let mut index = 1;
    loop {
        let candidate = format!("{base}-Copy-{index}");
        if !taken.contains(&candidate) {
            return candidate;
        }
        index += 1;
    }
}

/// 去除名称末尾的 `-Copy-n` 后缀，得到副本基数名。
fn strip_copy_suffix(name: &str) -> String {
    let Some(position) = name.rfind("-Copy-") else {
        return name.to_string();
    };
    let suffix = &name[position + "-Copy-".len()..];
    if !suffix.is_empty() && suffix.chars().all(|value| value.is_ascii_digit()) {
        return name[..position].to_string();
    }
    name.to_string()
}

/// 毫秒时间戳 id（与前端 `String(Date.now())` 风格一致），冲突时追加后缀。
pub(crate) fn next_timestamp_id(taken: &HashSet<String>) -> String {
    let mut candidate = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis().to_string())
        .unwrap_or_else(|_| "0".to_string());
    while taken.contains(&candidate) {
        candidate = format!("{candidate}-1");
    }
    candidate
}

pub(crate) fn read_text(object: &Map<String, Value>, key: &str) -> Option<String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub(crate) fn read_bool(object: &Map<String, Value>, key: &str, fallback: bool) -> bool {
    object
        .get(key)
        .and_then(Value::as_bool)
        .unwrap_or(fallback)
}
