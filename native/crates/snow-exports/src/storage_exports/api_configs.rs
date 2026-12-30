//! API 配置、系统提示词与自定义请求头方案的 NAPI 转发。

use super::*;

#[napi]
pub async fn list_api_configs() -> napi::Result<Vec<ApiConfigRecord>> {
    tokio::task::spawn_blocking(crate::storage::list_api_configs)
        .await
        .map_err(map_spawn_error)?
}

/// 将输入框粘贴/选择的视频上传到当前档案配置的视频上传接口（KIMI /files 协议）。
#[napi]
pub async fn upload_chat_video(
    input: snow_providers::video_upload::ChatVideoUploadInput,
) -> napi::Result<snow_providers::video_upload::ChatVideoUploadResult> {
    let profile_name = input.profile_name.trim().to_string();
    if profile_name.is_empty() {
        return Err(Error::from_reason("Profile name is required"));
    }
    let file_name = input.file_name;
    let mime_type = input.mime_type;
    let file_path = input.file_path;
    let data = input.data.map(|bytes| bytes.to_vec());
    let upload_id = input.upload_id;

    let context = tokio::task::spawn_blocking(move || {
        crate::api::config::get_api_request_context_for_profile(Some(&profile_name))
    })
    .await
    .map_err(map_spawn_error)?
    .map_err(|error| Error::from_reason(error.reason.clone()))?;

    snow_providers::video_upload::upload_video_for_profile(
        context.database_path,
        context.api_config,
        context.custom_headers,
        file_name,
        mime_type,
        file_path,
        data,
        upload_id,
    )
    .await
}

/// 取消指定 upload_id 的在途视频上传（中止底层 HTTP 请求）。
#[napi]
pub async fn cancel_chat_video_upload(upload_id: String) -> bool {
    snow_providers::video_upload::cancel_upload_task(upload_id.trim())
}

/// 重试错误分类的默认关键词（UI 预填用，单一来源在 api::retry）。
#[napi]
pub fn get_retry_defaults() -> napi::Result<String> {
    Ok(crate::api::retry::retry_defaults_json())
}

#[napi]
pub async fn upsert_api_config(config: ApiConfigInput) -> napi::Result<()> {
    tokio::task::spawn_blocking(move || crate::storage::upsert_api_config(config))
        .await
        .map_err(map_spawn_error)?
}

#[napi]
pub async fn delete_api_config(profile_name: String) -> napi::Result<()> {
    tokio::task::spawn_blocking(move || crate::storage::delete_api_config(profile_name))
        .await
        .map_err(map_spawn_error)?
}

/// 重排 API 档案（设置页表格 / 模型菜单渠道列表的拖拽与上移下移）：
/// 按给定档案名顺序重写 sort_order。
#[napi]
pub async fn reorder_api_configs(ordered_profile_names: Vec<String>) -> napi::Result<()> {
    tokio::task::spawn_blocking(move || crate::storage::reorder_api_configs(ordered_profile_names))
        .await
        .map_err(map_spawn_error)?
}

/// 导出选中配置为迁移文档（含明文密钥），文件写入由主进程完成。
#[napi]
pub async fn export_api_configs(profile_names: Vec<String>) -> napi::Result<ApiConfigExportResult> {
    tokio::task::spawn_blocking(move || crate::storage::export_api_configs(profile_names))
        .await
        .map_err(map_spawn_error)?
}

/// 解析导入文件并返回预览信息（不写库）。
#[napi]
pub async fn inspect_api_config_import(
    payload_json: String,
) -> napi::Result<ApiConfigImportPreview> {
    tokio::task::spawn_blocking(move || crate::storage::inspect_api_config_import(payload_json))
        .await
        .map_err(map_spawn_error)?
}

/// 执行导入；conflict_strategy 为 "overwrite" 或 "duplicate"。
#[napi]
pub async fn import_api_configs(
    payload_json: String,
    conflict_strategy: String,
) -> napi::Result<ApiConfigImportOutcome> {
    tokio::task::spawn_blocking(move || {
        crate::storage::import_api_configs(payload_json, conflict_strategy)
    })
    .await
    .map_err(map_spawn_error)?
}

#[napi]
pub async fn list_system_prompts() -> napi::Result<Vec<SystemPromptItemRecord>> {
    tokio::task::spawn_blocking(crate::storage::list_system_prompts)
        .await
        .map_err(map_spawn_error)?
}

#[napi]
pub async fn upsert_system_prompt(item: SystemPromptItemInput) -> napi::Result<()> {
    tokio::task::spawn_blocking(move || crate::storage::upsert_system_prompt(item))
        .await
        .map_err(map_spawn_error)?
}

#[napi]
pub async fn delete_system_prompt(prompt_id: String) -> napi::Result<()> {
    tokio::task::spawn_blocking(move || crate::storage::delete_system_prompt(prompt_id))
        .await
        .map_err(map_spawn_error)?
}

#[napi]
pub async fn list_custom_header_schemes() -> napi::Result<Vec<CustomHeaderSchemeRecord>> {
    tokio::task::spawn_blocking(crate::storage::list_custom_header_schemes)
        .await
        .map_err(map_spawn_error)?
}

#[napi]
pub async fn upsert_custom_header_scheme(item: CustomHeaderSchemeInput) -> napi::Result<()> {
    tokio::task::spawn_blocking(move || crate::storage::upsert_custom_header_scheme(item))
        .await
        .map_err(map_spawn_error)?
}

#[napi]
pub async fn delete_custom_header_scheme(scheme_id: String) -> napi::Result<()> {
    tokio::task::spawn_blocking(move || crate::storage::delete_custom_header_scheme(scheme_id))
        .await
        .map_err(map_spawn_error)?
}

/// 导出全部系统提示词为迁移文档，文件写入由主进程完成。
#[napi]
pub async fn export_system_prompts() -> napi::Result<SystemPromptExportResult> {
    tokio::task::spawn_blocking(crate::storage::export_system_prompts)
        .await
        .map_err(map_spawn_error)?
}

/// 解析系统提示词导入文件并返回预览信息（不写库）。
#[napi]
pub async fn inspect_system_prompt_import(
    payload_json: String,
) -> napi::Result<SystemPromptImportPreview> {
    tokio::task::spawn_blocking(move || crate::storage::inspect_system_prompt_import(payload_json))
        .await
        .map_err(map_spawn_error)?
}

/// 执行系统提示词导入；conflict_strategy 为 "overwrite" 或 "duplicate"。
#[napi]
pub async fn import_system_prompts(
    payload_json: String,
    conflict_strategy: String,
) -> napi::Result<SystemPromptImportOutcome> {
    tokio::task::spawn_blocking(move || {
        crate::storage::import_system_prompts(payload_json, conflict_strategy)
    })
    .await
    .map_err(map_spawn_error)?
}

/// 导出全部自定义请求头方案为迁移文档，文件写入由主进程完成。
#[napi]
pub async fn export_custom_header_schemes() -> napi::Result<CustomHeaderExportResult> {
    tokio::task::spawn_blocking(crate::storage::export_custom_header_schemes)
        .await
        .map_err(map_spawn_error)?
}

/// 解析自定义请求头导入文件并返回预览信息（不写库）。
#[napi]
pub async fn inspect_custom_header_import(
    payload_json: String,
) -> napi::Result<CustomHeaderImportPreview> {
    tokio::task::spawn_blocking(move || {
        crate::storage::inspect_custom_header_import(payload_json)
    })
    .await
    .map_err(map_spawn_error)?
}

/// 执行自定义请求头导入；conflict_strategy 为 "overwrite" 或 "duplicate"。
#[napi]
pub async fn import_custom_header_schemes(
    payload_json: String,
    conflict_strategy: String,
) -> napi::Result<CustomHeaderImportOutcome> {
    tokio::task::spawn_blocking(move || {
        crate::storage::import_custom_header_schemes(payload_json, conflict_strategy)
    })
    .await
    .map_err(map_spawn_error)?
}
