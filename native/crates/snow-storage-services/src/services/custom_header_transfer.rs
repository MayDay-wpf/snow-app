//! 自定义请求头方案导出 / 导入（跨设备迁移）。

use std::collections::{HashMap, HashSet};
use std::path::Path;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde_json::{json, Map, Value};

use snow_storage_core::models::{CustomHeaderSchemeInput, CustomHeaderSchemeRecord};

use super::config_transfer_common::{
    build_copy_name, is_duplicate_strategy, next_timestamp_id, parse_entries, read_bool,
    read_text, validate_conflict_strategy,
};
use super::custom_header_schemes::{list_custom_header_schemes, upsert_custom_header_scheme};
use super::export_file_name::build_export_file_name;

const DOCUMENT_KIND: &str = "snow-custom-headers";
const DOCUMENT_VERSION: i64 = 1;

#[napi(object)]
pub struct CustomHeaderExportResult {
    pub content: String,
    pub exported_count: i32,
    pub file_name: String,
}

#[napi(object)]
pub struct CustomHeaderImportPreview {
    /// 文件中可识别的方案名称（按文件顺序）。
    pub names: Vec<String>,
    pub skipped_count: i32,
}

#[napi(object)]
pub struct CustomHeaderImportOutcome {
    pub imported_count: i32,
    pub overwritten_count: i32,
    pub renamed_count: i32,
    pub skipped_count: i32,
}

/// 导出全部自定义请求头方案为迁移文档 JSON 文本。
pub fn export_custom_header_schemes(database_path: &Path) -> Result<CustomHeaderExportResult> {
    let schemes = list_custom_header_schemes(database_path)?;
    if schemes.is_empty() {
        return Err(Error::new(
            Status::InvalidArg,
            "No custom header schemes to export".to_string(),
        ));
    }

    let document = json!({
        "kind": DOCUMENT_KIND,
        "version": DOCUMENT_VERSION,
        "exportedAt": chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string(),
        "schemes": schemes
            .iter()
            .map(scheme_to_document)
            .collect::<Vec<Value>>(),
    });

    let content = serde_json::to_string_pretty(&document).map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("Failed to serialize custom header export: {error}"),
        )
    })?;

    let first_label = schemes
        .first()
        .map(|scheme| scheme.name.as_str())
        .unwrap_or_default();
    let file_name = build_export_file_name(first_label, schemes.len(), "custom-headers");

    Ok(CustomHeaderExportResult {
        content,
        exported_count: schemes.len() as i32,
        file_name,
    })
}

/// 解析迁移文档并返回预览信息（不写库）。
pub fn inspect_custom_header_import(payload_json: &str) -> Result<CustomHeaderImportPreview> {
    let (schemes, skipped_count) = parse_schemes(payload_json)?;
    if schemes.is_empty() {
        return Err(Error::new(
            Status::InvalidArg,
            "The selected file contains no valid custom header scheme".to_string(),
        ));
    }

    Ok(CustomHeaderImportPreview {
        names: schemes.into_iter().map(|scheme| scheme.name).collect(),
        skipped_count,
    })
}

/// 执行导入：同名冲突按 `conflict_strategy` 覆盖或另存副本。
pub fn import_custom_header_schemes(
    database_path: &Path,
    payload_json: &str,
    conflict_strategy: &str,
) -> Result<CustomHeaderImportOutcome> {
    validate_conflict_strategy(conflict_strategy, "custom header")?;
    let duplicate = is_duplicate_strategy(conflict_strategy);

    let (schemes, skipped_count) = parse_schemes(payload_json)?;
    if schemes.is_empty() {
        return Err(Error::new(
            Status::InvalidArg,
            "The selected file contains no valid custom header scheme".to_string(),
        ));
    }

    let existing = list_custom_header_schemes(database_path)?;
    let mut taken_names: HashSet<String> =
        existing.iter().map(|item| item.name.clone()).collect();
    let mut taken_ids: HashSet<String> =
        existing.iter().map(|item| item.scheme_id.clone()).collect();
    let mut states: HashMap<String, SchemeState> = existing
        .iter()
        .map(|item| (item.name.clone(), SchemeState::from_record(item)))
        .collect();
    let mut next_sort = existing
        .iter()
        .map(|item| item.sort_order)
        .max()
        .unwrap_or(-1)
        + 1;

    let mut overwritten_count = 0i32;
    let mut renamed_count = 0i32;
    let mut prepared: Vec<SchemeState> = Vec::new();
    let mut activation_candidate: Option<usize> = None;

    for scheme in schemes {
        let mut target_name = scheme.name.clone();
        let state = if let Some(current) = states.get(&target_name).cloned() {
            if duplicate {
                renamed_count += 1;
                target_name = build_copy_name(&target_name, &taken_names);
                taken_names.insert(target_name.clone());
                let state = SchemeState {
                    scheme_id: next_timestamp_id(&taken_ids),
                    name: target_name,
                    headers_json: scheme.headers_json,
                    is_active: false,
                    sort_order: next_sort,
                };
                next_sort += 1;
                taken_ids.insert(state.scheme_id.clone());
                state
            } else {
                overwritten_count += 1;
                SchemeState {
                    headers_json: scheme.headers_json,
                    ..current
                }
            }
        } else {
            taken_names.insert(target_name.clone());
            let state = SchemeState {
                scheme_id: next_timestamp_id(&taken_ids),
                name: target_name,
                headers_json: scheme.headers_json,
                is_active: false,
                sort_order: next_sort,
            };
            next_sort += 1;
            taken_ids.insert(state.scheme_id.clone());
            state
        };

        if scheme.is_active && activation_candidate.is_none() {
            activation_candidate = Some(prepared.len());
        }
        states.insert(state.name.clone(), state.clone());
        prepared.push(state);
    }

    // 先按现有启用状态写库：覆盖项保留原启用标记，新增项保持未启用。
    for state in &prepared {
        upsert_custom_header_scheme(
            database_path,
            &CustomHeaderSchemeInput {
                scheme_id: state.scheme_id.clone(),
                name: state.name.clone(),
                headers_json: state.headers_json.clone(),
                is_active: state.is_active,
                sort_order: state.sort_order,
            },
        )?;
    }

    // 文件里标记启用的第一条最后启用（会同时停用其它方案）。
    if let Some(index) = activation_candidate {
        let state = &prepared[index];
        if !state.is_active {
            upsert_custom_header_scheme(
                database_path,
                &CustomHeaderSchemeInput {
                    scheme_id: state.scheme_id.clone(),
                    name: state.name.clone(),
                    headers_json: state.headers_json.clone(),
                    is_active: true,
                    sort_order: state.sort_order,
                },
            )?;
        }
    }

    Ok(CustomHeaderImportOutcome {
        imported_count: prepared.len() as i32,
        overwritten_count,
        renamed_count,
        skipped_count,
    })
}

#[derive(Clone)]
struct SchemeState {
    scheme_id: String,
    name: String,
    headers_json: String,
    is_active: bool,
    sort_order: i32,
}

impl SchemeState {
    fn from_record(record: &CustomHeaderSchemeRecord) -> Self {
        Self {
            scheme_id: record.scheme_id.clone(),
            name: record.name.clone(),
            headers_json: record.headers_json.clone(),
            is_active: record.is_active,
            sort_order: record.sort_order,
        }
    }
}

/// 迁移文档中的单条方案。
struct TransferScheme {
    name: String,
    headers_json: String,
    is_active: bool,
}

impl TransferScheme {
    fn from_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let name = read_text(object, "name")?;
        let headers_json = read_headers_json(object)?;
        let is_active = read_bool(object, "isActive", false);

        Some(Self {
            name,
            headers_json,
            is_active,
        })
    }
}

/// 导出文档中的单条方案。
fn scheme_to_document(scheme: &CustomHeaderSchemeRecord) -> Value {
    let headers: Value = serde_json::from_str(&scheme.headers_json)
        .ok()
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));
    json!({
        "name": scheme.name,
        "headers": headers,
        "isActive": scheme.is_active,
        "sortOrder": scheme.sort_order,
    })
}

/// 解析迁移文档，返回（有效方案, 被忽略条目数）。
fn parse_schemes(payload_json: &str) -> Result<(Vec<TransferScheme>, i32)> {
    let entries = parse_entries(payload_json, "schemes", "custom header schemes")?;
    let mut schemes = Vec::new();
    let mut skipped_count = 0i32;
    for entry in entries {
        match TransferScheme::from_value(&entry) {
            Some(scheme) => schemes.push(scheme),
            None => skipped_count += 1,
        }
    }
    Ok((schemes, skipped_count))
}

/// 读取请求头并归一化为 `{ header: value }` JSON 字符串；支持 `headers` 或 `headersJson`。
fn read_headers_json(object: &Map<String, Value>) -> Option<String> {
    let map = match object.get("headers") {
        Some(Value::Object(headers)) => headers.clone(),
        Some(_) => return None,
        None => match object.get("headersJson").and_then(Value::as_str) {
            Some(raw) => match serde_json::from_str::<Value>(raw) {
                Ok(Value::Object(headers)) => headers,
                _ => return None,
            },
            None => Map::new(),
        },
    };

    let mut normalized = Map::new();
    for (key, value) in map {
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        let text = match value {
            Value::String(text) => text.clone(),
            Value::Number(number) => number.to_string(),
            Value::Bool(flag) => flag.to_string(),
            _ => continue,
        };
        normalized.insert(key.to_string(), Value::String(text));
    }
    Some(Value::Object(normalized).to_string())
}
