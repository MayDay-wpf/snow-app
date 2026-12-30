//! KIMI 兼容的视频文件上传（POST /files, purpose=video）与 video_url 引用解析。
//!
//! 本地消息始终保留 `@@media:upload/...@@` 供预览与归档；远端引用按
//! (upload_url, api_key, content_hash) 缓存到内存与 system_settings，
//! 请求组装前映射为 Chat Completions 的 `video_url` 内容块。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use base64::Engine;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use reqwest::header::{HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION};
use serde_json::{json, Value};
use tokio::io::AsyncReadExt;
use tokio::sync::Mutex as AsyncMutex;
use tokio_util::sync::CancellationToken;

use snow_storage::chat_conversations::ChatContextMessage;
use snow_storage::media::{
    media_kind_and_format_for_mime, media_type_for_media_upload_path, resolve_chat_asset_path,
    upload_root_for, ChatMediaKind,
};
use snow_storage_core::models::ApiConfigRecord;
use snow_storage_core::system_settings::{get_system_setting_value, set_system_setting};

const CACHE_SETTING_PREFIX: &str = "video_upload_cache.";
const UPLOAD_TIMEOUT_SECS: u64 = 600;
const MAX_MEMORY_CACHE_ENTRIES: usize = 2048;

#[derive(Clone, Debug)]
pub struct VideoUploadSettings {
    pub upload_url: String,
}

#[napi(object)]
pub struct ChatVideoUploadInput {
    pub profile_name: String,
    pub file_name: String,
    pub mime_type: Option<String>,
    pub file_path: Option<String>,
    pub data: Option<Uint8Array>,
    pub upload_id: Option<String>,
}

#[napi(object)]
pub struct ChatVideoUploadResult {
    pub local_source: String,
    pub remote_url: String,
    pub file_id: String,
    pub size_bytes: i64,
    pub cached: bool,
    pub cancelled: bool,
}

#[derive(Clone, Debug)]
struct CachedRemoteVideo {
    remote_url: String,
    file_id: String,
}

struct VideoFileMeta {
    file_name: String,
    ext: String,
    mime_type: String,
}

fn memory_cache() -> &'static Mutex<HashMap<String, CachedRemoteVideo>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedRemoteVideo>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn in_flight_locks() -> &'static Mutex<HashMap<String, Arc<AsyncMutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cancel_tokens() -> &'static Mutex<HashMap<String, CancellationToken>> {
    static TOKENS: OnceLock<Mutex<HashMap<String, CancellationToken>>> = OnceLock::new();
    TOKENS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn cancel_upload_task(upload_id: &str) -> bool {
    if upload_id.is_empty() {
        return false;
    }
    let token = cancel_tokens()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(upload_id)
        .cloned();
    match token {
        Some(token) => {
            token.cancel();
            true
        }
        None => false,
    }
}

struct UploadTokenGuard {
    upload_id: Option<String>,
}

impl Drop for UploadTokenGuard {
    fn drop(&mut self) {
        if let Some(id) = self.upload_id.take() {
            cancel_tokens()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&id);
        }
    }
}

fn cancelled_upload_result() -> ChatVideoUploadResult {
    ChatVideoUploadResult {
        local_source: String::new(),
        remote_url: String::new(),
        file_id: String::new(),
        size_bytes: 0,
        cached: false,
        cancelled: true,
    }
}

pub fn resolve_video_upload_settings(api_config: &ApiConfigRecord) -> Option<VideoUploadSettings> {
    let parsed: Value = serde_json::from_str(&api_config.config_json).ok()?;
    let snowcfg = parsed.get("snowcfg")?;
    if snowcfg.get("supportsVideo").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let upload_url = snowcfg
        .get("videoUploadUrl")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if upload_url.is_empty() {
        return None;
    }
    Some(VideoUploadSettings { upload_url })
}

fn validate_upload_url(upload_url: &str) -> Result<()> {
    let parsed = url::Url::parse(upload_url)
        .map_err(|error| Error::from_reason(format!("Invalid video upload URL: {error}")))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(Error::from_reason(
            "Video upload URL must use http or https".to_string(),
        ));
    }
    Ok(())
}

pub fn extract_media_tag_values(content: &str) -> Vec<String> {
    const PREFIX: &str = "@@media:";
    let mut values = Vec::new();
    let mut rest = content;
    while let Some(start) = rest.find(PREFIX) {
        let after = &rest[start + PREFIX.len()..];
        let Some(end) = after.find("@@") else {
            break;
        };
        values.push(after[..end].trim().to_string());
        rest = &after[end + 2..];
    }
    values
}

/// 把已有远端引用的 `@@media:...@@` 从文本中剥离，返回对应的远端视频 URL 列表。
pub fn strip_remote_video_tags(
    content: &str,
    remote_videos: &HashMap<String, String>,
    allow_remote_video: bool,
) -> (String, Vec<String>) {
    const PREFIX: &str = "@@media:";
    if !allow_remote_video || remote_videos.is_empty() || !content.contains(PREFIX) {
        return (content.to_string(), Vec::new());
    }
    let mut text = String::with_capacity(content.len());
    let mut urls = Vec::new();
    let mut rest = content;
    while let Some(start) = rest.find(PREFIX) {
        text.push_str(&rest[..start]);
        let after = &rest[start + PREFIX.len()..];
        let Some(end) = after.find("@@") else {
            text.push_str(&rest[start..]);
            return (text, urls);
        };
        let raw_value = &after[..end];
        let full_end = start + PREFIX.len() + end + 2;
        if let Some(url) = remote_videos.get(raw_value.trim()).filter(|u| !u.is_empty()) {
            text.push(' ');
            urls.push(url.clone());
        } else {
            text.push_str(&rest[start..full_end]);
        }
        rest = &rest[full_end..];
    }
    text.push_str(rest);
    (text, urls)
}

fn clean_upload_file_name(raw: &str) -> String {
    let base = Path::new(raw.trim())
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(raw.trim());
    let cleaned: String = base
        .chars()
        .filter(|ch| *ch != '\r' && *ch != '\n' && *ch != '"')
        .collect();
    if cleaned.is_empty() {
        "video.mp4".to_string()
    } else {
        cleaned
    }
}

fn resolve_video_meta(raw_name: &str, declared_mime: Option<&str>) -> VideoFileMeta {
    let clean_name = clean_upload_file_name(raw_name);
    let ext_hint = Path::new(&clean_name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("");
    if let Some((ChatMediaKind::Video, mime, ext)) = media_type_for_media_upload_path(&clean_name) {
        let name = if ext_hint.is_empty() {
            format!("{clean_name}.{ext}")
        } else {
            clean_name
        };
        return VideoFileMeta {
            file_name: name,
            ext: ext.to_string(),
            mime_type: mime.to_string(),
        };
    }
    if let Some(mime) = declared_mime {
        if let Some((ChatMediaKind::Video, canonical_mime, ext)) =
            media_kind_and_format_for_mime(mime)
        {
            return VideoFileMeta {
                file_name: format!("{clean_name}.{ext}"),
                ext: ext.to_string(),
                mime_type: canonical_mime.to_string(),
            };
        }
    }
    VideoFileMeta {
        file_name: clean_name,
        ext: "mp4".to_string(),
        mime_type: "video/mp4".to_string(),
    }
}

fn cache_setting_code(upload_url: &str, api_key: &str, content_hash: &str) -> String {
    let digest = blake3::hash(format!("{upload_url}\0{api_key}\0{content_hash}").as_bytes());
    format!("{CACHE_SETTING_PREFIX}{}", digest.to_hex())
}

fn memory_cache_get(key: &str) -> Option<CachedRemoteVideo> {
    memory_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(key)
        .cloned()
}

fn memory_cache_put(key: &str, entry: &CachedRemoteVideo) {
    let mut cache = memory_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if cache.len() >= MAX_MEMORY_CACHE_ENTRIES && !cache.contains_key(key) {
        cache.clear();
    }
    cache.insert(key.to_string(), entry.clone());
}

async fn read_db_cache(
    database_path: &Path,
    setting_code: &str,
) -> Option<CachedRemoteVideo> {
    let path = database_path.to_path_buf();
    let code = setting_code.to_string();
    let raw = tokio::task::spawn_blocking(move || get_system_setting_value(&path, &code))
        .await
        .ok()?
        .ok()
        .flatten()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let remote_url = value
        .get("remoteUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let file_id = value
        .get("fileId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Some(CachedRemoteVideo {
        remote_url,
        file_id,
    })
}

async fn write_db_cache(
    database_path: &Path,
    setting_code: &str,
    entry: &CachedRemoteVideo,
) {
    let path = database_path.to_path_buf();
    let code = setting_code.to_string();
    let payload = json!({
        "remoteUrl": entry.remote_url,
        "fileId": entry.file_id,
    })
    .to_string();
    let _ = tokio::task::spawn_blocking(move || {
        set_system_setting(&path, "Video Upload Cache", &code, &payload)
    })
    .await;
}

fn lock_for_cache_key(cache_key: &str) -> Arc<AsyncMutex<()>> {
    let mut locks = in_flight_locks()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if locks.len() >= MAX_MEMORY_CACHE_ENTRIES * 4 {
        // 仅清理当前无人持有的锁（strong_count == 1 表示无在途任务引用）。
        locks.retain(|_, lock| Arc::strong_count(lock) > 1);
    }
    locks
        .entry(cache_key.to_string())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone()
}

fn extract_nested_string(value: &Value, paths: &[&[&str]]) -> Option<String> {
    for path in paths {
        let mut current = value;
        let mut found = true;
        for key in *path {
            match current.get(key) {
                Some(next) => current = next,
                None => {
                    found = false;
                    break;
                }
            }
        }
        if !found {
            continue;
        }
        if let Some(text) = current.as_str() {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn body_snippet(body: &[u8]) -> String {
    let prefix = &body[..body.len().min(4096)];
    String::from_utf8_lossy(prefix)
        .chars()
        .take(500)
        .collect::<String>()
}

async fn send_video_upload(
    client: &reqwest::Client,
    settings: &VideoUploadSettings,
    api_key: &str,
    custom_headers: &HashMap<String, String>,
    meta: &VideoFileMeta,
    bytes: Vec<u8>,
    cancel_token: Option<&CancellationToken>,
) -> Result<CachedRemoteVideo> {
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    let trimmed_key = api_key.trim();
    if !trimmed_key.is_empty() {
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {trimmed_key}"))
                .map_err(|error| Error::from_reason(format!("Invalid API key header: {error}")))?,
        );
    }
    crate::common::inject_custom_headers(
        &mut headers,
        custom_headers,
        &[
            "content-type",
            "content-length",
            "accept-encoding",
            "authorization",
        ],
    )?;

    let part = reqwest::multipart::Part::bytes(bytes)
        .file_name(meta.file_name.clone())
        .mime_str(&meta.mime_type)
        .map_err(|error| Error::from_reason(format!("Invalid video MIME type: {error}")))?;
    let form = reqwest::multipart::Form::new()
        .text("purpose", "video")
        .part("file", part);

    let request = client
        .post(&settings.upload_url)
        .headers(headers)
        .multipart(form)
        .timeout(Duration::from_secs(UPLOAD_TIMEOUT_SECS));

    let send_future = request.send();
    let response = match cancel_token {
        Some(token) => {
            tokio::select! {
                _ = token.cancelled() => return Err(Error::from_reason("Video upload cancelled")),
                result = send_future => result,
            }
        }
        None => send_future.await,
    }
    .map_err(|error| Error::from_reason(format!("Video upload request failed: {error}")))?;

    let status = response.status();
    let body_future = response.bytes();
    let body = match cancel_token {
        Some(token) => {
            tokio::select! {
                _ = token.cancelled() => return Err(Error::from_reason("Video upload cancelled")),
                result = body_future => result,
            }
        }
        None => body_future.await,
    }
    .map_err(|error| Error::from_reason(format!("Failed to read video upload response: {error}")))?;

    let parsed: Option<Value> = serde_json::from_slice(&body).ok();
    if !status.is_success() {
        let detail = parsed
            .as_ref()
            .and_then(|value| {
                extract_nested_string(value, &[&["error", "message"], &["message"]])
            })
            .unwrap_or_else(|| body_snippet(&body));
        return Err(Error::from_reason(format!(
            "Video upload failed (HTTP {status}): {detail}"
        )));
    }

    let value = parsed.ok_or_else(|| {
        Error::from_reason(format!(
            "Video upload response is not valid JSON: {}",
            body_snippet(&body)
        ))
    })?;
    let id = extract_nested_string(&value, &[&["id"], &["data", "id"], &["file", "id"], &["file_id"]]);
    if let Some(id) = id {
        let remote_url = if id.starts_with("ms://")
            || id.starts_with("http://")
            || id.starts_with("https://")
        {
            id.clone()
        } else {
            format!("ms://{id}")
        };
        let file_id = id.strip_prefix("ms://").unwrap_or(&id).to_string();
        return Ok(CachedRemoteVideo {
            remote_url,
            file_id,
        });
    }
    if let Some(direct_url) = extract_nested_string(
        &value,
        &[&["url"], &["video_url"], &["data", "url"]],
    ) {
        return Ok(CachedRemoteVideo {
            remote_url: direct_url.clone(),
            file_id: direct_url,
        });
    }

    Err(Error::from_reason(format!(
        "Video upload response did not contain file id or url: {}",
        body_snippet(&body)
    )))
}

struct EnsureUploadParams<'a> {
    database_path: &'a Path,
    api_config: &'a ApiConfigRecord,
    custom_headers: &'a HashMap<String, String>,
    settings: &'a VideoUploadSettings,
    meta: &'a VideoFileMeta,
    bytes: Vec<u8>,
    client: &'a reqwest::Client,
    cancel_token: Option<&'a CancellationToken>,
}

async fn ensure_uploaded_remote_video(
    params: EnsureUploadParams<'_>,
) -> Result<(CachedRemoteVideo, bool)> {
    let content_hash = blake3::hash(&params.bytes).to_hex().to_string();
    let setting_code = cache_setting_code(
        &params.settings.upload_url,
        params.api_config.api_key.trim(),
        &content_hash,
    );

    if let Some(hit) = memory_cache_get(&setting_code) {
        return Ok((hit, true));
    }

    let key_lock = lock_for_cache_key(&setting_code);
    let lock_future = key_lock.lock();
    let _guard = match params.cancel_token {
        Some(token) => {
            tokio::select! {
                _ = token.cancelled() => return Err(Error::from_reason("Video upload cancelled")),
                guard = lock_future => guard,
            }
        }
        None => lock_future.await,
    };

    if let Some(hit) = memory_cache_get(&setting_code) {
        return Ok((hit, true));
    }
    if let Some(hit) = read_db_cache(params.database_path, &setting_code).await {
        memory_cache_put(&setting_code, &hit);
        return Ok((hit, true));
    }

    let uploaded = send_video_upload(
        params.client,
        params.settings,
        params.api_config.api_key.as_str(),
        params.custom_headers,
        params.meta,
        params.bytes,
        params.cancel_token,
    )
    .await?;

    memory_cache_put(&setting_code, &uploaded);
    write_db_cache(params.database_path, &setting_code, &uploaded).await;
    Ok((uploaded, false))
}

/// 输入框粘贴/选择视频时调用的即时上传入口（由 snow-exports 的 async napi 函数调用）。
pub async fn upload_video_for_profile(
    database_path: PathBuf,
    api_config: ApiConfigRecord,
    mut custom_headers: HashMap<String, String>,
    file_name: String,
    mime_type: Option<String>,
    file_path: Option<String>,
    data: Option<Vec<u8>>,
    upload_id: Option<String>,
) -> Result<ChatVideoUploadResult> {
    let mut registered_id: Option<String> = None;
    let mut cancel_token_owned: Option<CancellationToken> = None;
    if let Some(id) = upload_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let token = CancellationToken::new();
        cancel_tokens()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(id.to_string(), token.clone());
        registered_id = Some(id.to_string());
        cancel_token_owned = Some(token);
    }
    let _token_guard = UploadTokenGuard {
        upload_id: registered_id,
    };
    let cancel_token_ref = cancel_token_owned.as_ref();
    if cancel_token_ref.is_some_and(|token| token.is_cancelled()) {
        return Ok(cancelled_upload_result());
    }

    let settings = resolve_video_upload_settings(&api_config).ok_or_else(|| {
        Error::from_reason("Video upload is disabled or videoUploadUrl is empty")
    })?;
    validate_upload_url(&settings.upload_url)?;

    let api_config = crate::api::oauth::provider::refresh_if_needed(api_config).await?;
    crate::api::oauth::provider::apply_request_headers(&api_config, &mut custom_headers);

    let trimmed_path = file_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let bytes = if let Some(path_str) = trimmed_path {
        let resolved_path = resolve_chat_asset_path(&database_path, path_str);
        tokio::fs::read(&resolved_path).await.map_err(|error| {
            Error::from_reason(format!(
                "Failed to read video file '{}': {error}",
                resolved_path.display()
            ))
        })?
    } else {
        data.unwrap_or_default()
    };
    if bytes.is_empty() {
        return Err(Error::from_reason("Video file is empty"));
    }

    let fallback_name = trimmed_path
        .and_then(|value| Path::new(value).file_name())
        .and_then(|name| name.to_str())
        .unwrap_or("video.mp4");
    let raw_name = if file_name.trim().is_empty() {
        fallback_name
    } else {
        file_name.trim()
    };
    let meta = resolve_video_meta(raw_name, mime_type.as_deref());
    let size_bytes = bytes.len();
    let content_hash = blake3::hash(&bytes).to_hex().to_string();

    let db_for_root = database_path.clone();
    let upload_root = tokio::task::spawn_blocking(move || upload_root_for(&db_for_root))
        .await
        .map_err(|error| Error::from_reason(format!("Upload root task failed: {error}")))?;
    let date_dir_name = chrono::Local::now().format("%Y-%m-%d").to_string();
    let date_dir = upload_root.join(&date_dir_name);
    tokio::fs::create_dir_all(&date_dir).await.map_err(|error| {
        Error::from_reason(format!("Failed to create upload directory: {error}"))
    })?;
    let local_file_name = format!("{}.{}", content_hash, meta.ext);
    let target_path = date_dir.join(&local_file_name);
    let target_exists = tokio::fs::metadata(&target_path).await.is_ok();
    if !target_exists {
        tokio::fs::write(&target_path, &bytes).await.map_err(|error| {
            Error::from_reason(format!("Failed to save local video copy: {error}"))
        })?;
    }
    let local_source = format!("upload/{date_dir_name}/{local_file_name}");

    let db_for_index = database_path.clone();
    let src_for_index = local_source.clone();
    let mime_for_index = meta.mime_type.clone();
    let _ = tokio::task::spawn_blocking(move || {
        snow_storage::media_library::index_uploaded_media_asset(
            &db_for_index,
            &src_for_index,
            "video",
            &mime_for_index,
            size_bytes,
            None,
        )
    })
    .await;

    let client = crate::api::http_client::build_proxied_client_for(Some(
        api_config.proxy_id.as_str(),
    ))
    .await
    .map_err(|error| Error::from_reason(format!("Failed to create HTTP client: {error}")))?;

    let upload_result = ensure_uploaded_remote_video(EnsureUploadParams {
        database_path: &database_path,
        api_config: &api_config,
        custom_headers: &custom_headers,
        settings: &settings,
        meta: &meta,
        bytes,
        client: &client,
        cancel_token: cancel_token_ref,
    })
    .await;
    if cancel_token_ref.is_some_and(|token| token.is_cancelled()) {
        return Ok(cancelled_upload_result());
    }
    let (uploaded, cached) = upload_result?;

    Ok(ChatVideoUploadResult {
        local_source,
        remote_url: uploaded.remote_url,
        file_id: uploaded.file_id,
        size_bytes: size_bytes as i64,
        cached,
        cancelled: false,
    })
}

async fn hash_file_async(path: &Path) -> Option<String> {
    let mut file = tokio::fs::File::open(path).await.ok()?;
    let mut hasher = blake3::Hasher::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let read = file.read(&mut buffer).await.ok()?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Some(hasher.finalize().to_hex().to_string())
}

/// 发送前为 Chat Completions 准备 `@@media:` 标签值 -> 远端视频 URL 的映射。
/// 优先命中即时上传的缓存；未上传过的历史本地视频按需补传一次。
pub async fn prepare_remote_video_urls(
    messages: &[ChatContextMessage],
    database_path: &Path,
    api_config: &ApiConfigRecord,
    custom_headers: &HashMap<String, String>,
    client: &reqwest::Client,
    skip_media_parsing: bool,
    cancel_token: Option<&CancellationToken>,
) -> Result<HashMap<String, String>> {
    let mut result = HashMap::new();
    let Some(settings) = resolve_video_upload_settings(api_config) else {
        return Ok(result);
    };
    if skip_media_parsing || snow_runtime::ephemeral::is_active() {
        return Ok(result);
    }
    validate_upload_url(&settings.upload_url)?;

    let mut tag_values = Vec::new();
    let mut seen = HashSet::new();
    for message in messages {
        if message.role.trim() != "user" {
            continue;
        }
        for value in extract_media_tag_values(&message.content) {
            if !value.is_empty() && seen.insert(value.clone()) {
                tag_values.push(value);
            }
        }
    }
    if tag_values.is_empty() {
        return Ok(result);
    }

    for tag_value in tag_values {
        if let Some((bytes, meta)) = decode_inline_video_tag(&tag_value) {
            let (uploaded, _) = ensure_uploaded_remote_video(EnsureUploadParams {
                database_path,
                api_config,
                custom_headers,
                settings: &settings,
                meta: &meta,
                bytes,
                client,
                cancel_token,
            })
            .await?;
            result.insert(tag_value, uploaded.remote_url);
            continue;
        }

        let Some((ChatMediaKind::Video, canonical_mime, _)) =
            media_type_for_media_upload_path(&tag_value)
        else {
            continue;
        };
        let file_path = resolve_chat_asset_path(database_path, &tag_value);
        let Some(content_hash) = hash_file_async(&file_path).await else {
            // 本地文件缺失时保持既有降级逻辑，不阻断整轮对话。
            continue;
        };
        let setting_code = cache_setting_code(
            &settings.upload_url,
            api_config.api_key.trim(),
            &content_hash,
        );

        let cached_entry = if let Some(hit) = memory_cache_get(&setting_code) {
            Some((hit, true))
        } else if let Some(hit) = read_db_cache(database_path, &setting_code).await {
            memory_cache_put(&setting_code, &hit);
            Some((hit, true))
        } else {
            None
        };

        let (uploaded, _) = if let Some(hit) = cached_entry {
            hit
        } else {
            let Ok(bytes) = tokio::fs::read(&file_path).await else {
                continue;
            };
            let file_name = Path::new(&tag_value)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("video.mp4")
                .to_string();
            let meta = VideoFileMeta {
                file_name: clean_upload_file_name(&file_name),
                ext: Path::new(&file_name)
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .unwrap_or("mp4")
                    .to_ascii_lowercase(),
                mime_type: canonical_mime.to_string(),
            };
            ensure_uploaded_remote_video(EnsureUploadParams {
                database_path,
                api_config,
                custom_headers,
                settings: &settings,
                meta: &meta,
                bytes,
                client,
                cancel_token,
            })
            .await?
        };
        result.insert(tag_value, uploaded.remote_url);
    }

    Ok(result)
}

fn decode_inline_video_tag(value: &str) -> Option<(Vec<u8>, VideoFileMeta)> {
    let (header, payload) = value.strip_prefix("data:")?.split_once(',')?;
    let mime = header.strip_suffix(";base64")?.trim();
    let Some((ChatMediaKind::Video, canonical_mime, ext)) =
        media_kind_and_format_for_mime(mime)
    else {
        return None;
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload.trim())
        .ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some((
        bytes,
        VideoFileMeta {
            file_name: format!("video.{ext}"),
            ext: ext.to_string(),
            mime_type: canonical_mime.to_string(),
        },
    ))
}
