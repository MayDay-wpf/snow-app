use serde_json::{json, Map, Value};

use snow_text::token_counter::{count_tokens, count_tokens_bounded, truncate_middle_by_tokens};

const DEFAULT_TOOL_RESULT_LIMIT_PERCENT: usize = 30;
const DEFAULT_MAX_CONTEXT_TOKENS: usize = 256_000;
const TRUNCATION_BUDGET_TOLERANCE: usize = 4;
const TRUNCATION_MAX_ROUNDS: usize = 3;

pub async fn limit_tool_result(
    tool_full_name: &str,
    serialized: String,
    profile_name: Option<&str>,
) -> String {
    // 未落盘的内联图片 payload 必须先剥离：落盘失败时 base64 仍会留在结果里，
    // 整段放行会被上游按文本 token 计数（百万级膨胀）。
    let serialized = strip_unpersisted_image_payloads(serialized);
    if should_skip_limit(tool_full_name) {
        return serialized;
    }

    let max_result_tokens = load_result_budget(profile_name).await;

    if serialized.len() <= max_result_tokens {
        return serialized;
    }

    tokio::task::spawn_blocking(move || apply_result_limit(serialized, max_result_tokens))
        .await
        .unwrap_or_else(|error| {
            json!({
                "truncated": true,
                "truncationMessage": format!("Tool result token limiting failed: {error}"),
                "content": ""
            })
            .to_string()
        })
}

fn apply_result_limit(serialized: String, max_result_tokens: usize) -> String {
    let measured = count_tokens_bounded(&serialized, max_result_tokens);
    if !measured.exceeded {
        return serialized;
    }

    let estimated_tokens = measured.estimated_total();
    // 百分比基数可能被绝对上限压低，文案只陈述最终生效的 token 预算。
    let message = format!(
        "Tool result truncated: about {estimated_tokens} tokens exceeded the {max_result_tokens}-token per-result limit; the middle of the output was omitted. Please narrow the scope, reduce the requested range, or paginate the request and try again."
    );

    truncate_result(&serialized, &message, estimated_tokens, max_result_tokens)
}

async fn load_result_budget(profile_name: Option<&str>) -> usize {
    // 必须用会话绑定的档案：全局 active 档案可能与当前会话不同，读错档案会
    // 按另一个模型的上下文算预算（实测会话 800K/10% 时按 1M/30% 放行四倍）。
    let profile = profile_name.map(str::to_owned);
    let context = tokio::task::spawn_blocking(move || {
        snow_ai::config::get_api_request_context_with_fallback(profile.as_deref())
    })
    .await
    .ok()
    .and_then(Result::ok);

    let Some(context) = context else {
        return DEFAULT_MAX_CONTEXT_TOKENS.saturating_mul(DEFAULT_TOOL_RESULT_LIMIT_PERCENT) / 100;
    };

    let snowcfg = serde_json::from_str::<Value>(&context.api_config.config_json)
        .ok()
        .and_then(|value| value.get("snowcfg").cloned())
        .and_then(|value| value.as_object().cloned())
        .unwrap_or_default();

    let max_context_tokens = context
        .api_config
        .max_context_tokens
        .and_then(|value| usize::try_from(value).ok())
        .filter(|value| *value > 0)
        .or_else(|| {
            snowcfg
                .get("maxContextTokens")
                .and_then(Value::as_i64)
                .and_then(|value| usize::try_from(value).ok())
                .filter(|value| *value > 0)
        })
        .unwrap_or(DEFAULT_MAX_CONTEXT_TOKENS);

    // 旧版该字段存的是绝对 token 数（库里存在 100000 这类值）。当成百分比
    // 再 clamp 到 100 会直接变成 100% 上下文，限制形同虚设。
    let raw_limit = snowcfg.get("toolResultTokenLimit").and_then(|value| {
        value
            .as_i64()
            .or_else(|| value.as_str().and_then(|text| text.trim().parse().ok()))
    });

    match raw_limit {
        // 旧值单位未知（可能是 tokens 或字符），最多按上下文本身封顶。
        Some(value) if value > 100 => usize::try_from(value)
            .unwrap_or(max_context_tokens)
            .min(max_context_tokens),
        Some(value) => {
            let percent = usize::try_from(value.clamp(1, 100)).unwrap_or(1);
            max_context_tokens.saturating_mul(percent) / 100
        }
        None => max_context_tokens.saturating_mul(DEFAULT_TOOL_RESULT_LIMIT_PERCENT) / 100,
    }
    .max(1)
}

/// 落盘失败的内联图片阈值：更短的多为文本里字面出现的伪标签，保留可避免
/// 破坏普通文本；超过则认为是真实大图，必须剥离（与 storage 侧保持一致）。
const MAX_PRESERVED_IMAGE_PAYLOAD_CHARS: usize = 8 * 1024;
const IMAGE_OMITTED_MARKER: &str = "[image omitted: payload could not be persisted]";

fn should_skip_limit(tool_full_name: &str) -> bool {
    // imagegen-generate 的返回携带任务快照与图片引用，渲染层按结构解析，
    // 不能做文本截断；image-describe 只是文本描述，照常参与限制。
    tool_full_name == "imagegen-generate"
}

/// 剥离工具结果里未落盘的内联图片 payload。
///
/// 正常路径已由 `persist_result_images` 落盘为 `upload/` 短路径；走到这里
/// 说明落盘失败，base64 若按正文保留会被上游按文本 token 计数（百万级）。
/// 只剥离超过阈值的负载，文本里字面出现的伪标签保持原样。
fn strip_unpersisted_image_payloads(serialized: String) -> String {
    let may_carry_payload = serialized.contains("@@image:data:")
        || serialized.contains("\"type\":\"image\"")
        || serialized.contains("\"type\": \"image\"");
    if !may_carry_payload {
        return serialized;
    }
    let stripped = strip_inline_image_tags(&serialized);
    let Ok(mut value) = serde_json::from_str::<Value>(&stripped) else {
        return stripped;
    };
    if !strip_inline_image_blocks(&mut value) {
        return stripped;
    }
    serde_json::to_string(&value).unwrap_or(stripped)
}

/// `@@image:data:...@@` 标签中超过阈值的替换为占位文本，其余原样保留。
fn strip_inline_image_tags(input: &str) -> String {
    const PREFIX: &str = "@@image:data:";
    let mut output = String::with_capacity(input.len());
    let mut remaining = input;
    while let Some(start) = remaining.find(PREFIX) {
        output.push_str(&remaining[..start]);
        let after = &remaining[start + PREFIX.len()..];
        let Some(end) = after.find("@@") else {
            output.push_str(&remaining[start..]);
            return output;
        };
        let tag_len = PREFIX.len() + end + 2;
        if tag_len > MAX_PRESERVED_IMAGE_PAYLOAD_CHARS {
            output.push_str(IMAGE_OMITTED_MARKER);
        } else {
            output.push_str(&remaining[start..start + tag_len]);
        }
        remaining = &remaining[start + tag_len..];
    }
    output.push_str(remaining);
    output
}

/// MCP 图片块（`type: image`）里仍是 base64 的 `data` 替换为占位符。
fn strip_inline_image_blocks(value: &mut Value) -> bool {
    match value {
        Value::Array(items) => {
            let mut changed = false;
            for item in items {
                changed |= strip_inline_image_blocks(item);
            }
            changed
        }
        Value::Object(object) => {
            let is_image = object
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| kind.eq_ignore_ascii_case("image"));
            if is_image
                && object
                    .get("data")
                    .and_then(Value::as_str)
                    .is_some_and(|data| data.len() > MAX_PRESERVED_IMAGE_PAYLOAD_CHARS)
            {
                object.insert(
                    "data".to_string(),
                    Value::String(IMAGE_OMITTED_MARKER.to_string()),
                );
                object.insert(
                    "note".to_string(),
                    Value::String("Image payload dropped: it could not be persisted.".to_string()),
                );
                return true;
            }
            let mut changed = false;
            for child in object.values_mut() {
                changed |= strip_inline_image_blocks(child);
            }
            changed
        }
        _ => false,
    }
}

fn truncate_result(
    serialized: &str,
    message: &str,
    original_tokens: usize,
    max_result_tokens: usize,
) -> String {
    let Ok(Value::Object(mut object)) = serde_json::from_str::<Value>(serialized) else {
        return fallback_result(serialized, message, original_tokens, max_result_tokens);
    };
    let Some(content) = object
        .get("content")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        // 无 content 字段的结构化结果（grep-search 的 matches 等）按条目裁剪，
        // 保留 JSON 结构；整体截断会把它变成一层转义字符串。
        if let Some(truncated) = truncate_matches_result(
            object,
            message,
            original_tokens,
            max_result_tokens,
        ) {
            return truncated;
        }
        return fallback_result(serialized, message, original_tokens, max_result_tokens);
    };

    object.insert("truncated".to_string(), Value::Bool(true));
    object.insert(
        "truncationMessage".to_string(),
        Value::String(message.to_string()),
    );
    object.insert(
        "originalTokenCount".to_string(),
        Value::from(original_tokens),
    );
    object.insert("tokenLimit".to_string(), Value::from(max_result_tokens));
    object.insert("content".to_string(), Value::String(String::new()));

    let base_tokens = serde_json::to_string(&Value::Object(object.clone()))
        .map(|value| count_tokens(&value))
        .unwrap_or(max_result_tokens);
    let mut content_budget = max_result_tokens.saturating_sub(base_tokens);

    for _ in 0..TRUNCATION_MAX_ROUNDS {
        let piece = truncate_middle_by_tokens(&content, content_budget);
        object.insert("content".to_string(), Value::String(piece));

        let Ok(candidate) = serde_json::to_string(&Value::Object(object.clone())) else {
            return fallback_result(serialized, message, original_tokens, max_result_tokens);
        };
        let candidate_tokens = count_tokens(&candidate);
        if candidate_tokens <= max_result_tokens {
            return candidate;
        }
        content_budget = content_budget.saturating_sub(
            candidate_tokens
                .saturating_sub(max_result_tokens)
                .saturating_add(TRUNCATION_BUDGET_TOLERANCE),
        );
    }

    serde_json::to_string(&Value::Object(object)).unwrap_or_else(|_| {
        fallback_result(serialized, message, original_tokens, max_result_tokens)
    })
}

/// grep 类结果按 matches 条目裁剪：保留 JSON 结构，头部按顺序保留到预算，
/// 其余条目只记录数量，避免整段结果被包成一层转义字符串。
fn truncate_matches_result(
    mut object: Map<String, Value>,
    message: &str,
    original_tokens: usize,
    max_result_tokens: usize,
) -> Option<String> {
    let items = match object.remove("matches") {
        Some(Value::Array(items)) if !items.is_empty() => items,
        _ => return None,
    };
    let total = items.len();

    object.insert("truncated".to_string(), Value::Bool(true));
    object.insert(
        "truncationMessage".to_string(),
        Value::String(message.to_string()),
    );
    object.insert(
        "originalTokenCount".to_string(),
        Value::from(original_tokens),
    );
    object.insert("tokenLimit".to_string(), Value::from(max_result_tokens));
    object.insert("totalMatches".to_string(), Value::from(total));

    // 省略计数字段本身占用的余量。
    let budget = max_result_tokens.saturating_sub(128);
    let mut used = count_tokens(&Value::Object(object.clone()).to_string());
    let mut kept: Vec<Value> = Vec::new();
    for item in items {
        let Ok(serialized_item) = serde_json::to_string(&item) else {
            return None;
        };
        let item_tokens = count_tokens(&serialized_item);
        if used.saturating_add(item_tokens) > budget {
            break;
        }
        used += item_tokens;
        kept.push(item);
    }
    // 单条就超出预算时交给整体截断，保留头尾文本比返回空 matches 更有用。
    if kept.is_empty() {
        return None;
    }

    loop {
        object.insert("matches".to_string(), Value::Array(kept.clone()));
        object.insert(
            "omittedMatches".to_string(),
            Value::from(total.saturating_sub(kept.len())),
        );
        let candidate = serde_json::to_string(&Value::Object(object.clone())).ok()?;
        if count_tokens(&candidate) <= max_result_tokens {
            return Some(candidate);
        }
        if kept.pop().is_none() {
            return None;
        }
    }
}

fn fallback_result(
    serialized: &str,
    message: &str,
    original_tokens: usize,
    max_result_tokens: usize,
) -> String {
    let mut result = json!({
        "truncated": true,
        "truncationMessage": message,
        "originalTokenCount": original_tokens,
        "tokenLimit": max_result_tokens,
        "content": "",
    });
    // Structured tracking cannot be recovered from a truncated JSON string.
    // Preserve it as a top-level object, reducing only the bounded files list
    // when the configured result budget is too small (with explicit coverage).
    // 结构化跟踪与终端诊断不能从被截断的 JSON 字符串恢复：原样提升到
    // 顶层，只裁剪有界列表与正文预算。
    if let Ok(original) = serde_json::from_str::<Value>(serialized) {
        for field in [
            "diagnostics",
            "outcome",
            "status",
            "exitCode",
            "outputComplete",
            "truncatedBytes",
        ] {
            if let Some(value) = original.get(field) {
                result[field] = value.clone();
            }
        }
        if let Some(tracking) = original
            .get("fileTracking")
            .filter(|value| value.is_object())
        {
            result["fileTracking"] = tracking.clone();
            for field in [
                "success",
                "path",
                "filePath",
                "targetFilePath",
                "sourceFilePath",
                "deleteSource",
            ] {
                if let Some(value) = original.get(field) {
                    result[field] = value.clone();
                }
            }
            loop {
                if count_tokens(&result.to_string()) <= max_result_tokens {
                    break;
                }
                let Some(files) = result["fileTracking"]["files"].as_array_mut() else {
                    break;
                };
                if files.pop().is_none() {
                    break;
                }
                result["fileTracking"]["coverage"] = Value::String("partial".into());
                if let Some(reasons) = result["fileTracking"]["reasons"].as_array_mut() {
                    if !reasons
                        .iter()
                        .any(|value| value.as_str() == Some("result-token-limit"))
                    {
                        reasons.push(Value::String("result-token-limit".into()));
                    }
                }
            }
        }
    }
    let base_tokens = snow_text::token_counter::count_tokens(&result.to_string());
    let mut content_budget = max_result_tokens.saturating_sub(base_tokens);
    // content 是原 JSON 字符串：外层序列化会把引号/反斜杠再转义一遍，
    // 实测最终体积可比预算高出一个量级，必须按最终结果复核并收紧。
    for _ in 0..TRUNCATION_MAX_ROUNDS {
        result["content"] = Value::String(truncate_middle_by_tokens(serialized, content_budget));
        let Ok(candidate) = serde_json::to_string(&result) else {
            break;
        };
        let candidate_tokens = count_tokens(&candidate);
        if candidate_tokens <= max_result_tokens {
            return candidate;
        }
        content_budget = content_budget.saturating_sub(
            candidate_tokens
                .saturating_sub(max_result_tokens)
                .saturating_add(TRUNCATION_BUDGET_TOLERANCE),
        );
    }
    serde_json::to_string(&result).unwrap_or_else(|_| message.to_string())
}
