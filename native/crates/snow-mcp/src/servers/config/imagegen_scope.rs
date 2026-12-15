use super::*;

use serde_json::{json, Value};

/// imagegen scope（图像生成设置，DB-backed system_settings 表）：
/// - list：返回所有渠道（id/name/provider/enabled/model/configured）概览
/// - get：读取完整配置（apiKey 脱敏）；key 可选（渠道 id / 渠道名 / 协议类型，缺省全部）
/// - set：value 为 {channels: [...]} 全量替换，或 {<channelId>: {...}} 按 id 合并更新（不存在则追加）
/// - delete：清空图像生成设置（所有渠道都未配置时生图工具不再暴露）
pub(crate) fn execute_imagegen_scope(tool_name: &str, args: &Value) -> napi::Result<Value> {
    match tool_name {
        TOOL_LIST => {
            // 先迁移旧格式（{openai, gemini} 顶层字段）为 channels 数组
            let settings = migrate_imagegen_channels(&load_imagegen_settings_value()?);
            let channels = settings
                .get("channels")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let entries: Vec<Value> = channels
                .iter()
                .map(|channel| {
                    let enabled = channel
                        .get("enabled")
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    let model = channel
                        .get("model")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let api_key = channel
                        .get("apiKey")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    // 多模型渠道：渠道内子模型（enabled 且 model 非空）也算已配置，
                    // 否则「只在 models 里配了模型、顶层 model 留空」的渠道会被
                    // 误判为未配置。
                    let child_models: Vec<Value> = channel
                        .get("models")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter(|item| {
                                    item.get("enabled").and_then(Value::as_bool).unwrap_or(true)
                                        && !item
                                            .get("model")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .is_empty()
                                })
                                .map(|item| {
                                    json!({
                                        "id": item.get("id").and_then(Value::as_str).unwrap_or(""),
                                        "model": item.get("model").and_then(Value::as_str).unwrap_or(""),
                                        "name": item.get("name").and_then(Value::as_str).unwrap_or(""),
                                        "defaultSize": item.get("defaultSize").and_then(Value::as_str).unwrap_or(""),
                                        "defaultQuality": item.get("defaultQuality").and_then(Value::as_str).unwrap_or(""),
                                        "defaultComplexity": item.get("defaultComplexity").and_then(Value::as_str).unwrap_or(""),
                                        "defaultOutputFormat": item.get("defaultOutputFormat").and_then(Value::as_str).unwrap_or(""),
                                        "isPrimary": item
                                            .get("model")
                                            .and_then(Value::as_str)
                                            .unwrap_or("")
                                            .eq_ignore_ascii_case(model),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    // 本地 ComfyUI 免凭据：configured 判定不要求 apiKey
                    // （与 imagegen provider 的 is_usable 保持一致）。
                    let provider = channel
                        .get("provider")
                        .and_then(Value::as_str)
                        .unwrap_or("openai");
                    let requires_key = !provider.eq_ignore_ascii_case("comfyui");
                    let has_model = !model.is_empty() || !child_models.is_empty();
                    json!({
                        "key": channel.get("id").and_then(Value::as_str).unwrap_or(""),
                        "id": channel.get("id").and_then(Value::as_str).unwrap_or(""),
                        "name": channel.get("name").and_then(Value::as_str).unwrap_or(""),
                        "provider": provider,
                        "enabled": enabled,
                        "model": model,
                        "models": child_models,
                        "configured": enabled && has_model && (!requires_key || !api_key.is_empty()),
                    })
                })
                .collect();
            Ok(json!({
                "scope": SCOPE_IMAGEGEN,
                "keys": entries,
                "maxConcurrentImages": settings
                    .get("maxConcurrentImages")
                    .cloned()
                    .unwrap_or_else(|| json!(4)),
                "timeoutSecs": settings
                    .get("timeoutSecs")
                    .cloned()
                    .unwrap_or_else(|| json!(300)),
                "executionMode": settings
                    .get("executionMode")
                    .cloned()
                    .unwrap_or_else(|| json!("auto")),
                "note": "Channels are independent; enable one or more at once. When none is configured the imagegen-generate tool is hidden from the model. MULTI-MODEL CHANNELS: one channel (a single baseUrl + apiKey, e.g. a relay service) can host several image models — each channel entry's `models` array lists them with their own defaultSize / defaultQuality / supportedRatios / supportedResolutions / supportedThinking / customPrompt, and the entry's top-level `model` is the default primary model. `configured` is true when the channel is enabled and has at least one model (either the top-level `model` or an enabled child in `models`), plus an apiKey for credentialed providers — a comfyui channel needs no apiKey. Pass the exact child `model` route to imagegen-generate to use that item's defaults. maxConcurrentImages (top-level global field, 1-8, default 4) caps how many generation requests run in parallel when the agent asks for several images at once; read it with action=get key=maxConcurrentImages, and write it with action=set value={\"maxConcurrentImages\": N} — the value MUST be an object (a bare number is rejected, and the key argument does not select this global field for writes). timeoutSecs (top-level global field, 60-3600, default 300) is the per-request timeout for image generation (including streaming); raise it if complex/high-resolution prompts time out. executionMode (top-level global field, \"auto\" | \"sync\" | \"async\", default \"auto\") configures whether generation blocks the agent loop (sync) or yields immediately and wakes up upon completion (async). Pass provider=<channelId|channelName|openai|gemini> to imagegen-generate to pick a channel. IMPORTANT when writing: an openai channel's baseUrl MUST include the /v1 path segment (e.g. https://api.openai.com/v1, or http://host:port/v1 — the same rule as the conversation API baseUrl); generation requests are built as {baseUrl}/images/generations and {baseUrl}/images/edits, so a bare host root without /v1 returns 404. A gemini channel's baseUrl must include its version segment (default https://generativelanguage.googleapis.com/v1beta). Writing `models` via {<channelId>: {models:[...]}} is a DEEP merge by model id (only the fields you pass change; other models and fields are preserved) — to fully replace the list, use the {channels:[...]} form instead. A comfyui channel's baseUrl is ComfyUI's own root (e.g. http://127.0.0.1:8188 — no /v1 and no apiKey), and `model` is a compatibility route, NOT a workflow name. Bind the workflow explicitly on the item or channel; `paramMap` can override inferred semantic inputs. When available, use comfyui-profiles({}) to list bound local apps, then pass server and model to comfyui-profiles for the input contract.",
            }))
        }
        TOOL_GET => {
            // 先迁移旧格式（{openai, gemini} 顶层字段）为 channels 数组
            let settings = migrate_imagegen_channels(&load_imagegen_settings_value()?);
            let requested_key = args
                .get("key")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string);
            match requested_key.as_deref() {
                // 顶层全局字段：最大并发生成数（1-8，默认 4）
                Some(key) if key.eq_ignore_ascii_case("maxConcurrentImages") => {
                    Ok(json!({
                        "scope": SCOPE_IMAGEGEN,
                        "key": "maxConcurrentImages",
                        "value": settings
                            .get("maxConcurrentImages")
                            .cloned()
                            .unwrap_or_else(|| json!(4)),
                    }))
                }
                // 顶层全局字段：生图请求超时（秒，60-3600，默认 300）
                Some(key) if key.eq_ignore_ascii_case("timeoutSecs") => {
                    Ok(json!({
                        "scope": SCOPE_IMAGEGEN,
                        "key": "timeoutSecs",
                        "value": settings
                            .get("timeoutSecs")
                            .cloned()
                            .unwrap_or_else(|| json!(300)),
                    }))
                }
                // 顶层全局字段：生图执行模式（"auto" | "sync" | "async"，默认 "auto"）
                Some(key) if key.eq_ignore_ascii_case("executionMode") => {
                    Ok(json!({
                        "scope": SCOPE_IMAGEGEN,
                        "key": "executionMode",
                        "value": settings
                            .get("executionMode")
                            .cloned()
                            .unwrap_or_else(|| json!("auto")),
                    }))
                }
                Some(key) => {
                    let key_lower = key.to_lowercase();
                    // 协议类型（不只是渠道 id/名称）：openai / gemini / comfyui
                    let is_provider_type = key_lower == "openai"
                        || key_lower == "gemini"
                        || key_lower == "comfyui";
                    let channel = settings
                        .get("channels")
                        .and_then(Value::as_array)
                        .and_then(|channels| {
                            channels.iter().find(|channel| {
                                if is_provider_type {
                                    channel
                                        .get("provider")
                                        .and_then(Value::as_str)
                                        .map(|provider| provider.eq_ignore_ascii_case(&key_lower))
                                        .unwrap_or(false)
                                } else {
                                    channel
                                        .get("id")
                                        .and_then(Value::as_str)
                                        .map(|id| id.eq_ignore_ascii_case(key))
                                        .unwrap_or(false)
                                        || channel
                                            .get("name")
                                            .and_then(Value::as_str)
                                            .map(|name| name.eq_ignore_ascii_case(key))
                                            .unwrap_or(false)
                                }
                            })
                        })
                        .cloned();
                    match channel {
                        Some(channel) => Ok(json!({
                            "scope": SCOPE_IMAGEGEN,
                            "key": key,
                            "value": mask_channel_api_key(channel),
                        })),
                        None => Err(Error::new(
                            Status::InvalidArg,
                            format!(
                                "Unknown imagegen channel: \"{key}\". Use config-manage action=list scope=imagegen to see available channels."
                            ),
                        )),
                    }
                }
                None => Ok(json!({
                    "scope": SCOPE_IMAGEGEN,
                    "key": "settings",
                    "value": mask_channel_api_key(settings),
                })),
            }
        }
        TOOL_SET => {
            let value = args.get("value").cloned().ok_or_else(|| {
                Error::new(
                    Status::InvalidArg,
                    "value is required for action=set (an object with channels or channel overrides)",
                )
            })?;
            if !value.is_object() {
                return Err(Error::new(
                    Status::InvalidArg,
                    "value must be an object like {channels: [...]} or {<channelId>: {...}}",
                ));
            }
            let mut settings = migrate_imagegen_channels(&load_imagegen_settings_value()?);
            let key = args.get("key").and_then(Value::as_str);
            // new 只能追加单个渠道；不能被改写成按协议合并或全量替换。
            let value = if key.is_some_and(|k| k.trim().eq_ignore_ascii_case("new")) {
                route_new_channel(&settings, value)?
            } else {
                route_set_value(key, value)
            };
            // 在备份前完成全部校验，避免失败时留下含密钥的文件。
            validate_set_value(&value)?;
            // 写前备份当前 imagegen 设置（写入期间的临时安全网），
            // 写入成功并验证后清理；防止误操作（如误清全部渠道）无法回滚。
            let backup = ConfigService::backup_db_value(
                "imagegen_settings",
                &serde_json::to_string(&settings).unwrap_or_default(),
            )?;
            // 保留「最大并发生成数」（顶层全局字段，设置面板可调）：本次
            // value 中显式提供时采用新值（规范化到 1-8 整数），否则沿用
            // 现有存储值，避免 action=set 重建 {channels} 时把用户配置的
            // 并发上限静默重置。
            let max_concurrent_images = value
                .get("maxConcurrentImages")
                .cloned()
                .or_else(|| settings.get("maxConcurrentImages").cloned())
                .map(clamp_imagegen_max_concurrent);
            // 保留「生图请求超时（秒）」（顶层全局字段，设置面板可调）：本次
            // value 中显式提供时采用新值（规范化到 60-3600），否则沿用现有
            // 存储值，避免 action=set 重建 {channels} 时把用户配置的超时
            // 静默重置。
            let timeout_secs = value
                .get("timeoutSecs")
                .cloned()
                .or_else(|| settings.get("timeoutSecs").cloned())
                .map(clamp_imagegen_timeout_secs);
            // 保留「生图执行模式」（顶层全局字段，设置面板可调）：本次
            // value 中显式提供时采用新值（规范化到 auto/sync/async），否则沿用现有
            // 存储值。
            let execution_mode = value
                .get("executionMode")
                .cloned()
                .or_else(|| settings.get("executionMode").cloned())
                .map(normalize_imagegen_execution_mode);
            if let Some(channels_value) = value.get("channels") {
                // 全量替换（数组类型已由 validate_set_value 保证）
                settings = json!({ "channels": channels_value.clone() });
                if let Some(max_concurrent_images) = max_concurrent_images {
                    settings["maxConcurrentImages"] = max_concurrent_images;
                }
                if let Some(timeout_secs) = timeout_secs {
                    settings["timeoutSecs"] = timeout_secs;
                }
                if let Some(execution_mode) = execution_mode {
                    settings["executionMode"] = execution_mode;
                }
            } else if let Some(value_map) = value.as_object() {
                // 按渠道 id / 名称合并更新；不存在则追加为新渠道
                let mut channels: Vec<Value> = settings
                    .get("channels")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                for (key, override_value) in value_map {
                    // 全局字段不是渠道覆盖对象，已在上面单独读取；非对象覆盖已由
                    // validate_set_value 在写前备份之前拒绝。
                    if is_global_set_field(key) || !override_value.is_object() {
                        continue;
                    }
                    // 协议类型键（{openai:{...}} / {gemini:{...}} / {comfyui:{...}}）
                    // 按 provider 匹配已有渠道，其余键按渠道 id / 名称匹配。
                    // 大小写不敏感：{ComfyUI:{...}} 与 {comfyui:{...}} 指向同一协议。
                    let protocol_provider = provider_from_legacy_key(key);
                    // 兼容旧库中名称与另一渠道 ID 冲突的情况：ID 优先，一次只合并一个目标。
                    let exact_id = channels.iter().any(|entry| {
                        entry.get("id").and_then(Value::as_str).is_some_and(|id| id.trim().eq_ignore_ascii_case(key))
                    });
                    let mut merged_any = false;
                    for channel in channels.iter_mut() {
                        let matches = if let Some(protocol) = protocol_provider {
                            channel
                                .get("provider")
                                .and_then(Value::as_str)
                                .map(|provider| provider.eq_ignore_ascii_case(protocol))
                                .unwrap_or(false)
                        } else if exact_id {
                            channel.get("id").and_then(Value::as_str).is_some_and(|id| id.trim().eq_ignore_ascii_case(key))
                        } else {
                            channel_matches_key(channel, key)
                        };
                        if matches {
                            let mut merged = channel.clone();
                            if let Some(merged_map) = merged.as_object_mut() {
                                if let Some(override_map) = override_value.as_object() {
                                    for (field, val) in override_map {
                                        // models 需按模型 id 逐项深合并：浅替换会让
                                        // 「只传某个模型的某一字段」把其余模型与其他
                                        // 字段全部静默丢掉。
                                        if field == "models" {
                                            if let Some(models) = merge_channel_models(
                                                merged_map.get("models"),
                                                val,
                                            ) {
                                                merged_map
                                                    .insert("models".to_string(), models);
                                            }
                                            continue;
                                        }
                                        merged_map.insert(field.clone(), val.clone());
                                    }
                                }
                            }
                            *channel = merged;
                            merged_any = true;
                            break;
                        }
                    }
                    if !merged_any {
                        channels.push(new_channel_from_override(
                            key,
                            protocol_provider,
                            override_value,
                        ));
                    }
                }
                settings = json!({ "channels": channels });
                if let Some(max_concurrent_images) = max_concurrent_images {
                    settings["maxConcurrentImages"] = max_concurrent_images;
                }
                if let Some(timeout_secs) = timeout_secs {
                    settings["timeoutSecs"] = timeout_secs;
                }
                if let Some(execution_mode) = execution_mode {
                    settings["executionMode"] = execution_mode;
                }
            }

            save_imagegen_settings_value(&settings)?;
            // 写入成功：清理本次写前备份（临时安全网不再需要）。
            ConfigService::cleanup_backup(backup);
            Ok(json!({
                "scope": SCOPE_IMAGEGEN,
                "key": "settings",
                "value": mask_channel_api_key(settings),
            }))
        }
        TOOL_DELETE => {
            // 写前备份当前 imagegen 设置（写入期间的临时安全网），
            // 清空成功并验证后清理；防止误操作无法回滚。
            let current = migrate_imagegen_channels(&load_imagegen_settings_value()?);
            let backup = ConfigService::backup_db_value(
                "imagegen_settings",
                &serde_json::to_string(&current).unwrap_or_default(),
            )?;
            save_imagegen_settings_value(&json!({}))?;
            ConfigService::cleanup_backup(backup);
            Ok(json!({
                "scope": SCOPE_IMAGEGEN,
                "key": "settings",
                "deleted": true,
            }))
        }
        _ => Err(Error::new(
            Status::GenericFailure,
            format!(
                "Unknown action: \"{tool_name}\" for the imagegen scope. Available actions: [list, get, set, delete]"
            ),
        )),
    }
}

/// 协议类型键 → 规范 provider 值（大小写不敏感）。
///
/// `{openai:{...}}` / `{gemini:{...}}` / `{comfyui:{...}}` 这类键既是「按协议
/// 定位已有渠道」的选择器，也是新渠道的协议来源；返回 `None` 表示该键只是普通
/// 的渠道 id / 名称。
fn provider_from_legacy_key(key: &str) -> Option<&'static str> {
    if key.eq_ignore_ascii_case("openai") {
        Some("openai")
    } else if key.eq_ignore_ascii_case("gemini") {
        Some("gemini")
    } else if key.eq_ignore_ascii_case("comfyui") {
        Some("comfyui")
    } else {
        None
    }
}

/// value 顶层的全局字段（不是渠道覆盖对象）。
const GLOBAL_SET_FIELDS: [&str; 4] = [
    "channels",
    "maxConcurrentImages",
    "timeoutSecs",
    "executionMode",
];

fn is_global_set_field(field: &str) -> bool {
    GLOBAL_SET_FIELDS.contains(&field)
}

/// 创建与修改分离。用已验证、不命中任何既有渠道的唯一键复用追加分支。
fn route_new_channel(settings: &Value, mut channel: Value) -> napi::Result<Value> {
    let invalid = |message: &str| Error::new(Status::InvalidArg, message.to_owned());
    if !channel.is_object()
        || GLOBAL_SET_FIELDS
            .iter()
            .any(|name| channel.get(*name).is_some())
        || !["provider", "model", "name", "baseUrl", "id"]
            .iter()
            .any(|k| {
                channel
                    .get(*k)
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty())
            })
    {
        return Err(invalid(
            "key=new requires one channel, not settings or channels",
        ));
    }
    let id = match channel.get("id") {
        None => format!("image-{}", uuid::Uuid::new_v4().simple()),
        Some(Value::String(id)) => id.trim().to_owned(),
        _ => return Err(invalid("channel id must be a string")),
    };
    let name = match channel.get("name") {
        None => "",
        Some(Value::String(name)) => name.trim(),
        _ => return Err(invalid("channel name must be a string")),
    };
    if id.is_empty()
        || provider_from_legacy_key(&id).is_some()
        || id.eq_ignore_ascii_case("novelai")
        || id.eq_ignore_ascii_case("auto")
        || GLOBAL_SET_FIELDS
            .iter()
            .chain(["settings", "new"].iter())
            .any(|s| s.eq_ignore_ascii_case(&id))
        || settings
            .get("channels")
            .and_then(Value::as_array)
            .is_some_and(|entries| {
                entries.iter().any(|entry| {
                    channel_matches_key(entry, &id)
                        || (!name.is_empty() && channel_matches_key(entry, name))
                })
            })
    {
        return Err(invalid(
            "key=new requires a unique, non-reserved channel id",
        ));
    }
    channel["id"] = json!(id);
    Ok(json!({(id): channel}))
}

/// 按 `key` 把 value 路由成 `{<channel>: value}`。
///
/// `key` 指定渠道时 value 就是该渠道的覆盖对象：以前完全忽略 key，`value={models:[...]}`
/// 会被当成名叫 "models" 的渠道静默空写。
/// 但 `settings` / `new` / 全局字段名不是渠道：`get` 无 key 时回显的就是
/// `key: "settings"`，调用方照抄后若再包装，会凭空造出一个叫 settings 的渠道；
/// `key=maxConcurrentImages` 配渠道覆盖则会把对象塞进全局字段。这些键一律不包装。
fn route_set_value(key: Option<&str>, value: Value) -> Value {
    let Some(key_hint) = key.map(str::trim).filter(|key| !key.is_empty()) else {
        return value;
    };
    let reserved = key_hint.eq_ignore_ascii_case("settings")
        || key_hint.eq_ignore_ascii_case("new")
        || GLOBAL_SET_FIELDS
            .iter()
            .any(|field| field.eq_ignore_ascii_case(key_hint));
    let has_global_field = GLOBAL_SET_FIELDS
        .iter()
        .any(|field| value.get(*field).is_some());
    if reserved || has_global_field || value.get(key_hint).is_some() {
        return value;
    }
    json!({ key_hint: value })
}

/// 写入前的形状校验；必须在写前备份之前调用，失败时不留下任何备份文件。
fn validate_set_value(value: &Value) -> napi::Result<()> {
    if let Some(channels) = value.get("channels") {
        if !channels.is_array() {
            return Err(Error::new(
                Status::InvalidArg,
                "value.channels must be an array",
            ));
        }
    }
    let Some(map) = value.as_object() else {
        return Ok(());
    };
    for (key, override_value) in map {
        if is_global_set_field(key) || override_value.is_object() {
            continue;
        }
        // 以前这里是静默 continue：值不是对象时跳过，但仍照常写盘并返回成功。
        return Err(Error::new(
            Status::InvalidArg,
            format!(
                "imagegen set: \"{key}\" must be an object describing a channel override (for example {{\"<channelId>\": {{\"models\": [...]}}}}); to replace every channel use {{\"channels\": [...]}}"
            ),
        ));
    }
    Ok(())
}

/// 由 `{<key>: {...}}` 覆盖项构造一个新渠道。
///
/// 协议键必须把 key 本身写成 provider：`{comfyui:{model:"wf"}}` 若被默认成
/// openai，会得到一个协议错误、连不上 ComfyUI 的渠道。显式给出的 provider
/// 优先，不被覆盖。
fn new_channel_from_override(
    key: &str,
    protocol_provider: Option<&str>,
    override_value: &Value,
) -> Value {
    let mut new_channel = override_value.clone();
    if let Some(map) = new_channel.as_object_mut() {
        map.entry("id".to_string()).or_insert_with(|| json!(key));
        map.entry("provider".to_string())
            .or_insert_with(|| json!(protocol_provider.unwrap_or("openai")));
        map.entry("name".to_string()).or_insert_with(|| json!(""));
    }
    new_channel
}

/// 渠道 id / 名称是否匹配覆盖键（大小写不敏感）。
///
/// 读取（action=get）一直是不敏感匹配；写入以前用 `==`，`{ComfyUI-Local: {...}}`
/// 匹配不上已有渠道就会凭空新建一个（默认 `provider: openai`）渠道。
fn channel_matches_key(channel: &Value, key: &str) -> bool {
    channel
        .get("id")
        .and_then(Value::as_str)
        .map(|id| id.eq_ignore_ascii_case(key))
        .unwrap_or(false)
        || channel
            .get("name")
            .and_then(Value::as_str)
            .map(|name| name.eq_ignore_ascii_case(key))
            .unwrap_or(false)
}

/// 渠道 `models` 数组的深合并（按模型 id 逐项合并字段）。
///
/// 语义（与 `{<channelId>: {...}}` 的「按 id 合并」保持一致的直觉）：
/// - `incoming` 不是数组 → 返回 None（调用方保持原值，不破坏已有配置）；
/// - 已存在的模型项：传入项带 `id` 时只按 `id` 匹配；传入项缺 `id` 时才按
///   `model` 匹配，且只匹配自身也没有 `id` 的历史条目（不同 `id` 即使 `model`
///   相同也各自独立，不会被彼此的字段覆盖）。逐字段覆盖，未提供的字段保留
///   旧值（例如只改某个模型的 `defaultQuality`）；
/// - 只给 `model`、不给 `id`，而列表里同 `model` 的条目都带 `id` 时：追加新项，
///   不猜要覆盖哪一条（需要更新某条时必须带上它的 `id`）；
/// - `incoming` 中出现的新模型项：追加；
/// - `incoming` 未提及的旧模型项：保留（非破坏性）。
///
/// 这样 `config-manage action=set value={ch:<id>: {models:[{id:"a", defaultQuality:"high"}]}}`
/// 只改动模型 a 的默认质量，不会把模型 b、c 或其他字段静默丢掉。
fn merge_channel_models(existing: Option<&Value>, incoming: &Value) -> Option<Value> {
    let incoming_items = incoming.as_array()?;
    let mut merged: Vec<Value> = existing
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    for item in incoming_items {
        let Some(item_map) = item.as_object() else {
            continue;
        };
        let item_id = item_map.get("id").and_then(Value::as_str).unwrap_or("");
        let item_model = item_map.get("model").and_then(Value::as_str).unwrap_or("");

        // 定位既有模型项：先按 id 精确匹配；传入项没有 id 时，才退回按 model
        // 匹配「自身也没有 id」的历史条目。绝不能因为 model 相同就合并不同 id
        // 的条目 —— 那会把另一个模型的工作流配置整体覆盖掉。
        let target_index = if !item_id.is_empty() {
            merged.iter().position(|entry| {
                entry
                    .as_object()
                    .and_then(|entry_map| entry_map.get("id"))
                    .and_then(Value::as_str)
                    .map(|entry_id| entry_id == item_id)
                    .unwrap_or(false)
            })
        } else if !item_model.is_empty() {
            merged.iter().position(|entry| {
                let Some(entry_map) = entry.as_object() else {
                    return false;
                };
                let entry_id = entry_map.get("id").and_then(Value::as_str).unwrap_or("");
                let entry_model = entry_map.get("model").and_then(Value::as_str).unwrap_or("");
                entry_id.is_empty() && entry_model == item_model
            })
        } else {
            None
        };

        match target_index {
            Some(index) => {
                if let Some(entry_map) = merged[index].as_object_mut() {
                    for (field, value) in item_map {
                        entry_map.insert(field.clone(), value.clone());
                    }
                }
            }
            None => merged.push(item.clone()),
        }
    }

    Some(Value::Array(merged))
}

/// 规范化「最大并发生成数」：必须是有限数字，取整后收敛到 1-8 范围
/// （与设置面板 IMAGE_GEN_MAX_CONCURRENT_RANGE 一致）；非法值回退默认 4。
fn clamp_imagegen_max_concurrent(value: Value) -> Value {
    let Some(number) = value.as_f64().filter(|n| n.is_finite()) else {
        return json!(4);
    };
    json!(number.round().clamp(1.0, 8.0) as i64)
}

/// 规范化「生图请求超时（秒）」：必须是有限数字，取整后收敛到 60-3600
/// （与设置面板 IMAGE_GEN_TIMEOUT_RANGE 一致）；非法值回退默认 300。
fn clamp_imagegen_timeout_secs(value: Value) -> Value {
    let Some(number) = value.as_f64().filter(|n| n.is_finite()) else {
        return json!(300);
    };
    json!(number.round().clamp(60.0, 3600.0) as i64)
}

/// 规范化「生图执行模式」：必须是 "auto" | "sync" | "async"；非法值回退默认 "auto"。
fn normalize_imagegen_execution_mode(value: Value) -> Value {
    match value
        .as_str()
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("sync") => json!("sync"),
        Some("async") => json!("async"),
        _ => json!("auto"),
    }
}

/// 将任意 imagegen 存储格式迁移为 { channels: [...] } 新格式：
/// - 已有 channels 数组 → 原样返回
/// - 旧双渠道 {openai, gemini} → 转为渠道数组
/// - 更旧单渠道（顶层字段）→ 转为单个渠道
fn migrate_imagegen_channels(settings: &Value) -> Value {
    if let Some(channels) = settings.get("channels") {
        if channels.is_array() {
            return settings.clone();
        }
    }

    let mut channels: Vec<Value> = Vec::new();
    for (key, provider) in [("openai", "openai"), ("gemini", "gemini")] {
        if let Some(channel) = settings.get(key) {
            if channel.is_object() {
                let mut migrated = channel.clone();
                if let Some(map) = migrated.as_object_mut() {
                    map.entry("id".to_string()).or_insert_with(|| json!(key));
                    map.entry("provider".to_string())
                        .or_insert_with(|| json!(provider));
                    map.entry("name".to_string()).or_insert_with(|| json!(""));
                }
                channels.push(migrated);
            }
        }
    }

    // 更旧单渠道格式（顶层 apiKey/model/...）。ComfyUI 不需要 apiKey：
    // 不能因为缺 key 就迁移成空渠道，也不能把 provider=comfyui 改成 openai。
    let old_provider = settings
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("");
    let old_base_url = settings
        .get("baseUrl")
        .and_then(Value::as_str)
        .unwrap_or("");
    let is_comfyui = old_provider.eq_ignore_ascii_case("comfyui");
    let is_gemini = !is_comfyui
        && (old_provider.eq_ignore_ascii_case("gemini")
            || old_base_url.contains("generativelanguage")
            || old_base_url.contains("googleapis.com"));
    if channels.is_empty() && (settings.get("apiKey").is_some() || is_comfyui) {
        let provider = if is_comfyui {
            "comfyui"
        } else if is_gemini {
            "gemini"
        } else {
            "openai"
        };
        let mut channel = settings.clone();
        if let Some(map) = channel.as_object_mut() {
            map.insert("id".to_string(), json!(provider));
            map.insert("provider".to_string(), json!(provider));
            map.insert("enabled".to_string(), json!(true));
        }
        channels.push(channel);
    }

    json!({ "channels": channels })
}

/// 读取 imagegen_settings 的 JSON 值（无配置时返回空对象）。
fn load_imagegen_settings_value() -> napi::Result<Value> {
    let storage_info = crate::storage::initialize_app_storage()?;
    let database_path = std::path::PathBuf::from(storage_info.database_path);
    let value = crate::storage::services::system_settings::get_system_setting_value(
        &database_path,
        "imagegen_settings",
    )?;
    match value {
        Some(raw) if !raw.trim().is_empty() => serde_json::from_str(&raw).map_err(|error| {
            Error::from_reason(format!("Failed to parse imagegen settings: {error}"))
        }),
        _ => Ok(json!({})),
    }
}

/// 写入 imagegen_settings。
fn save_imagegen_settings_value(settings: &Value) -> napi::Result<()> {
    let storage_info = crate::storage::initialize_app_storage()?;
    let database_path = std::path::PathBuf::from(storage_info.database_path);
    crate::storage::services::system_settings::set_system_setting(
        &database_path,
        "Image Generation Settings",
        "imagegen_settings",
        &serde_json::to_string(settings).map_err(|error| {
            Error::from_reason(format!("Failed to serialize imagegen settings: {error}"))
        })?,
    )
    .map_err(|error| Error::from_reason(format!("Failed to save imagegen settings: {error}")))
}

/// 递归脱敏对象中的 apiKey 字段（如 sk-****abcd），防止明文密钥外泄。
fn mask_channel_api_key(value: Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut masked = serde_json::Map::new();
            for (key, val) in map {
                if key == "apiKey" {
                    if let Some(text) = val.as_str() {
                        masked.insert(key, json!(mask_api_key(text)));
                        continue;
                    }
                }
                masked.insert(key, mask_channel_api_key(val));
            }
            Value::Object(masked)
        }
        Value::Array(items) => Value::Array(items.into_iter().map(mask_channel_api_key).collect()),
        other => other,
    }
}

pub(crate) fn mask_api_key(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.len() <= 8 {
        return "****".to_string();
    }
    let prefix = &trimmed[..4];
    let suffix = &trimmed[trimmed.len() - 4..];
    format!("{prefix}****{suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_channel_never_merges_or_replaces_existing_entries() {
        let settings = json!({"channels":[{"id":"c1","name":"Office"}]});
        let appended =
            route_new_channel(&settings, json!({"provider":"comfyui","model":"demo"})).unwrap();
        let id = appended.as_object().unwrap().keys().next().unwrap();
        assert!(id.starts_with("image-"));
        assert_eq!(appended[id]["id"].as_str(), Some(id.as_str()));
        assert_eq!(appended[id]["model"], "demo");
        let direct =
            route_new_channel(&settings, json!({"id":"local","provider":"comfyui"})).unwrap();
        assert_eq!(direct["local"]["provider"], "comfyui");
        for bad in [
            json!({"id":"new-channel","name":" C1 "}),
            json!({"name":"office"}),
            json!({"id":" C1 "}),
            json!({"id":"office"}),
            json!({"id":"comfyui"}),
            json!({"id":"settings"}),
            json!({"id":"new"}),
            json!({"channels":[]}),
            json!({"provider":"comfyui","channels":[]}),
            json!({}),
        ] {
            assert_eq!(
                route_new_channel(&settings, bad).unwrap_err().status,
                Status::InvalidArg
            );
        }
    }

    #[test]
    fn creates_comfyui_channel_with_comfyui_provider() {
        let channel = new_channel_from_override(
            "comfyui",
            provider_from_legacy_key("comfyui"),
            &json!({"model": "krea2-t2i"}),
        );
        assert_eq!(channel["provider"].as_str(), Some("comfyui"));
        assert_eq!(channel["id"].as_str(), Some("comfyui"));
        assert_eq!(channel["model"].as_str(), Some("krea2-t2i"));
    }

    #[test]
    fn creates_gemini_channel_with_gemini_provider() {
        let channel = new_channel_from_override(
            "gemini",
            provider_from_legacy_key("gemini"),
            &json!({"model": "gemini-3.1-flash-image"}),
        );
        assert_eq!(channel["provider"].as_str(), Some("gemini"));
    }

    #[test]
    fn creates_custom_channel_with_openai_provider() {
        let channel = new_channel_from_override(
            "my-relay",
            provider_from_legacy_key("my-relay"),
            &json!({"model": "gpt-image-2"}),
        );
        assert_eq!(channel["provider"].as_str(), Some("openai"));
        assert_eq!(channel["id"].as_str(), Some("my-relay"));
    }

    #[test]
    fn respects_explicit_provider_on_new_channel() {
        let channel = new_channel_from_override(
            "comfyui",
            provider_from_legacy_key("comfyui"),
            &json!({"provider": "gemini"}),
        );
        assert_eq!(channel["provider"].as_str(), Some("gemini"));
    }

    #[test]
    fn treats_protocol_keys_case_insensitively() {
        assert_eq!(provider_from_legacy_key("ComfyUI"), Some("comfyui"));
        assert_eq!(provider_from_legacy_key("OpenAI"), Some("openai"));
        assert_eq!(provider_from_legacy_key("krea2"), None);
    }

    #[test]
    fn merges_models_by_id_before_model() {
        let existing = json!([
            {"id": "a", "model": "shared-wf", "workflow": "a.json"},
            {"id": "b", "model": "shared-wf", "workflow": "b.json"}
        ]);
        // 传入项同时带 id 与 model：按 id 命中 b，不能被同 model 的 a 抢先。
        let incoming = json!([{"id": "b", "model": "shared-wf", "defaultSize": "1024x1024"}]);
        let merged = merge_channel_models(Some(&existing), &incoming).expect("models merged");
        let items = merged.as_array().expect("array");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["workflow"].as_str(), Some("a.json"));
        assert_eq!(items[0].get("defaultSize"), None);
        assert_eq!(items[1]["workflow"].as_str(), Some("b.json"));
        assert_eq!(items[1]["defaultSize"].as_str(), Some("1024x1024"));
    }

    #[test]
    fn matches_channel_id_and_name_case_insensitively() {
        let channel = json!({ "id": "ComfyUI-Local", "name": "本地 ComfyUI" });
        assert!(channel_matches_key(&channel, "comfyui-local"));
        assert!(channel_matches_key(&channel, "本地 comfyui"));
        assert!(!channel_matches_key(&channel, "other"));
    }

    /// key 指定渠道时包装；settings / new / 全局字段名不是渠道，绝不包装。
    #[test]
    fn routes_set_value_by_key_but_not_reserved_keys() {
        let models = json!({ "models": [{ "id": "a" }] });
        assert_eq!(
            route_set_value(Some("comfyui-local-native"), models.clone()),
            json!({ "comfyui-local-native": { "models": [{ "id": "a" }] } })
        );
        // get 无 key 时回显 key=settings：照抄它不能造出名叫 settings 的渠道。
        let overrides = json!({ "comfyui-local-native": { "models": [] } });
        assert_eq!(
            route_set_value(Some("settings"), overrides.clone()),
            overrides
        );
        assert_eq!(route_set_value(Some("New"), overrides.clone()), overrides);
        assert_eq!(
            route_set_value(Some("maxconcurrentimages"), overrides.clone()),
            overrides
        );
        // 已按 key 包装好的 value、或带全局字段的 value 原样返回。
        assert_eq!(
            route_set_value(Some("comfyui-local-native"), overrides.clone()),
            overrides
        );
        let global = json!({ "timeoutSecs": 600 });
        assert_eq!(
            route_set_value(Some("comfyui-local-native"), global.clone()),
            global
        );
        assert_eq!(route_set_value(None, models.clone()), models);
    }

    /// 校验在写前备份之前完成：非对象覆盖、非数组 channels 都直接拒绝。
    #[test]
    fn validates_set_value_shape_before_any_write() {
        assert!(validate_set_value(&json!({ "ch": { "models": [] } })).is_ok());
        assert!(
            validate_set_value(&json!({ "maxConcurrentImages": 3, "timeoutSecs": 600 })).is_ok()
        );
        assert!(validate_set_value(&json!({ "channels": [] })).is_ok());
        assert!(validate_set_value(&json!({ "channels": {} })).is_err());
        assert!(validate_set_value(&json!({ "ch": "oops" })).is_err());
        // key=settings + value={models:[...]}：不包装，models 不是渠道覆盖对象 → 报错。
        let routed = route_set_value(Some("settings"), json!({ "models": [] }));
        assert!(validate_set_value(&routed).is_err());
    }

    #[test]
    fn keeps_distinct_ids_with_the_same_model_apart() {
        let existing = json!([{"id": "a", "model": "same-wf", "workflow": "a.json"}]);
        let incoming = json!([{"id": "c", "model": "same-wf"}]);
        let merged = merge_channel_models(Some(&existing), &incoming).expect("models merged");
        let items = merged.as_array().expect("array");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["workflow"].as_str(), Some("a.json"));
        assert_eq!(items[1]["id"].as_str(), Some("c"));
        assert_eq!(items[1]["model"].as_str(), Some("same-wf"));
    }

    #[test]
    fn matches_legacy_entry_without_id_by_model() {
        let existing = json!([{"model": "legacy-wf", "workflow": "legacy.json"}]);
        let incoming = json!([{"model": "legacy-wf", "defaultSize": "512x512"}]);
        let merged = merge_channel_models(Some(&existing), &incoming).expect("models merged");
        let items = merged.as_array().expect("array");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["workflow"].as_str(), Some("legacy.json"));
        assert_eq!(items[0]["defaultSize"].as_str(), Some("512x512"));
    }

    #[test]
    fn appends_when_only_model_is_provided_for_an_entry_with_id() {
        // 保守策略：传入项没有 id、而列表里同 model 的条目都带 id 时，无法确定
        // 要更新哪一条，因此追加而不是猜一个覆盖掉。调用方需要更新时务必带 id。
        let existing = json!([{"id": "a", "model": "shared-wf", "workflow": "a.json"}]);
        let incoming = json!([{"model": "shared-wf", "defaultSize": "512x512"}]);
        let merged = merge_channel_models(Some(&existing), &incoming).expect("models merged");
        let items = merged.as_array().expect("array");
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["workflow"].as_str(), Some("a.json"));
        assert_eq!(items[0].get("defaultSize"), None);
        assert_eq!(items[1]["model"].as_str(), Some("shared-wf"));
        assert_eq!(items[1]["defaultSize"].as_str(), Some("512x512"));
    }

    #[test]
    fn ignores_non_array_models_payload() {
        assert!(merge_channel_models(None, &json!({"id": "a"})).is_none());
    }

    /// 旧式顶层 ComfyUI 配置没有 apiKey：不能迁移成空渠道，也不能被改成 openai。
    #[test]
    fn migrates_legacy_comfyui_channel_without_api_key() {
        let migrated = migrate_imagegen_channels(&json!({
            "provider": "comfyui",
            "baseUrl": "http://127.0.0.1:8188",
            "model": "anima-t2i",
            "workflow": "anima-t2i.api.json"
        }));
        let channel = &migrated["channels"][0];
        assert_eq!(channel["id"], json!("comfyui"));
        assert_eq!(channel["provider"], json!("comfyui"));
        assert_eq!(channel["workflow"], json!("anima-t2i.api.json"));
        assert_eq!(channel["enabled"], json!(true));
    }

    /// 旧式顶层 OpenAI 配置（有 apiKey、无 provider）仍按 openai 迁移。
    #[test]
    fn keeps_legacy_openai_provider_when_api_key_present() {
        let migrated = migrate_imagegen_channels(&json!({
            "apiKey": "sk-test",
            "model": "gpt-image-1",
            "workflow": "legacy.json"
        }));
        assert_eq!(migrated["channels"][0]["provider"], json!("openai"));
    }
}
