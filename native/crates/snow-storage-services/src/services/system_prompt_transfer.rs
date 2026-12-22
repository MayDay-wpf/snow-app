//! 系统提示词导出 / 导入（跨设备迁移）。

use std::collections::{HashMap, HashSet};
use std::path::Path;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use serde_json::{json, Map, Value};

use snow_storage_core::models::{SystemPromptItemInput, SystemPromptItemRecord};

use super::config_transfer_common::{
    build_copy_name, is_duplicate_strategy, next_timestamp_id, parse_entries, read_bool,
    read_text, validate_conflict_strategy,
};
use super::export_file_name::build_export_file_name;
use super::system_prompts::{list_system_prompts, upsert_system_prompt};

const DOCUMENT_KIND: &str = "snow-system-prompts";
const DOCUMENT_VERSION: i64 = 1;
const GLOBAL_SCOPE: &str = "global";
const PROJECT_SCOPE: &str = "project";

#[napi(object)]
pub struct SystemPromptExportResult {
    pub content: String,
    pub exported_count: i32,
    pub file_name: String,
}

#[napi(object)]
pub struct SystemPromptImportPreview {
    /// 文件中可识别的提示词名称（按文件顺序）。
    pub names: Vec<String>,
    pub skipped_count: i32,
}

#[napi(object)]
pub struct SystemPromptImportOutcome {
    pub imported_count: i32,
    pub overwritten_count: i32,
    pub renamed_count: i32,
    pub skipped_count: i32,
}

/// 导出全部系统提示词为迁移文档 JSON 文本。
pub fn export_system_prompts(database_path: &Path) -> Result<SystemPromptExportResult> {
    let prompts = list_system_prompts(database_path)?;
    if prompts.is_empty() {
        return Err(Error::new(
            Status::InvalidArg,
            "No system prompts to export".to_string(),
        ));
    }

    let document = json!({
        "kind": DOCUMENT_KIND,
        "version": DOCUMENT_VERSION,
        "exportedAt": chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string(),
        "prompts": prompts
            .iter()
            .map(prompt_to_document)
            .collect::<Vec<Value>>(),
    });

    let content = serde_json::to_string_pretty(&document).map_err(|error| {
        Error::new(
            Status::GenericFailure,
            format!("Failed to serialize system prompt export: {error}"),
        )
    })?;

    let first_label = prompts
        .first()
        .map(|prompt| prompt.name.as_str())
        .unwrap_or_default();
    let file_name = build_export_file_name(first_label, prompts.len(), "system-prompts");

    Ok(SystemPromptExportResult {
        content,
        exported_count: prompts.len() as i32,
        file_name,
    })
}

/// 解析迁移文档并返回预览信息（不写库）。
pub fn inspect_system_prompt_import(payload_json: &str) -> Result<SystemPromptImportPreview> {
    let (prompts, skipped_count) = parse_prompts(payload_json)?;
    if prompts.is_empty() {
        return Err(Error::new(
            Status::InvalidArg,
            "The selected file contains no valid system prompt".to_string(),
        ));
    }

    Ok(SystemPromptImportPreview {
        names: prompts.into_iter().map(|prompt| prompt.name).collect(),
        skipped_count,
    })
}

/// 执行导入：同名冲突按 `conflict_strategy` 覆盖或另存副本。
pub fn import_system_prompts(
    database_path: &Path,
    payload_json: &str,
    conflict_strategy: &str,
) -> Result<SystemPromptImportOutcome> {
    validate_conflict_strategy(conflict_strategy, "system prompt")?;
    let duplicate = is_duplicate_strategy(conflict_strategy);

    let (prompts, skipped_count) = parse_prompts(payload_json)?;
    if prompts.is_empty() {
        return Err(Error::new(
            Status::InvalidArg,
            "The selected file contains no valid system prompt".to_string(),
        ));
    }

    let existing = list_system_prompts(database_path)?;
    let mut taken_names: HashSet<String> =
        existing.iter().map(|item| item.name.clone()).collect();
    let mut taken_ids: HashSet<String> =
        existing.iter().map(|item| item.prompt_id.clone()).collect();
    let mut states: HashMap<String, PromptState> = existing
        .iter()
        .map(|item| (item.name.clone(), PromptState::from_record(item)))
        .collect();
    let mut next_sort = existing
        .iter()
        .map(|item| item.sort_order)
        .max()
        .unwrap_or(-1)
        + 1;

    let mut overwritten_count = 0i32;
    let mut renamed_count = 0i32;
    let mut prepared: Vec<(PromptState, String)> = Vec::new();

    for prompt in prompts {
        let mut target_name = prompt.name.clone();
        let state = if let Some(current) = states.get(&target_name).cloned() {
            if duplicate {
                renamed_count += 1;
                target_name = build_copy_name(&target_name, &taken_names);
                taken_names.insert(target_name.clone());
                let state = PromptState {
                    prompt_id: next_timestamp_id(&taken_ids),
                    name: target_name,
                    sort_order: next_sort,
                    scope: prompt.scope.clone(),
                    project_id: prompt.project_id.clone(),
                    is_active: prompt.is_active,
                };
                next_sort += 1;
                taken_ids.insert(state.prompt_id.clone());
                state
            } else {
                overwritten_count += 1;
                PromptState {
                    is_active: prompt.is_active,
                    ..current
                }
            }
        } else {
            taken_names.insert(target_name.clone());
            let state = PromptState {
                prompt_id: next_timestamp_id(&taken_ids),
                name: target_name,
                sort_order: next_sort,
                scope: prompt.scope.clone(),
                project_id: prompt.project_id.clone(),
                is_active: prompt.is_active,
            };
            next_sort += 1;
            taken_ids.insert(state.prompt_id.clone());
            state
        };

        states.insert(state.name.clone(), state.clone());
        prepared.push((state, prompt.content));
    }

    for (state, content) in &prepared {
        upsert_system_prompt(
            database_path,
            &SystemPromptItemInput {
                prompt_id: state.prompt_id.clone(),
                name: state.name.clone(),
                content: content.clone(),
                is_active: state.is_active,
                sort_order: state.sort_order,
                scope: Some(state.scope.clone()),
                project_id: state.project_id.clone(),
            },
        )?;
    }

    Ok(SystemPromptImportOutcome {
        imported_count: prepared.len() as i32,
        overwritten_count,
        renamed_count,
        skipped_count,
    })
}

#[derive(Clone)]
struct PromptState {
    prompt_id: String,
    name: String,
    sort_order: i32,
    scope: String,
    project_id: Option<String>,
    is_active: bool,
}

impl PromptState {
    fn from_record(record: &SystemPromptItemRecord) -> Self {
        Self {
            prompt_id: record.prompt_id.clone(),
            name: record.name.clone(),
            sort_order: record.sort_order,
            scope: record.scope.clone(),
            project_id: record.project_id.clone(),
            is_active: record.is_active,
        }
    }
}

/// 迁移文档中的单条提示词。
struct TransferPrompt {
    name: String,
    content: String,
    is_active: bool,
    scope: String,
    project_id: Option<String>,
}

impl TransferPrompt {
    fn from_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let name = read_text(object, "name")?;
        let content = object
            .get("content")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let is_active = read_bool(object, "isActive", false);
        let (scope, project_id) = normalize_scope(object);

        Some(Self {
            name,
            content,
            is_active,
            scope,
            project_id,
        })
    }
}

/// 导出文档中的单条提示词。
fn prompt_to_document(prompt: &SystemPromptItemRecord) -> Value {
    json!({
        "name": prompt.name,
        "content": prompt.content,
        "isActive": prompt.is_active,
        "sortOrder": prompt.sort_order,
        "scope": prompt.scope,
        "projectId": prompt.project_id,
    })
}

/// 解析迁移文档，返回（有效提示词, 被忽略条目数）。
fn parse_prompts(payload_json: &str) -> Result<(Vec<TransferPrompt>, i32)> {
    let entries = parse_entries(payload_json, "prompts", "system prompts")?;
    let mut prompts = Vec::new();
    let mut skipped_count = 0i32;
    for entry in entries {
        match TransferPrompt::from_value(&entry) {
            Some(prompt) => prompts.push(prompt),
            None => skipped_count += 1,
        }
    }
    Ok((prompts, skipped_count))
}

/// 项目级提示词缺少 projectId 时降级为全局，避免导入出孤儿配置。
fn normalize_scope(object: &Map<String, Value>) -> (String, Option<String>) {
    let raw_scope = object
        .get("scope")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or(GLOBAL_SCOPE);
    if raw_scope == PROJECT_SCOPE {
        if let Some(project_id) = read_text(object, "projectId") {
            return (PROJECT_SCOPE.to_string(), Some(project_id));
        }
    }
    (GLOBAL_SCOPE.to_string(), None)
}
