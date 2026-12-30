use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use base64::Engine;
use chrono;
use napi::bindgen_prelude::*;

#[derive(Clone, Debug)]
pub struct ChatImage {
    pub media_type: String,
    pub data: String,
    pub data_url: String,
    /// 磁盘相对路径（相对上传/图库根目录，例如 `upload/2026-07-25/hash.png`）。
    /// 消息持久化时内联 base64 会被写入 upload 目录、标签改为相对路径；
    /// 仍以内联 data URL 形式存在（未持久化）的图片此字段为 None。
    pub source: Option<String>,
    /// 解析出的绝对磁盘路径；提示模型时用，避免相对路径歧义。
    pub absolute_path: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatMediaKind {
    Video,
    Audio,
}

impl ChatMediaKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ChatMediaKind::Video => "video",
            ChatMediaKind::Audio => "audio",
        }
    }
}

#[derive(Clone, Debug)]
pub struct ChatMedia {
    pub kind: ChatMediaKind,
    pub media_type: String,
    pub format: String,
    pub data: String,
    pub data_url: String,
    pub source: Option<String>,
    /// 解析出的绝对磁盘路径；内联媒体为 None。
    pub absolute_path: Option<String>,
}

/// 音视频内联附件上限（字节，20 MiB）。
pub const MAX_INLINE_MEDIA_BYTES: usize = 20 * 1024 * 1024;

/// 落盘/解析失败后的媒体占位：base64 绝不留在正文里。
pub const OMITTED_MEDIA_MARKER: &str = "[media omitted: payload could not be persisted]";

/// 单张内联图片随请求发送的 data URL 上限（字符数）。
///
/// 请求路径本会把图片降采样到长边 1568px / ≤1MB；超过上限说明降采样没生效
/// （GIF/WebP/BMP、解码失败或落盘副本异常）。此时继续内联会让上游把 base64
/// 当普通文本计 token（几 MB 即百万级），因此降级为文本引用。
pub const MAX_INLINE_IMAGE_DATA_URL_CHARS: usize = 1_500_000;

/// 落盘失败时可以原样保留的内联图片阈值：更短的多为文本里字面出现的伪标签，
/// 保留可避免破坏普通文本；超过则认为是真实大图，必须剥离。
pub const MAX_PRESERVED_IMAGE_DATA_URL_CHARS: usize = 8 * 1024;

/// 落盘/解析失败后的图片占位：base64 绝不留在正文里。
pub const OMITTED_IMAGE_MARKER: &str = "[image omitted: payload could not be persisted]";

/// 内联图片标签值是否大到不能留在正文（落盘/解码失败时使用）。
pub fn is_oversized_inline_image_value(value: &str) -> bool {
    value.starts_with("data:") && value.len() > MAX_PRESERVED_IMAGE_DATA_URL_CHARS
}

/// 发送前规整图片块：模型不支持视觉、或单图 data URL 超过
/// [`MAX_INLINE_IMAGE_DATA_URL_CHARS`] 时，把图片从多模态块移除并补一条文本
/// 引用，避免把 base64 当正文发出（上游按文本 token 计数会直接超限）。
pub fn guard_inline_images(
    text: String,
    images: Vec<ChatImage>,
    supports_vision: bool,
) -> (String, Vec<ChatImage>) {
    if images.is_empty() {
        return (text, images);
    }
    let total = images.len();
    let mut kept = Vec::with_capacity(total);
    let mut notes: Vec<String> = Vec::new();
    for (position, image) in images.into_iter().enumerate() {
        if supports_vision && image.data_url.len() <= MAX_INLINE_IMAGE_DATA_URL_CHARS {
            kept.push(image);
            continue;
        }
        notes.push(omitted_image_note(position + 1, total, &image, supports_vision));
    }
    if notes.is_empty() {
        return (text, kept);
    }
    let mut merged = text;
    for note in notes {
        if !merged.is_empty() {
            merged.push('\n');
        }
        merged.push_str(&note);
    }
    (merged, kept)
}

/// 逐条规整工具结果里的图片块，见 [`guard_inline_images`]。
pub fn guard_tool_result_images(
    results: &mut [crate::tool_messages::ParsedToolResult],
    supports_vision: bool,
) {
    for result in results {
        let (text, images) = guard_inline_images(
            std::mem::take(&mut result.text),
            std::mem::take(&mut result.images),
            supports_vision,
        );
        result.text = text;
        result.images = images;
    }
}

/// 图片降级为文本引用时的说明：保留路径，模型可按需重新读取。
fn omitted_image_note(index: usize, total: usize, image: &ChatImage, supports_vision: bool) -> String {
    let location = match image
        .absolute_path
        .as_deref()
        .or(image.source.as_deref())
    {
        Some(path) => path.to_string(),
        None => format!("inline {} attachment", image.media_type),
    };
    if !supports_vision {
        return format!(
            "[Image #{index}/{total} not sent: the active model does not support vision ({location}). Use imagegen-image-describe if you need its content.]"
        );
    }
    format!(
        "[Image #{index}/{total} not inlined: payload exceeds the safe inline size ({location}). Use imagegen-image-describe or a vision-capable model to inspect it.]"
    )
}

/// 解析 `@@image:` 标签值为图片。
///
/// `for_request = true` 时用于组装发往模型的请求：超限图片换成降采样副本
/// （见 [`super::image_optimize`]），`source` 仍指向磁盘原图；界面显示与
/// 远控取图传 `false`，始终返回原图。
pub(super) fn parse_image_tag_value(
    value: &str,
    database_path: &Path,
    for_request: bool,
) -> Result<Option<ChatImage>> {
    let value = value.trim();
    if value.starts_with("data:") {
        return Ok(parse_base64_image_data_url(value, for_request));
    }

    // Reject obviously invalid paths that are not real file references.
    // AI may output literal template strings like "{}" or placeholders
    // after reading source code containing @@image:{}@@ format strings.
    if value.is_empty() || value.contains('{') || !value.contains('/') {
        return Ok(None);
    }

    let relative_path = value;
    let file_path = resolve_chat_asset_path(database_path, relative_path);

    // Silently skip unreadable files instead of failing the entire request.
    // A stale or invalid image reference should not block the conversation.
    let bytes = match fs::read(&file_path) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(None),
    };
    if bytes.is_empty() {
        return Ok(None);
    }

    // 仅接受真实图片文件（按内容魔数嗅探，扩展名声明仅作参考——聊天工具
    // 保存的 `.jpg` 经常实为 PNG）；文本文件被引用时保留原文，避免上游
    // 视觉模型报 "cannot identify image file" 400。
    let media_type = match sniff_image_media_type(&bytes) {
        Some(actual) => actual,
        None => return Ok(None),
    };
    let source = Some(relative_path.to_string());
    let absolute_path = Some(file_path.to_string_lossy().replace('\\', "/"));
    if let Some(image) = request_copy(&bytes, media_type, for_request, &source, &absolute_path) {
        return Ok(Some(image));
    }
    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let data_url = format!("data:{};base64,{}", media_type, data);

    Ok(Some(ChatImage {
        media_type: media_type.to_string(),
        data,
        data_url,
        source,
        absolute_path,
    }))
}

/// 请求路径下返回降采样副本；无需压缩或非请求路径返回 None（调用方用原图）。
fn request_copy(
    bytes: &[u8],
    media_type: &str,
    for_request: bool,
    source: &Option<String>,
    absolute_path: &Option<String>,
) -> Option<ChatImage> {
    if !for_request {
        return None;
    }
    let optimized = crate::image_optimize::optimize_for_request(bytes, media_type)?;
    let data_url = format!("data:{};base64,{}", optimized.media_type, optimized.data);
    Some(ChatImage {
        media_type: optimized.media_type.to_string(),
        data: optimized.data,
        data_url,
        source: source.clone(),
        absolute_path: absolute_path.clone(),
    })
}

fn parse_base64_image_data_url(data_url: &str, for_request: bool) -> Option<ChatImage> {
    let value = data_url.trim();
    let (metadata, data) = value.strip_prefix("data:")?.split_once(',')?;
    let media_type = metadata.strip_suffix(";base64")?.trim();
    let data = data.trim();

    if media_type.len() <= "image/".len() || !media_type.starts_with("image/") || data.is_empty() {
        return None;
    }

    // 先与上游用相同标准解码器拦截非法 base64，再按内容魔数嗅探真实格式；
    // 仅可解码不足以证明是图片（如文本中的伪标签 `@@image:data:image/png;base64,YQ==@@`），
    // 否则上游视觉模型报 "cannot identify image file" 400。声明的 MIME 仅作
    // 参考，实际以嗅探结果为准（`.jpg` 实为 PNG 时修正 media_type 与 data_url）。
    let decoded = base64::engine::general_purpose::STANDARD.decode(data).ok()?;
    let actual_media_type = sniff_image_media_type(&decoded)?;
    if let Some(image) = request_copy(&decoded, actual_media_type, for_request, &None, &None) {
        return Some(image);
    }

    let data_url = format!("data:{};base64,{}", actual_media_type, data);

    Some(ChatImage {
        media_type: actual_media_type.to_string(),
        data: data.to_string(),
        data_url,
        source: None,
        absolute_path: None,
    })
}

/// 嗅探字节流的真实图片格式（魔数优先于声明的 media_type）。
///
/// 聊天工具保存的图片扩展名经常与实际内容不符（如 `.jpg` 实为 PNG）：
/// 前端按扩展名猜出的 data URL MIME 是错的，若只按声明校验魔数，这类
/// 图片会被拒绝落盘、整段 base64 留在消息里（数百万 token 级的文本膨胀，
/// 并以错误 MIME 打死视觉端点）。返回 None 表示不是任何受支持的图片。
fn sniff_image_media_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.starts_with(b"\xFF\xD8\xFF") {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"BM") {
        return Some("image/bmp");
    }
    if bytes.starts_with(b"\x00\x00\x01\x00") {
        return Some("image/x-icon");
    }
    if bytes.starts_with(b"II*\x00") || bytes.starts_with(b"MM\x00*") {
        return Some("image/tiff");
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        return Some("image/avif");
    }
    // SVG 是 XML 文本，检查头部标签即可（try_extract_svg_source 已先处理）。
    let head_len = bytes.len().min(512);
    if String::from_utf8_lossy(&bytes[..head_len])
        .trim_start()
        .starts_with('<')
    {
        return Some("image/svg+xml");
    }
    None
}

/// If the image tag value refers to an SVG (either inline data URL or file path),
/// decode/read it and return the raw SVG source text. Returns None for non-SVG.
pub(super) fn try_extract_svg_source(value: &str, database_path: &Path) -> Option<String> {
    let value = value.trim();

    // Case 1: inline data URL — data:image/svg+xml;base64,...
    if value.starts_with("data:") {
        let (metadata, data) = value.strip_prefix("data:")?.split_once(',')?;
        let media_type = metadata.strip_suffix(";base64")?.trim();
        if media_type != "image/svg+xml" {
            return None;
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data.trim())
            .ok()?;
        return String::from_utf8(bytes).ok();
    }

    // Case 2: relative file path ending in .svg
    if value.is_empty() || value.contains('{') || !value.contains('/') {
        return None;
    }
    let file_path = resolve_chat_asset_path(database_path, value);
    if file_path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_lowercase)
        .as_deref()
        != Some("svg")
    {
        return None;
    }
    fs::read_to_string(&file_path).ok()
}

pub fn persist_inline_images_to_disk(content: &str, database_path: &Path) -> Result<String> {
    const IMAGE_TAG_PREFIX: &str = "@@image:";

    let date_dir = upload_date_dir(database_path);

    let mut result = String::with_capacity(content.len());
    let mut remaining = content;

    while let Some(tag_start) = remaining.find(IMAGE_TAG_PREFIX) {
        result.push_str(&remaining[..tag_start]);

        let tag_value_start = tag_start + IMAGE_TAG_PREFIX.len();
        let tag_value_and_rest = &remaining[tag_value_start..];
        let Some(tag_end) = tag_value_and_rest.find("@@") else {
            result.push_str(&remaining[tag_start..]);
            return Ok(result);
        };

        let data_url = &tag_value_and_rest[..tag_end];
        let full_tag_end = tag_value_start + tag_end + 2;
        match persist_base64_image(data_url, &date_dir) {
            Ok(Some(image_path)) => result.push_str(&format!("@@image:{}@@", image_path)),
            // 落盘失败（非图片或 IO 错误）：超长 data URL 绝不能原样保留，
            // 否则整段 base64 会以正文形式进入上下文并被按文本计 token。
            Ok(None) | Err(_) => {
                if is_oversized_inline_image_value(data_url) {
                    result.push_str(OMITTED_IMAGE_MARKER);
                } else {
                    result.push_str(&remaining[tag_start..full_tag_end]);
                }
            }
        }

        remaining = &remaining[full_tag_end..];
    }

    result.push_str(remaining);
    Ok(result)
}

/// 当天的图片落盘目录：`<upload 根目录>/<YYYY-MM-DD>`。
pub fn upload_root_for(database_path: &Path) -> PathBuf {
    if let Ok(custom_dir) = crate::storage_locations::get_custom_dir(
        database_path,
        &crate::storage_locations::StorageLocationKind::Upload,
    ) {
        let trimmed = custom_dir.trim();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if fs::create_dir_all(&candidate).is_ok() {
                return candidate;
            }
        }
    }
    let parent = database_path.parent().unwrap_or_else(|| Path::new("."));
    parent.join("upload")
}

/// 解析消息标签里的图片/媒体路径：`upload/` 走可自定义的上传根目录，`image/`
/// 走图库根目录，其余相对路径按数据库所在目录解析；绝对路径原样返回。
pub fn resolve_chat_asset_path(database_path: &Path, value: &str) -> PathBuf {
    let normalized = value.trim().replace('\\', "/");
    let candidate = Path::new(&normalized);
    if candidate.is_absolute() {
        return candidate.to_path_buf();
    }
    let safe_sub = |sub: &str| !sub.split('/').any(|part| part == "..");
    if let Some(sub) = normalized.strip_prefix("upload/") {
        if safe_sub(sub) {
            return upload_root_for(database_path).join(sub);
        }
    }
    if let Some(sub) = normalized.strip_prefix("image/") {
        if safe_sub(sub) {
            if let Ok(root) = crate::media_library::configured_image_root(database_path) {
                return root.join(sub);
            }
        }
    }
    database_path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(normalized)
}

fn upload_date_dir(database_path: &Path) -> PathBuf {
    upload_root_for(database_path).join(chrono::Local::now().format("%Y-%m-%d").to_string())
}

fn persist_base64_image(data_url: &str, date_dir: &Path) -> Result<Option<String>> {
    let value = data_url.trim();
    let (metadata, data) = match value.strip_prefix("data:").and_then(|v| v.split_once(',')) {
        Some(parts) => parts,
        None => return Ok(None),
    };
    let media_type = match metadata.strip_suffix(";base64") {
        Some(media_type) => media_type.trim(),
        None => return Ok(None),
    };
    if media_type.len() <= "image/".len() || !media_type.starts_with("image/") {
        return Ok(None);
    }
    persist_base64_payload(data, date_dir)
}

/// 把纯 base64 图片（MCP image 块的 `data`）落盘到当天的 upload 目录，返回
/// `upload/<日期>/<hash>.<ext>` 相对路径；内容不是受支持的图片时返回 None。
pub fn persist_base64_image_data(
    data: &str,
    database_path: &Path,
) -> Result<Option<String>> {
    persist_base64_payload(data, &upload_date_dir(database_path))
}

fn persist_base64_payload(data: &str, date_dir: &Path) -> Result<Option<String>> {
    let data = data.trim();
    if data.is_empty() {
        return Ok(None);
    }
    let decoded = match base64::engine::general_purpose::STANDARD.decode(data) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(None),
    };
    // 仅持久化真实图片，避免文本中的伪标签（可解码但非图片）写成垃圾文件。
    // MIME 以内容嗅探结果为准（声明的扩展名可能错误，如 `.jpg` 实为 PNG），
    // 否则这类图片落盘失败、整段 base64 滞留在消息内容里撑爆上下文。
    let media_type = match sniff_image_media_type(&decoded) {
        Some(actual) => actual,
        None => return Ok(None),
    };

    fs::create_dir_all(date_dir).map_err(|error| {
        Error::from_reason(format!(
            "Failed to create upload directory '{}': {}",
            date_dir.display(),
            error
        ))
    })?;

    let hash = blake3::hash(&decoded).to_hex().to_string();
    let ext = media_type_to_extension(media_type);
    let filename = format!("{}.{}", hash, ext);
    let file_path = date_dir.join(&filename);

    if !file_path.exists() {
        let mut file = fs::File::create(&file_path).map_err(|error| {
            Error::from_reason(format!(
                "Failed to create image file '{}': {}",
                file_path.display(),
                error
            ))
        })?;
        file.write_all(&decoded).map_err(|error| {
            Error::from_reason(format!(
                "Failed to write image file '{}': {}",
                file_path.display(),
                error
            ))
        })?;
    }

    let relative = Path::new("upload")
        .join(date_dir.file_name().unwrap_or_default())
        .join(&filename);
    Ok(Some(relative.to_string_lossy().replace('\\', "/")))
}

/// 按序号解析消息内容中的图片（远控图片接口的数据库兜底路径）。
///
/// 与前端 `parseContentSegments` 的图片序号口径保持一致：只统计
/// `@@image:` 标签的出现次序（0 基），返回第 `image_index` 个标签解析出
/// 的真实图片——data URL 直接解码，`upload/...` 相对路径读盘并校验。
/// 目标标签无法解析为图片时返回 None（不向后续标签试位，避免与前端
/// 渲染出的图片序号错位）。SVG 等非位图标签即使解析成功也由调用方按
/// 支持的 MIME 白名单拒绝（与前端桥的校验一致）。
pub fn resolve_message_image(
    content: &str,
    database_path: &Path,
    image_index: usize,
) -> Option<ChatImage> {
    const IMAGE_TAG_PREFIX: &str = "@@image:";

    let mut remaining = content;
    let mut index = 0usize;
    while let Some(tag_start) = remaining.find(IMAGE_TAG_PREFIX) {
        let tag_value_start = tag_start + IMAGE_TAG_PREFIX.len();
        let tag_value_and_rest = &remaining[tag_value_start..];
        let tag_end = tag_value_and_rest.find("@@")?;
        let value = &tag_value_and_rest[..tag_end];
        let full_tag_end = tag_value_start + tag_end + 2;

        if index == image_index {
            return parse_image_tag_value(value, database_path, false).ok().flatten();
        }

        index += 1;
        remaining = &remaining[full_tag_end..];
    }

    None
}

fn media_type_to_extension(media_type: &str) -> &str {
    match media_type {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/avif" => "avif",
        "image/bmp" => "bmp",
        "image/svg+xml" => "svg",
        _ => "bin",
    }
}

/// 按落盘扩展名还原原图 MIME（[`media_type_to_extension`] 的逆映射）。
///
/// 落盘文件名的扩展名来自内容嗅探，因此与原图真实格式一致；请求副本可能
/// 已被降采样转码，引用磁盘原图时必须用这里的 MIME 而不是副本的 MIME。
pub fn media_type_for_upload_path(path: &str) -> Option<&'static str> {
    let extension = Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "png" => Some("image/png"),
        "jpg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

/// 读取 upload 目录下按内容哈希命名的落盘图片（远控工具卡片取图）。
///
/// 只接受 `upload/<YYYY-MM-DD>/<blake3>.<ext>` 形态，杜绝目录穿越；返回按
/// 落盘扩展名还原的 MIME 与原始字节，文件缺失或为空时返回 None。
pub fn read_upload_image(
    relative_path: &str,
    database_path: &Path,
) -> Option<(&'static str, Vec<u8>)> {
    if !is_hashed_upload_path(relative_path) {
        return None;
    }
    let media_type = media_type_for_upload_path(relative_path)?;
    let file_path = resolve_chat_asset_path(database_path, relative_path);
    let bytes = fs::read(file_path).ok()?;
    (!bytes.is_empty()).then_some((media_type, bytes))
}

fn is_hashed_upload_path(path: &str) -> bool {
    let mut parts = path.split('/');
    let (Some("upload"), Some(date), Some(file), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let date_valid = date.len() == 10
        && date.bytes().enumerate().all(|(index, byte)| {
            if index == 4 || index == 7 {
                byte == b'-'
            } else {
                byte.is_ascii_digit()
            }
        });
    let Some((hash, extension)) = file.split_once('.') else {
        return false;
    };
    date_valid
        && hash.len() == 64
        && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
        && !extension.is_empty()
        && extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

// ---------------------------------------------------------------------------
// Video & Audio media (`@@media:...@@`) support
// ---------------------------------------------------------------------------

pub(super) enum ParsedMediaTag {
    Media(ChatMedia),
    Omitted(String),
    Literal,
}

pub fn is_oversized_inline_media_value(value: &str) -> bool {
    value.starts_with("data:") && value.len() > MAX_PRESERVED_IMAGE_DATA_URL_CHARS
}

pub fn media_kind_and_mime_for_extension(
    extension: &str,
) -> Option<(ChatMediaKind, &'static str, &'static str)> {
    match extension.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
        "mp4" => Some((ChatMediaKind::Video, "video/mp4", "mp4")),
        "webm" => Some((ChatMediaKind::Video, "video/webm", "webm")),
        "mov" => Some((ChatMediaKind::Video, "video/quicktime", "mov")),
        "m4v" => Some((ChatMediaKind::Video, "video/x-m4v", "m4v")),
        "avi" => Some((ChatMediaKind::Video, "video/x-msvideo", "avi")),
        "mkv" => Some((ChatMediaKind::Video, "video/x-matroska", "mkv")),
        "mpg" | "mpeg" => Some((ChatMediaKind::Video, "video/mpeg", "mpeg")),
        "flv" => Some((ChatMediaKind::Video, "video/x-flv", "flv")),
        "wmv" => Some((ChatMediaKind::Video, "video/wmv", "wmv")),
        "3gp" | "3gpp" => Some((ChatMediaKind::Video, "video/3gpp", "3gp")),
        "mp3" => Some((ChatMediaKind::Audio, "audio/mpeg", "mp3")),
        "wav" => Some((ChatMediaKind::Audio, "audio/wav", "wav")),
        "m4a" => Some((ChatMediaKind::Audio, "audio/mp4", "m4a")),
        "ogg" => Some((ChatMediaKind::Audio, "audio/ogg", "ogg")),
        "flac" => Some((ChatMediaKind::Audio, "audio/flac", "flac")),
        "aac" => Some((ChatMediaKind::Audio, "audio/aac", "aac")),
        _ => None,
    }
}

pub fn media_kind_and_format_for_mime(
    mime: &str,
) -> Option<(ChatMediaKind, &'static str, &'static str)> {
    let normalized = mime
        .split(';')
        .next()
        .unwrap_or(mime)
        .trim()
        .to_ascii_lowercase();
    match normalized.as_str() {
        "video/mp4" => Some((ChatMediaKind::Video, "video/mp4", "mp4")),
        "video/webm" => Some((ChatMediaKind::Video, "video/webm", "webm")),
        "video/quicktime" => Some((ChatMediaKind::Video, "video/quicktime", "mov")),
        "video/x-m4v" => Some((ChatMediaKind::Video, "video/x-m4v", "m4v")),
        "video/x-msvideo" | "video/avi" => Some((ChatMediaKind::Video, "video/x-msvideo", "avi")),
        "video/x-matroska" => Some((ChatMediaKind::Video, "video/x-matroska", "mkv")),
        "video/mpeg" | "video/mpg" => Some((ChatMediaKind::Video, "video/mpeg", "mpeg")),
        "video/mov" => Some((ChatMediaKind::Video, "video/quicktime", "mov")),
        "video/x-flv" => Some((ChatMediaKind::Video, "video/x-flv", "flv")),
        "video/wmv" => Some((ChatMediaKind::Video, "video/wmv", "wmv")),
        "video/3gpp" => Some((ChatMediaKind::Video, "video/3gpp", "3gp")),
        "audio/mpeg" | "audio/mp3" => Some((ChatMediaKind::Audio, "audio/mpeg", "mp3")),
        "audio/wav" | "audio/x-wav" | "audio/wave" => Some((ChatMediaKind::Audio, "audio/wav", "wav")),
        "audio/mp4" | "audio/x-m4a" => Some((ChatMediaKind::Audio, "audio/mp4", "m4a")),
        "audio/ogg" => Some((ChatMediaKind::Audio, "audio/ogg", "ogg")),
        "audio/flac" | "audio/x-flac" => Some((ChatMediaKind::Audio, "audio/flac", "flac")),
        "audio/aac" => Some((ChatMediaKind::Audio, "audio/aac", "aac")),
        _ => None,
    }
}

pub fn media_type_for_media_upload_path(
    path: &str,
) -> Option<(ChatMediaKind, &'static str, &'static str)> {
    let extension = Path::new(path).extension()?.to_str()?;
    media_kind_and_mime_for_extension(extension)
}

fn sniff_media_bytes(
    bytes: &[u8],
    declared_hint: Option<(ChatMediaKind, &'static str, &'static str)>,
) -> Option<(ChatMediaKind, &'static str, &'static str)> {
    if bytes.len() < 4 {
        return None;
    }
    if bytes.len() >= 12 && bytes.starts_with(b"RIFF") {
        if &bytes[8..12] == b"WAVE" {
            return Some((ChatMediaKind::Audio, "audio/wav", "wav"));
        }
        if &bytes[8..12] == b"AVI " {
            return Some((ChatMediaKind::Video, "video/x-msvideo", "avi"));
        }
    }
    if bytes.starts_with(b"OggS") {
        return Some((ChatMediaKind::Audio, "audio/ogg", "ogg"));
    }
    if bytes.starts_with(b"fLaC") {
        return Some((ChatMediaKind::Audio, "audio/flac", "flac"));
    }
    if bytes.starts_with(b"\x1A\x45\xDF\xA3") {
        if let Some((ChatMediaKind::Video, "video/webm", "webm")) = declared_hint {
            return declared_hint;
        }
        return Some((ChatMediaKind::Video, "video/x-matroska", "mkv"));
    }
    if bytes.starts_with(b"ID3")
        || (bytes[0] == 0xFF && matches!(bytes[1] & 0xFE, 0xFA | 0xF2 | 0xE2))
    {
        return Some((ChatMediaKind::Audio, "audio/mpeg", "mp3"));
    }
    if bytes[0] == 0xFF && matches!(bytes[1] & 0xF6, 0xF0) {
        return Some((ChatMediaKind::Audio, "audio/aac", "aac"));
    }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        let brand = &bytes[8..12];
        if brand == b"qt  " {
            return Some((ChatMediaKind::Video, "video/quicktime", "mov"));
        }
        if brand == b"M4A " {
            return Some((ChatMediaKind::Audio, "audio/mp4", "m4a"));
        }
        if brand == b"M4V " {
            return Some((ChatMediaKind::Video, "video/x-m4v", "m4v"));
        }
        if let Some(hint) = declared_hint {
            if matches!(hint.2, "mp4" | "mov" | "m4v" | "m4a") {
                return Some(hint);
            }
        }
        return Some((ChatMediaKind::Video, "video/mp4", "mp4"));
    }
    declared_hint
}

fn is_safe_relative_media_path(value: &str) -> bool {
    if value.is_empty()
        || value.contains('{')
        || !value.contains('/')
        || value.starts_with('/')
        || value.starts_with('\\')
    {
        return false;
    }
    // Reject Windows drive-letter prefixes such as `C:foo/bar.mp4`.
    if value.as_bytes().get(1) == Some(&b':') && value.as_bytes()[0].is_ascii_alphabetic() {
        return false;
    }
    let path = Path::new(value);
    if path.is_absolute() {
        return false;
    }
    !path.components().any(|component| {
        matches!(
            component,
            std::path::Component::ParentDir
                | std::path::Component::RootDir
                | std::path::Component::Prefix(_)
        )
    })
}

pub(super) fn parse_media_tag_outcome(
    value: &str,
    database_path: &Path,
) -> Result<ParsedMediaTag> {
    let value = value.trim();
    if value.starts_with("data:") {
        let Some((metadata, data)) = value.strip_prefix("data:").and_then(|v| v.split_once(','))
        else {
            return Ok(if is_oversized_inline_media_value(value) {
                ParsedMediaTag::Omitted(OMITTED_MEDIA_MARKER.to_string())
            } else {
                ParsedMediaTag::Literal
            });
        };
        let Some(media_type_raw) = metadata.strip_suffix(";base64") else {
            return Ok(if is_oversized_inline_media_value(value) {
                ParsedMediaTag::Omitted(OMITTED_MEDIA_MARKER.to_string())
            } else {
                ParsedMediaTag::Literal
            });
        };
        let declared = media_kind_and_format_for_mime(media_type_raw);
        let Some(declared_tuple) = declared else {
            return Ok(if is_oversized_inline_media_value(value) {
                ParsedMediaTag::Omitted(
                    "[Video/Audio omitted: unsupported inline media format]".to_string(),
                )
            } else {
                ParsedMediaTag::Literal
            });
        };
        let data = data.trim();
        if data.is_empty() {
            return Ok(ParsedMediaTag::Literal);
        }
        // Fast upper-bound check before allocating huge decoded buffer.
        if (data.len() / 4) * 3 > MAX_INLINE_MEDIA_BYTES + 3 {
            return Ok(ParsedMediaTag::Omitted(
                "[Video/Audio omitted: payload exceeds 20 MB inline limit]".to_string(),
            ));
        }
        let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(data) else {
            return Ok(if is_oversized_inline_media_value(value) {
                ParsedMediaTag::Omitted(OMITTED_MEDIA_MARKER.to_string())
            } else {
                ParsedMediaTag::Literal
            });
        };
        if decoded.len() > MAX_INLINE_MEDIA_BYTES {
            return Ok(ParsedMediaTag::Omitted(
                "[Video/Audio omitted: payload exceeds 20 MB inline limit]".to_string(),
            ));
        }
        let Some((kind, canonical_mime, format)) = sniff_media_bytes(&decoded, Some(declared_tuple))
        else {
            return Ok(if is_oversized_inline_media_value(value) {
                ParsedMediaTag::Omitted(OMITTED_MEDIA_MARKER.to_string())
            } else {
                ParsedMediaTag::Literal
            });
        };
        let data_url = format!("data:{};base64,{}", canonical_mime, data);
        return Ok(ParsedMediaTag::Media(ChatMedia {
            kind,
            media_type: canonical_mime.to_string(),
            format: format.to_string(),
            data: data.to_string(),
            data_url,
            source: None,
            absolute_path: None,
        }));
    }

    if value.is_empty() || value.contains('{') {
        return Ok(ParsedMediaTag::Literal);
    }

    let path_candidate = Path::new(value);
    let (file_path, source_label, display_path, ext_hint) = if path_candidate.is_absolute() {
        let Some(hint) = media_type_for_media_upload_path(value) else {
            return Ok(ParsedMediaTag::Literal);
        };
        (
            path_candidate.to_path_buf(),
            value.to_string(),
            value.to_string(),
            hint,
        )
    } else if is_safe_relative_media_path(value) {
        let Some(hint) = media_type_for_media_upload_path(value) else {
            return Ok(ParsedMediaTag::Literal);
        };
        let resolved = resolve_chat_asset_path(database_path, value);
        let display = resolved.to_string_lossy().replace('\\', "/");
        (resolved, value.to_string(), display, hint)
    } else {
        return Ok(ParsedMediaTag::Literal);
    };

    let Ok(metadata) = fs::metadata(&file_path) else {
        return Ok(ParsedMediaTag::Omitted(format!(
            "[Video/Audio omitted: file not found ({display_path})]"
        )));
    };
    if metadata.len() > MAX_INLINE_MEDIA_BYTES as u64 {
        return Ok(ParsedMediaTag::Omitted(format!(
            "[Video/Audio omitted: file exceeds 20 MB inline limit ({display_path})]"
        )));
    }
    let Ok(bytes) = fs::read(&file_path) else {
        return Ok(ParsedMediaTag::Omitted(format!(
            "[Video/Audio omitted: failed to read file ({display_path})]"
        )));
    };
    if bytes.is_empty() {
        return Ok(ParsedMediaTag::Omitted(format!(
            "[Video/Audio omitted: empty media file ({display_path})]"
        )));
    }
    if bytes.len() > MAX_INLINE_MEDIA_BYTES {
        return Ok(ParsedMediaTag::Omitted(format!(
            "[Video/Audio omitted: file exceeds 20 MB inline limit ({display_path})]"
        )));
    }
    let Some((kind, canonical_mime, format)) = sniff_media_bytes(&bytes, Some(ext_hint)) else {
        return Ok(ParsedMediaTag::Omitted(format!(
            "[Video/Audio omitted: unsupported media format ({display_path})]"
        )));
    };
    let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let data_url = format!("data:{};base64,{}", canonical_mime, data);
    Ok(ParsedMediaTag::Media(ChatMedia {
        kind,
        media_type: canonical_mime.to_string(),
        format: format.to_string(),
        data,
        data_url,
        source: Some(source_label),
        absolute_path: Some(display_path),
    }))
}

pub fn parse_media_tag_value(value: &str, database_path: &Path) -> Result<Option<ChatMedia>> {
    match parse_media_tag_outcome(value, database_path)? {
        ParsedMediaTag::Media(media) => Ok(Some(media)),
        ParsedMediaTag::Omitted(_) | ParsedMediaTag::Literal => Ok(None),
    }
}

pub fn persist_inline_media_to_disk(content: &str, database_path: &Path) -> Result<String> {
    persist_inline_media_to_disk_for_conversation(content, database_path, None)
}

pub fn persist_inline_media_to_disk_for_conversation(
    content: &str,
    database_path: &Path,
    conversation_id: Option<&str>,
) -> Result<String> {
    const MEDIA_TAG_PREFIX: &str = "@@media:";
    if !content.contains(MEDIA_TAG_PREFIX) {
        return Ok(content.to_string());
    }

    let date_dir = upload_date_dir(database_path);
    let mut result = String::with_capacity(content.len());
    let mut remaining = content;

    while let Some(tag_start) = remaining.find(MEDIA_TAG_PREFIX) {
        result.push_str(&remaining[..tag_start]);

        let tag_value_start = tag_start + MEDIA_TAG_PREFIX.len();
        let tag_value_and_rest = &remaining[tag_value_start..];
        let Some(tag_end) = tag_value_and_rest.find("@@") else {
            result.push_str(&remaining[tag_start..]);
            return Ok(result);
        };

        let raw_value = &tag_value_and_rest[..tag_end];
        let full_tag_end = tag_value_start + tag_end + 2;
        match persist_base64_media(raw_value, &date_dir) {
            Ok(Some((media_path, kind, mime, size_bytes))) => {
                let _ = crate::media_library::index_uploaded_media_asset(
                    database_path,
                    &media_path,
                    kind.as_str(),
                    &mime,
                    size_bytes,
                    conversation_id,
                );
                result.push_str(&format!("@@media:{}@@", media_path));
            }
            Ok(None) | Err(_) => {
                if is_oversized_inline_media_value(raw_value) {
                    result.push_str(OMITTED_MEDIA_MARKER);
                } else {
                    result.push_str(&remaining[tag_start..full_tag_end]);
                }
            }
        }

        remaining = &remaining[full_tag_end..];
    }

    result.push_str(remaining);
    Ok(result)
}

fn persist_base64_media(
    data_url: &str,
    date_dir: &Path,
) -> Result<Option<(String, ChatMediaKind, String, usize)>> {
    let value = data_url.trim();
    let Some((metadata, data)) = value.strip_prefix("data:").and_then(|v| v.split_once(',')) else {
        return Ok(None);
    };
    let Some(media_type) = metadata.strip_suffix(";base64").map(str::trim) else {
        return Ok(None);
    };
    let Some(declared) = media_kind_and_format_for_mime(media_type) else {
        return Ok(None);
    };
    let data = data.trim();
    if data.is_empty() || (data.len() / 4) * 3 > MAX_INLINE_MEDIA_BYTES + 3 {
        return Ok(None);
    }
    let decoded = match base64::engine::general_purpose::STANDARD.decode(data) {
        Ok(bytes) => bytes,
        Err(_) => return Ok(None),
    };
    if decoded.is_empty() || decoded.len() > MAX_INLINE_MEDIA_BYTES {
        return Ok(None);
    }
    let Some((kind, canonical_mime, ext)) = sniff_media_bytes(&decoded, Some(declared)) else {
        return Ok(None);
    };

    fs::create_dir_all(date_dir).map_err(|error| {
        Error::from_reason(format!(
            "Failed to create upload directory '{}': {}",
            date_dir.display(),
            error
        ))
    })?;

    let hash = blake3::hash(&decoded).to_hex().to_string();
    let filename = format!("{}.{}", hash, ext);
    let file_path = date_dir.join(&filename);

    if !file_path.exists() {
        let mut file = fs::File::create(&file_path).map_err(|error| {
            Error::from_reason(format!(
                "Failed to create media file '{}': {}",
                file_path.display(),
                error
            ))
        })?;
        file.write_all(&decoded).map_err(|error| {
            Error::from_reason(format!(
                "Failed to write media file '{}': {}",
                file_path.display(),
                error
            ))
        })?;
    }

    let relative = Path::new("upload")
        .join(date_dir.file_name().unwrap_or_default())
        .join(&filename);
    Ok(Some((
        relative.to_string_lossy().replace('\\', "/"),
        kind,
        canonical_mime.to_string(),
        decoded.len(),
    )))
}

/// Append fallback text notes when video/audio media cannot be inlined
/// (either `video_read` is disabled on Responses, or the active provider does
/// not support `input_video`/`input_audio` blocks).
pub fn append_unsupported_media_fallback_text(
    mut text: String,
    media: &[ChatMedia],
    reason: &str,
) -> String {
    if media.is_empty() {
        return text;
    }
    for (index, item) in media.iter().enumerate() {
        let location = match item
            .absolute_path
            .as_deref()
            .or(item.source.as_deref())
        {
            Some(path) => path.to_string(),
            None => format!("inline {} attachment", item.media_type),
        };
        let note = format!(
            "[Media attachment #{} omitted ({}): {} ({}) - {}]",
            index + 1,
            reason,
            item.kind.as_str(),
            item.media_type,
            location
        );
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&note);
    }
    text
}

#[cfg(test)]
mod media_tests {
    use super::*;

    fn temp_db_path() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("snow-media-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("snow.db");
        (dir, db)
    }

    #[test]
    fn persist_inline_media_writes_upload_file_and_rewrites_tag() {
        let (dir, db) = temp_db_path();
        // Minimal valid ftyp mp4 header
        let mp4_bytes = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41";
        let b64 = base64::engine::general_purpose::STANDARD.encode(mp4_bytes);
        let content = format!("Check this video @@media:data:video/mp4;base64,{b64}@@ please");

        let persisted = persist_inline_media_to_disk(&content, &db).unwrap();
        assert!(persisted.contains("@@media:upload/"));
        assert!(persisted.contains(".mp4@@"));
        assert!(!persisted.contains("data:video/mp4"));

        let parsed = parse_media_tag_value(
            persisted
                .split("@@media:")
                .nth(1)
                .unwrap()
                .split("@@")
                .next()
                .unwrap(),
            &db,
        )
        .unwrap()
        .expect("persisted media should parse back");
        assert_eq!(parsed.kind, ChatMediaKind::Video);
        assert_eq!(parsed.media_type, "video/mp4");
        assert_eq!(parsed.format, "mp4");
        assert!(parsed.source.as_deref().unwrap().starts_with("upload/"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn persist_inline_media_replaces_oversized_invalid_payload_with_marker() {
        let (dir, db) = temp_db_path();
        let junk = "A".repeat(MAX_PRESERVED_IMAGE_DATA_URL_CHARS + 64);
        let content = format!("@@media:data:video/unknown;base64,{junk}@@");
        let persisted = persist_inline_media_to_disk(&content, &db).unwrap();
        assert_eq!(persisted, OMITTED_MEDIA_MARKER);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn append_unsupported_media_fallback_text_preserves_media_info() {
        let media = vec![ChatMedia {
            kind: ChatMediaKind::Audio,
            media_type: "audio/mpeg".to_string(),
            format: "mp3".to_string(),
            data: "SUQz".to_string(),
            data_url: "data:audio/mpeg;base64,SUQz".to_string(),
            source: Some("upload/2026-12-12/abc.mp3".to_string()),
            absolute_path: None,
        }];
        let out = append_unsupported_media_fallback_text(
            "Transcribe".to_string(),
            &media,
            "unsupported provider: chat",
        );
        assert!(out.contains("Transcribe"));
        assert!(out.contains("Media attachment #1 omitted"));
        assert!(out.contains("audio/mpeg"));
        assert!(out.contains("upload/2026-12-12/abc.mp3"));
    }

    #[test]
    fn is_safe_relative_media_path_rejects_rooted_and_traversal_paths() {
        assert!(is_safe_relative_media_path("upload/2026-12-12/clip.mp4"));
        assert!(!is_safe_relative_media_path("/secret.mp4"));
        assert!(!is_safe_relative_media_path("/etc/secret.mp4"));
        assert!(!is_safe_relative_media_path("\\secret\\clip.mp4"));
        assert!(!is_safe_relative_media_path("../escape/clip.mp4"));
        assert!(!is_safe_relative_media_path("upload/../clip.mp4"));
        assert!(!is_safe_relative_media_path("C:relative/clip.mp4"));
    }
}
